import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events } from './aws.js';
import { tables } from './env.js';
import { isConditionalFailure } from './ddb-util.js';
import { log } from './log.js';
import { pushFeed } from './feed.js';
import { heardAt, type TransferRecord } from '../domain/transfer.js';
import type { DeviceRecord } from '../domain/types.js';

export async function getTransfer(transferId: string): Promise<TransferRecord | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: tables.transfers, Key: { transferId }, ConsistentRead: true }));
  return res.Item as TransferRecord | undefined;
}

/**
 * Called when gateways at `storeId` hear a module that is in transit. Heard at the destination:
 * the module arrives automatically. Heard at a third store: it is flagged misrouted and the
 * monitor is alerted.
 */
export async function noteHeard(device: DeviceRecord, storeId: string, now: number): Promise<'arrived' | 'misrouted' | 'unchanged'> {
  if (!device.transferId || storeId === device.storeId) return 'unchanged';
  for (let attempt = 0; attempt < 3; attempt++) {
    const t = await getTransfer(device.transferId);
    if (!t) return 'unchanged';
    const r = heardAt(t, device.moduleId, storeId, now);
    if (!r.changed) return 'unchanged';
    const allArrived = Object.values(t.modules).every((m) => m.status === 'arrived');
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tables.transfers,
          Key: { transferId: t.transferId },
          UpdateExpression: `SET modules = :m, version = :v${allArrived ? ', #st = :received, closedAt = :now REMOVE openShard' : ''}`,
          ConditionExpression: 'version = :old',
          ExpressionAttributeNames: allArrived ? { '#st': 'state' } : undefined,
          ExpressionAttributeValues: { ':m': t.modules, ':v': t.version + 1, ':old': t.version, ...(allArrived ? { ':received': 'RECEIVED', ':now': now } : {}) },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) continue;
      throw err;
    }
    if (r.status === 'arrived') {
      await moveModules([device.moduleId], t);
      await pushFeed(t.toStoreId, 'transit', `Module ${device.moduleId} arrived from store ${t.fromStoreId}${allArrived ? '; transfer complete' : ''}`, { transferId: t.transferId, moduleId: device.moduleId }, now);
    } else {
      await pushFeed(storeId, 'transit', `Module ${device.moduleId} from transfer ${t.transferId} heard at the wrong store`, { transferId: t.transferId, moduleId: device.moduleId }, now);
      await transitEvent('Transfer Module Misrouted', t, { moduleId: device.moduleId, heardAtStoreId: storeId });
    }
    log('info', 'transit module heard', { transferId: t.transferId, moduleId: device.moduleId, status: r.status, storeId });
    return r.status === 'arrived' ? 'arrived' : 'misrouted';
  }
  return 'unchanged';
}

export async function markTampered(device: DeviceRecord, now: number) {
  if (!device.transferId) return;
  await ddb
    .send(
      new UpdateCommand({
        TableName: tables.transfers,
        Key: { transferId: device.transferId },
        UpdateExpression: 'SET modules.#m = :v',
        ExpressionAttributeNames: { '#m': device.moduleId },
        ExpressionAttributeValues: { ':v': { status: 'tampered', at: now } },
        ConditionExpression: 'attribute_exists(modules.#m)',
      }),
    )
    .catch((err) => {
      if (!isConditionalFailure(err)) throw err;
    });
}

export async function transitEvent(detailType: string, t: Pick<TransferRecord, 'transferId' | 'orgId' | 'fromStoreId' | 'toStoreId'>, extra: Record<string, unknown> = {}) {
  await events.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: 'kinga.transfers',
          DetailType: detailType,
          EventBusName: process.env.EVENT_BUS_NAME,
          Detail: JSON.stringify({ transferId: t.transferId, orgId: t.orgId, fromStoreId: t.fromStoreId, toStoreId: t.toStoreId, ...extra }),
        },
      ],
    }),
  );
}

/** Arrived modules now belong to the destination store, stay armed, and rejoin the watchdog. */
export async function moveModules(moduleIds: readonly string[], t: Pick<TransferRecord, 'transferId' | 'toStoreId'>) {
  const now = Date.now();
  for (const moduleId of moduleIds) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: tables.devices,
          Key: { moduleId },
          UpdateExpression: 'SET storeId = :to, armedShard = :shard, lastHeartbeatAt = :now REMOVE transferId, zone, displayId, cameraIds',
          ConditionExpression: 'transferId = :t',
          ExpressionAttributeValues: { ':to': t.toStoreId, ':shard': 'ARMED', ':now': now, ':t': t.transferId },
        }),
      )
      .catch((err) => {
        if (!isConditionalFailure(err)) throw err;
      });
  }
}

