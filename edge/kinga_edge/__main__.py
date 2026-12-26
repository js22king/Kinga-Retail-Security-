"""Runs the box:  python -m kinga_edge --config /etc/kinga/edge.json

  - one ffmpeg recorder per camera into the rolling buffer (always on)
  - one live reader per camera that only decodes while an incident watches that camera
  - a worker for buffer scans (lead-in before the alarm, backtracking)
  - a pruner that enforces the buffer's days and disk cap every 10 minutes
  - MQTT to AWS IoT Core for commands in and detections out
"""
from __future__ import annotations

import argparse
import json
import logging
import signal
import subprocess
import threading
import time

from .buffer import SegmentBuffer, recorder_command
from .config import load_config
from .engine import Engine, iter_live, topic_commands
from .models import ColorHistogramEmbedder, OnnxDetector, OnnxEmbedder
from .video import OpenCvReader, live_frames

log = logging.getLogger("kinga.edge")


def main():
    ap = argparse.ArgumentParser(prog="kinga_edge")
    ap.add_argument("--config", default="/etc/kinga/edge.json")
    ap.add_argument("--health", action="store_true", help="print buffer health and exit")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    cfg = load_config(args.config)
    buf = SegmentBuffer(cfg.buffer_dir, cfg.segment_seconds)
    cam_ids = [c.camera_id for c in cfg.cameras]
    if args.health:
        print(json.dumps(buf.health(cam_ids), indent=2))
        return

    from .iot import IotClient
    detector = OnnxDetector(cfg.models.detector, cfg.models.min_confidence) if cfg.models.detector else None
    if not detector:
        log.warning("no detector model configured: recording only, no AI tracking")
    embedder = OnnxEmbedder(cfg.models.reid) if cfg.models.reid else ColorHistogramEmbedder()
    holder: dict = {}
    engine = Engine(cfg, detector, embedder, lambda t, p: holder["iot"].publish(t, p), buf, OpenCvReader())
    iot = IotClient(cfg.iot, engine.handle_command, topic_commands(cfg), f"stores/{cfg.store_id}/edge/{cfg.edge_id}/status")
    holder["iot"] = iot
    iot.start()

    stop = threading.Event()
    recorders: dict[str, subprocess.Popen] = {}

    def keep_recording():
        while not stop.is_set():
            for c in cfg.cameras:
                p = recorders.get(c.camera_id)
                if p is None or p.poll() is not None:
                    if p is not None:
                        log.warning("recorder for %s exited (%s), restarting", c.camera_id, p.returncode)
                    recorders[c.camera_id] = subprocess.Popen(recorder_command(c.url, buf.camera_dir(c.camera_id), cfg.segment_seconds))
            stop.wait(5)

    def live(c):
        watched = lambda: c.camera_id in engine.active_cameras()  # noqa: E731
        iter_live(engine, c.camera_id, live_frames(c.url, c.detect_fps, watched))

    def jobs():
        while not stop.is_set():
            if not engine.run_jobs():
                engine.tick()
                stop.wait(0.5)

    def prune():
        while not stop.is_set():
            n = buf.prune(cam_ids, cfg.buffer_days, int(cfg.buffer_max_gb * 1e9))
            if n:
                log.info("pruned %d old segments", n)
            stop.wait(600)

    threads = [threading.Thread(target=keep_recording, daemon=True), threading.Thread(target=jobs, daemon=True), threading.Thread(target=prune, daemon=True)]
    threads += [threading.Thread(target=live, args=(c,), daemon=True) for c in cfg.cameras]
    for t in threads:
        t.start()

    def shutdown(*_):
        stop.set()
        for p in recorders.values():
            p.terminate()
        iot.stop()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    while not stop.is_set():
        time.sleep(1)


if __name__ == "__main__":
    main()
