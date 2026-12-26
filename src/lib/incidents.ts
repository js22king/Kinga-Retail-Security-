import { GetCommand, PutCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { StartExecutionCommand } from '@aws-sdk/client-sfn';
import { ulid } from 'ulid';
import { ddb, sfn } from './aws.js';
import { env, epochSeconds, tables } from './env.js';
import { isConditionalFailure } from './ddb-util.js';
import { log } from './log.js';
import { getStore } from './stores.js';
import { pushFeed } from './feed.js';
import {
  ACTIVE_STATES,
  DEFAULT_TIMERS,
  dedupKey,
  type IncidentRecord,
  type IncidentState,
} from '../domain/incident.js';
import type { AlertEventType, DeviceRecord, ModuleSnapshot, MerchandiseSnapshot, InventoryItem, Assignment } from '../domain/types.js';

export interface TriggerInput {
  storeId: string;
  zone?: string;
  eventType: AlertEventType;
  source: IncidentRecord['trigger']['source'];
  sourceId: string;
  /** When the trigger came from a module, its registry record. */
  device?: DeviceRecord;
  at: number;
  /** Extra details for the event log (no media). */
  detail?: Record<string, unknown>;
  likelyDeadBattery?: boolean;
}

export interface OpenOrJoinResult {
  incidentId: string;
  created: boolean;
}

export async function getIncident(incidentId: string, consistent = true): Promise<IncidentRecord | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: tables.incidents, Key: { incidentId }, ConsistentRead: consistent }));
  return res.Item as IncidentRecord | undefined;
}

/** Copies the module's location and its currently linked merchandise so later changes never alter this incident. */
export async function snapshotModule(device: DeviceRecord): Promise<ModuleSnapshot> {
  const snap: ModuleSnapshot = {
    moduleId: device.moduleId,
    tier: device.tier,
    displayId: device.displayId,
    zone: device.zone,
    cameraIds: device.cameraIds,
  };
  if (!device.currentAssignmentId) return snap;
  const a = await ddb.send(new GetCommand({ TableName: tables.assignments, Key: { assignmentId: device.currentAssignmentId } }));
  const assignment = a.Item as Assignment | undefined;
  if (!assignment || assignment.endedAt) return snap;
  const i = await ddb.send(new GetCommand({ TableName: tables.inventory, Key: { storeId: assignment.storeId, sku: assignment.sku } }));
  const item = i.Item as InventoryItem | undefined;
  const merchandise: MerchandiseSnapshot = {
    assignmentId: assignment.assignmentId,
    sku: assignment.sku,
    description: item?.description ?? assignment.sku,
    upc: item?.upc,
    unitPrice: item?.unitPrice,
    category: item?.category,
  };
  return { ...snap, merchandise };
}

/**
 * Opens an incident for a trigger, or adds the trigger to one already open:
 *  1. a module that already belongs to an incident (including a Stolen one still tracking) joins it;
 *  2. otherwise a DynamoDB lock on storeId#zone groups triggers within the dedup window, so one grab
 *     does not open five incidents;
 *  3. otherwise a new incident is created and its Step Functions execution started.
 */
export async function openOrJoinIncident(t: TriggerInput): Promise<OpenOrJoinResult> {
  const snapshot = t.device ? await snapshotModule(t.device) : undefined;

  if (t.device?.openIncidentId) {
    const joined = await joinIncident(t.device.openIncidentId, t, snapshot, ['OPEN', 'TRACKING', 'STOLEN']);
    if (joined) return { incidentId: t.device.openIncidentId, created: false };
  }

  const lockKey = dedupKey(t.storeId, t.zone ?? t.device?.zone);
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidateId = ulid(t.at);
    const lock = await acquireLock(lockKey, candidateId, t.at);
    if (lock.acquired) {
      await createIncident(candidateId, t, snapshot);
      return { incidentId: candidateId, created: true };
    }
    if (lock.holder) {
      const joined = await joinIncident(lock.holder, t, snapshot, ['OPEN', 'TRACKING']);
      if (joined) {
        await extendLock(lockKey, lock.holder, t.at);
        return { incidentId: lock.holder, created: false };
      }
      // The incident holding the lock has ended (or never got created); take the lock over.
      const taken = await takeOverLock(lockKey, lock.holder, candidateId, t.at);
      if (taken) {
        await createIncident(candidateId, t, snapshot);
        return { incidentId: candidateId, created: true };
      }
    }
  }
  throw new Error(`could not open or join an incident for ${lockKey}`);
}

async function acquireLock(lockKey: string, incidentId: string, at: number): Promise<{ acquired: boolean; holder?: string }> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: tables.locks,
        Item: lockItem(lockKey, incidentId, at),
        ConditionExpression: 'attribute_not_exists(pk) OR lockUntil < :at',
        ExpressionAttributeValues: { ':at': at },
      }),
    );
    return { acquired: true };
  } catch (err) {
    if (!isConditionalFailure(err)) throw err;
    const res = await ddb.send(new GetCommand({ TableName: tables.locks, Key: { pk: lockKey }, ConsistentRead: true }));
    return { acquired: false, holder: res.Item?.incidentId as string | undefined };
  }
}

async function takeOverLock(lockKey: string, oldId: string, newId: string, at: number): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: tables.locks,
        Item: lockItem(lockKey, newId, at),
        ConditionExpression: 'incidentId = :old',
        ExpressionAttributeValues: { ':old': oldId },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailure(err)) return false;
    throw err;
  }
}

async function extendLock(lockKey: string, incidentId: string, at: number) {
  const item = lockItem(lockKey, incidentId, at);
  await ddb
    .send(
      new UpdateCommand({
        TableName: tables.locks,
        Key: { pk: lockKey },
        UpdateExpression: 'SET lockUntil = :u, expiresAt = :e',
        ConditionExpression: 'incidentId = :id AND lockUntil < :u',
        ExpressionAttributeValues: { ':u': item.lockUntil, ':e': item.expiresAt, ':id': incidentId },
      }),
    )
    .catch((err) => {
      if (!isConditionalFailure(err)) throw err;
    });
}

function lockItem(pk: string, incidentId: string, at: number) {
  const lockUntil = at + DEFAULT_TIMERS.dedupWindowMs;
  return { pk, incidentId, lockUntil, expiresAt: epochSeconds(lockUntil) + 3600 };
}

async function createIncident(incidentId: string, t: TriggerInput, snapshot: ModuleSnapshot | undefined) {
  // An alert is never dropped for a missing store record; it gets the default window and is flagged.
  const store = await getStore(t.storeId).catch(() => undefined);
  if (!store) log('warn', 'incident for unregistered store', { storeId: t.storeId });
  const decisionWindowMs = store ? store.settings.decisionWindowHours * 3_600_000 : DEFAULT_TIMERS.decisionWindowMs;
  const record: IncidentRecord = {
    incidentId,
    orgId: store?.orgId ?? 'unassigned',
    storeId: t.storeId,
    state: 'OPEN',
    trigger: { eventType: t.eventType, source: t.source, sourceId: t.sourceId, zone: t.zone ?? t.device?.zone },
    openedAt: t.at,
    decisionDeadline: t.at + Math.min(decisionWindowMs, DEFAULT_TIMERS.hardExpiryMs),
    expiresAt: epochSeconds(t.at + DEFAULT_TIMERS.hardExpiryMs),
    modules: snapshot ? [snapshot] : [],
    moduleIds: snapshot ? [snapshot.moduleId] : [],
    eventCount: 1,
    likelyDeadBattery: t.likelyDeadBattery || undefined,
    version: 1,
  };
  await ddb.send(
    new PutCommand({ TableName: tables.incidents, Item: record, ConditionExpression: 'attribute_not_exists(incidentId)' }),
  );
  await appendEvent(record, t);
  if (t.device) await linkDevice(t.device.moduleId, incidentId);
  await startWorkflow(incidentId);
  log('info', 'incident opened', { incidentId, storeId: t.storeId, eventType: t.eventType, source: t.source });
  await pushFeed(t.storeId, 'incident', `New ${label(t.eventType)}${snapshot?.displayId ? ` at display ${snapshot.displayId}` : t.zone ? ` in ${t.zone}` : ''}${snapshot?.merchandise ? `: ${snapshot.merchandise.description}` : ''}`, { incidentId, moduleId: snapshot?.moduleId }, t.at);
}

async function joinIncident(
  incidentId: string,
  t: TriggerInput,
  snapshot: ModuleSnapshot | undefined,
  joinable: IncidentState[],
): Promise<boolean> {
  const states = Object.fromEntries(joinable.map((s, i) => [`:s${i}`, s]));
  const stateCond = `#state IN (${Object.keys(states).join(', ')})`;
  let incident: IncidentRecord | undefined;
  try {
    if (snapshot) {
      // Add the module to the incident the first time it appears.
      const res = await ddb
        .send(
          new UpdateCommand({
            TableName: tables.incidents,
            Key: { incidentId },
            UpdateExpression: 'SET modules = list_append(modules, :snap), moduleIds = list_append(moduleIds, :mid) ADD eventCount :one',
            ConditionExpression: `${stateCond} AND NOT contains(moduleIds, :m)`,
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: { ...states, ':snap': [snapshot], ':mid': [snapshot.moduleId], ':m': snapshot.moduleId, ':one': 1 },
            ReturnValues: 'ALL_NEW',
          }),
        )
        .catch((err) => {
          if (isConditionalFailure(err)) return undefined;
          throw err;
        });
      incident = res?.Attributes as IncidentRecord | undefined;
    }
    if (!incident) {
      const res = await ddb.send(
        new UpdateCommand({
          TableName: tables.incidents,
          Key: { incidentId },
          UpdateExpression: 'ADD eventCount :one',
          ConditionExpression: `attribute_exists(incidentId) AND ${stateCond}`,
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: { ...states, ':one': 1 },
          ReturnValues: 'ALL_NEW',
        }),
      );
      incident = res.Attributes as IncidentRecord;
    }
  } catch (err) {
    if (isConditionalFailure(err)) return false;
    throw err;
  }
  await appendEvent(incident, t);
  if (t.device && t.device.openIncidentId !== incidentId) await linkDevice(t.device.moduleId, incidentId);
  // Recover from a crash between creating the record and starting its workflow.
  if (!incident.executionArn && incident.state === 'OPEN') await startWorkflow(incidentId);
  log('info', 'incident joined', { incidentId, eventType: t.eventType, sourceId: t.sourceId });
  await pushFeed(t.storeId, 'alert', `${label(t.eventType)}${snapshot?.displayId ? ` at display ${snapshot.displayId}` : ''} added to open incident`, { incidentId, moduleId: snapshot?.moduleId }, t.at);
  return true;
}

async function appendEvent(incident: IncidentRecord, t: TriggerInput) {
  await ddb.send(
    new PutCommand({
      TableName: tables.incidentEvents,
      Item: {
        incidentId: incident.incidentId,
        sk: `${String(t.at).padStart(15, '0')}#${t.source}#${t.sourceId}#${ulid()}`,
        at: t.at,
        eventType: t.eventType,
        source: t.source,
        sourceId: t.sourceId,
        zone: t.zone,
        detail: t.detail,
        // Committed incidents keep everything; staged data expires with the incident.
        expiresAt: incident.committed ? undefined : incident.expiresAt,
      },
    }),
  );
}

async function linkDevice(moduleId: string, incidentId: string) {
  await ddb.send(
    new UpdateCommand({
      TableName: tables.devices,
      Key: { moduleId },
      UpdateExpression: 'SET openIncidentId = :i',
      ConditionExpression: 'attribute_exists(moduleId)',
      ExpressionAttributeValues: { ':i': incidentId },
    }),
  );
}

/** Releases every module from an incident that has ended. Only clears links that still point at it. */
export async function unlinkDevices(incident: Pick<IncidentRecord, 'incidentId' | 'moduleIds'>) {
  for (const moduleId of incident.moduleIds) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: tables.devices,
          Key: { moduleId },
          UpdateExpression: 'REMOVE openIncidentId',
          ConditionExpression: 'openIncidentId = :i',
          ExpressionAttributeValues: { ':i': incident.incidentId },
        }),
      )
      .catch((err) => {
        if (!isConditionalFailure(err)) throw err;
      });
  }
}

/** StartExecution with the incident id as the execution name, so retries are idempotent. */
export async function startWorkflow(incidentId: string) {
  try {
    const res = await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: env('INCIDENT_STATE_MACHINE_ARN'),
        name: incidentId,
        input: JSON.stringify({ incidentId }),
      }),
    );
    await ddb.send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: 'SET executionArn = :a',
        ExpressionAttributeValues: { ':a': res.executionArn },
      }),
    );
  } catch (err) {
    // Same name and same input: the execution already exists, which is what we want.
    if ((err as { name?: string }).name === 'ExecutionAlreadyExists') return;
    throw err;
  }
}

export async function deleteIncidentRecord(incidentId: string) {
  await ddb.send(new DeleteCommand({ TableName: tables.incidents, Key: { incidentId } }));
}

export const isActive = (s: IncidentState) => ACTIVE_STATES.has(s);

const LABELS: Record<string, string> = {
  tamper_cable_cut: 'cable cut',
  tamper_sensor_removed: 'sensor removed',
  tamper_case_opened: 'case opened',
  tamper_power_loss: 'power loss',
  left_zone: 'module left the store zone',
  heartbeat_lost: 'module went silent',
  perimeter_breach: 'perimeter breach',
  geofence_exit: 'geofence exit',
  gateway_offline: 'all store gateways offline',
  tag_shielded: 'signal lost: possible shielding',
  possible_jamming: 'possible jamming',
};
const label = (t: string) => LABELS[t] ?? t;
