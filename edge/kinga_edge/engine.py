"""The box's alarm logic. Idle, it only records. On a cloud command it runs detection on the
named cameras:

  lock_on    the alarm cameras: scan the buffer from just before the alarm, then go live
  watch      the cameras to follow now (the cloud picks them from the camera map as the subject moves)
  backtrack  walk the buffer backward in time slices, so the cloud can trace the path to the entrance,
             the lot and the vehicle
  stop       the incident ended: stop, and drop every vector and pending batch held for it

The cloud makes every identity decision (lock-on, handoff, backtracking); the box sends candidates:
detections with an appearance vector and, where the camera is calibrated, a floor position."""
from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable, Iterator, Protocol

import numpy as np

from .buffer import SegmentBuffer
from .config import EdgeConfig
from .geometry import foot_point, homography, project
from .models import Detector, Embedder, PlateReader, crop, quality

COMMAND_TYPES = {"lock_on", "watch", "backtrack", "stop"}
MAX_BATCH = 200          # the cloud accepts 500; stay well under
LIVE_FLUSH_MS = 1000     # live batches go out at least once a second
SLICE_MS = 60_000        # backtrack walks the buffer one minute at a time, newest first
STALE_COMMAND_MS = 15 * 60_000


class FrameReader(Protocol):
    def frames(self, path: str, start_ms: int, fps: float) -> Iterator[tuple[int, np.ndarray]]: ...


@dataclass
class Job:
    camera_ids: list[str]
    from_ms: int
    to_ms: int
    phase: str  # 'live' for the lead-in before lock-on, 'backtrack' for the path back


@dataclass
class IncidentState:
    incident_id: str
    watch: set[str]
    trigger_at: int
    lock_window_s: int
    jobs: list[Job] = field(default_factory=list)
    pending: list[dict] = field(default_factory=list)
    last_flush: int = 0
    sent: int = 0
    stopped: bool = False


def topic_detections(cfg: EdgeConfig) -> str:
    return f"stores/{cfg.store_id}/edge/{cfg.edge_id}/detections"


def topic_commands(cfg: EdgeConfig) -> str:
    return f"stores/{cfg.store_id}/edge/+/command"


class Engine:
    def __init__(self, cfg: EdgeConfig, detector: Detector | None, embedder: Embedder, publish: Callable[[str, dict], None],
                 buffer: SegmentBuffer, reader: FrameReader, plate_reader: PlateReader | None = None, clock: Callable[[], float] = time.time):
        self.cfg, self.detector, self.embedder, self.publish = cfg, detector, embedder, publish
        self.buffer, self.reader, self.plate_reader, self.clock = buffer, reader, plate_reader, clock
        self.incidents: dict[str, IncidentState] = {}
        self.lock = threading.RLock()
        self.last_live: dict[str, int] = {}
        self.h = {}
        for c in cfg.cameras:
            if c.calibration:
                self.h[c.camera_id] = homography(c.calibration)

    def now_ms(self) -> int:
        return int(self.clock() * 1000)

    # ---------- commands ----------
    def handle_command(self, payload: bytes | str | dict) -> str:
        try:
            msg = payload if isinstance(payload, dict) else json.loads(payload)
        except (ValueError, TypeError):
            return "bad_json"
        t, inc = msg.get("type"), msg.get("incidentId")
        if t not in COMMAND_TYPES or not isinstance(inc, str) or not inc:
            return "bad_command"
        known = {c.camera_id for c in self.cfg.cameras}
        cams = [c for c in msg.get("cameraIds", []) if c in known]
        with self.lock:
            if t == "stop":
                st = self.incidents.pop(inc, None)
                if st:
                    st.stopped = True
                    st.pending.clear()
                    st.jobs.clear()
                return "stopped"
            if t == "lock_on":
                sent_at = msg.get("sentAt")
                if isinstance(sent_at, (int, float)) and self.now_ms() - sent_at > STALE_COMMAND_MS:
                    return "stale"
                trigger = int(msg.get("triggerAt") or self.now_ms())
                window = int(msg.get("lockWindowS") or 20)
                st = self.incidents.get(inc) or IncidentState(inc, set(), trigger, window, last_flush=self.now_ms())
                st.watch |= set(cams)
                # Lead-in: the seconds before the alarm are already in the buffer; scan them as live so the cloud can lock on.
                if cams:
                    st.jobs.append(Job(cams, trigger - window * 1000, self.now_ms(), "live"))
                self.incidents[inc] = st
                return "locked" if cams else "no_cameras_here"
            st = self.incidents.get(inc)
            if not st:
                return "unknown_incident"
            if t == "watch":
                st.watch = set(cams)
                return "watching"
            # backtrack
            frm, to = int(msg.get("from", 0)), int(msg.get("to", 0))
            if not cams or frm >= to:
                return "nothing_to_search"
            st.jobs.append(Job(cams, frm, to, "backtrack"))
            return "queued"

    def active_cameras(self) -> set[str]:
        with self.lock:
            return set().union(*(s.watch for s in self.incidents.values())) if self.incidents else set()

    # ---------- detection ----------
    def detect(self, camera_id: str, at: int, frame: np.ndarray, phase: str) -> list[dict]:
        if not self.detector:
            return []
        out = []
        for i, b in enumerate(self.detector.detect(frame)):
            if b.confidence < self.cfg.models.min_confidence:
                continue
            if b.kind == "vehicle" and phase == "live" and not self.plate_reader:
                continue  # vehicles matter for the arrival trace; skip them live unless plates are read
            c = crop(frame, b.xyxy)
            d = {
                "detectionId": f"{self.cfg.edge_id}-{camera_id}-{at}-{i}",
                "cameraId": camera_id, "at": at, "kind": b.kind,
                "embedding": [round(float(v), 5) for v in self.embedder.embed(c)],
                "confidence": round(b.confidence, 3),
                "quality": quality(c, frame.shape[0]),
            }
            h = self.h.get(camera_id)
            if h is not None:
                p = project(h, *foot_point(b.xyxy))
                if p:
                    d["position"] = {"x": round(p[0], 2), "y": round(p[1], 2)}
            if b.kind == "vehicle" and self.cfg.plate_reads and self.plate_reader:
                plate = self.plate_reader.read(c)
                if plate:
                    d["plate"] = plate
            out.append(d)
        return out

    def on_frame(self, camera_id: str, at: int, frame: np.ndarray) -> int:
        """Live path: called by each camera's reader loop. Returns detections queued."""
        targets = [s for s in list(self.incidents.values()) if camera_id in s.watch and not s.stopped]
        if not targets:
            return 0
        cam = self.cfg.camera(camera_id)
        gap = 1000 / (cam.detect_fps if cam else 2.0)
        if at - self.last_live.get(camera_id, -10**12) < gap:
            return 0
        self.last_live[camera_id] = at
        dets = self.detect(camera_id, at, frame, "live")
        with self.lock:
            for st in targets:
                if st.stopped:
                    continue
                st.pending.extend(dets)
                if len(st.pending) >= MAX_BATCH or self.now_ms() - st.last_flush >= LIVE_FLUSH_MS:
                    self._flush(st, "live")
        return len(dets)

    def tick(self):
        """Flushes live batches that have waited long enough (call about once a second)."""
        with self.lock:
            for st in self.incidents.values():
                if st.pending and self.now_ms() - st.last_flush >= LIVE_FLUSH_MS:
                    self._flush(st, "live")

    def _flush(self, st: IncidentState, phase: str, done: bool = False):
        while st.pending or done:
            batch, st.pending = st.pending[:MAX_BATCH], st.pending[MAX_BATCH:]
            msg = {"incidentId": st.incident_id, "phase": phase, "detections": batch}
            if done and not st.pending:
                msg["done"] = True
            self.publish(topic_detections(self.cfg), msg)
            st.sent += len(batch)
            if not st.pending:
                break
        st.last_flush = self.now_ms()

    # ---------- buffer search ----------
    def run_jobs(self) -> int:
        """Runs queued buffer scans (lead-in and backtrack). Call from a worker thread. Returns jobs run."""
        ran = 0
        while True:
            with self.lock:
                pick = next(((st, st.jobs.pop(0)) for st in self.incidents.values() if st.jobs and not st.stopped), None)
            if not pick:
                return ran
            self._scan(*pick)
            ran += 1

    def _scan(self, st: IncidentState, job: Job):
        now = self.now_ms()
        slice_end = job.to_ms
        while slice_end > job.from_ms and not st.stopped:
            slice_start = max(job.from_ms, slice_end - SLICE_MS)
            batch: list[dict] = []
            for cid in job.camera_ids:
                cam = self.cfg.camera(cid)
                for seg in self.buffer.between(cid, slice_start, slice_end, now):
                    for at, frame in self.reader.frames(str(seg.path), seg.start_ms, cam.detect_fps if cam else 2.0):
                        if st.stopped:
                            return
                        if slice_start <= at < slice_end:
                            batch.extend(self.detect(cid, at, frame, job.phase))
            with self.lock:
                if st.stopped:
                    return
                st.pending.extend(batch)
                last = slice_start <= job.from_ms
                if st.pending or (last and job.phase == "backtrack"):
                    self._flush(st, job.phase, done=last and job.phase == "backtrack")
            slice_end = slice_start


def iter_live(engine: Engine, camera_id: str, frames: Iterable[tuple[int, np.ndarray]]):
    """Feeds a camera's live frames to the engine, decoding only matters while it is watched."""
    for at, frame in frames:
        engine.on_frame(camera_id, at, frame)
