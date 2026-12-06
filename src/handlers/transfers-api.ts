import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { getDevice } from '../lib/devices.js';
import { appendChained } from '../lib/chain.js';
import { moveModules } from '../lib/transit.js';
import { orgStream } from '../domain/audit.js';
import { canAccessOrg, type Principal } from '../domain/rbac.js';
import { receive, transferSummary, validateNewTransfer, TransferError, type TransferRecord } from '../domain/transfer.js';
import type { DeviceRecord } from '../domain/types.js';

/**
 * Secure transfer protocol for tagged inventory moving between stores.
 *
 *   POST /orgs/{orgId}/transfers                      { fromStoreId, toStoreId, moduleIds[], expectedArrivalAt, carrier?, reference? }
 *   GET  /orgs/{orgId}/transfers?state=IN_TRANSIT     list
 *   GET  /transfers/{transferId}                      detail with per-module status
 *   POST /transfers/{transferId}/receive              { moduleIds[], final?: boolean } receiving scan at the destination
 *   POST /transfers/{transferId}/cancel               before departure mistakes; modules return to the source store
 */
export const handler = router({
  'POST /orgs/{orgId}/transfers': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
    const req = body<{ fromStoreId?: string; toStoreId?: string; moduleIds?: string[]; expectedArrivalAt?: number; carrier?: string; reference?: string }>(event);
    if (!req.fromStoreId || !req.toStoreId) throw new HttpError(400, 'fromStoreId and toStoreId are required');
    const from = await authorizeStore(p, 'transfer:manage', req.fromStoreId);
    const to = await authorizeStore(p, 'store:read', req.toStoreId);
    if (from.orgId !== orgId || to.orgId !== orgId) throw new HttpError(400, 'both stores must be in this organization');
    const now = Date.now();
    const moduleIds = wrap(() => validateNewTransfer({ fromStoreId: from.storeId, toStoreId: to.storeId, moduleIds: req.moduleIds ?? [], expectedArrivalAt: Number(req.expectedArrivalAt), now }));

    const problems: { moduleId: string; error: string }[] = [];
    for (const id of moduleIds) {
      const d = await getDevice(id);
      if (!d || d.storeId !== from.storeId) problems.push({ moduleId: id, error: 'not a module of the source store' });
      else if (!d.armed) problems.push({ moduleId: id, error: 'module is not armed; tag it before shipping' });
      else if (d.openIncidentId) problems.push({ moduleId: id, error: 'module is in an open incident' });
      else if ((d as DeviceRecord & { transferId?: string }).transferId) problems.push({ moduleId: id, error: 'module is already in transit' });
    }
    if (problems.length) return json(409, { error: 'some modules cannot be shipped', problems });

    const transfer: TransferRecord = {
      transferId: ulid(now),
      orgId,
      fromStoreId: from.storeId,
      toStoreId: to.storeId,
      state: 'IN_TRANSIT',
      moduleIds,
      modules: Object.fromEntries(moduleIds.map((id) => [id, { status: 'in_transit' as const }])),
      carrier: req.carrier?.slice(0, 200),
      reference: req.reference?.slice(0, 200),
      createdBy: p.sub,
      createdAt: now,
      departedAt: now,
      expectedArrivalAt: Number(req.expectedArrivalAt),
      openShard: 'OPEN',
      version: 1,
    };
    await ddb.send(new PutCommand({ TableName: tables.transfers, Item: transfer, ConditionExpression: 'attribute_not_exists(transferId)' }));
    // Mark each module in transit; out of the watchdog index so missed heartbeats on the truck are expected.
    for (let i = 0; i < moduleIds.length; i += 100) {
      await ddb
        .send(
          new TransactWriteCommand({
            TransactItems: moduleIds.slice(i, i + 100).map((moduleId) => ({
              Update: {
                TableName: tables.devices,
                Key: { moduleId },
                UpdateExpression: 'SET transferId = :t REMOVE armedShard, heartbeatLostAt',
                ConditionExpression: 'storeId = :s AND armed = :true AND attribute_not_exists(openIncidentId) AND attribute_not_exists(transferId)',
                ExpressionAttributeValues: { ':t': transfer.transferId, ':s': from.storeId, ':true': true },
              },
            })),
          }),
        )
        .catch(async (err) => {
          if (!isConditionalFailure(err)) throw err;
          await cancelTransfer(transfer, p, 'module changed while shipping');
          throw new HttpError(409, 'a module changed while starting the transfer; nothing was shipped');
        });
    }
    await audit(orgId, p, 'transfer_created', { transferId: transfer.transferId, from: from.storeId, to: to.storeId, modules: moduleIds.length });
    return json(201, { ...transfer, summary: transferSummary(transfer) });
  },

  'GET /orgs/{orgId}/transfers': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
    const state = event.queryStringParameters?.state;
    const items = await queryAll<TransferRecord>({
      TableName: tables.transfers,
      IndexName: 'OrgIndex',
      KeyConditionExpression: 'orgId = :o',
      FilterExpression: state ? '#st = :st' : undefined,
      ExpressionAttributeNames: state ? { '#st': 'state' } : undefined,
      ExpressionAttributeValues: { ':o': orgId, ...(state ? { ':st': state } : {}) },
      ScanIndexForward: false,
      Limit: 200,
    });
    const visible: TransferRecord[] = [];
    for (const t of items) {
      if (await canSee(p, t)) visible.push(t);
    }
    return json(200, { transfers: visible.map((t) => ({ ...strip(t), summary: transferSummary(t) })) });
  },

  'GET /transfers/{transferId}': async (event, p) => {
    const t = await loadTransfer(pathParam(event, 'transferId'), p);
    return json(200, { ...strip(t), summary: transferSummary(t) });
  },

  'POST /transfers/{transferId}/receive': async (event, p) => {
    const t = await loadTransfer(pathParam(event, 'transferId'), p);
    // Receiving staff at the destination can scan in; closing as final needs a manager there.
    const req = body<{ moduleIds?: string[]; final?: boolean }>(event);
    await authorizeStore(p, req.final ? 'transfer:manage' : 'module:assign', t.toStoreId);
    const now = Date.now();
    const res = wrap(() => receive(t, req.moduleIds ?? [], now, Boolean(req.final)));
    const newlyArrived = res.arrivedIds.filter((id) => t.modules[id]?.status !== 'arrived');
    await saveTransfer(t, { modules: res.modules, state: res.state, closedAt: res.state === 'IN_TRANSIT' ? undefined : now });
    await moveModules(newlyArrived, t);
    if (res.state !== 'IN_TRANSIT') await clearTransit(Object.keys(res.modules).filter((id) => res.modules[id]!.status !== 'arrived'), t);
    await audit(t.orgId, p, 'transfer_received', { transferId: t.transferId, state: res.state, arrived: newlyArrived.length, unexpected: res.unexpected });
    return json(200, { transferId: t.transferId, state: res.state, unexpected: res.unexpected, summary: transferSummary({ ...t, modules: res.modules }) });
  },

  'POST /transfers/{transferId}/cancel': async (event, p) => {
    const t = await loadTransfer(pathParam(event, 'transferId'), p);
    await authorizeStore(p, 'transfer:manage', t.fromStoreId);
    if (t.state !== 'IN_TRANSIT') throw new HttpError(409, `transfer is ${t.state}`);
    await cancelTransfer(t, p, body<{ reason?: string }>(event).reason ?? 'cancelled');
    return json(200, { transferId: t.transferId, state: 'CANCELLED' });
  },
});

async function loadTransfer(transferId: string, p: Principal): Promise<TransferRecord> {
  const res = await ddb.send(new GetCommand({ TableName: tables.transfers, Key: { transferId } }));
  const t = res.Item as TransferRecord | undefined;
  if (!t || !(await canSee(p, t))) throw new HttpError(404, 'transfer not found');
  return t;
}

async function canSee(p: Principal, t: TransferRecord): Promise<boolean> {
  for (const storeId of [t.fromStoreId, t.toStoreId]) {
    try {
      await authorizeStore(p, 'store:read', storeId);
      return true;
    } catch {
      /* try the other end */
    }
  }
  return false;
}

async function saveTransfer(t: TransferRecord, patch: Partial<TransferRecord>) {
  const closing = patch.state && patch.state !== 'IN_TRANSIT';
  await ddb
    .send(
      new UpdateCommand({
        TableName: tables.transfers,
        Key: { transferId: t.transferId },
        UpdateExpression: `SET modules = :m, #st = :s, version = :v${patch.closedAt ? ', closedAt = :c' : ''}${closing ? ' REMOVE openShard' : ''}`,
        ConditionExpression: 'version = :old',
        ExpressionAttributeNames: { '#st': 'state' },
        ExpressionAttributeValues: { ':m': patch.modules ?? t.modules, ':s': patch.state ?? t.state, ':v': t.version + 1, ':old': t.version, ...(patch.closedAt ? { ':c': patch.closedAt } : {}) },
      }),
    )
    .catch((err) => {
      if (isConditionalFailure(err)) throw new HttpError(409, 'transfer changed; refresh and retry');
      throw err;
    });
}

/** Modules that did not arrive stay with their source store record but leave transit, back in the watchdog. */
async function clearTransit(moduleIds: readonly string[], t: Pick<TransferRecord, 'transferId'>) {
  for (const moduleId of moduleIds) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: tables.devices,
          Key: { moduleId },
          UpdateExpression: 'SET armedShard = :shard REMOVE transferId',
          ConditionExpression: 'transferId = :t',
          ExpressionAttributeValues: { ':shard': 'ARMED', ':t': t.transferId },
        }),
      )
      .catch((err) => {
        if (!isConditionalFailure(err)) throw err;
      });
  }
}

async function cancelTransfer(t: TransferRecord, p: Principal, reason: string) {
  await ddb.send(
    new UpdateCommand({
      TableName: tables.transfers,
      Key: { transferId: t.transferId },
      UpdateExpression: 'SET #st = :c, closedAt = :now, cancelReason = :r REMOVE openShard',
      ExpressionAttributeNames: { '#st': 'state' },
      ExpressionAttributeValues: { ':c': 'CANCELLED', ':now': Date.now(), ':r': reason.slice(0, 500) },
    }),
  );
  await clearTransit(t.moduleIds, t);
  await audit(t.orgId, p, 'transfer_cancelled', { transferId: t.transferId, reason });
}

async function audit(orgId: string, p: Principal, action: string, detail: Record<string, unknown>) {
  await appendChained(orgStream(orgId), { actor: p.sub, action, ...detail });
}

function strip(t: TransferRecord) {
  const { openShard: _o, ...rest } = t;
  return rest;
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TransferError) throw new HttpError(err.status, err.message);
    throw err;
  }
}
