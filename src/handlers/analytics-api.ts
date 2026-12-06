import { ListUsersInGroupCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { env, tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, json, pathParam, router, listClaim, type ApiEvent } from '../lib/http.js';
import { authorize, canAccessOrg, visibleStores, ROLES, type Principal } from '../domain/rbac.js';
import {
  falseAlarmRate,
  handoffs,
  incidentMetrics,
  meshTopology,
  moduleHealth,
  recoveredAssets,
  type GatewayRecord,
  type Tombstone,
} from '../domain/analytics.js';
import type { IncidentRecord } from '../domain/incident.js';
import type { StoreRecord } from '../domain/store.js';
import type { DeviceRecord } from '../domain/types.js';

const cognito = new CognitoIdentityProviderClient({});
const DAY = 86_400_000;

/**
 * Analytics hub for the admin dashboard. Every endpoint aggregates across the stores the caller
 * can see (org admins: all stores; regional managers: their stores; store managers: their store),
 * optionally narrowed with ?storeId=. The dashboard polls these; a push channel comes later.
 *
 *   GET /orgs/{orgId}/analytics/overview?days=30   incident metrics, false alarm rate, module & gateway health
 *   GET /orgs/{orgId}/analytics/handoffs           Stolen cases handed to police, live tracking flag
 *   GET /orgs/{orgId}/analytics/recovered?days=90  recovered assets log with value
 *   GET /orgs/{orgId}/analytics/mesh?storeId=      gateway mesh topology and packet loss for one store
 *   GET /orgs/{orgId}/analytics/users              permission audit: every account and its roles/stores
 *
 * Pilot-scale implementation: queries per store. Move to a DynamoDB Streams aggregate table before
 * an organization passes a few hundred stores.
 */
export const handler = router({
  'GET /orgs/{orgId}/analytics/overview': async (event, p) => {
    const { stores } = await scope(event, p);
    const days = clampDays(event, 30);
    const since = Date.now() - days * DAY;
    const [incidents, tombstones, devices, gateways] = await Promise.all([
      forStores(stores, (s) => incidentsSince(s, since)),
      forStores(stores, (s) => tombstonesSince(s, since)),
      forStores(stores, devicesOf),
      forStores(stores, gatewaysOf),
    ]);
    const metrics = incidentMetrics(incidents);
    return json(200, {
      generatedAt: Date.now(),
      days,
      storeCount: stores.length,
      incidents: metrics,
      falseAlarms: falseAlarmRate(tombstones, metrics.verifiedTheft),
      health: moduleHealth(devices, gateways, Date.now()),
      perStore: stores.map((s) => {
        const m = incidentMetrics(incidents.filter((i) => i.storeId === s.storeId));
        return { storeId: s.storeId, name: s.name, activeUnacknowledged: m.activeUnacknowledged, temporary: m.temporary, verifiedTheft: m.verifiedTheft };
      }),
    });
  },

  'GET /orgs/{orgId}/analytics/handoffs': async (event, p) => {
    const { stores } = await scope(event, p);
    const incidents = await forStores(stores, (s) => incidentsSince(s, 0, 'STOLEN'));
    return json(200, { handoffs: handoffs(incidents) });
  },

  'GET /orgs/{orgId}/analytics/recovered': async (event, p) => {
    const { stores } = await scope(event, p);
    const since = Date.now() - clampDays(event, 90) * DAY;
    const incidents = await forStores(stores, (s) => incidentsSince(s, since, 'RECOVERED'));
    return json(200, recoveredAssets(incidents));
  },

  'GET /orgs/{orgId}/analytics/mesh': async (event, p) => {
    const { stores } = await scope(event, p);
    if (!event.queryStringParameters?.storeId) throw new HttpError(400, 'storeId is required');
    const gateways = await forStores(stores, gatewaysOf);
    return json(200, meshTopology(gateways, Date.now()));
  },

  'GET /orgs/{orgId}/analytics/users': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
    authorize(p, 'audit:read');
    const pool = env('USER_POOL_ID');
    const users = new Map<string, { username: string; email?: string; enabled?: boolean; status?: string; lastModified?: string; roles: string[]; stores: string[] }>();
    for (const role of ROLES) {
      let NextToken: string | undefined;
      do {
        const res = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: pool, GroupName: role, NextToken, Limit: 60 }));
        for (const u of res.Users ?? []) {
          const attr = (n: string) => u.Attributes?.find((a) => a.Name === n)?.Value;
          if (attr('custom:orgId') !== orgId) continue;
          const row = users.get(u.Username!) ?? {
            username: u.Username!,
            email: attr('email'),
            enabled: u.Enabled,
            status: u.UserStatus,
            lastModified: u.UserLastModifiedDate?.toISOString(),
            roles: [],
            stores: listClaim(attr('custom:stores')),
          };
          row.roles.push(role);
          users.set(u.Username!, row);
        }
        NextToken = res.NextToken;
      } while (NextToken);
    }
    const list = [...users.values()].sort((a, b) => a.username.localeCompare(b.username));
    const count = (r: string) => list.filter((u) => u.roles.includes(r) && u.enabled !== false).length;
    return json(200, {
      summary: {
        administrators: count('org_admin'),
        regionalManagers: count('regional_manager'),
        storeOperators: count('store_manager') + count('staff'),
        monitors: count('monitor'),
        disabled: list.filter((u) => u.enabled === false).length,
        orgWideStoreAccess: list.filter((u) => u.stores.includes('*')).length,
      },
      users: list,
    });
  },
});

async function scope(event: ApiEvent, p: Principal): Promise<{ stores: StoreRecord[] }> {
  const orgId = pathParam(event, 'orgId');
  if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
  authorize(p, 'analytics:read');
  const all = await queryAll<StoreRecord>({
    TableName: tables.stores,
    IndexName: 'OrgIndex',
    KeyConditionExpression: 'orgId = :o',
    ExpressionAttributeValues: { ':o': orgId },
  });
  let stores = visibleStores(p, all);
  const only = event.queryStringParameters?.storeId;
  if (only) {
    stores = stores.filter((s) => s.storeId === only);
    if (!stores.length) throw new HttpError(404, 'store not found');
  }
  return { stores };
}

async function forStores<T>(stores: readonly StoreRecord[], fn: (storeId: string) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < stores.length; i += 10) {
    const batch = await Promise.all(stores.slice(i, i + 10).map((s) => fn(s.storeId)));
    for (const b of batch) out.push(...b);
  }
  return out;
}

function incidentsSince(storeId: string, since: number, state?: string) {
  return queryAll<IncidentRecord>({
    TableName: tables.incidents,
    IndexName: 'StoreIndex',
    KeyConditionExpression: 'storeId = :s AND openedAt >= :since',
    FilterExpression: state ? '#st = :state' : undefined,
    ExpressionAttributeNames: state ? { '#st': 'state' } : undefined,
    ExpressionAttributeValues: { ':s': storeId, ':since': since, ...(state ? { ':state': state } : {}) },
  });
}

function tombstonesSince(storeId: string, since: number) {
  return queryAll<Tombstone>({
    TableName: tables.tombstones,
    IndexName: 'StoreIndex',
    KeyConditionExpression: 'storeId = :s AND purgedAt >= :since',
    ExpressionAttributeValues: { ':s': storeId, ':since': since },
  });
}

function devicesOf(storeId: string) {
  return queryAll<DeviceRecord>({
    TableName: tables.devices,
    IndexName: 'StoreIndex',
    KeyConditionExpression: 'storeId = :s',
    ExpressionAttributeValues: { ':s': storeId },
  });
}

function gatewaysOf(storeId: string) {
  return queryAll<GatewayRecord>({
    TableName: tables.gateways,
    IndexName: 'StoreIndex',
    KeyConditionExpression: 'storeId = :s',
    ExpressionAttributeValues: { ':s': storeId },
  });
}

function clampDays(event: ApiEvent, dflt: number) {
  const d = Number(event.queryStringParameters?.days ?? dflt);
  return Number.isFinite(d) ? Math.min(365, Math.max(1, Math.floor(d))) : dflt;
}
