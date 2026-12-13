# Kinga web dashboard

React + Vite admin dashboard and staff screens for Kinga Retail Security, in a high-contrast industrial theme (slate grays, one blue accent, flat surfaces) with a light/dark switch in the header. Status colours are reserved for state (good, info, warning, serious, critical, offline) and always ship with an icon and a label.

The dashboard opens on a monitoring layout: a system status strip (alert link, active alarms, modules, gateways, cameras, video buffer), a camera wall beside a live event log, then triage and analytics.

**Camera feeds** use `GET /stores/{storeId}/cameras` (backend PR 9) → `{ cameras: [{ cameraId, name, zone, status: 'dormant' | 'live' | 'offline', incidentId?, hlsUrl?, expiresAt? }] }`. The list refreshes every 10 s; a tile keeps its current KVS session URL and switches to the new one only within a minute of `expiresAt`, so video doesn't restart. Users without `incident:read` get no `hlsUrl` and see "Live · No access". Cameras stay dormant (recording to the edge NVR) until an incident opens in their zone; live cameras play their HLS URL (Kinesis Video Streams) with hls.js, or natively on Safari. If the route isn't deployed (404), the panel says the feed isn't connected. The demo data shows a simulated scene marked "SIM".

```bash
cd web
npm install
npm run dev        # http://localhost:5173, runs on built-in demo data
npm run build      # type-checks and writes web/dist
```

To use live data, set these from the backend stack outputs (in Amplify: environment variables):

| Variable | Stack output |
|---|---|
| `VITE_API_URL` | `ApiUrl` |
| `VITE_USER_POOL_ID` | `UserPoolId` |
| `VITE_USER_POOL_CLIENT_ID` | `UserPoolClientId` |
| `VITE_REALTIME_URL` | `RealtimeUrl` (WebSocket push) |

Sign-in uses Cognito SRP with the authenticator-app (TOTP) MFA the pool requires, including first-login password change and authenticator setup. After sign-in the app reads `GET /me` for roles (Cognito groups), org and store scope. What each screen shows follows the backend's role grants (`src/rbac.ts` mirrors `src/domain/rbac.ts`); the backend still enforces every call. Staff and monitors without analytics access land on a shift view (alerts, pair, release, batteries to swap).

Without `VITE_API_URL` the app runs on an in-memory mock, and a header switch previews each role, including floor staff. A new demo alert arrives about every 30 seconds.

## Real-time alerts

`src/api/realtime.ts` keeps a WebSocket open to `VITE_REALTIME_URL` with the Cognito ID token, reconnecting with a fresh token when API Gateway closes it. Incident events trigger an immediate refetch; Battery Low and transfer events show as notices. Polling stays on as a safety net (30 s while the socket is up, 4 s without it, 15 s in a background tab). New or escalated incidents raise silent alerts: an in-app toast (critical ones stay until dismissed), a browser notification with no sound when the tab is hidden, a short vibration on phones, and the unacknowledged count in the tab title.

## Screens (bottom dock)

| Tab | What it covers |
|---|---|
| Dashboard | Live feed ticker, Active Tamper Alerts, System Health %, 7-day rolling buffer, quick triage, severity breakdown, law-enforcement handoffs, module deployment, battery and gateway health, recovered assets, false-alarm filtering rate, user permission audit |
| Store map | Vector floor plan with zones, gateways and coverage, perimeter and exits, module positions, asset finder with a walking route |
| Modules | Inventory matrix (signal, battery %, voltage, life estimate, assigned item), pairing by QR/NFC ID plus item drop-down or product barcode, pallet-mode switch, release to reuse, inventory upload with preview |
| Evidence | Locker of committed Stolen cases with manifest hash, retention, CAD package export and transfer log |
| Settings | Notification preferences, users and permissions (role and store access), multi-store hierarchy and per-store settings |

Incidents (`/#/incidents`) are reached from dashboard triage. The Stolen confirmation shows only to store operators, and only when the backend lists `stolen` in `allowedActions`.

## API

`src/api/client.ts` maps the backend routes in `docs/api.md` (backend PRs 1 and 2) onto the view models in `src/api/types.ts`. Notes:

- Store map uses `GET /stores/{id}/map` and `/locate`; plans in metres are scaled for drawing. Zones and exits are drawn only when the backend sends them.
- Evidence locker lists cases from `/orgs/{orgId}/evidence`, exports from `/incidents/{id}/cad`, and loads `/custody` on demand.
- Incidents use `acknowledged` from the summary and `POST /incidents/{id}/acknowledge`; Premium incidents draw `track` on the live map.
- System health is derived from `analytics/overview`; the 7-day buffer tile shows the configured `videoBufferDays` until the edge box reports live status.
- Notification preferences use `/me/preferences`; the minimum-severity filter stays on the device because the backend has no field for it.

Deployment: Amplify runs `npm install` and `npm run build` at the repo root. The root `package.json` installs this folder (postinstall), builds it, and copies the output to `/dist`. `amplify.yml` describes the same build for Amplify apps that read it. Routing uses hash URLs, so no rewrite rules are needed.
