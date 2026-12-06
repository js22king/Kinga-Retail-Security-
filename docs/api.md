# HTTP API

Base URL: the `ApiUrl` stack output. Every route needs `Authorization: Bearer <Cognito ID token>`. Errors are `{ "error": string }` with a 4xx status.

## Incidents (monitor console, staff app)

| Method and path | Body | Returns |
|---|---|---|
| `GET /stores/{storeId}/incidents` | | `{ incidents: Summary[] }` newest first, up to 100 |
| `GET /incidents/{incidentId}` | | `Summary` + `modules`, `stolen`, `prefillItemsTaken` |
| `POST /incidents/{incidentId}/actions` | `{ action, reason?, itemsTaken?, note? }` | `202 { incidentId, action, nextState }` |

`Summary`: `{ incidentId, storeId, state, trigger: { eventType, source, sourceId, zone }, openedAt, decisionDeadline, eventCount, likelyDeadBattery, items: [{ moduleId, displayId, description }], allowedActions, waitingForDecision }`

- `state`: `OPEN | TRACKING | STOLEN | RECOVERED | CLOSED` (purged incidents are deleted; only a tombstone remains)
- `action`: `confirm_subject | false_alarm | no_theft | stolen | recovered | close`
- `stolen` needs `reason` and `itemsTaken: [{ sku?, description, quantity, unitPrice?, moduleId? }]`
- `allowedActions` already accounts for the caller's role, so show only those buttons.
- `409` when another monitor decided first, the action does not fit the state, or the decision window closed.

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

## Device messages (MQTT)

| Topic | Payload | Signed |
|---|---|---|
| `stores/{storeId}/modules/{moduleId}/alert` | `moduleId, storeId, displayId?, zone, eventType, deviceTs, seq, battery?, signature` | Ed25519 by the module |
| `stores/{storeId}/modules/{moduleId}/heartbeat` | `moduleId, storeId, deviceTs, seq, battery: { pct, voltage? }, signature` | yes |
| `stores/{storeId}/modules/{moduleId}/location` | `moduleId, storeId, deviceTs, seq, fixes: [{ lat, lon, accuracyM?, speedMps?, ts }], battery?, signature` | yes |
| `stores/{storeId}/perimeter/{gatewayId}/alert` | `gatewayId, storeId, zone, sensorId, deviceTs` | gateway X.509 |
| `stores/{storeId}/gateways/{gatewayId}/status` | `wifiRssi, uplink, cellularRssi?, modulesInRange, packetsReceived, packetsExpected, neighbors: [{ gatewayId, rssi }], firmwareVersion` | gateway X.509 |
| `stores/{storeId}/modules/{moduleId}/command` (cloud to module) | `{ cmd: "stop_tracking", at }` | |

Signature: Ed25519 over the payload without `signature`, serialized as JSON with keys sorted recursively and no whitespace (`canonicalize` in `src/domain/signature.ts`). Messages older than 1 hour, more than 5 minutes in the future, or with a repeated `(moduleId, seq)` are dropped.
