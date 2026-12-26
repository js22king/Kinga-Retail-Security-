import json
import os
import time

import numpy as np
import pytest

from kinga_edge.buffer import SegmentBuffer, recorder_command
from kinga_edge.config import ConfigError, parse_config
from kinga_edge.engine import MAX_BATCH, Engine
from kinga_edge.geometry import foot_point, homography, project
from kinga_edge.models import Box, ColorHistogramEmbedder, nms, parse_yolo, quality

T0 = 1_766_000_000_000  # ms


def cfg_raw(**over):
    raw = {
        "storeId": "s1", "edgeId": "edge-1",
        "iot": {"endpoint": "x-ats.iot.us-east-1.amazonaws.com", "thingName": "kinga-edge-s1-edge-1", "certFile": "c", "keyFile": "k", "caFile": "ca"},
        "cameras": [
            {"cameraId": "c-elec", "url": "rtsp://nvr/1", "calibration": [[0, 0, 28, 0], [640, 0, 40, 0], [640, 480, 40, 20], [0, 480, 28, 20]]},
            {"cameraId": "c-door", "url": "rtsp://nvr/2"},
        ],
    }
    raw.update(over)
    return raw


class FakeDetector:
    def __init__(self, boxes=None):
        self.boxes = boxes if boxes is not None else [Box("person", (300, 100, 340, 240), 0.9), Box("vehicle", (0, 0, 50, 50), 0.8), Box("person", (0, 0, 5, 5), 0.2)]

    def detect(self, frame):
        return list(self.boxes)


class FakeReader:
    """Every segment yields one frame per second of its length."""

    def __init__(self, seg_ms=10_000):
        self.seg_ms = seg_ms
        self.calls = []

    def frames(self, path, start_ms, fps):
        self.calls.append(path)
        for t in range(0, self.seg_ms, 1000):
            yield start_ms + t, np.full((480, 640, 3), 80, dtype=np.uint8)


def make_engine(tmp_path, now_ms=T0 + 120_000, **over):
    cfg = parse_config(cfg_raw(bufferDir=str(tmp_path), **over))
    sent = []
    clock = {"t": now_ms / 1000}
    buf = SegmentBuffer(tmp_path, 10)
    eng = Engine(cfg, FakeDetector(), ColorHistogramEmbedder(), lambda topic, p: sent.append((topic, p)), buf, FakeReader(), clock=lambda: clock["t"])
    return eng, sent, clock, buf


def write_segments(root, cam, start, count, seg_ms=10_000):
    d = root / cam
    d.mkdir(parents=True, exist_ok=True)
    for i in range(count):
        f = d / f"{start + i * seg_ms}.mp4"
        f.write_bytes(b"x" * 1000)
        old = (start + i * seg_ms) / 1000 - 3600
        os.utime(f, (old, old))


def test_config_validation():
    c = parse_config(cfg_raw())
    assert c.camera("c-elec").calibration[0] == (0.0, 0.0, 28.0, 0.0)
    with pytest.raises(ConfigError):
        parse_config(cfg_raw(cameras=[{"cameraId": "a", "url": "u"}, {"cameraId": "a", "url": "u"}]))
    with pytest.raises(ConfigError):
        parse_config(cfg_raw(bufferDays=90))
    with pytest.raises(ConfigError):
        parse_config(cfg_raw(cameras=[{"cameraId": "a", "url": "u", "calibration": [[0, 0, 0, 0]]}]))


def test_homography_maps_pixels_to_floor():
    h = homography([(0, 0, 28, 0), (640, 0, 40, 0), (640, 480, 40, 20), (0, 480, 28, 20)])
    assert project(h, 320, 240) == pytest.approx((34, 10), abs=1e-6)
    assert foot_point((300, 100, 340, 240)) == (320, 240)
    with pytest.raises(ValueError):
        homography([(0, 0, 0, 0)] * 4)


def test_nms_and_yolo_parsing():
    boxes = np.array([[0, 0, 10, 10], [1, 1, 10, 10], [50, 50, 60, 60]], dtype=float)
    assert nms(boxes, np.array([0.9, 0.8, 0.7])) == [0, 2]
    out = np.zeros((1, 84, 2), dtype=np.float32)
    out[0, :4, 0] = [100, 100, 20, 40]; out[0, 4 + 0, 0] = 0.9   # person
    out[0, :4, 1] = [300, 300, 50, 30]; out[0, 4 + 9, 1] = 0.9   # traffic light: ignored
    got = parse_yolo(out, 0.5, (0, 0), 0.4)
    assert len(got) == 1 and got[0].kind == "person"
    assert got[0].xyxy == pytest.approx((180, 160, 220, 240))


def test_embedding_is_unit_and_appearance_based():
    e = ColorHistogramEmbedder()
    red = np.zeros((100, 40, 3), np.uint8); red[..., 2] = 220
    blue = np.zeros((100, 40, 3), np.uint8); blue[..., 0] = 220
    a, b = e.embed(red), e.embed(blue)
    assert np.linalg.norm(a) == pytest.approx(1)
    assert float(a @ e.embed(red.copy())) == pytest.approx(1)
    assert float(a @ b) < 0.2
    assert 0 <= quality(red, 480) <= 1


def test_buffer_index_search_prune_and_health(tmp_path):
    buf = SegmentBuffer(tmp_path, 10)
    write_segments(tmp_path, "c-door", T0, 6)
    segs = buf.segments("c-door", now_ms=T0 + 10**7)
    assert [s.start_ms for s in segs] == [T0 + i * 10_000 for i in range(6)]
    hit = buf.between("c-door", T0 + 15_000, T0 + 35_000, now_ms=T0 + 10**7)
    assert [s.start_ms for s in hit] == [T0 + 30_000, T0 + 20_000, T0 + 10_000]
    # 8-day-old footage goes; the disk cap then removes the oldest of what is left.
    write_segments(tmp_path, "c-elec", T0 - 8 * 86_400_000, 2)
    removed = buf.prune(["c-door", "c-elec"], 7, max_bytes=4000, now_ms=T0 + 60_000)
    assert removed == 4
    assert [s.start_ms for s in buf.segments("c-door", now_ms=T0 + 10**7)] == [T0 + i * 10_000 for i in range(2, 6)]
    h = buf.health(["c-door"], now_ms=T0 + 60_000)
    assert h["cameras"]["c-door"]["bytes"] <= 4000
    with pytest.raises(ValueError):
        buf.camera_dir("../etc")
    cmd = recorder_command("rtsp://cam", tmp_path, 10)
    assert "-c" in cmd and cmd[cmd.index("-c") + 1] == "copy" and cmd[-1].endswith("%s000.mp4")


def test_commands_lock_on_watch_and_stop(tmp_path):
    eng, sent, clock, _ = make_engine(tmp_path)
    assert eng.handle_command(b"not json") == "bad_json"
    assert eng.handle_command({"type": "explode", "incidentId": "i1"}) == "bad_command"
    assert eng.handle_command({"type": "watch", "incidentId": "i1", "cameraIds": ["c-door"]}) == "unknown_incident"
    assert eng.handle_command({"type": "lock_on", "incidentId": "i1", "cameraIds": ["c-other-box"], "triggerAt": T0}) == "no_cameras_here"
    assert eng.handle_command(json.dumps({"type": "lock_on", "incidentId": "i1", "cameraIds": ["c-elec", "nope"], "triggerAt": T0, "lockWindowS": 20, "sentAt": T0 + 119_000})) == "locked"
    assert eng.active_cameras() == {"c-elec"}
    assert eng.handle_command({"type": "lock_on", "incidentId": "old", "cameraIds": ["c-elec"], "sentAt": T0 - 3_600_000}) == "stale"

    frame = np.full((480, 640, 3), 90, np.uint8)
    assert eng.on_frame("c-door", T0 + 1000, frame) == 0          # not watched
    n = eng.on_frame("c-elec", T0 + 121_000, frame)
    assert n == 1                                                  # low-confidence person and live vehicle dropped
    assert eng.on_frame("c-elec", T0 + 121_100, frame) == 0       # over the camera's detect fps
    clock["t"] += 2
    eng.tick()
    topic, msg = sent[-1]
    assert topic == "stores/s1/edge/edge-1/detections"
    d = msg["detections"][0]
    assert msg["phase"] == "live" and d["cameraId"] == "c-elec" and d["kind"] == "person"
    assert d["position"] == {"x": 34.0, "y": 10.0}
    assert len(d["embedding"]) == 128 and "face" not in json.dumps(d).replace("faceVisible", "")

    assert eng.handle_command({"type": "watch", "incidentId": "i1", "cameraIds": ["c-door"]}) == "watching"
    assert eng.active_cameras() == {"c-door"}
    assert eng.handle_command({"type": "stop", "incidentId": "i1"}) == "stopped"
    assert eng.active_cameras() == set() and eng.incidents == {}
    assert eng.run_jobs() == 0                                     # lead-in job dropped with the incident


def test_lead_in_and_backtrack_walk_the_buffer_newest_first(tmp_path):
    eng, sent, clock, _ = make_engine(tmp_path, now_ms=T0 + 10**7)
    write_segments(tmp_path, "c-door", T0, 30)  # 5 minutes of footage
    eng.handle_command({"type": "lock_on", "incidentId": "i1", "cameraIds": ["c-door"], "triggerAt": T0 + 200_000, "lockWindowS": 20})
    eng.incidents["i1"].jobs.clear()
    assert eng.handle_command({"type": "backtrack", "incidentId": "i1", "cameraIds": ["c-door"], "from": T0, "to": T0 + 180_000}) == "queued"
    assert eng.handle_command({"type": "backtrack", "incidentId": "i1", "cameraIds": ["c-door"], "from": 5, "to": 5}) == "nothing_to_search"
    assert eng.run_jobs() == 1
    batches = [p for _, p in sent if p["phase"] == "backtrack"]
    assert len(batches) == 3                                       # three one-minute slices
    firsts = [min(d["at"] for d in b["detections"]) for b in batches]
    assert firsts == sorted(firsts, reverse=True)                  # newest slice first
    assert batches[-1].get("done") is True and not batches[0].get("done")
    kinds = {d["kind"] for b in batches for d in b["detections"]}
    assert kinds == {"person", "vehicle"}                          # vehicles help find the arrival
    assert all("plate" not in d for b in batches for d in b["detections"])  # plate reads off
    assert all(len(b["detections"]) <= MAX_BATCH for b in batches)


def test_stop_mid_backtrack_drops_everything(tmp_path):
    eng, sent, clock, _ = make_engine(tmp_path, now_ms=T0 + 10**7)
    write_segments(tmp_path, "c-door", T0, 30)
    eng.handle_command({"type": "lock_on", "incidentId": "i1", "cameraIds": ["c-door"], "triggerAt": T0 + 300_000})
    eng.incidents["i1"].jobs.clear()
    eng.handle_command({"type": "backtrack", "incidentId": "i1", "cameraIds": ["c-door"], "from": T0, "to": T0 + 300_000})
    calls = {"n": 0}
    orig = eng.reader.frames

    def frames(path, start, fps):
        calls["n"] += 1
        if calls["n"] == 3:
            eng.handle_command({"type": "stop", "incidentId": "i1"})
        yield from orig(path, start, fps)

    eng.reader.frames = frames
    eng.run_jobs()
    assert not [p for _, p in sent if p["phase"] == "backtrack"]
    assert eng.incidents == {}
