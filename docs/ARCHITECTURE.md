# Kinga Retail Security: architecture

This page has three parts: the product summary (Josh King's own text), the decisions the code implements, and a map from each part of the summary to the code. The full design, including the parts not built yet (video analytics, police bundle), is the **Silent Retail Alarm: System Architecture** doc in the project.

## Product summary

> **Silent Retail Security Architecture**
>
> **System Overview.** This system provides silent, real-time asset tracking and security for retail environments. By eliminating audible and visual alarms on-site, the architecture prevents suspect flight and merchandise tampering while securing evidence.
>
> **Tiered Hardware Architecture**
> - *Standard Tier:* Utilizes low-power Bluetooth Low Energy (BLE) modules for monitoring standard merchandise within store boundaries.
> - *Premium Tier:* Incorporates multi-modal modules equipped with soldered MFF2 cellular eSIMs and multi-constellation GNSS receivers. Cellular and GPS hardware remain powered down during normal monitoring, activating only upon unauthorized exit or tamper triggers to provide 1 Hz live breadcrumb tracking.
>
> **Gateways and Cloud Connectivity.** Distributed Bluetooth-to-Wi-Fi booster gateways are positioned throughout sales floors, stockrooms, loading bays, and exit portals. These gateways backhaul low-power BLE packets over Wi-Fi to cloud servers, ensuring continuous coverage without manual scanning.
>
> **AI Processing and Alert Logic.** The cloud architecture processes incoming tag telemetry through silent logic engines. A specialized watchlist database is integrated into the AI analytics engine for immediate cross-referencing. If a tracked individual matches a profile of a known offender, the system instantly alerts operators with the subject's identity while they are still on premises.
>
> **Merchandise Metadata and Inventory Integration.** Optional module metadata allows security teams to assign specific merchandise descriptions, SKUs, and values to each sensor. This maps triggered alerts to exact inventory items for precise reporting. Inventory can be uploaded via CSV or Excel, and pallet mode tags multiple modules at once.
>
> **Incident Response and Evidence Preservation.** When a tamper event or unauthorized exit occurs, the system triggers the "Stolen" protocol, saving a secured evidence bundle for immediate law enforcement handover via Computer-Aided Dispatch (CAD) integration. Consumer privacy is preserved by keeping location tracking dormant during standard shopping.

## Decisions the code follows

- **A human operator confirms Stolen.** A tamper or unauthorized exit opens a *temporary* incident. Only a user in the `monitor` role can press Stolen, which commits the evidence bundle. A false alarm, no theft, or an expired decision window purges everything and leaves a tombstone with no media. (Confirmed by Josh on 2026-12-06.)
- **Dormant until triggered.** Nothing tracks a shopper. An incident opens only on a tamper, an armed module leaving range without being released, a perimeter breach, a geofence exit, or a module going silent.
- **Silent.** No step triggers sirens, strobes or announcements. Alerts go to monitors and staff devices over EventBridge.
- **No facial recognition and no watchlists** (privacy decision, 2026-12-12). A subject is followed by appearance and movement within one incident only. This replaces the watchlist in the summary above.
- **Gateways keep a cellular backup** so cutting the store network cannot silence alerts.
- **The Standard tier covers the parking lot wherever gateways reach.**
- **Rolling video buffer, 7 days.** The on-site buffer keeps general footage, non-indexed, and overwrites it after `videoBufferDays` (default 7, per store). Nothing leaves the store unless an incident needs it.
- **Only a confirmed Stolen preserves footage permanently.** A tamper alone, even a real one, stays temporary and purges on false alarm or no theft. (Josh King, 2026-12-06.)
- **Every action is on a tamper-evident log.** Custody per incident and admin actions per organization are hash-chained, and the chain heads are anchored nightly into the Object Lock vault. Purging an incident deletes its data but keeps its custody chain, which holds operator actions only.

## Multi-store framework

```
Platform (Kinga) ──▶ Organization (retailer) ──▶ Store ──▶ modules, gateways, inventory, incidents
```

- Every store belongs to exactly one organization. Store ids are global because they appear in MQTT topics (`stores/{storeId}/...`) and IoT policies.
- Every user belongs to one organization (`custom:orgId` in Cognito), except platform admins.
- Central admins (`org_admin`) create stores, set per-store settings and grant access for every store in their organization from one API.
- Per-store settings carry the legal choices: face mode (off or capture; never matched), plate reads, decision window, evidence retention, customer alerts, monitor acknowledgement timeout. Defaults depend on the store's state; face capture is off by default in Illinois and other review-required states.

See [multi-store-rbac.md](multi-store-rbac.md) for roles and permissions.

## Data flow

```
Module ──BLE──▶ Gateway ──Wi-Fi/LTE──▶ AWS IoT Core
                                         │  rules
           ┌─────────────────┬───────────┼─────────────────┬──────────────────┐
           ▼                 ▼           ▼                 ▼                  ▼
   ingest-alert     ingest-heartbeat  ingest-location  ingest-gateway-status  Firehose (raw log)
   (+ geofence exits)        │           │ (Premium GNSS)  │
           │                 ▼           ▼                 ▼
           │            Devices, Battery  Breadcrumbs,     Gateways
           │            History           Location tracker
           ▼
   Incidents + dedup lock ──▶ Step Functions incident workflow
                                  │ task-token callbacks from the monitor console
                                  ├─ confirm_subject ─▶ TRACKING
                                  ├─ false_alarm / no_theft / timeout ─▶ purge-incident ─▶ tombstone
                                  └─ stolen ─▶ commit-evidence ─▶ Object Lock vault + signed manifest
                                                   └─ recovered / close ─▶ seal final path
```

## Where each part lives

| Summary item | Code |
|---|---|
| Standard and Premium tiers | `src/domain/types.ts` (`Tier`), `src/handlers/ingest-location.ts` (1 Hz breadcrumbs, Premium only), `src/domain/battery.ts` (per-tier battery model) |
| Gateways and cloud connectivity | `infra/kinga-stack.ts` (IoT rules), `src/domain/topics.ts`, `src/handlers/ingest-gateway-status.ts` |
| Silent logic engine | `src/handlers/ingest-alert.ts`, `src/lib/incidents.ts` (dedup and open/join), `src/handlers/heartbeat-watchdog.ts` |
| Device trust | `src/domain/signature.ts` (Ed25519 per module), `src/lib/devices.ts` (replay and freshness checks) |
| Incident lifecycle | `src/domain/incident.ts`, `src/handlers/incident-steps.ts`, `infra/kinga-stack.ts` (`incidentStateMachine`) |
| Stolen protocol and evidence | `src/handlers/incidents-api.ts`, `src/handlers/commit-evidence.ts`, `src/lib/evidence.ts` |
| Purge on false alarm | `src/handlers/purge-incident.ts` |
| Merchandise metadata, inventory upload, pallet mode | `src/domain/inventory.ts`, `src/domain/assignment.ts`, `src/handlers/inventory-*.ts`, `src/handlers/modules-api.ts` |
| Battery % and life estimate | `src/handlers/ingest-heartbeat.ts`, `src/handlers/battery-estimate.ts` |
| Multi-store, central admin, roles | `src/domain/rbac.ts`, `src/domain/store.ts`, `src/handlers/admin-api.ts`, `src/lib/http.ts` |
| Analytics dashboard | `src/domain/analytics.ts`, `src/handlers/analytics-api.ts` |
| CAD export | `src/domain/cad.ts`, `src/handlers/cad-export.ts`, `GET /incidents/{id}/cad` |
| Compliance audit log | `src/domain/audit.ts`, `src/lib/chain.ts`, `src/handlers/audit-api.ts`, `src/handlers/audit-anchor.ts` |
| Gateway mesh and packet loss | `src/handlers/ingest-gateway-status.ts`, `meshTopology` in `src/domain/analytics.ts` |
| OTA firmware | `src/domain/ota.ts`, `src/handlers/ota-api.ts` |
| Inter-store transit | `src/domain/transfer.ts`, `src/lib/transit.ts`, `src/handlers/transfers-api.ts`, `src/handlers/transit-check.ts` |
| Store map, asset finder, live feed | `src/domain/location.ts`, `src/handlers/map-api.ts`, `src/lib/feed.ts` |
| Camera map, FOV beams, auto setup, camera linkage | `src/domain/spatial.ts`, `src/handlers/spatial-api.ts`, `web/src/pages/CameraMap.tsx` ([details](camera-map-and-tracking.md)) |
| AI tracking, handoff, backtracking, geofence warnings | `src/domain/tracking.ts`, `src/handlers/alarm-dispatch.ts`, `src/handlers/ingest-detections.ts` |
| Shift-based alerts, escalation, multi-viewer | `src/domain/alert-routing.ts`, `src/domain/viewers.ts`, `src/handlers/alert-escalation.ts`, `src/handlers/tracking-api.ts` |
| Edge video box (buffer, detection, re-ID, commands) | `edge/kinga_edge/`, `scripts/provision-edge.ts`, `EdgeBoxPolicy` in `infra/kinga-stack.ts` ([details](../edge/README.md)) |
| Phone alerts (web push, APNs, FCM) | `src/domain/push.ts`, `src/handlers/push-api.ts`, `src/handlers/push-delivery.ts`, `web/public/sw.js` ([details](push-notifications.md)) |
| Liability disclaimer | `src/domain/legal.ts`, [LEGAL-DISCLAIMER.md](LEGAL-DISCLAIMER.md) |

## Not built yet

| Item | Plan |
|---|---|
| Police ZIP bundle with index page | CAD export is built; the ZIP and its index page come with the video pipeline |
| Edge box models and hardware | The edge software is built ([edge/README.md](../edge/README.md)); it needs a box, licensed detector and re-ID weights, an ALPR model if plate reads are wanted, and a field test on real store cameras |
| Edge box status in the cloud | The box publishes online/offline (Last Will) on `stores/{s}/edge/{e}/status`; no rule turns that into a dashboard alert yet |
| EIDO schema validation | The CAD JSON follows EIDO's structure but is not validated against NENA's schema; check with each agency's CAD vendor |
| Separate evidence-vault account | The vault is a bucket in the same stack today; move it to its own account before production |
