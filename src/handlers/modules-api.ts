import { createPublicKey } from 'node:crypto';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { getDevice } from '../lib/devices.js';
import { AssignmentError, checkAssignable, checkItem, checkPallet, newAssignment } from '../domain/assignment.js';
import { formatBatteryLife } from '../domain/battery.js';
import type { Assignment, DeviceRecord, InventoryItem, Tier } from '../domain/types.js';

/**
 * Module setup API used by the staff app.
 *
 *   POST /stores/{storeId}/modules                         register a module (admin, at install)
 *   GET  /stores/{storeId}/modules                         fleet view, lowest battery first
 *   POST /stores/{storeId}/modules/{moduleId}/assign       tag one module: { sku } or { sku: null } to arm unassigned
 *   POST /stores/{storeId}/pallets                         pallet save: { sku, moduleIds[] }, all or nothing
 *   POST /stores/{storeId}/modules/{moduleId}/release      disarm and close the assignment (checkout / removal)
 */
export const handler = router({
  'POST /stores/{storeId}/modules': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'module:register', storeId);
    const req = body<{ moduleId?: string; tier?: Tier; publicKey?: string; displayId?: string; zone?: string; cameraIds?: string[]; ratedLifeDays?: number }>(event);
    const moduleId = req.moduleId?.trim();
    if (!moduleId || !/^[A-Za-z0-9_-]{1,64}$/.test(moduleId)) throw new HttpError(400, 'moduleId is required');
    if (req.tier !== 'standard' && req.tier !== 'premium') throw new HttpError(400, 'tier must be standard or premium');
    if (!req.publicKey || !isEd25519Spki(req.publicKey)) throw new HttpError(400, 'publicKey must be a base64 DER Ed25519 public key');
    const device: DeviceRecord = {
      moduleId,
      storeId,
      tier: req.tier,
      publicKey: req.publicKey,
      displayId: req.displayId,
      zone: req.zone,
      cameraIds: req.cameraIds,
      armed: false,
      ratedLifeDays: req.ratedLifeDays,
      installedAt: Date.now(),
    };
    await ddb
      .send(new PutCommand({ TableName: tables.devices, Item: device, ConditionExpression: 'attribute_not_exists(moduleId)' }))
      .catch((err) => {
        if (isConditionalFailure(err)) throw new HttpError(409, 'module already registered');
        throw err;
      });
    const { publicKey: _pk, ...rest } = device;
    return json(201, rest);
  },

  'GET /stores/{storeId}/modules': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'module:read', storeId);
    const devices = await queryAll<DeviceRecord>({
      TableName: tables.devices,
      IndexName: 'StoreIndex',
      KeyConditionExpression: 'storeId = :s',
      ExpressionAttributeValues: { ':s': storeId },
    });
    const rows = devices
      .map((d) => ({
        moduleId: d.moduleId,
        tier: d.tier,
        displayId: d.displayId,
        zone: d.zone,
        armed: d.armed,
        assigned: Boolean(d.currentAssignmentId),
        inIncident: Boolean(d.openIncidentId),
        lastHeartbeatAt: d.lastHeartbeatAt,
        batteryPct: d.batteryPct,
        estimatedLifeDays: d.estimatedLifeDays,
        trackingReserveOk: d.trackingReserveOk,
        battery: d.batteryPct !== undefined && d.estimatedLifeDays !== undefined ? formatBatteryLife({ pct: d.batteryPct, remainingDays: d.estimatedLifeDays }) : undefined,
      }))
      .sort((a, b) => (a.batteryPct ?? 101) - (b.batteryPct ?? 101));
    return json(200, { modules: rows });
  },

  'POST /stores/{storeId}/modules/{moduleId}/assign': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const moduleId = pathParam(event, 'moduleId');
    await authorizeStore(p, 'module:assign', storeId);
    const req = body<{ sku?: string | null }>(event);
    const device = checkAssignable(await getDevice(moduleId), moduleId, storeId);
    const now = Date.now();

    if (!req.sku) {
      // Armed with no item: still alerts, reports show module and display only.
      await ddb.send(new UpdateCommand({ TableName: tables.devices, Key: { moduleId }, ...armUpdate(device, now) }));
      return json(200, { moduleId, armed: true, assignment: null });
    }
    const item = checkItem(await getItem(storeId, req.sku), req.sku);
    const assignment = newAssignment({ assignmentId: ulid(now), moduleId, storeId, sku: item.sku, assignedBy: p.sub, now });
    await ddb
      .send(new TransactWriteCommand({ TransactItems: assignOps(device, assignment, now) }))
      .catch(mapTxError);
    return json(200, { moduleId, armed: true, assignment, item: { sku: item.sku, description: item.description } });
  },

  'POST /stores/{storeId}/pallets': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'module:assign', storeId);
    const req = body<{ sku?: string; moduleIds?: string[] }>(event);
    if (!req.sku) throw new HttpError(400, 'sku is required');
    const moduleIds = checkPallet(req.moduleIds ?? []);
    const item = checkItem(await getItem(storeId, req.sku), req.sku);
    const now = Date.now();
    const palletSessionId = ulid(now);

    // Validate everything first so staff see every problem module at once.
    const problems: { moduleId: string; error: string }[] = [];
    const devices: DeviceRecord[] = [];
    for (const id of moduleIds) {
      try {
        devices.push(checkAssignable(await getDevice(id), id, storeId));
      } catch (err) {
        if (err instanceof AssignmentError) problems.push({ moduleId: id, error: err.message });
        else throw err;
      }
    }
    if (problems.length) return json(409, { error: 'some modules cannot be tagged', problems });

    const assignments = devices.map((d) =>
      newAssignment({ assignmentId: ulid(now), moduleId: d.moduleId, storeId, sku: item.sku, assignedBy: p.sub, now, palletSessionId }),
    );
    // Two writes per module; 50 modules = 100 items, the DynamoDB transaction limit. All or nothing.
    await ddb
      .send(new TransactWriteCommand({ TransactItems: devices.flatMap((d, i) => assignOps(d, assignments[i]!, now)) }))
      .catch(mapTxError);
    return json(200, { palletSessionId, sku: item.sku, description: item.description, count: devices.length, label: `${devices.length} modules: ${item.description}` });
  },

  'POST /stores/{storeId}/modules/{moduleId}/release': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const moduleId = pathParam(event, 'moduleId');
    await authorizeStore(p, 'module:assign', storeId);
    const device = await getDevice(moduleId);
    if (!device || device.storeId !== storeId) throw new HttpError(404, 'module not found');
    if (device.openIncidentId) throw new HttpError(409, 'module is part of an open incident; the monitor must resolve it first');
    const now = Date.now();
    const ops: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']> = [
      {
        Update: {
          TableName: tables.devices,
          Key: { moduleId },
          UpdateExpression: 'SET armed = :f REMOVE armedShard, currentAssignmentId, heartbeatLostAt',
          ConditionExpression: 'attribute_not_exists(openIncidentId)',
          ExpressionAttributeValues: { ':f': false },
        },
      },
    ];
    if (device.currentAssignmentId) {
      ops.push({
        Update: {
          TableName: tables.assignments,
          Key: { assignmentId: device.currentAssignmentId },
          UpdateExpression: 'SET endedAt = :t, releasedBy = :by',
          ConditionExpression: 'attribute_not_exists(endedAt)',
          ExpressionAttributeValues: { ':t': now, ':by': p.sub },
        },
      });
    }
    await ddb.send(new TransactWriteCommand({ TransactItems: ops })).catch(mapTxError);
    return json(200, { moduleId, armed: false, available: true, closedAssignmentId: device.currentAssignmentId ?? null });
  },
});

function armUpdate(device: DeviceRecord, now: number) {
  return {
    // armedShard + lastHeartbeatAt put the module in the watchdog's sparse index.
    UpdateExpression: 'SET armed = :t, armedShard = :shard, lastHeartbeatAt = if_not_exists(lastHeartbeatAt, :now) REMOVE heartbeatLostAt, stopTrackingAt',
    ConditionExpression: 'attribute_not_exists(currentAssignmentId) AND attribute_not_exists(openIncidentId) AND storeId = :store',
    ExpressionAttributeValues: { ':t': true, ':shard': 'ARMED', ':now': now, ':store': device.storeId },
  };
}

function assignOps(device: DeviceRecord, a: Assignment, now: number) {
  const arm = armUpdate(device, now);
  return [
    { Put: { TableName: tables.assignments, Item: a, ConditionExpression: 'attribute_not_exists(assignmentId)' } },
    {
      Update: {
        TableName: tables.devices,
        Key: { moduleId: device.moduleId },
        UpdateExpression: arm.UpdateExpression.replace('SET ', 'SET currentAssignmentId = :a, '),
        ConditionExpression: arm.ConditionExpression,
        ExpressionAttributeValues: { ...arm.ExpressionAttributeValues, ':a': a.assignmentId },
      },
    },
  ];
}

async function getItem(storeId: string, sku: string) {
  const res = await ddb.send(new GetCommand({ TableName: tables.inventory, Key: { storeId, sku } }));
  return res.Item as InventoryItem | undefined;
}

function mapTxError(err: unknown): never {
  if (isConditionalFailure(err)) throw new HttpError(409, 'a module changed while saving (assigned elsewhere or in an incident); refresh and retry');
  throw err;
}

function isEd25519Spki(b64: string): boolean {
  try {
    return createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}
