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
| `org_admin` | whole org | Central admin: stores, settings, users, modules, inventory, analytics, audit log, OTA, transfers |
| `auditor` | whole org | Read-only audit log (clearance: Auditor) |
| `regional_manager` | listed stores | Analytics, incidents (read, mark recovered), inventory, modules, transfers |
| `store_manager` | listed stores | Same as regional manager for their store (transfers out of it, final receipt into it) |
| `monitor` | listed stores or `*` | Confirm subject, false alarm, no theft, **Stolen**, recovered, close |
| `staff` | listed stores | Tag and release modules, pallet mode, inventory search, receiving scans, read incidents, mark recovered |
| `police` | listed stores | Read shared incidents, mark recovered |

The permission table is `GRANTS` in `src/domain/rbac.ts`. Only `monitor` can press Stolen. An org admin cannot grant `platform_admin`.

## Central admin API

| Route | Who |
|---|---|
| `POST /orgs` | platform_admin |
| `GET /orgs/{orgId}/stores` | anyone with store:read (filtered to their scope) |
| `POST /orgs/{orgId}/stores` | org_admin |
| `GET /stores/{storeId}`, `PATCH /stores/{storeId}` | read: store roles; update: org_admin |
| `POST /orgs/{orgId}/users` | org_admin: `{ email, username? }`. Username defaults to the part before @; users sign in with either. No roles until granted |
| `GET /orgs/{orgId}/users/{username}` | org_admin |
| `PUT /orgs/{orgId}/users/{username}/access` | org_admin: `{ roles, stores }` |
| `GET /orgs/{orgId}/analytics/users` | org_admin: permission audit |

Access changes take effect at the user's next sign-in or token refresh (ID tokens last 60 minutes).

## Per-store settings and legal defaults

| Setting | Default | Rule |
|---|---|---|
| `faceMode` | `off` in IL, TX, WA, CO, NY, OR, CA; `capture` elsewhere | `off` or `capture` only; `match` (facial recognition) is refused everywhere |
| `plateReadsEnabled` | false | |
| `decisionWindowHours` | 24 | 1 to 72 (staging hard-expires at 72 h) |
| `evidenceRetentionDays` | 365 | 30 to 3650 |
| `customerAlertsEnabled` | false | Large-format stores only; always human-approved |
| `ackTimeoutSeconds` | 60 | 15 to 600 |
| `videoBufferDays` | 7 | 1 to 30; only a confirmed Stolen preserves footage |
| `cadFormat` | `eido` | `eido` or `text` |
| `cadEndpointUrl`, `cadSecretArn`, `cadAgencyName` | unset | HTTPS only; the secret (under `kinga/cad/`) signs pushes with HMAC-SHA256 |

These defaults are an engineering summary for counsel, not legal advice.

## Clearance levels

Roles map onto the clearance ladder in the final app and security spec (`clearanceOf` in `src/domain/rbac.ts`). A user's level is the highest of their roles.

| Clearance | Roles |
| --- | --- |
| L5 Owner | `platform_admin`, `org_admin` |
| L4 Regional | `regional_manager` |
| L3 Store manager | `store_manager` |
| L2 Loss prevention | `monitor` (can use Watch Mode) |
| L1 Associate | `staff` |
| Law enforcement | `police` (per-case access) |
| Auditor | `auditor` (read-only audit log) |
