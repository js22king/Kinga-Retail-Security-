import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ScheduleKeyDeletionCommand } from '@aws-sdk/client-kms';
import { PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events as eventBus, iot, kms } from '../lib/aws.js';
import { env, epochSeconds, tables } from '../lib/env.js';
import { deletePartition, isConditionalFailure } from '../lib/ddb-util.js';
import { deleteAllVersions, stagingPrefix } from '../lib/evidence.js';
import { deleteIncidentRecord, getIncident, unlinkDevices } from '../lib/incidents.js';
import { log } from '../lib/log.js';
import { deleteTrackData } from '../lib/tracks.js';
import { sendEdge } from '../lib/edge.js';
import { moduleCommandTopic } from '../domain/topics.js';
import type { IncidentRecord, PurgeOutcome } from '../domain/incident.js';

const TOMBSTONE_RETENTION_MS = 365 * 86_400_000;
/** AWS minimum pending window for key deletion. */
const KEY_DELETION_DAYS = 7;

export interface PurgeInput {
  incidentId: string;
  outcome: PurgeOutcome;
  actor?: string;
}

/**
 * purge-incident. False alarm, no theft, or decision window expired. Deletes every staged object
 * and version, the incident's DynamoDB items, stops Premium tracking, schedules the per-incident KMS
 * key for deletion (crypto-shredding: a missed copy becomes unreadable), and writes one tombstone
 * with no images, faces or plates. The hash-chained custody log (operator actions only) is kept. Idempotent so Step Functions can retry it.
 *
 * Later slices add: delete the per-incident Rekognition collection and stop the Kinesis Video
 * streams the incident opened.
 */
export async function handler(input: PurgeInput) {
  const { incidentId, outcome } = input;
  const actor = input.actor ?? 'system';
  const incident = await getIncident(incidentId);
  if (!incident) {
    log('info', 'purge: incident already gone', { incidentId });
    return { incidentId, purged: true, alreadyPurged: true };
  }
  if (incident.committed) throw new Error(`incident ${incidentId} is committed and cannot be purged`);

  // Mark first so ingestion stops adding to it; no-op if a retry already did.
  await ddb
    .send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: 'SET #s = :p, outcome = :o REMOVE taskToken, waitingFor',
        ConditionExpression: '#s IN (:open, :tracking, :p) AND attribute_not_exists(committed)',
        ExpressionAttributeNames: { '#s': 'state' },
        ExpressionAttributeValues: { ':p': 'PURGED', ':o': outcome, ':open': 'OPEN', ':tracking': 'TRACKING' },
      }),
    )
    .catch((err) => {
      if (isConditionalFailure(err)) throw new Error(`incident ${incidentId} is ${incident.state} and cannot be purged`);
      throw err;
    });

  await stopPremiumTracking(incident);
  // The AI track (appearance signature, path, keyframe refs) and viewer sessions go too; the edge
  // box is told to stop and drop anything it holds for this incident.
  await deleteTrackData(incidentId);
  await sendEdge(incident.storeId, { type: 'stop', incidentId }).catch((err) => log('warn', 'edge stop failed', { incidentId, error: (err as Error).message }));
  await unlinkDevices(incident);

  const objects = await deleteAllVersions(env('STAGING_BUCKET'), stagingPrefix(incidentId));
  const events = await deletePartition(tables.incidentEvents, 'incidentId', 'sk', incidentId);
  const fixes = await deletePartition(tables.breadcrumbs, 'incidentId', 'sk', incidentId);
  // The custody chain holds operator actions only (no media) and is immutable, so it is kept.

  if (incident.kmsKeyId) {
    await kms
      .send(new ScheduleKeyDeletionCommand({ KeyId: incident.kmsKeyId, PendingWindowInDays: KEY_DELETION_DAYS }))
      .catch((err) => {
        // Already pending deletion on a retry.
        if ((err as { name?: string }).name !== 'KMSInvalidStateException') throw err;
      });
  }

  const now = Date.now();
  await ddb.send(
    new PutCommand({
      TableName: tables.tombstones,
      Item: {
        incidentId,
        storeId: incident.storeId,
        openedAt: incident.openedAt,
        purgedAt: now,
        outcome,
        actor,
        triggerType: incident.trigger.eventType,
        moduleCount: incident.moduleIds.length,
        expiresAt: epochSeconds(now + TOMBSTONE_RETENTION_MS),
      },
    }),
  );
  await deleteIncidentRecord(incidentId);
  log('info', 'incident purged', { incidentId, outcome, objects, events, fixes });
  await eventBus.send(
    new PutEventsCommand({
      Entries: [{ Source: 'kinga.incidents', DetailType: 'Incident Purged', EventBusName: process.env.EVENT_BUS_NAME, Detail: JSON.stringify({ incidentId, storeId: incident.storeId, orgId: incident.orgId, outcome }) }],
    }),
  );
  return { incidentId, purged: true, outcome };
}

/** Tells every Premium module in the incident to power its modem and GNSS back down. */
export async function stopPremiumTracking(incident: Pick<IncidentRecord, 'storeId' | 'modules'>) {
  const now = Date.now();
  for (const m of incident.modules.filter((m) => m.tier === 'premium')) {
    await iot().send(
      new PublishCommand({
        topic: moduleCommandTopic(incident.storeId, m.moduleId),
        qos: 1,
        payload: Buffer.from(JSON.stringify({ cmd: 'stop_tracking', at: now })),
      }),
    );
    await ddb.send(
      new UpdateCommand({
        TableName: tables.devices,
        Key: { moduleId: m.moduleId },
        UpdateExpression: 'SET stopTrackingAt = :t',
        ExpressionAttributeValues: { ':t': now },
      }),
    );
  }
}
