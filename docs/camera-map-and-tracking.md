# Camera map, AI subject tracking and alert routing

This covers four things that work together when an alarm goes off:

1. **Store layout and FOV mapping**: where each CCTV camera is and what it can see.
2. **Camera ID linkage**: which cameras to open for the triggered zone.
3. **Event-driven AI tracking**: follow the subject live across cameras, and trace them backwards to where they came in, and to their vehicle.
4. **Alert routing and multi-viewer**: who is told, and how several people can watch at once without getting in each other's way.

Nothing tracks shoppers in general. The tracker starts only when an alarm opens an incident, uses appearance (clothing, build) rather than face templates, and everything it holds is deleted when the incident is purged. The store stays silent: alerts are remote notifications only.

## 1. Store layout and FOV mapping

All positions are floor-plan metres, the same frame the gateways use (`src/domain/location.ts`). The map is stored on the store record (`cameraMap: { zones, walls }`); each camera's placement is stored on its camera record.

| Thing | Fields |
|---|---|
| Zone | `zoneId`, `name`, `kind` (sales, stockroom, entrance, exit, parking, restricted, geofence, other), `polygon`, `floor?`, `warnDistanceM?` |
| Wall | `a`, `b`, `floor?`. Cameras can't see through walls |
| Camera placement | `x`, `y`, `floor?`, `headingDeg` (0 = up on the plan, clockwise), `fovDeg` (10 to 360), `rangeM`, `setBy` (manual or auto) |
| Camera source | `store` (default), `owner` (landlord or mall), `third_party` (neighbour). Third-party feeds are used only with `shareConsent: true` |

The beam ("flashlight") is the wedge from the camera out to `rangeM`, `fovDeg` wide. `viewScore()` says how well a camera sees a point: zero outside the beam, beyond range, on another floor or behind a wall; higher near the centre and close up.

**Manual mapping.** In the dashboard's Camera map page, drag a camera, then turn it and widen or narrow its beam. The page shows coverage per zone as you go, using the same code as the backend.

**Automated setup.** `POST /stores/{storeId}/camera-map/auto-setup` keeps every camera where it is (installers know where the hardware is) and aims the ones not set by hand. It tries every heading in 5 degree steps and picks the one that covers the most zone area other cameras miss, with exits, entrances and the lot weighted highest. It then links each camera to the zones it covers and lists zones still under 60 % covered, with a suggested spot for another camera. `apply: true` saves the result; without it the call is a preview.

## 2. Camera ID linkage

Every camera has an ID. When a module reports a tamper or a geofence trigger, `alarm-dispatch` runs `camerasForTrigger()`:

1. cameras the module is explicitly linked to (`cameraIds` on the module),
2. cameras whose beam contains the module's estimated position (from gateway sightings),
3. cameras that cover the triggered zone, ranked by how much of it they see,
4. cameras manually tagged with the zone.

Third-party feeds are never opened live by this step. `POST /stores/{storeId}/camera-map/resolve` runs the same logic on demand, so setup staff can check what an alarm in a zone would open.

## 3. Event-driven AI tracking

The store's edge video box runs person and vehicle detection on its cameras, but only for an incident it has been told about. It sends detections on `stores/{storeId}/edge/{edgeId}/detections`:

```json
{ "incidentId": "01J...", "phase": "live", "detections": [
  { "detectionId": "d1", "cameraId": "c-elec", "at": 1797000000000, "kind": "person",
    "position": { "x": 33.1, "y": 10.4 }, "embedding": [0.12, 0.88, ...], "confidence": 0.93, "quality": 0.8, "faceVisible": false }
] }
```

`position` is the person's foot point projected onto the floor plan through the camera's mapped FOV. `embedding` is an appearance re-identification vector, not a face template.

Commands go back on `stores/{storeId}/edge/{edgeId|all}/command`: `lock_on`, `watch`, `backtrack`, `stop`.

**Lock on.** Among people in the trigger cameras within 20 seconds of the alarm, pick the one nearest the module.

**Follow and hand off.** A new detection joins the track when it looks the same (cosine similarity at least 0.72) and the subject could physically have got there (3 m/s, or the camera handoff graph when positions are missing). The **primary camera** is the one that sees the latest position best. It only changes when another camera is clearly better (by 0.15) or the current one has lost the subject for 3 seconds, so feeds don't flicker. On every change the edge box is told which cameras to watch (primary plus neighbours) and every dashboard in Follow mode switches.

**Geofence warnings.** Each new position is checked against exit, restricted and geofence zones. Coming within `warnDistanceM` (default 3 m) raises **Geofence Approach**; entering raises **Geofence Breach**. Each fires once per zone.

**Retrogressive tracking.** At dispatch the edge box is asked to search its rolling buffer (up to 2 hours, never beyond the store's `videoBufferDays`) on store, owner and consenting third-party cameras. From the earliest known point, the tracker repeatedly takes the best earlier detection that matches the subject and is reachable in time, preferring the same or neighbouring cameras. It keeps going past the door into the lot, and stops in the lot or when nothing matches. If the earliest point is in the lot, the vehicle seen on that camera up to 2 minutes earlier and within 15 m is attached. The plate is kept only where the store has plate reads enabled. The best stills (body, face where the store's face mode allows a still, vehicle) are marked as keyframes for the evidence bundle.

**Privacy and retention.** The track lives in the `Tracks` table with the incident's TTL. Purge deletes it and all viewer sessions and tells the edge box to drop what it holds. Stolen removes the TTL so the path, entry point, vehicle and keyframe references become evidence. No face templates, no watchlists, no tracking without an alarm.

## 4. Alert routing

`alertRecipients()` decides who is told. Shifts are stored per store (`PUT /stores/{storeId}/shifts`) in the store's own time zone; overnight shifts belong to the day they start.

| When | Who | How |
|---|---|---|
| Immediately | Anyone with the console open for this store right now, with a role that can view incidents | Console pop-up with zone, position and the live camera, plus push |
| Immediately | Monitors and managers on shift | Push |
| Immediately | Floor staff on shift | Silent "keep your distance" notice only, no video or subject details |
| After `ackTimeoutSeconds` (default 60 s) | Store and regional managers | Push |
| After twice that | Org admins | Push |
| Fallback | If nobody would get it immediately, org admins move to the first tier | Push |

Escalation stops as soon as a monitor acknowledges (`POST /incidents/{id}/acknowledge`). `GET /stores/{storeId}/on-duty` shows who an alarm would reach right now. Realtime messages addressed to recipients go only to them; the recipient list itself is never sent to browsers.

Phone push (APNs/FCM) is not wired yet: recipients marked `push` are listed on the **Alarm Alert** event for a push service to consume.

## 5. Multi-angle viewing

`POST /incidents/{id}/viewers` gives each person their own viewer state and their own video sessions:

- **Follow**: the main tile follows the AI's primary camera; other tiles show its neighbours.
- **Pinned**: the main tile stays on the camera this person chose; the AI's pick is the next tile.
- **Grid**: every camera the track has used, most recent first.
- **Replay** (`replayFrom`): each tile plays from that moment, and the main tile shows whichever camera saw the subject then, so someone can step back along the backtracked path while others stay live.

Each tile has its own Kinesis Video HLS session (LIVE or ON_DEMAND), so pausing or rewinding one screen never affects another. The shared track is the same for everyone and arrives as **Track Updated** over the WebSocket. `GET /incidents/{id}/viewers` shows who else is watching. Floor staff cannot open video. Every video session issued is recorded on the incident's chain of custody.

## Code map

| Part | Code |
|---|---|
| Map geometry, coverage, auto setup, linkage, geofence | `src/domain/spatial.ts` |
| Lock on, follow, handoff, backtrack | `src/domain/tracking.ts` |
| Shift roster and recipients | `src/domain/alert-routing.ts` |
| Viewer state and tiles | `src/domain/viewers.ts` |
| Camera map and roster API | `src/handlers/spatial-api.ts` |
| Alarm dispatch (EventBridge Incident Opened) | `src/handlers/alarm-dispatch.ts` |
| Edge detections (IoT rule) | `src/handlers/ingest-detections.ts` |
| Escalation (every minute) | `src/handlers/alert-escalation.ts` |
| Track and viewers API | `src/handlers/tracking-api.ts` |
| Dashboard | `web/src/pages/CameraMap.tsx`, `web/src/components/TrackingPanel.tsx` |

## Not built yet

- The edge box software itself (detector, re-ID model, ALPR, buffer search). This defines its messages.
- Phone push delivery for the `push` recipients.
- Camera calibration from the video (today the floor position comes from the edge box's own homography; the map gives it the FOV to start from).
