"""Detector, appearance re-ID and plate reader. ONNX Runtime backends for the box; tests use
fakes with the same interface. The re-ID vector describes clothing and build (colours, shape),
not a face: it cannot be matched against photo databases and is dropped when the incident ends."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import numpy as np


@dataclass
class Box:
    kind: str  # 'person' | 'vehicle'
    xyxy: tuple[float, float, float, float]
    confidence: float


class Detector(Protocol):
    def detect(self, frame: np.ndarray) -> list[Box]: ...


class Embedder(Protocol):
    def embed(self, crop: np.ndarray) -> np.ndarray: ...


class PlateReader(Protocol):
    def read(self, crop: np.ndarray) -> str | None: ...


# COCO ids used by stock YOLO exports: 0 person; 2 car, 3 motorcycle, 5 bus, 7 truck.
COCO_KIND = {0: "person", 2: "vehicle", 3: "vehicle", 5: "vehicle", 7: "vehicle"}


def iou(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    x1 = np.maximum(a[0], b[:, 0]); y1 = np.maximum(a[1], b[:, 1])
    x2 = np.minimum(a[2], b[:, 2]); y2 = np.minimum(a[3], b[:, 3])
    inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
    area = lambda r: (r[..., 2] - r[..., 0]) * (r[..., 3] - r[..., 1])  # noqa: E731
    return inter / np.maximum(area(a) + area(b) - inter, 1e-9)


def nms(boxes: np.ndarray, scores: np.ndarray, threshold: float = 0.5) -> list[int]:
    order = list(np.argsort(-scores))
    keep: list[int] = []
    while order:
        i = order.pop(0)
        keep.append(int(i))
        if not order:
            break
        rest = np.asarray(order)
        order = [int(j) for j, o in zip(rest, iou(boxes[i], boxes[rest])) if o < threshold]
    return keep


def letterbox(frame: np.ndarray, size: int) -> tuple[np.ndarray, float, tuple[int, int]]:
    """Resize keeping aspect (nearest neighbour, numpy only) and pad to size x size."""
    h, w = frame.shape[:2]
    scale = size / max(h, w)
    nh, nw = max(1, int(round(h * scale))), max(1, int(round(w * scale)))
    ys = (np.arange(nh) / scale).astype(int).clip(0, h - 1)
    xs = (np.arange(nw) / scale).astype(int).clip(0, w - 1)
    resized = frame[ys][:, xs]
    out = np.full((size, size, 3), 114, dtype=np.uint8)
    top, left = (size - nh) // 2, (size - nw) // 2
    out[top:top + nh, left:left + nw] = resized
    return out, scale, (left, top)


def parse_yolo(output: np.ndarray, scale: float, pad: tuple[int, int], min_conf: float) -> list[Box]:
    """YOLOv8-style output (1, 4 + classes, N): cx, cy, w, h, then class scores."""
    pred = output[0].T  # (N, 4 + classes)
    cls_scores = pred[:, 4:]
    cls = cls_scores.argmax(1)
    conf = cls_scores.max(1)
    mask = (conf >= min_conf) & np.isin(cls, list(COCO_KIND))
    if not mask.any():
        return []
    p, c, k = pred[mask], conf[mask], cls[mask]
    xyxy = np.stack([p[:, 0] - p[:, 2] / 2, p[:, 1] - p[:, 3] / 2, p[:, 0] + p[:, 2] / 2, p[:, 1] + p[:, 3] / 2], 1)
    xyxy[:, [0, 2]] = (xyxy[:, [0, 2]] - pad[0]) / scale
    xyxy[:, [1, 3]] = (xyxy[:, [1, 3]] - pad[1]) / scale
    out = []
    for i in nms(xyxy, c):
        out.append(Box(COCO_KIND[int(k[i])], tuple(float(v) for v in xyxy[i]), float(c[i])))
    return out


class OnnxDetector:
    def __init__(self, path: str, min_confidence: float = 0.45, size: int = 640):
        import onnxruntime as ort  # heavy import only on the box
        self.session = ort.InferenceSession(path, providers=ort.get_available_providers())
        self.input = self.session.get_inputs()[0].name
        self.size, self.min_conf = size, min_confidence

    def detect(self, frame: np.ndarray) -> list[Box]:
        img, scale, pad = letterbox(frame, self.size)
        x = (img[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32)) / 255.0  # BGR to RGB, NCHW
        return parse_yolo(self.session.run(None, {self.input: x})[0], scale, pad, self.min_conf)


class OnnxEmbedder:
    MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

    def __init__(self, path: str):
        import onnxruntime as ort
        self.session = ort.InferenceSession(path, providers=ort.get_available_providers())
        self.input = self.session.get_inputs()[0].name

    def embed(self, crop: np.ndarray) -> np.ndarray:
        h, w = crop.shape[:2]
        ys = (np.arange(256) * h / 256).astype(int).clip(0, h - 1)
        xs = (np.arange(128) * w / 128).astype(int).clip(0, w - 1)
        img = crop[ys][:, xs][:, :, ::-1].astype(np.float32) / 255.0
        x = ((img - self.MEAN) / self.STD).transpose(2, 0, 1)[None].astype(np.float32)
        v = self.session.run(None, {self.input: x})[0][0]
        return v / max(float(np.linalg.norm(v)), 1e-9)


class ColorHistogramEmbedder:
    """Fallback when no re-ID model is installed: a coarse clothing-colour histogram of the upper
    and lower body. Much weaker than a trained model, but it keeps tracking usable on day one."""

    def embed(self, crop: np.ndarray) -> np.ndarray:
        h = crop.shape[0]
        parts = [crop[: h // 2], crop[h // 2:]]
        feats = []
        for p in parts:
            q = (p.reshape(-1, 3) // 64).astype(int)
            idx = q[:, 0] * 16 + q[:, 1] * 4 + q[:, 2]
            hist = np.bincount(idx, minlength=64).astype(np.float32)
            feats.append(hist / max(hist.sum(), 1))
        v = np.concatenate(feats)
        return v / max(float(np.linalg.norm(v)), 1e-9)


def crop(frame: np.ndarray, xyxy: tuple[float, float, float, float]) -> np.ndarray:
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = (int(round(v)) for v in xyxy)
    x1, x2 = max(0, min(x1, w - 1)), max(1, min(x2, w))
    y1, y2 = max(0, min(y1, h - 1)), max(1, min(y2, h))
    return frame[y1:max(y2, y1 + 1), x1:max(x2, x1 + 1)]


def quality(c: np.ndarray, frame_h: int) -> float:
    """0..1 from sharpness (Laplacian variance) and size, for picking evidence keyframes."""
    if c.size == 0:
        return 0.0
    g = c.mean(axis=2) if c.ndim == 3 else c.astype(np.float32)
    if g.shape[0] < 3 or g.shape[1] < 3:
        return 0.0
    lap = g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:] - 4 * g[1:-1, 1:-1]
    sharp = min(float(lap.var()) / 500.0, 1.0)
    size = min(c.shape[0] / max(frame_h * 0.5, 1), 1.0)
    return round(0.6 * sharp + 0.4 * size, 3)
