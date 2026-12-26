"""Rolling video buffer. ffmpeg copies each camera's stream (no re-encode) into short segments
named by their start time; this module indexes, searches and prunes them. Footage older than
the store's buffer setting (default 7 days) is deleted, and the oldest goes first when the disk
cap is reached. Segments for an incident marked Stolen are exported to the cloud evidence vault
by the cloud workflow, not kept here."""
from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass
from pathlib import Path

SEGMENT_RE = re.compile(r"^(\d{13})\.(mp4|mkv|ts)$")


@dataclass(frozen=True)
class Segment:
    camera_id: str
    path: Path
    start_ms: int
    end_ms: int
    size: int


def safe_id(camera_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", camera_id):
        raise ValueError(f"camera id not usable as a folder name: {camera_id!r}")
    return camera_id


class SegmentBuffer:
    def __init__(self, root: str | Path, segment_seconds: int = 10):
        self.root = Path(root)
        self.segment_ms = segment_seconds * 1000

    def camera_dir(self, camera_id: str) -> Path:
        d = self.root / safe_id(camera_id)
        d.mkdir(parents=True, exist_ok=True)
        return d

    def segments(self, camera_id: str, now_ms: int | None = None) -> list[Segment]:
        """Finished segments, oldest first. The newest file is still being written, so it is left out."""
        d = self.root / safe_id(camera_id)
        if not d.exists():
            return []
        items = []
        for f in d.iterdir():
            m = SEGMENT_RE.match(f.name)
            if m:
                items.append((int(m.group(1)), f))
        items.sort()
        out: list[Segment] = []
        for i, (start, f) in enumerate(items):
            if i + 1 < len(items):
                end = items[i + 1][0]
            else:
                # Last file: finished only if ffmpeg stopped writing it a while ago.
                if now_ms is None or (now_ms - int(f.stat().st_mtime * 1000)) < self.segment_ms:
                    continue
                end = start + self.segment_ms
            try:
                out.append(Segment(camera_id, f, start, min(end, start + 4 * self.segment_ms), f.stat().st_size))
            except FileNotFoundError:
                continue
        return out

    def between(self, camera_id: str, from_ms: int, to_ms: int, now_ms: int | None = None) -> list[Segment]:
        """Segments overlapping [from_ms, to_ms], newest first (the order backtracking walks them)."""
        hits = [s for s in self.segments(camera_id, now_ms) if s.end_ms > from_ms and s.start_ms < to_ms]
        return sorted(hits, key=lambda s: s.start_ms, reverse=True)

    def prune(self, camera_ids: list[str], retention_days: int, max_bytes: int, now_ms: int | None = None) -> int:
        """Deletes footage past the retention window, then oldest-first until under max_bytes. Returns files removed."""
        now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        cutoff = now_ms - retention_days * 86_400_000
        removed = 0
        everything: list[Segment] = []
        for cid in camera_ids:
            for s in self.segments(cid, now_ms):
                if s.end_ms < cutoff:
                    s.path.unlink(missing_ok=True)
                    removed += 1
                else:
                    everything.append(s)
        total = sum(s.size for s in everything)
        for s in sorted(everything, key=lambda s: s.start_ms):
            if total <= max_bytes:
                break
            s.path.unlink(missing_ok=True)
            total -= s.size
            removed += 1
        return removed

    def health(self, camera_ids: list[str], now_ms: int | None = None) -> dict:
        """Per camera: oldest and newest footage, hours held, and whether recording looks stalled."""
        now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        cams = {}
        for cid in camera_ids:
            segs = self.segments(cid, now_ms)
            d = self.root / cid
            newest_file = max((f.stat().st_mtime for f in d.iterdir()), default=0) if d.exists() else 0
            cams[cid] = {
                "oldest": segs[0].start_ms if segs else None,
                "newest": segs[-1].end_ms if segs else None,
                "hours": round(sum(s.end_ms - s.start_ms for s in segs) / 3_600_000, 2),
                "bytes": sum(s.size for s in segs),
                "recording": bool(newest_file) and now_ms - newest_file * 1000 < 3 * self.segment_ms,
            }
        try:
            st = os.statvfs(self.root)
            free = st.f_bavail * st.f_frsize
        except OSError:
            free = None
        return {"cameras": cams, "freeBytes": free}


def recorder_command(url: str, out_dir: Path, segment_seconds: int) -> list[str]:
    """ffmpeg: copy the camera stream into start-time-named segments. No transcoding, so a small box keeps up."""
    return [
        "ffmpeg", "-nostdin", "-loglevel", "warning",
        "-rtsp_transport", "tcp", "-timeout", "10000000", "-i", url,
        "-map", "0:v:0", "-c", "copy", "-an",
        "-f", "segment", "-segment_time", str(segment_seconds), "-segment_format", "mp4",
        "-segment_format_options", "movflags=+faststart", "-reset_timestamps", "1",
        "-strftime", "1", str(out_dir / "%s000.mp4"),
    ]
