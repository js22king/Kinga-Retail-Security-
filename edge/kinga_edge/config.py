"""Box configuration (JSON). One file per box, written by scripts/provision-edge.ts plus the installer."""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path


class ConfigError(ValueError):
    pass


@dataclass
class CameraConfig:
    camera_id: str
    url: str
    """RTSP/RTSPS URL of the existing CCTV camera or NVR channel (credentials stay on the box)."""
    calibration: list[tuple[float, float, float, float]] = field(default_factory=list)
    """At least 4 (u, v, x, y) pairs: pixel (u, v) in the camera image is floor point (x, y) in metres."""
    detect_fps: float = 2.0


@dataclass
class IotConfig:
    endpoint: str
    thing_name: str
    cert_file: str
    key_file: str
    ca_file: str
    port: int = 8883


@dataclass
class ModelConfig:
    detector: str | None = None
    """ONNX person/vehicle detector (YOLO-style output). None runs without detection (recording only)."""
    reid: str | None = None
    """ONNX appearance re-ID model (OSNet-style, 256x128 input)."""
    plate: str | None = None
    """Optional ALPR model; plates are only sent when the store turned plate reads on."""
    min_confidence: float = 0.45


@dataclass
class EdgeConfig:
    store_id: str
    edge_id: str
    iot: IotConfig
    cameras: list[CameraConfig]
    buffer_dir: str = "/var/lib/kinga/buffer"
    buffer_days: int = 7
    buffer_max_gb: float = 500.0
    segment_seconds: int = 10
    models: ModelConfig = field(default_factory=ModelConfig)
    plate_reads: bool = False

    def camera(self, camera_id: str) -> CameraConfig | None:
        return next((c for c in self.cameras if c.camera_id == camera_id), None)


def _req(d: dict, key: str, where: str):
    if key not in d or d[key] in (None, ""):
        raise ConfigError(f"{where}: missing {key}")
    return d[key]


def parse_config(raw: dict) -> EdgeConfig:
    iot = _req(raw, "iot", "config")
    cams = _req(raw, "cameras", "config")
    if not isinstance(cams, list) or not cams:
        raise ConfigError("config: cameras must be a non-empty list")
    cameras: list[CameraConfig] = []
    seen: set[str] = set()
    for i, c in enumerate(cams):
        cid = _req(c, "cameraId", f"cameras[{i}]")
        if cid in seen:
            raise ConfigError(f"cameras[{i}]: duplicate cameraId {cid}")
        seen.add(cid)
        cal = [tuple(float(v) for v in p) for p in c.get("calibration", [])]
        if cal and (len(cal) < 4 or any(len(p) != 4 for p in cal)):
            raise ConfigError(f"cameras[{i}]: calibration needs at least 4 [u, v, x, y] points")
        cameras.append(CameraConfig(camera_id=cid, url=_req(c, "url", f"cameras[{i}]"), calibration=cal, detect_fps=float(c.get("detectFps", 2.0))))
    days = int(raw.get("bufferDays", 7))
    if not 1 <= days <= 30:
        raise ConfigError("config: bufferDays must be 1 to 30")
    m = raw.get("models", {}) or {}
    return EdgeConfig(
        store_id=_req(raw, "storeId", "config"),
        edge_id=_req(raw, "edgeId", "config"),
        iot=IotConfig(endpoint=_req(iot, "endpoint", "iot"), thing_name=_req(iot, "thingName", "iot"), cert_file=_req(iot, "certFile", "iot"),
                      key_file=_req(iot, "keyFile", "iot"), ca_file=_req(iot, "caFile", "iot"), port=int(iot.get("port", 8883))),
        cameras=cameras,
        buffer_dir=raw.get("bufferDir", "/var/lib/kinga/buffer"),
        buffer_days=days,
        buffer_max_gb=float(raw.get("bufferMaxGb", 500)),
        segment_seconds=int(raw.get("segmentSeconds", 10)),
        models=ModelConfig(detector=m.get("detector"), reid=m.get("reid"), plate=m.get("plate"), min_confidence=float(m.get("minConfidence", 0.45))),
        plate_reads=bool(raw.get("plateReads", False)),
    )


def load_config(path: str | Path) -> EdgeConfig:
    return parse_config(json.loads(Path(path).read_text()))
