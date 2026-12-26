# HTTP API

Base URL: the `ApiUrl` stack output. Every route needs `Authorization: Bearer <Cognito ID token>`. Errors are `{ "error": string }` with a 4xx status.

## Incidents (monitor console, staff app)

| Method and path | Body | Returns |
|---|---|---|
| `GET /stores/{storeId}/incidents` | | `{ incidents: Summary[] }` newest first, up to 100 |
| `GET /incidents/{incidentId}` | | `Summary` + `modules`, `stolen`, `prefillItemsTaken`, `track: [{ lat, lon, ts, speedMps, accuracyM, moduleId }]` (Premium GNSS, oldest first, last hour) |
| `POST /incidents/{incidentId}/actions` | `{ action, reason?, itemsTaken?, note? }` | `202 { incidentId, action, nextState }` |

`Summary`: `{ incidentId, storeId, state, trigger: { eventType, source, sourceId, zone }, openedAt, decisionDeadline, eventCount, likelyDeadBattery, items: [{ moduleId, displayId, description }], allowedActions, waitingForDecision, acknowledged, acknowledgedAt }`

- `state`: `OPEN | TRACKING | STOLEN | RECOVERED | CLOSED` (purged incidents are deleted; only a tombstone remains)
- `action`: `confirm_subject | false_alarm | no_theft | stolen | recovered | close`
- `stolen` needs `reason` and `itemsTaken: [{ sku?, description, quantity, unitPrice?, moduleId? }]`
- `allowedActions` already accounts for the caller's role, so show only those buttons.
- `409` when another monitor decided first, the action does not fit the state, or the decision window closed.

| `POST /incidents/{incidentId}/acknowledge` | | monitor has seen it: sets `acknowledgedBy/At`, no state change |
| `GET /incidents/{incidentId}/cad?format=eido\|text` | | CAD export package (committed incidents only) |
| `GET /incidents/{incidentId}/custody` | | `{ verified, problems, head, anchor, entries }` hash-chained chain of custody |

## Modules

| Method and path | Body | Returns |
|---|---|---|
| `POST /stores/{storeId}/modules` | `{ moduleId, tier: standard\|premium, publicKey, displayId?, zone?, cameraIds?, ratedLifeDays? }` | `201` module |
| `GET /stores/{storeId}/modules` | | `{ modules: [{ moduleId, tier, displayId, zone, armed, assigned, inIncident, lastHeartbeatAt, batteryPct, estimatedLifeDays, trackingReserveOk, battery }] }` lowest battery first; `battery` is like `"82%, about 2 years 7 months left"` |
| `POST /stores/{storeId}/modules/{moduleId}/assign` | `{ sku }` or `{ sku: null }` (arm with no item) | `{ moduleId, armed, assignment, item }` |
| `POST /stores/{storeId}/pallets` | `{ sku, moduleIds: string[] }` (max 50) | `{ palletSessionId, sku, description, count, label }`; `409 { problems: [{ moduleId, error }] }` if any module cannot be tagged, nothing saved |
| `POST /stores/{storeId}/modules/{moduleId}/release` | | `{ moduleId, armed: false, available: true, closedAssignmentId }` |

## Inventory

| Method and path | Body | Returns |
|---|---|---|
| `POST /stores/{storeId}/inventory/uploads` | `{ fileName }` (.csv or .xlsx) | `{ uploadId, uploadUrl, method: "PUT", headers, maxBytes }`; PUT the file to `uploadUrl` |
| `GET /stores/{storeId}/inventory/uploads/{uploadId}` | | `{ status, summary, error?, preview? }`; `status`: `AWAITING_FILE \| PARSING \| PREVIEW \| APPLYING \| APPLIED \| FAILED`; `summary`: `{ created, changed, unchanged, deactivated, rejected }` |
| `POST /stores/{storeId}/inventory/uploads/{uploadId}/apply` | | `{ status: "APPLIED", written }` |
| `GET /stores/{storeId}/inventory?q=` | | `{ items: [{ storeId, sku, description, upc, unitPrice, category, active, updatedAt }] }` up to 25 |
| `GET /stores/{storeId}/inventory/barcode/{upc}` | | `{ items }` or 404 |

File columns: SKU and description required; UPC/barcode, unit price, category optional; other columns kept as extra details. Items missing from a new file become inactive, never deleted.

## Transfers between stores

| Method and path | Body | Returns |
|---|---|---|
| `POST /orgs/{orgId}/transfers` | `{ fromStoreId, toStoreId, moduleIds[], expectedArrivalAt, carrier?, reference? }` | `201` transfer; `409 { problems }` if a module can't ship |
| `GET /orgs/{orgId}/transfers?state=IN_TRANSIT` | | `{ transfers }` with `summary: { in_transit, arrived, missing, misrouted, tampered }` |
| `GET /transfers/{transferId}` | | transfer with per-module status |
| `POST /transfers/{transferId}/receive` | `{ moduleIds[], final? }` | `{ state, unexpected, summary }` |
| `POST /transfers/{transferId}/cancel` | `{ reason? }` | `{ state: "CANCELLED" }` |

Modules in transit stay armed: a tamper still opens an incident, but leaving the source store does not. Destination gateways that hear a module mark it arrived; a third store hearing it flags it misrouted. Transfers 2 hours past `expectedArrivalAt` raise a `Transfer Overdue` event.

## Store map, asset finder, live feed

| Method and path | Body | Returns |
|---|---|---|
| `PUT /stores/{storeId}/floor-plan` | `{ widthM, heightM, floors?, perimeter?: [{x,y}], imageKey? }` | plan |
| `PUT /stores/{storeId}/gateways/{gatewayId}` | `{ x, y, floor?, zone?, label? }` | placement |
| `GET /stores/{storeId}/map` | | `{ floorPlan, gateways: [{ gatewayId, x, y, quality, placed, ... }], modules: [{ moduleId, armed, inIncident, inTransit, batteryPct, item: { sku, description } \| null, position: { x, y, floor, accuracyM, zone, nearestGatewayId } \| null }] }` |
| `GET /stores/{storeId}/locate?q=` | | `{ results: [{ sku, description, modules: [{ moduleId, position }] }] }` |
| `GET /stores/{storeId}/feed?since=` | | `{ events: [{ at, type, summary, ref }] }` newest first, 7 days |
| `GET /legal/disclaimer` | | `{ version, text }` (no sign-in) |

Positions are an RSSI-weighted centroid of the gateways that heard the module in the last 5 minutes (aisle-level, not exact).

## OTA updates (org_admin)

| Method and path | Body | Returns |
|---|---|---|
| `POST /orgs/{orgId}/firmware` | `{ deviceClass: gateway\|module_standard\|module_premium, version, notes? }` | record + `uploadUrl` (PUT the image) |
| `POST /orgs/{orgId}/firmware/{firmwareId}/ready` | | hashes the image, `status: READY` |
| `GET /orgs/{orgId}/firmware` | | `{ firmware }` |
| `POST /orgs/{orgId}/ota/deployments` | `{ kind: firmware\|config, deviceClass, firmwareId? \| config?, storeIds?, moduleIds?, mode?: staged\|all_at_once, plan? }` | deployment |
| `GET /orgs/{orgId}/ota/deployments`, `GET /ota/deployments/{id}` | | with `progress: { total, succeeded, failed, pending, percentComplete, failureRatePct, state }` |
| `POST /ota/deployments/{id}/cancel` | | |

Staged rollouts start 20 devices a minute and abort above 10% failures. Standard modules are flashed by their store's gateways over BLE.

## Me and evidence locker

| Method and path | Body | Returns |
|---|---|---|
| `GET /me` | | `{ sub, orgId, roles, stores }` |
| `GET /me/preferences`, `PUT /me/preferences` | `{ incidentAlerts, batteryAlerts, transitAlerts, otaAlerts: ("push"\|"sms"\|"email")[], dailyDigest, quietHours?: { start, end, timezone }, haptics, theme: dark\|light\|system }` (partial) | preferences; monitors must keep an incident alert channel |
| `GET /orgs/{orgId}/evidence?storeId=` | | `{ cases: [{ incidentId, storeId, storeName, state, openedAt, committedAt, moduleIds, items, manifestDigest, evidenceFiles, evidenceClips, retainUntil, cadStatus, cadExportedAt }] }` |

## Audit (org_admin)

`GET /orgs/{orgId}/audit` returns the organization's admin action log (store changes, access changes, transfers, OTA) with `verified`, `problems` and the latest vault `anchor`.

## Admin

See [multi-store-rbac.md](multi-store-rbac.md#central-admin-api). Store body: `{ storeId, name, region, timezone?, format?: standard|large, address?, settings? }`.

## Analytics

All accept `?storeId=` to narrow to one store; otherwise they cover every store the caller can see.

| Path | Returns |
|---|---|
| `GET /orgs/{orgId}/analytics/overview?days=30` | `{ incidents: { activeUnacknowledged, activeUnacknowledgedByType, temporary, verifiedTheft, byState, bySeverity }, falseAlarms: { falseAlarms, noTheft, timedOut, verifiedTheft, falseAlarmRate, totalPurged }, health: { modules: { total, active, inactive, offline, inIncident, byTier }, battery, lowBattery, gateways: { total, signal, onCellularBackup, avgPacketLossPct, highPacketLoss } }, perStore }` |
| `GET /orgs/{orgId}/analytics/handoffs` | `{ handoffs: [{ incidentId, storeId, committedAt, liveTracking, itemsTaken, cadStatus }] }` |
| `GET /orgs/{orgId}/analytics/recovered?days=90` | `{ rows: [{ incidentId, storeId, recoveredAt, items, value }], totalValue, totalItems }` |
| `GET /orgs/{orgId}/analytics/mesh?storeId=` | `{ nodes: [{ gatewayId, zone, quality, uplink, packetLossAvgPct, modulesInRange, isolated }], links: [{ a, b, rssi }] }` |
| `GET /orgs/{orgId}/analytics/users` | `{ summary: { administrators, regionalManagers, storeOperators, monitors, disabled, orgWideStoreAccess }, users: [...] }` (org_admin only) |

Severity: `critical` = Stolen; `high` = Premium module off-site or 3+ modules; `medium` = single tamper or breach; `low` = silent module with a dead battery.

## Camera wall

| Route | Body | Returns |
|---|---|---|
| `PUT /stores/{storeId}/cameras/{cameraId}` | `{ name, zone?, streamName?, enabled? }` (store:update) | the camera |
| `GET /stores/{storeId}/cameras` | (store:read) | `{ cameras: [{ cameraId, name, zone, status: dormant\|live\|offline, incidentId?, hlsUrl?, expiresAt? }] }` |

`streamName` is the Kinesis Video Streams stream the store's edge box writes to, and must start with `kinga-`.

Cameras are **dormant** by default, and no video URL exists for them. A camera turns **live** only while an OPEN or TRACKING incident involves it: either one of the incident's modules lists it in `cameraIds`, or the camera's `zone` matches the incident's zone.

For callers with `incident:read`, a live camera carries `hlsUrl`, a Kinesis Video `GetHLSStreamingSessionURL` session in LIVE mode. It expires after 5 minutes (`expiresAt`), so refetch the list to renew. Other roles see the status and `incidentId` but no URL.

A camera is **offline** when it is disabled, has no stream, or its stream has no recent media. Every issued URL is recorded in the incident's chain of custody (`live_view_issued`). When the incident is purged, closed or confirmed, its cameras go back to dormant.

## Camera map, tracking and alert roster

See [camera-map-and-tracking.md](camera-map-and-tracking.md) for how these fit together.

| Route | Body | Returns |
|---|---|---|
| `GET /stores/{storeId}/camera-map` | (store:read) | `{ floorPlan, zones, walls, cameras: [{ cameraId, placement, beam, source, coveredZones, neighbours }], coverage }` |
| `PUT /stores/{storeId}/camera-map` | `{ zones, walls }` (store:update) | the saved map |
| `PUT /stores/{storeId}/cameras/{cameraId}/placement` | `{ placement: { x, y, floor?, headingDeg, fovDeg, rangeM } \| null, source?, owner?, shareConsent? }` (store:update) | the camera with its beam |
| `POST /stores/{storeId}/camera-map/auto-setup` | `{ apply?, overrideManual?, defaultFovDeg?, defaultRangeM? }` (store:update) | `{ applied, suggestions, coverage, gaps }` |
| `POST /stores/{storeId}/camera-map/resolve` | `{ zone?, x?, y?, floor?, moduleId? }` | `{ cameras: [{ cameraId, score, why }] }` |
| `GET /stores/{storeId}/shifts` / `PUT` | `{ shifts: [{ sub, displayName?, days: [0-6], start: "HH:MM", end: "HH:MM" }] }` (admins, store and regional managers) | roster |
| `GET /stores/{storeId}/on-duty` | | `{ recipients: [{ sub, tier, delivery, reason, notifyAfterS, canView }] }` |
| `GET /incidents/{incidentId}/track` | (incident:read) | `{ track, vehicle, zones, walls, cameras }` (no appearance vector; plate only for monitors, police, org admins) |
| `POST /incidents/{incidentId}/viewers` | `{ mode?, layout?, pinnedCameraId? }` | `{ viewer, tiles: [{ slot, cameraId, role, playback, hlsUrl, status }] }` |
| `PUT /incidents/{incidentId}/viewers/{viewerId}` | `{ mode?, layout?, pinnedCameraId?, replayFrom? }` (also the heartbeat, every 60 s) | `{ viewer, tiles }` |
| `DELETE /incidents/{incidentId}/viewers/{viewerId}` | | 204 |
| `GET /incidents/{incidentId}/viewers` | | `{ viewers: [{ sub, mode, layout, replaying, you }] }` |

Realtime events added: `Alarm Alert` (pop-up for the named recipients), `Keep Distance Notice` (floor staff), `Track Updated` (shared track summary, with `handoff` when the primary camera changes), `Geofence Approach`, `Geofence Breach`, `Backtrack Complete`.

Edge video box topics: it publishes `stores/{storeId}/edge/{edgeId}/detections` and subscribes to `stores/{storeId}/edge/+/command` (`lock_on`, `watch`, `backtrack`, `stop`).

## Phone alerts

| Route | Who | What |
|---|---|---|
| `GET /push/config` | any signed-in user | `{web, vapidPublicKey, ios, android}`: which kinds of push are set up |
| `GET /me/devices` | self | registered devices (no tokens or keys) |
| `POST /me/devices` | self | `{platform: 'web', subscription}` or `{platform: 'ios'\|'android', token}`, optional `label`. 201 new, 200 refreshed, 503 when that platform is not set up, 409 past 10 devices |
| `DELETE /me/devices/{id}` | self | stop pushing to it |
| `POST /me/devices/{id}/test` | self | quiet test banner; 410 if the device is gone (it is removed) |

See [push-notifications.md](push-notifications.md).

## Realtime push (WebSocket)

Connect to the `RealtimeUrl` stack output with the Cognito **ID token** as a query parameter (browsers cannot set headers on a WebSocket):

```
wss://<api-id>.execute-api.<region>.amazonaws.com/live?token=<Cognito ID token>
```

The connection is refused without a valid token. Every message is JSON:

```json
{ "type": "Incident Opened", "source": "kinga.incidents", "at": "2026-12-06T10:00:00Z", "detail": { "incidentId": "...", "storeId": "...", "orgId": "..." } }
```

| source | types | permission needed |
|---|---|---|
| `kinga.incidents` | Incident Opened, Subject Confirmed, Incident Stolen, Incident Recovered, Incident Closed, Incident Purged | `incident:read` |
| `kinga.modules` | Battery Low | `module:read` |
| `kinga.transfers` | Transfer Overdue, Transfer Module Misrouted | `store:read` |
| `kinga.gateways` | Gateway Offline | `store:read` |

A client receives an event only if it is in the same organization and its store scope covers the event's `storeId` (or either store of a transfer). `detail` is the same media-free payload as the event bus, so treat each message as a signal and refetch the record over HTTP. Send `{"action":"ping"}` to keep the socket alive (reply: `{"type":"pong"}`). API Gateway closes connections after 2 hours or when the token expires, so reconnect with a fresh token on close.

## Device messages (MQTT)

| Topic | Payload | Signed |
|---|---|---|
| `stores/{storeId}/modules/{moduleId}/alert` | `moduleId, storeId, displayId?, zone, eventType, deviceTs, seq, battery?, signature` | Ed25519 by the module |
| `stores/{storeId}/modules/{moduleId}/heartbeat` | `moduleId, storeId, deviceTs, seq, battery: { pct, voltage? }, signature` | yes |
| `stores/{storeId}/modules/{moduleId}/location` | `moduleId, storeId, deviceTs, seq, fixes: [{ lat, lon, accuracyM?, speedMps?, ts }], battery?, signature` | yes |
| `stores/{storeId}/perimeter/{gatewayId}/alert` | `gatewayId, storeId, zone, sensorId, deviceTs` | gateway X.509 |
| `stores/{storeId}/gateways/{gatewayId}/status` | `wifiRssi, uplink, cellularRssi?, modulesInRange, packetsReceived, packetsExpected, neighbors: [{ gatewayId, rssi }], modules: [{ moduleId, rssi }], firmwareVersion` | gateway X.509 |
| `stores/{storeId}/modules/{moduleId}/command` (cloud to module) | `{ cmd: "stop_tracking", at }` | |

Signature: Ed25519 over the payload without `signature`, serialized as JSON with keys sorted recursively and no whitespace (`canonicalize` in `src/domain/signature.ts`). Messages older than 1 hour, more than 5 minutes in the future, or with a repeated `(moduleId, seq)` are dropped.

### Gateway offline detection (MQTT Last Will)

Each gateway sets an MQTT **Last Will and Testament** when it connects, so AWS IoT Core announces an unexpected drop at once. This covers a power cut, jamming, or losing both Wi-Fi and cellular. Without it, the alert waits for the 5-minute silence check.

| Setting | Value |
|---|---|
| Will topic | `stores/{storeId}/gateways/{gatewayId}/status` (its own status topic, already allowed by its IoT policy) |
| Will payload | `{"state":"offline"}` |
| Will retain | `true` |
| Will QoS | 1 |
| Keep-alive | 30 s. IoT Core fires the will after about 1.5 × keep-alive with no traffic |

On every (re)connect the gateway publishes `{"state":"online"}` to the same topic with **retain = true**, which replaces the retained offline message. Its regular per-minute status messages should also carry `"state":"online"`.

The topic is per gateway rather than a shared `devices/status`. That way the topic says which gateway dropped, each gateway keeps its own retained state, and no device can publish an "offline" for another.

IoT rule `GatewayOfflineRule`: `SELECT *, topic() AS topic FROM 'stores/+/gateways/+/status' WHERE state = 'offline'` → `gateway-offline` Lambda, which:

1. marks the gateway offline (`offlineAt`), unless a status already arrived after the drop;
2. posts to the store feed and publishes `Gateway Offline` (`{ gatewayId, storeId, label, zone, onlineGateways, storeUnmonitored, armedModules }`), which reaches dashboards over the realtime WebSocket;
3. if it was the **last** online gateway in the store and modules are armed, opens an incident (`gateway_offline`), because nothing is watching those modules. A monitor then confirms it or marks it a false alarm, like any other incident.

`GatewayStatusRule` skips will messages (`WHERE isUndefined(state) OR state <> 'offline'`). The next normal status clears the offline flag and posts "back online". The will does **not** fire on a clean `DISCONNECT`, such as a planned reboot or firmware update. Those still show offline after 5 minutes of silence.

