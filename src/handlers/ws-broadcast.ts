import type { EventBridgeEvent } from 'aws-lambda';
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { getStore } from '../lib/stores.js';
import { log } from '../lib/log.js';
import { canAccessStore, hasPermission, isRole, type Permission, type Principal } from '../domain/rbac.js';

let client: ApiGatewayManagementApiClient | undefined;

interface Connection {
  connectionId: string;
  sub: string;
  orgId: string;
  roles: string[];
  stores: string[];
  expiresAt: number;
}

/** Which permission a client needs to receive each event type. */
const NEEDS: Record<string, Permission> = {
  // Keep-distance notices go to floor staff, who have store:read but no video.
  'kinga.incidents:Keep Distance Notice': 'store:read',
  'kinga.incidents': 'incident:read',
  'kinga.modules': 'module:read',
  'kinga.transfers': 'store:read',
  'kinga.gateways': 'store:read',
};

/**
 * Realtime push. EventBridge routes incident, battery and transfer events here; each is sent to
 * every open connection in the same organization whose role and store scope allow it. Messages
 * carry the same media-free detail as the bus (no faces, names or plates).
 */
export async function handler(event: EventBridgeEvent<string, Record<string, unknown>>) {
  const d = event.detail ?? {};
  const storeIds = [d.storeId, d.fromStoreId, d.toStoreId].filter((s): s is string => typeof s === 'string');
  let orgId = typeof d.orgId === 'string' ? d.orgId : undefined;
  if (!orgId && storeIds[0]) orgId = (await getStore(storeIds[0]))?.orgId;
  if (!orgId) {
    log('warn', 'broadcast without org', { source: event.source, type: event['detail-type'] });
    return { sent: 0 };
  }
  const perm = NEEDS[`${event.source}:${event['detail-type']}`] ?? NEEDS[event.source] ?? 'store:read';
  const conns = await queryAll<Connection>({ TableName: tables.connections, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId } });
  const nowSec = Math.floor(Date.now() / 1000);
  // Alarm alerts name their recipients (shift roster, watchers, escalation tier): only they get it.
  const only = Array.isArray(d.recipients) ? new Set(d.recipients.filter((s): s is string => typeof s === 'string')) : undefined;
  const targets = conns.filter((c) => {
    if (c.expiresAt < nowSec) return false;
    if (only && !only.has(c.sub)) return false;
    const p: Principal = { sub: c.sub, orgId: c.orgId, roles: c.roles.filter(isRole), stores: c.stores };
    if (!hasPermission(p, perm)) return false;
    return storeIds.length === 0 || storeIds.some((storeId) => canAccessStore(p, { storeId, orgId: orgId! }));
  });

  client ??= new ApiGatewayManagementApiClient({ endpoint: env('WS_ENDPOINT') });
  const { recipients: _r, push: _p, ...shown } = d;
  const data = Buffer.from(JSON.stringify({ type: event['detail-type'], source: event.source, at: event.time, detail: shown }));
  let sent = 0;
  await Promise.all(
    targets.map(async (c) => {
      try {
        await client!.send(new PostToConnectionCommand({ ConnectionId: c.connectionId, Data: data }));
        sent++;
      } catch (err) {
        if ((err as { name?: string }).name === 'GoneException') {
          await ddb.send(new DeleteCommand({ TableName: tables.connections, Key: { connectionId: c.connectionId } }));
        } else {
          log('warn', 'push failed', { connectionId: c.connectionId, error: (err as Error).message });
        }
      }
    }),
  );
  return { sent, candidates: conns.length };
}
