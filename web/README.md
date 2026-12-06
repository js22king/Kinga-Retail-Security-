# Kinga web dashboard

React + Vite admin dashboard and staff screens for Kinga Retail Security, in the "Gold High-Class" theme (metallic gold on obsidian `#0B0C10` / charcoal `#1F2833`, with a high-visibility light mode).

```bash
cd web
npm install
npm run dev        # http://localhost:5173, runs on built-in demo data
npm run build      # type-checks and writes web/dist
```

Set `VITE_API_URL` to the backend's `ApiUrl` stack output to use live data. Sign-in is not wired yet: for now the app reads a Cognito ID token from `localStorage['kinga-token']`. Without `VITE_API_URL` the app runs on an in-memory mock, and a header switch previews each role (administrator, regional manager, store operator).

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

Deployment: `amplify.yml` at the repo root builds this folder and publishes `web/dist`. Routing uses hash URLs, so no rewrite rules are needed.
