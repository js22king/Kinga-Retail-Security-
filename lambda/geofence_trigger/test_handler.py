# PATENT PENDING. Kinga Retail Security. Confidential.
# Run: cd lambda/geofence_trigger && python -m pytest -q
import hashlib
import io
import json
import os
import time
import urllib.error

import pytest
from botocore.exceptions import ClientError

os.environ.setdefault("INCIDENT_BUCKET", "incidents")
os.environ.setdefault("STITCH_CALLBACK_URL", "https://api.example/vms-callbacks")
os.environ.setdefault("ALERT_TOPIC_ARN", "arn:aws:sns:us-east-1:1:alerts")
os.environ.setdefault("VMS_HOST_TEMPLATE", "vms.{store}.internal")
os.environ.setdefault("EVENT_BUS_NAME", "kinga-test")

import handler as h  # noqa: E402

MODULE_KEY = b"m" * 32
CLOUD_KEY = b"c" * 32
VMS_KEY = b"v" * 32


class FakeSecrets:
    def get_secret_value(self, SecretId):
        key = {"kinga/module-keys/k1": MODULE_KEY, "kinga/cloud-signing-key": CLOUD_KEY}.get(SecretId)
        if key is None and SecretId.startswith("kinga/vms-keys/"):
            key = VMS_KEY
        return {"SecretString": key.decode()}


class FakeTable:
    def __init__(self, items=None):
        self.items = items or {}

    def put_item(self, Item, ConditionExpression=None):
        if Item["event_id"] in self.items:
            raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem")
        self.items[Item["event_id"]] = Item

    def get_item(self, Key):
        return {"Item": self.items.get(Key["store_zone"])} if Key["store_zone"] in self.items else {}


class Recorder:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def f(**kw):
            self.calls.append((name, kw))
            return {}
        return f


@pytest.fixture(autouse=True)
def fakes(monkeypatch):
    h._key_cache.clear()
    h.clients.set("secretsmanager", FakeSecrets())
    h.clients.set("seen_events", FakeTable())
    h.clients.set("camera_map", FakeTable({"STORE-552#AISLE-04_ENTRY": {"cameras": [
        {"camera_id": "far", "stream_name": "kinga-far", "distance_m": "12.5"},
        {"camera_id": "near", "stream_name": "kinga-near", "distance_m": "3"}]}}))
    h.clients.set("s3", Recorder())
    h.clients.set("sns", Recorder())
    h.clients.set("events", Recorder())
    yield


def module_envelope(event, ts=None, key=MODULE_KEY):
    raw = json.dumps(event).encode()
    ts = ts or int(time.time())
    return {"headers": {"x-kinga-timestamp": str(ts), "x-kinga-key-id": "k1",
                        "x-kinga-signature": h.sign(key, ts, raw)}, "body": raw.decode()}


EVENT = {"schema_version": "1.0", "event_id": "0f8c2a7e-3b1d-4c55-9a7e-2d1f6b9c4e10",
         "module_id": "DEV-MOD-9908", "event_type": "BREACH_DETECTED",
         "timestamp_utc": "2026-12-11T19:52:00Z", "timestamp_epoch_ms": 1797018720000,
         "location_context": {"store_id": "STORE-552", "zone": "AISLE-04_ENTRY"}, "battery_pct": 87}


def test_signature_accept_and_reject():
    assert h.verify_module_event(module_envelope(EVENT))["module_id"] == "DEV-MOD-9908"
    with pytest.raises(PermissionError, match="bad signature"):
        h.verify_module_event(module_envelope(EVENT, key=b"x" * 32))


def test_stale_timestamp_rejected():
    with pytest.raises(PermissionError, match="stale"):
        h.verify_module_event(module_envelope(EVENT, ts=int(time.time()) - 301))


def test_unsupported_event_type():
    with pytest.raises(ValueError):
        h.verify_module_event(module_envelope({**EVENT, "event_type": "HEARTBEAT"}))


def test_duplicate_event_id():
    assert h.first_time_seen("e1") is True
    assert h.first_time_seen("e1") is False


def test_cameras_nearest_first():
    assert [c["camera_id"] for c in h.cameras_for_zone("STORE-552", "AISLE-04_ENTRY")] == ["near", "far"]
    with pytest.raises(LookupError):
        h.cameras_for_zone("STORE-552", "NOWHERE")


def test_clip_window_math():
    start, end = h.footage_window(1797018720000)
    assert (end - start).total_seconds() == 150
    assert start.isoformat() == "2026-12-11T19:51:30+00:00"


def _ack(event_id, body, key=VMS_KEY, **over):
    fields = {"ack_for_event_id": event_id, "status": "ACCEPTED", "received_at_utc": "2026-12-11T19:52:00.412Z",
              "payload_sha256": hashlib.sha256(body).hexdigest(), "vms_id": "VMS-STORE-552-01"}
    fields.update(over)
    return {**fields, "signature": h.sign_ack(fields, key)}


def test_ack_verification():
    body = b'{"a":1}'
    assert h.verify_ack(_ack("e1", body), "e1", body, VMS_KEY)
    assert not h.verify_ack(_ack("e1", b"other"), "e1", body, VMS_KEY)  # wrong hash
    assert not h.verify_ack(_ack("e1", body, key=b"z" * 32), "e1", body, VMS_KEY)  # wrong signature
    assert not h.verify_ack(_ack("e2", body), "e1", body, VMS_KEY)  # wrong event


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def make_opener(script):
    """script: list of 'ok' | 'timeout' | 500 | 400 | 'badack'."""
    calls = []

    def opener(req, timeout, context):
        step = script[min(len(calls), len(script) - 1)]
        calls.append(req)
        if step == "timeout":
            raise urllib.error.URLError("timed out")
        if isinstance(step, int):
            raise urllib.error.HTTPError(req.full_url, step, "err", {}, None)
        ack = _ack("e1", req.data) if step == "ok" else _ack("e1", req.data, key=b"z" * 32)
        return Resp(json.dumps(ack).encode())
    return opener, calls


def test_retry_on_5xx_and_timeout_then_success():
    opener, calls = make_opener([500, "timeout", "badack", "ok"])
    sleeps = []
    ack = h.call_vms("https://vms/x", "e1", {"a": 1}, CLOUD_KEY, VMS_KEY, sleep=sleeps.append, opener=opener)
    assert ack["status"] == "ACCEPTED" and len(calls) == 4 and len(sleeps) == 3
    assert all(0 <= s <= 60 for s in sleeps)


def test_no_retry_on_400():
    opener, calls = make_opener([400])
    with pytest.raises(h.DeliveryError, match="HTTP 400"):
        h.call_vms("https://vms/x", "e1", {"a": 1}, CLOUD_KEY, VMS_KEY, sleep=lambda s: None, opener=opener)
    assert len(calls) == 1


def test_dead_letter_after_8_attempts():
    opener, calls = make_opener([503])
    with pytest.raises(h.DeliveryError, match="8 attempts"):
        h.call_vms("https://vms/x", "e1", {"a": 1}, CLOUD_KEY, VMS_KEY, sleep=lambda s: None, opener=opener)
    assert len(calls) == 8


def test_request_is_signed():
    opener, calls = make_opener(["ok"])
    h.call_vms("https://vms/x", "e1", {"a": 1}, CLOUD_KEY, VMS_KEY, sleep=lambda s: None, opener=opener)
    req = calls[0]
    ts = req.get_header("X-kinga-timestamp")
    assert req.get_header("X-kinga-signature") == h.sign(CLOUD_KEY, int(ts), req.data)


def test_review_request_never_asks_for_faces(monkeypatch):
    sent = {}
    monkeypatch.setattr(h, "isolate_clip", lambda *a, **k: "s3://incidents/x.mp4")
    monkeypatch.setattr(h, "mtls_context", lambda: None)

    def fake_call(url, event_id, payload, *a, **k):
        sent.update(payload)
        return {"status": "ACCEPTED"}
    monkeypatch.setattr(h, "call_vms", fake_call)
    out = h.handler({"detail-type": h.REVIEW_DETAIL_TYPE, "detail": {
        "incidentId": "inc-1", "storeId": "STORE-552", "moduleId": "m1", "kind": "tag_shielded", "zone": "Aisle 14",
        "window": {"startMs": 1797018600000, "endMs": 1797018720000},
        "cameras": [{"cameraId": "c7", "streamName": "kinga-c7"}]}}, None)
    assert out["status"] == "REVIEW_REQUESTED"
    assert sent["review"]["face_recognition"] is False and sent["review"]["watchlist"] is False
    assert sent["actions"] == ["EXTRACT_ARCHIVE", "REVIEW_SIGNAL_LOSS"]


def test_vms_findings_callback_becomes_event():
    payload = {"type": "REVIEW_FINDINGS", "store_id": "STORE-552", "incident_id": "inc-1",
               "findings": {"person_present": True, "concealment_seen": True}, "summary": "Person with grey backpack at shelf 14-B"}
    raw = json.dumps(payload).encode()
    ts = int(time.time())
    env = {"rawPath": "/vms-callbacks", "headers": {"X-Kinga-Timestamp": str(ts), "X-Kinga-Signature": h.sign(VMS_KEY, ts, raw)}, "body": raw.decode()}
    assert h.handler(env, None)["statusCode"] == 202
    name, kw = h.clients.get("events").calls[0]
    detail = json.loads(kw["Entries"][0]["Detail"])
    assert detail["findings"] == {"recordingAvailable": True, "personPresent": True, "concealmentSeen": True}
    bad = {**env, "headers": {**env["headers"], "X-Kinga-Signature": "v1=00"}}
    assert h.handler(bad, None)["statusCode"] == 401
