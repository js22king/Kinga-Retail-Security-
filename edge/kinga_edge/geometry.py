"""Pixel to floor-plan projection. Each camera is calibrated once with four or more floor points
(tape marks, shelf corners) whose positions are known on the camera map."""
from __future__ import annotations

import numpy as np


def homography(points: list[tuple[float, float, float, float]]) -> np.ndarray:
    """Direct linear transform from (u, v, x, y) pairs. Raises if the points are degenerate."""
    if len(points) < 4:
        raise ValueError("need at least 4 calibration points")
    rows = []
    for u, v, x, y in points:
        rows.append([-u, -v, -1, 0, 0, 0, u * x, v * x, x])
        rows.append([0, 0, 0, -u, -v, -1, u * y, v * y, y])
    a = np.asarray(rows, dtype=np.float64)
    _, s, vt = np.linalg.svd(a)
    if s[-2] < 1e-9:
        raise ValueError("calibration points are collinear or repeated")
    h = vt[-1].reshape(3, 3)
    return h / h[2, 2]


def project(h: np.ndarray, u: float, v: float) -> tuple[float, float] | None:
    p = h @ np.array([u, v, 1.0])
    if abs(p[2]) < 1e-12:
        return None
    return float(p[0] / p[2]), float(p[1] / p[2])


def foot_point(box: tuple[float, float, float, float]) -> tuple[float, float]:
    """Bottom centre of a person box (x1, y1, x2, y2): where they touch the floor."""
    x1, _, x2, y2 = box
    return (x1 + x2) / 2.0, y2
