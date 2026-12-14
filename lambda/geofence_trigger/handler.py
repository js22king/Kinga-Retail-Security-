# PATENT PENDING. Kinga Retail Security. Confidential.
# lambda/geofence_trigger/handler.py
#
# Alarm-to-camera Lambda (spec: "Kinga alarm-to-camera integration architecture").
# Runs on:
#   1. Module breach/geofence/tamper events from AWS IoT Core (topic kinga/{store}/{module}/events),
#      HMAC-signed by the module.
#   2. "Recorded Footage Review Requested" events from the signal-loss response (EventBridge), which
#      ask for the recorded window of the cameras covering a silent tag's last position.
#   3. Signed VMS callbacks (stitched video ready, review findings), via API Gateway.
#
# For 1 and 2 it isolates the footage window from Kinesis Video Streams into S3, asks the store
# VMS (over mutual TLS 1.3, signed, retried with full-jitter backoff, confirmed by a signed ACK)
# to extract its own archive and stitch one incident video, opens a live HLS link for the
# operator, and fans the incident out on SNS.
#
# Privacy: no facial recognition and no watchlists. Review requests ask the VMS only for person
# presence, concealment and the signal-drop moment within this one incident.
import hashlib
import hmac
import json
import os
import random
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

PRE_ROLL_S = int(os.environ.get("PRE_ROLL_S", "30"))
POST_ROLL_S = int(os.environ.get("POST_ROLL_S", "120"))
MAX_ATTEMPTS = int(os.environ.get("MAX_ATTEMPTS", "8"))
BASE_DELAY_S, MAX_DELAY_S = 1.0, 60.0
MAX_SKEW_S = 300
VALID_TYPES = {"BREACH_DETECTED", "TAMPER_DETECTED",
               "GEOFENCE_EXIT_PRIMARY", "GEOFENCE_EXIT_SECONDARY"}
REVIEW_DETAIL_TYPE = "Recorded Footage Review Requested"
FINDINGS_DETAIL_TYPE = "Recorded Footage Review Finished"


class DeliveryError(Exception):
    pass


class _Clients:
    """Created on first use so tests can swap in fakes without AWS credentials."""

    def __init__(self):
        self._c = {}

    def get(self, name):
        if name not in self._c:
            import boto3
            if name == "camera_map":
                self._c[name] = boto3.resource("dynamodb").Table(os.environ["CAMERA_MAP_TABLE"])
            elif name == "seen_events":
                self._c[name] = boto3.resource("dynamodb").Table(os.environ["SEEN_EVENTS_TABLE"])
            elif name == "events":
                self._c[name] = boto3.client("events")
            else:
                self._c[name] = boto3.client(name)
        return self._c[name]

    def set(self, name, client):
        self._c[name] = client


clients = _Clients()
_key_cache = {}


def _secret(secret_id):
    if secret_id not in _key_cache:
        val = clients.get("secretsmanager").get_secret_value(SecretId=secret_id)["SecretString"]
        _key_cache[secret_id] = val.encode()
    return _key_cache[secret_id]


def sign(key, ts, body):
    msg = f"{ts}.".encode() + body
    return "v1=" + hmac.new(key, msg, hashlib.sha256).hexdigest()


def _verify_signed(headers, raw, key_secret_id, now=None):
    h = {k.lower(): v for k, v in headers.items()}
    ts = int(h["x-kinga-timestamp"])
    if abs((now or time.time()) - ts) > MAX_SKEW_S:
        raise PermissionError("stale timestamp")
    key = _secret(key_secret_id(h))
    if not hmac.compare_digest(sign(key, ts, raw), h.get("x-kinga-signature", "")):
        raise PermissionError("bad signature")


def verify_module_event(envelope, now=None):
    """envelope = {headers: {...}, body: '<raw json string>'} from the IoT rule."""
    raw = envelope["body"].encode()
    _verify_signed(envelope["headers"], raw, lambda h: f"kinga/module-keys/{h['x-kinga-key-id']}", now)
    event = json.loads(raw)
    if event["event_type"] not in VALID_TYPES:
        raise ValueError(f"unsupported event_type {event['event_type']}")
    return event


def first_time_seen(event_id):
    from botocore.exceptions import ClientError
    try:
        clients.get("seen_events").put_item(
            Item={"event_id": event_id, "ttl": int(time.time()) + 86400},
            ConditionExpression="attribute_not_exists(event_id)")
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise


def cameras_for_zone(store_id, zone):
    """Camera map item: {store_zone, cameras: [{camera_id, stream_name, distance_m, ptz}]}."""
    item = clients.get("camera_map").get_item(Key={"store_zone": f"{store_id}#{zone}"}).get("Item")
    if not item:
        raise LookupError(f"no cameras mapped for {store_id}/{zone}")
    return sorted(item["cameras"], key=lambda c: float(c["distance_m"]))


def footage_window(epoch_ms, pre_s=PRE_ROLL_S, post_s=POST_ROLL_S):
    t0 = datetime.fromtimestamp(epoch_ms / 1000, tz=timezone.utc)
    return t0 - timedelta(seconds=pre_s), t0 + timedelta(seconds=post_s)


def _media_client(stream_name, api_name):
    import boto3
    ep = clients.get("kinesisvideo").get_data_endpoint(StreamName=stream_name, APIName=api_name)["DataEndpoint"]
    return boto3.client("kinesis-video-archived-media", endpoint_url=ep)


def isolate_clip(stream_name, start, end, bucket, key, media=None):
    """Pull the event window from KVS as one MP4 and store it in S3 (KMS-encrypted)."""
    media = media or _media_client(stream_name, "GET_CLIP")
    resp = media.get_clip(
        StreamName=stream_name,
        ClipFragmentSelector={
            "FragmentSelectorType": "PRODUCER_TIMESTAMP",
            "TimestampRange": {"StartTimestamp": start, "EndTimestamp": end}})
    clients.get("s3").put_object(Bucket=bucket, Key=key, Body=resp["Payload"].read(),
                                 ContentType="video/mp4", ServerSideEncryption="aws:kms")
    return f"s3://{bucket}/{key}"


def live_feed_url(stream_name, media=None):
    media = media or _media_client(stream_name, "GET_HLS_STREAMING_SESSION_URL")
    # 5-minute link; the app renews it before expiry (camera wall API).
    return media.get_hls_streaming_session_url(
        StreamName=stream_name, PlaybackMode="LIVE", Expires=300
    )["HLSStreamingSessionURL"]


def backoff_delay(attempt):
    return random.uniform(0, min(MAX_DELAY_S, BASE_DELAY_S * 2 ** attempt))


def canonical(fields):
    return json.dumps(fields, separators=(",", ":"), sort_keys=True).encode()


def sign_ack(ack_fields, vms_key):
    return "v1=" + hmac.new(vms_key, canonical(ack_fields), hashlib.sha256).hexdigest()


def verify_ack(ack, event_id, body, vms_key):
    fields = {k: ack[k] for k in ack if k != "signature"}
    expected = sign_ack(fields, vms_key)
    return (ack.get("ack_for_event_id") == event_id
            and ack.get("status") == "ACCEPTED"
            and ack.get("payload_sha256") == hashlib.sha256(body).hexdigest()
            and hmac.compare_digest(expected, ack.get("signature", "")))


def call_vms(url, event_id, payload, cloud_key, vms_key, ssl_ctx=None, sleep=time.sleep, opener=None):
    """POST a signed request; succeed only on a verified ACK. Retries with full jitter."""
    opener = opener or urllib.request.urlopen
    body = json.dumps(payload, separators=(",", ":")).encode()
    for attempt in range(MAX_ATTEMPTS):
        ts = int(time.time())
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Content-Type": "application/json",
            "X-Kinga-Timestamp": str(ts),
            "X-Kinga-Signature": sign(cloud_key, ts, body),
            "X-Kinga-Key-Id": os.environ.get("CLOUD_KEY_ID", "cloud-1"),
            "X-Kinga-Event-Id": event_id})
        try:
            with opener(req, timeout=2, context=ssl_ctx) as r:
                ack = json.loads(r.read())
            if verify_ack(ack, event_id, body, vms_key):
                return ack
        except urllib.error.HTTPError as e:
            if 400 <= e.code < 500 and e.code != 429:
                raise DeliveryError(f"VMS rejected request: HTTP {e.code}") from e
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            pass
        if attempt < MAX_ATTEMPTS - 1:
            sleep(backoff_delay(attempt))
    raise DeliveryError(f"no verified ACK after {MAX_ATTEMPTS} attempts")


def mtls_context():
    """Mutual TLS, TLS 1.3 only, to the store VMS."""
    import ssl
    ctx = ssl.create_default_context(cafile=os.environ["VMS_CA_BUNDLE"])
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(os.environ["CLIENT_CERT"], os.environ["CLIENT_KEY"])
    return ctx


def vms_url(store_id, path):
    host = os.environ["VMS_HOST_TEMPLATE"].format(store=store_id.lower())
    return f"https://{host}:8443/api/v1/stores/{store_id}/{path}"


def _isolate_all(store_id, event_id, cams, start, end):
    from botocore.exceptions import ClientError
    bucket = os.environ["INCIDENT_BUCKET"]
    clips = []
    for order, cam in enumerate(cams):
        key = f"incidents/{store_id}/{event_id}/{order:02d}_{cam['camera_id']}.mp4"
        try:
            uri = isolate_clip(cam["stream_name"], start, end, bucket, key)
        except ClientError as e:  # camera offline or no fragments in the window
            uri = None
            print(json.dumps({"warn": "clip_failed", "camera": cam["camera_id"],
                              "error": e.response["Error"]["Code"]}))
        clips.append({"order": order, "camera_id": cam["camera_id"], "cloud_clip": uri})
    return clips


def _publish(incident, store_id, event_type):
    clients.get("sns").publish(
        TopicArn=os.environ["ALERT_TOPIC_ARN"],
        Message=json.dumps(incident, default=str),
        MessageAttributes={"store_id": {"DataType": "String", "StringValue": store_id},
                           "event_type": {"DataType": "String", "StringValue": event_type}})


def handle_module_event(envelope):
    event = verify_module_event(envelope)
    if not first_time_seen(event["event_id"]):
        return {"status": "DUPLICATE", "event_id": event["event_id"]}
    loc = event["location_context"]
    start, end = footage_window(event["timestamp_epoch_ms"])
    cams = cameras_for_zone(loc["store_id"], loc["zone"])
    clips = _isolate_all(loc["store_id"], event["event_id"], cams, start, end)
    request = {
        "event_id": event["event_id"],
        "module_id": event["module_id"],
        "event_type": event["event_type"],
        "store_id": loc["store_id"],
        "zone": loc["zone"],
        "window": {"start_utc": start.isoformat(), "end_utc": end.isoformat()},
        "camera_sequence": [c["camera_id"] for c in cams],
        "cloud_clips": clips,
        "actions": ["EXTRACT_ARCHIVE", "STITCH", "PTZ_PRESET_TO_ZONE"],
        # Secondary geofence: legal hold, exterior cameras join the handoff (spec).
        "legal_hold": event["event_type"] == "GEOFENCE_EXIT_SECONDARY",
        "callback_url": os.environ["STITCH_CALLBACK_URL"]}
    ack = call_vms(vms_url(loc["store_id"], "footage-requests"), event["event_id"], request,
                   _secret("kinga/cloud-signing-key"),
                   _secret(f"kinga/vms-keys/{loc['store_id']}"), mtls_context())
    incident = {**request, "live_feed_url": live_feed_url(cams[0]["stream_name"]),
                "vms_ack": ack, "created_at_utc": datetime.now(timezone.utc).isoformat()}
    _publish(incident, loc["store_id"], event["event_type"])
    return {"status": "DISPATCHED", "event_id": event["event_id"], "clips": len(clips)}


def handle_review_request(detail):
    """Signal-loss: pull the recorded window for the cameras covering the last position."""
    store_id, incident_id = detail["storeId"], detail["incidentId"]
    cams = [{"camera_id": c["cameraId"], "stream_name": c["streamName"]} for c in detail["cameras"]]
    start = datetime.fromtimestamp(detail["window"]["startMs"] / 1000, tz=timezone.utc)
    end = datetime.fromtimestamp(detail["window"]["endMs"] / 1000, tz=timezone.utc)
    request_id = f"{incident_id}-review"
    clips = _isolate_all(store_id, request_id, cams, start, end)
    request = {
        "event_id": request_id,
        "incident_id": incident_id,
        "module_id": detail["moduleId"],
        "event_type": "SIGNAL_LOSS_" + detail.get("kind", "tag_shielded").upper(),
        "store_id": store_id,
        "zone": detail.get("zone"),
        "last_position": detail.get("position"),
        "window": {"start_utc": start.isoformat(), "end_utc": end.isoformat()},
        "camera_sequence": [c["camera_id"] for c in cams],
        "cloud_clips": clips,
        "actions": ["EXTRACT_ARCHIVE", "REVIEW_SIGNAL_LOSS"],
        # What the review may look for. Nothing here identifies a person.
        "review": {"person_present": True, "concealment": True, "signal_drop_moment": True,
                   "face_recognition": False, "watchlist": False, "scope": "this_incident_only"},
        "callback_url": os.environ["STITCH_CALLBACK_URL"]}
    ack = call_vms(vms_url(store_id, "footage-requests"), request_id, request,
                   _secret("kinga/cloud-signing-key"),
                   _secret(f"kinga/vms-keys/{store_id}"), mtls_context())
    return {"status": "REVIEW_REQUESTED", "incident_id": incident_id, "clips": len(clips), "vms_ack": ack["status"]}


def handle_vms_callback(envelope):
    """Signed VMS callback. Review findings become an EventBridge event for signal-loss-findings."""
    raw = envelope["body"].encode()
    headers = envelope.get("headers", {})
    payload = json.loads(raw)
    store_id = payload["store_id"]
    _verify_signed(headers, raw, lambda h: f"kinga/vms-keys/{store_id}")
    if payload.get("type") == "REVIEW_FINDINGS":
        f = payload["findings"]
        detail = {"incidentId": payload["incident_id"],
                  "findings": {"recordingAvailable": bool(f.get("recording_available", True)),
                               "personPresent": bool(f.get("person_present")),
                               "concealmentSeen": bool(f.get("concealment_seen"))},
                  "summary": str(payload.get("summary", ""))[:140] or None}
        clients.get("events").put_events(Entries=[{
            "Source": "kinga.video-review", "DetailType": FINDINGS_DETAIL_TYPE,
            "EventBusName": os.environ["EVENT_BUS_NAME"], "Detail": json.dumps(detail)}])
        return {"statusCode": 202, "body": json.dumps({"status": "ACCEPTED"})}
    if payload.get("type") == "STITCH_READY":
        _publish({"incident_event_id": payload["event_id"], "stitched_uri": payload["uri"]}, store_id, "STITCH_READY")
        return {"statusCode": 202, "body": json.dumps({"status": "ACCEPTED"})}
    return {"statusCode": 400, "body": json.dumps({"error": "unknown callback type"})}


def handler(envelope, context):
    if envelope.get("detail-type") == REVIEW_DETAIL_TYPE:
        return handle_review_request(envelope["detail"])
    if envelope.get("routeKey", "").endswith("/vms-callbacks") or envelope.get("rawPath", "").endswith("/vms-callbacks"):
        try:
            return handle_vms_callback(envelope)
        except PermissionError:
            return {"statusCode": 401, "body": json.dumps({"error": "bad signature"})}
    return handle_module_event(envelope)
