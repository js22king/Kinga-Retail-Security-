import { GetCommand, PutCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events } from './aws.js';
import { tables } from './env.js';
import { deletePartition, isConditionalFailure } from './ddb-util.js';
import { log } from './log.js';
import type { SubjectTrack } from '../domain/tracking.js';
import type { Recipient } from '../domain/alert-routing.js';

/** Tracks table record: the subject track plus who has been alerted. Expires with the incident. */
export interface TrackRecord extends SubjectTrack {
  orgId: string;
  recipients: Recipient[];
  notified: string[];
  acknowledgedBy?: string;
  acknowledgedAt?: number;
  /** Sparse GSI key, present only while escalation is pending. */
  escalationShard?: 'due';
  nextEscalationAt?: number;
  /** DynamoDB TTL, copied from the incident (72 h hard expiry for staged data). */
  expiresAt?: number;
}

export async function getTrack(incidentId: string): Promise<TrackRecord | undefined> {
  return (await ddb.send(new GetCommand({ TableName: tables.tracks, Key: { incidentId }, ConsistentRead: true }))).Item as TrackRecord | undefined;
}

/** Optimistic write: succeeds only if nobody else wrote since `prevVersion` was read. */
export async function putTrack(t: TrackRecord, prevVersion: number | undefined): Promise<boolean> {
  try {
    await ddb.send(new PutCommand({
      TableName: tables.tracks,
      Item: t,
      ConditionExpression: prevVersion === undefined ? 'attribute_not_exists(incidentId)' : 'version = :v',
      ExpressionAttributeValues: prevVersion === undefined ? undefined : { ':v': prevVersion },
    }));
    return true;
  } catch (err) {
    if (isConditionalFailure(err)) return false;
    throw err;
  }
}

/** Read-modify-write with retries on contention (several edge messages can land at once). */
export async function updateTrack(incidentId: string, f: (t: TrackRecord) => TrackRecord | undefined): Promise<TrackRecord | undefined> {
  for (let i = 0; i < 5; i++) {
    const cur = await getTrack(incidentId);
    if (!cur) return undefined;
    const next = f(cur);
    if (!next) return cur;
    if (await putTrack(next, cur.version)) return next;
  }
  throw new Error(`track ${incidentId} is too contended`);
}

/** Deletes the track and every viewer session (purge: nothing about the subject is kept). */
export async function deleteTrackData(incidentId: string) {
  await ddb.send(new DeleteCommand({ TableName: tables.tracks, Key: { incidentId } }));
  await deletePartition(tables.viewers, 'incidentId', 'viewerId', incidentId);
}

/**
 * Publishes on the incidents source. `recipients` limits realtime delivery to those users
 * (ws-broadcast honours it); without it, everyone with incident:read for the store gets it.
 */
export async function publishIncidentEvent(detailType: string, detail: Record<string, unknown> & { incidentId: string; storeId: string; orgId: string; recipients?: string[] }) {
  try {
    await events.send(new PutEventsCommand({ Entries: [{ Source: 'kinga.incidents', DetailType: detailType, EventBusName: process.env.EVENT_BUS_NAME, Detail: JSON.stringify(detail) }] }));
  } catch (err) {
    log('error', 'publish failed', { detailType, incidentId: detail.incidentId, error: (err as Error).message });
  }
}
