import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, events } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { pushFeed } from '../lib/feed.js';
import { appendCustody } from '../lib/custody.js';
import { sendEdge } from '../lib/edge.js';
import { getTrack } from '../lib/tracks.js';
import { log } from '../lib/log.js';
import { parseTopic } from '../domain/topics.js';
import { DEFAULT_TRACKING } from '../domain/tracking.js';
import type { IncidentRecord } from '../domain/incident.js';

/**
 * edge-status. IoT rule on stores/{storeId}/edge/{edgeId}/status. The box publishes
 * {"state":"online"} when it connects and registers {"state":"offline"} as its MQTT Last Will,
 * so AWS IoT sends that the moment the box drops (power cut, network loss, crash).
 *
 * Only a change of state alerts: the store feed, and an "Edge Box Offline" / "Edge Box Online"
 * notice on every dashboard for the store. While the box is down, AI tracking and backtracking
 * for open incidents pause (the cameras keep recording on the NVR). When it comes back, open
 * incidents are re-sent to it (lock_on with the cameras the AI was last watching, and the
 * backtrack window), because a restarted box has forgotten them.
 */
interface StatusEvent { topic?: string; state?: string }

const ACTIVE = ['OPEN', 'TRACKING'];

export async function handler(event: StatusEvent) {
  const topic = parseTopic(event.topic ?? '');
  const state = event.state === 'offline' ? 'offline' : event.state === 'online' ? 'online' : undefined;
  if (topic?.kind !== 'edge_status' || !state) {
    log('warn', 'edge status rejected', { topic: event.topic, state: event.state });
    return { status: 'rejected' };
  }
  const { storeId, sourceId: edgeId } = topic;
  const now = Date.now();

  // Record per box on the store; skip repeats (reconnect storms, retained Last Will) so each change alerts once.
  let previous: string | undefined;
  try {
    const r = await ddb.send(new UpdateCommand({
      TableName: tables.stores,
      Key: { storeId },
      UpdateExpression: 'SET edgeBoxes.#e = :v',
      ConditionExpression: 'attribute_exists(storeId) AND attribute_exists(edgeBoxes) AND (attribute_not_exists(edgeBoxes.#e) OR edgeBoxes.#e.#s <> :state)',
      ExpressionAttributeNames: { '#e': edgeId, '#s': 'state' },
      ExpressionAttributeValues: { ':v': { state, at: now }, ':state': state },
      ReturnValues: 'UPDATED_OLD',
    }));
    previous = (r.Attributes?.edgeBoxes as Record<string, { state?: string }> | undefined)?.[edgeId]?.state;
  } catch (err) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    // Either a repeat of the same state, or the store has no edgeBoxes map yet: create it once.
    try {
      await ddb.send(new UpdateCommand({
        TableName: tables.stores,
        Key: { storeId },
        UpdateExpression: 'SET edgeBoxes = :m',
        ConditionExpression: 'attribute_exists(storeId) AND attribute_not_exists(edgeBoxes)',
        ExpressionAttributeValues: { ':m': { [edgeId]: { state, at: now } } },
      }));
    } catch (e2) {
      if ((e2 as { name?: string }).name === 'ConditionalCheckFailedException') return { status: 'unchanged' };
      throw e2;
    }
  }
  // A box's first "online" ever is not news; its first "offline" is.
  if (state === 'online' && previous === undefined) {
    log('info', 'edge box registered', { storeId, edgeId });
    return { status: 'first_online' };
  }

  const open = await queryAll<IncidentRecord>({
    TableName: tables.incidents, IndexName: 'StoreIndex', KeyConditionExpression: 'storeId = :s',
    FilterExpression: '#st IN (:a, :b)', ExpressionAttributeNames: { '#st': 'state' }, ExpressionAttributeValues: { ':s': storeId, ':a': ACTIVE[0], ':b': ACTIVE[1] },
    ScanIndexForward: false,
  });
  const incidentIds = open.map((i) => i.incidentId);

  let resumed = 0;
  if (state === 'online') {
    for (const inc of open) {
      const t = await getTrack(inc.incidentId);
      if (!t) continue;
      const cameraIds = t.watchCameraIds?.length ? t.watchCameraIds : t.triggerCameraIds;
      await sendEdge(storeId, { type: 'lock_on', incidentId: inc.incidentId, cameraIds, triggerAt: t.triggerAt, lockWindowS: DEFAULT_TRACKING.lockWindowS }, edgeId);
      if (t.lockedAt && !t.entry) {
        const from = Math.max(t.lockedAt - DEFAULT_TRACKING.backtrackLimitMs, 0);
        const to = t.backward[0]?.at ?? t.lockedAt;
        await sendEdge(storeId, { type: 'backtrack', incidentId: inc.incidentId, cameraIds: t.triggerCameraIds, from, to }, edgeId);
      }
      resumed++;
    }
  }
  for (const id of incidentIds) {
    await appendCustody(id, { actor: 'system', action: state === 'offline' ? 'edge_box_offline' : 'edge_box_online', detail: { edgeId } })
      .catch((err) => log('warn', 'custody append failed', { error: (err as Error).message }));
  }

  const text = state === 'offline'
    ? `Video box ${edgeId} went offline. Cameras keep recording on the NVR, but AI tracking is paused${incidentIds.length ? ` for ${incidentIds.length} open incident${incidentIds.length > 1 ? 's' : ''}` : ''}`
    : `Video box ${edgeId} is back online${resumed ? `. AI tracking resumed for ${resumed} open incident${resumed > 1 ? 's' : ''}` : ''}`;
  await pushFeed(storeId, 'gateway', text, { edgeId }, now);
  await events.send(new PutEventsCommand({ Entries: [{
    Source: 'kinga.gateways', DetailType: state === 'offline' ? 'Edge Box Offline' : 'Edge Box Online', EventBusName: process.env.EVENT_BUS_NAME,
    Detail: JSON.stringify({ storeId, edgeId, openIncidents: incidentIds, resumed, at: now }),
  }] }));
  log(state === 'offline' ? 'warn' : 'info', `edge box ${state}`, { storeId, edgeId, openIncidents: incidentIds.length, resumed });
  return { status: state, previous: previous ?? null, openIncidents: incidentIds.length, resumed };
}
