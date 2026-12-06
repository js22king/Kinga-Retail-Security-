# Multi-store and role-based access

## Tenancy

| Level | Record | Notes |
|---|---|---|
| Platform | none | Kinga operations. `platform_admin` onboards retailers. |
| Organization | `Organizations` table | One retailer. Every user except platform admins has `custom:orgId`. |
| Store | `Stores` table (`OrgIndex` by org) | Global `storeId`, region (state), timezone, format, settings. |
| Everything else | keyed or indexed by `storeId` | Modules, gateways, inventory, assignments, incidents, tombstones. |

A request is allowed only if the caller has the permission **and** the store is in their organization **and** the store is in their scope. Requests for another organization's store or incident get `404`, so tenants cannot discover each other's ids.

## Roles

Roles are Cognito groups. Store scope is `custom:stores`: a comma-separated list, or `*` for every store in the organization. Users can read but never change their own `custom:orgId` or `custom:stores`.

| Role | Scope | Can |
|---|---|---|
| `platform_admin` | all | Create organizations, manage any store or user |
| `org_admin` | whole org | Central admin: stores, settings, users, modules, inventory, analytics, user audit |
| `security_admin` | whole org | Watchlist management (later slice), read incidents |
| `regional_manager` | listed stores | Analytics, incidents (read, mark recovered), inventory, modules |
| `store_manager` | listed stores | Same as regional manager for their store |
| `monitor` | listed stores or `*` | Confirm subject, false alarm, no theft, **Stolen**, recovered, close |
| `staff` | listed stores | Tag and release modules, pallet mode, inventory search, read incidents, mark recovered |
| `police` | listed stores | Read shared incidents, mark recovered |

The permission table is `GRANTS` in `src/domain/rbac.ts`. Only `monitor` can press Stolen. An org admin cannot grant `platform_admin`.

## Central admin API

| Route | Who |
|---|---|
| `POST /orgs` | platform_admin |
| `GET /orgs/{orgId}/stores` | anyone with store:read (filtered to their scope) |
| `POST /orgs/{orgId}/stores` | org_admin |
| `GET /stores/{storeId}`, `PATCH /stores/{storeId}` | read: store roles; update: org_admin |
| `POST /orgs/{orgId}/users` | org_admin (invites by email, no roles until granted) |
| `GET /orgs/{orgId}/users/{username}` | org_admin |
| `PUT /orgs/{orgId}/users/{username}/access` | org_admin: `{ roles, stores }` |
| `GET /orgs/{orgId}/analytics/users` | org_admin: permission audit |

Access changes take effect at the user's next sign-in or token refresh (ID tokens last 60 minutes).

## Per-store settings and legal defaults

| Setting | Default | Rule |
|---|---|---|
| `faceMode` | `off` in IL, TX, WA, CO, NY, OR, CA; `capture` elsewhere | `match` is refused in IL |
| `watchlistEnabled` | false | Needs `faceMode: match`; refused in IL |
| `plateReadsEnabled` | false | |
| `decisionWindowHours` | 24 | 1 to 72 (staging hard-expires at 72 h) |
| `evidenceRetentionDays` | 365 | 30 to 3650 |
| `customerAlertsEnabled` | false | Large-format stores only; always human-approved |
| `ackTimeoutSeconds` | 60 | 15 to 600 |

These defaults are an engineering summary for counsel, not legal advice.
