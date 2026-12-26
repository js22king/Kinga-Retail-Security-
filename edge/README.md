# Kinga edge video box

A small computer in the store (for example an NVIDIA Jetson Orin Nano or an Intel N100 mini PC) on
the camera VLAN. It reads the store's existing CCTV over RTSP, keeps a rolling buffer, and works
for the cloud only while an alarm is open.

```
  CCTV / NVR ──RTSP──▶ recorder (ffmpeg, copy) ──▶ rolling buffer, 7 days, disk cap
                         │
                         └─▶ live reader ──(only cameras an incident watches)──▶ detector + re-ID ──┐
  AWS IoT (mTLS, TLS 1.3) ◀──────────── detections: camera, time, floor position, appearance vector ┘
           │
           └──▶ commands: lock_on · watch · backtrack · stop
```

| Command | What the box does |
|---|---|
| `lock_on` | Scans the buffer from `lockWindowS` before the alarm to now on the alarm cameras, then runs live detection on them |
| `watch` | Switches live detection to the cameras the cloud picked from the camera map as the subject moves |
| `backtrack` | Walks the buffer backward one minute at a time (newest first) on the named cameras, people and vehicles, ending with `done: true` |
| `stop` | Incident ended: stops at once and drops every vector and pending batch for it |

If the box drops off (power, network, crash), its MQTT Last Will tells the cloud at once: every
dashboard for the store gets a "Video box offline" alert that stays on screen, and the chain of
custody of each open incident notes that AI tracking paused. When it reconnects, the cloud re-sends
open incidents (lock-on with the cameras last watched, and the backtrack window), since a restarted
box has forgotten them.

The cloud makes every identity decision (lock-on, handoff, backtracking to the entrance, lot and
vehicle: `src/domain/tracking.ts`). The box sends candidates.

## Privacy

- Idle, the box only records. Detection runs only for an open incident, only on the cameras named.
- The re-ID vector describes clothing and build, not a face. It is never written to disk and is
  dropped on `stop`. No face recognition, no watchlists.
- Plates are read only when the store turned plate reads on (`plateReads`), and only for vehicles.
- Footage older than `bufferDays` is deleted every 10 minutes; the oldest goes first at the disk cap.

## Install

```bash
# in the cloud repo, with AWS credentials
npm run provision-edge -- --stage dev --store st-101 --edge edge-1 --out ./kinga-edge-st-101-edge-1
# on the box (Ubuntu 22.04+, Python 3.10+, ffmpeg)
sudo apt install ffmpeg python3-venv
sudo mkdir -p /opt/kinga /etc/kinga /var/lib/kinga/buffer && sudo useradd -r kinga && sudo chown kinga /var/lib/kinga/buffer
sudo python3 -m venv /opt/kinga/venv && sudo cp -r edge /opt/kinga/edge
sudo /opt/kinga/venv/bin/pip install -e '/opt/kinga/edge[box]'
sudo cp kinga-edge-st-101-edge-1/* /etc/kinga/ && sudo curl -o /etc/kinga/AmazonRootCA1.pem https://www.amazontrust.com/repository/AmazonRootCA1.pem
sudo nano /etc/kinga/edge.json            # camera RTSP URLs, ids matching the Cameras page, calibration
sudo cp /opt/kinga/edge/kinga-edge.service /etc/systemd/system/ && sudo systemctl enable --now kinga-edge
python -m kinga_edge --config /etc/kinga/edge.json --health   # buffer per camera, free disk
```

`cameraId` must match the camera's id on the dashboard's Cameras page.

### Calibration

For each camera, pick four or more points on the floor that you can see in the image and find on
the camera map (tile corners, shelf ends, tape marks). Enter `[pixelX, pixelY, floorX, floorY]` per
point, floor in metres. Without calibration the camera still tracks, with no floor position.

### Models

Two ONNX files go in `/opt/kinga/models/`:

- `detector.onnx`: a person and vehicle detector with YOLOv8-style output (1, 84, N), COCO classes.
  Check the licence of the weights you use for commercial use.
- `reid.onnx`: a person re-ID model with a 256x128 input (for example OSNet trained on a licensed
  dataset). Without it the box falls back to a clothing-colour histogram, which is much weaker.

## Tests

```bash
cd edge && python -m pytest -q
```
