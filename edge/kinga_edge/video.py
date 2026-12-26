"""Frame decoding with OpenCV (opencv-python-headless on the box). Imported lazily so the rest of
the package, and its tests, run without it."""
from __future__ import annotations

import time
from typing import Iterator

import numpy as np


class OpenCvReader:
    def frames(self, path: str, start_ms: int, fps: float) -> Iterator[tuple[int, np.ndarray]]:
        """Frames from a buffered segment, sampled at fps, stamped with wall-clock ms."""
        import cv2
        cap = cv2.VideoCapture(path)
        try:
            step = 1000.0 / max(fps, 0.1)
            next_t = 0.0
            while True:
                ok = cap.grab()
                if not ok:
                    return
                t = cap.get(cv2.CAP_PROP_POS_MSEC)
                if t + 1e-6 < next_t:
                    continue
                ok, frame = cap.retrieve()
                if not ok:
                    return
                next_t = t + step
                yield start_ms + int(t), frame
        finally:
            cap.release()


def live_frames(url: str, fps: float, should_decode=lambda: True) -> Iterator[tuple[int, np.ndarray]]:
    """Live frames from the camera. Frames are grabbed continuously (so the stream does not lag)
    but only decoded at fps while should_decode() is true, so an idle box spends almost no CPU."""
    import cv2
    while True:
        cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
        last = 0.0
        try:
            while cap.isOpened():
                if not cap.grab():
                    break
                now = time.time()
                if not should_decode() or (now - last) < 1.0 / max(fps, 0.1):
                    continue
                ok, frame = cap.retrieve()
                if ok:
                    last = now
                    yield int(now * 1000), frame
        finally:
            cap.release()
        time.sleep(2)  # camera dropped: retry
