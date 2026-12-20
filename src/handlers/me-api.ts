import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, body, json, pathParam, router } from '../lib/http.js';
import { DEFAULT_PREFERENCES, mergePreferences, PreferencesError, type NotificationPreferences } from '../domain/preferences.js';
import { canAccessOrg, canAccessStore, clearanceOf, hasPermission } from '../domain/rbac.js';
import { SESSION_RULES } from '../domain/session-policy.js';
import type { IncidentRecord } from '../domain/incident.js';
import type { StoreRecord } from '../domain/store.js';

/**
 * Per-user settings and the evidence locker list.
 *
 *   GET /me                              who am I: roles, org, stores, clearance and its session rule
 *   GET /me/preferences                  notification preferences (defaults if never set)
 *   PUT /me/preferences                  partial update
 *   GET /orgs/{orgId}/evidence?storeId=  committed cases: manifest hash, file and clip counts, retention, CAD status
 */
export const handler = router({
  'GET /me': async (_event, p) => {
    const clearance = clearanceOf(p.roles) ?? null;
    // The app uses the session rule to require passkey enrolment (L4, L5) and to sign out when idle.
    return json(200, { sub: p.sub, orgId: p.orgId ?? null, roles: p.roles, stores: p.stores, clearance, session: clearance ? SESSION_RULES[clearance] : null });
  },

  'GET /me/preferences': async (_event, p) => json(200, await load(p.sub)),

  'PUT /me/preferences': async (event, p) => {
    const current = await load(p.sub);
    let next: NotificationPreferences;
    try {
      next = mergePreferences(current, body<Partial<NotificationPreferences>>(event), p.roles);
    } catch (err) {
      if (err instanceof PreferencesError) throw new HttpError(400, err.message);
      throw err;
    }
    await ddb.send(new PutCommand({ TableName: tables.userPrefs, Item: { sub: p.sub, preferences: next, updatedAt: Date.now() } }));
    return json(200, next);
  },

  'GET /orgs/{orgId}/evidence': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    if (!canAccessOrg(p, orgId) || !hasPermission(p, 'incident:read')) throw new HttpError(404, 'organization not found');
    const stores = (await queryAll<StoreRecord>({ TableName: tables.stores, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId } }))
      .filter((s) => canAccessStore(p, s))
      .filter((s) => !event.queryStringParameters?.storeId || s.storeId === event.queryStringParameters.storeId);
    const cases = [];
    for (const s of stores) {
      const items = await queryAll<IncidentRecord & Record<string, unknown>>({
        TableName: tables.incidents,
        IndexName: 'StoreIndex',
        KeyConditionExpression: 'storeId = :s',
        FilterExpression: 'committed = :t',
        ExpressionAttributeValues: { ':s': s.storeId, ':t': true },
        ScanIndexForward: false,
      });
      for (const i of items) {
        cases.push({
          incidentId: i.incidentId,
          storeId: i.storeId,
          storeName: s.name,
          state: i.state,
          openedAt: i.openedAt,
          committedAt: i.stolen?.at,
          moduleIds: i.moduleIds,
          items: i.stolen?.itemsTaken ?? [],
          manifestDigest: i.manifestDigest ?? null,
          evidenceFiles: i.evidenceFiles ?? 0,
          evidenceClips: i.evidenceClips ?? 0,
          retainUntil: i.retainUntil ?? null,
          cadStatus: i.cadStatus ?? 'pending_integration',
          cadExportedAt: i.cadExportedAt ?? null,
        });
      }
    }
    cases.sort((a, b) => (b.committedAt ?? 0) - (a.committedAt ?? 0));
    return json(200, { cases: cases.slice(0, 500) });
  },
});

async function load(sub: string): Promise<NotificationPreferences> {
  const res = await ddb.send(new GetCommand({ TableName: tables.userPrefs, Key: { sub } }));
  return { ...DEFAULT_PREFERENCES, ...((res.Item?.preferences as Partial<NotificationPreferences>) ?? {}) };
}
