import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events } from '../lib/aws.js';
import { epochSeconds, tables } from '../lib/env.js';
import { isConditionalFailure } from '../lib/ddb-util.js';
import { verifyModuleMessage } from '../lib/devices.js';
import { log } from '../lib/log.js';
import { noteHeard } from '../lib/transit.js';
import { pushFeed } from '../lib/feed.js';
import { parseTopic } from '../domain/topics.js';
import { BATTERY_ALERT_LEVELS, crossedAlertLevel } from '../domain/battery.js';
import type { HeartbeatPayload } from '../domain/types.js';

const HISTORY_RETENTION_MS = 90 * 86_400_000;

/**
 * ingest-heartbeat. IoT rule `SELECT *, topic() AS topic FROM 'stores/+/modules/+/heartbeat'`.
 * Records last-seen time and battery, keeps a battery time series for the nightly life estimate,
 * and raises 20% / 10% battery alerts.
 */
export async function handler(event: HeartbeatPayload & { topic: string }) {
  const now = Date.now();
  const topic = parseTopic(event.topic ?? '');
  if (topic?.kind !== 'module_heartbeat') return reject('bad_topic', event.topic);
  const pct = Number(event.battery?.pct);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return reject('bad_battery', topic.sourceId);

  const v = await verifyModuleMessage(event as unknown as Record<string, unknown>, { storeId: topic.storeId, moduleId: topic.sourceId }, now, 'none');
  if (!v.ok) return reject(v.reason, topic.sourceId);
  const device = v.device;
  if (device.transferId) await noteHeard(device, topic.storeId, now);

  // A fresh battery (swap) resets the alert level so the next drain alerts again.
  const swapped = device.batteryAlertLevel !== undefined && pct > Math.max(...BATTERY_ALERT_LEVELS);
  const level = crossedAlertLevel(pct, swapped ? undefined : device.batteryAlertLevel);

  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ':t': now, ':seq': event.seq, ':pct': pct, ':v': event.battery.voltage ?? null };
  const sets = ['lastHeartbeatAt = :t', 'lastHeartbeatSeq = :seq', 'batteryPct = :pct', 'batteryVoltage = :v'];
  const removes = ['heartbeatLostAt'];
  if (level !== undefined) {
    sets.push('batteryAlertLevel = :lvl');
    values[':lvl'] = level;
  } else if (swapped) {
    removes.push('batteryAlertLevel');
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tables.devices,
        Key: { moduleId: device.moduleId },
        UpdateExpression: `SET ${sets.join(', ')} REMOVE ${removes.join(', ')}`,
        // Heartbeats are idempotent; only refuse ones older than what we already have.
        ConditionExpression: 'attribute_not_exists(lastHeartbeatSeq) OR lastHeartbeatSeq < :seq',
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (isConditionalFailure(err)) return reject('replay', device.moduleId);
    throw err;
  }

  await ddb.send(
    new PutCommand({
      TableName: tables.batteryHistory,
      Item: {
        moduleId: device.moduleId,
        ts: now,
        pct,
        voltage: event.battery.voltage,
        expiresAt: epochSeconds(now + HISTORY_RETENTION_MS),
      },
    }),
  );

  if (level !== undefined) {
    await events.send(
      new PutEventsCommand({
        Entries: [
          {
            Source: 'kinga.modules',
            DetailType: 'Battery Low',
            EventBusName: process.env.EVENT_BUS_NAME,
            Detail: JSON.stringify({
              moduleId: device.moduleId,
              storeId: device.storeId,
              pct,
              level,
              action: level <= 10 ? 'replace_now' : 'plan_swap',
            }),
          },
        ],
      }),
    );
    log('info', 'battery alert', { moduleId: device.moduleId, pct, level });
    await pushFeed(device.storeId, 'battery', `Module ${device.displayId ?? device.moduleId} battery at ${pct}%: ${level <= 10 ? 'replace now' : 'plan a swap'}`, { moduleId: device.moduleId }, now);
  }
  return { status: 'ok', level };
}

function reject(reason: string, id: string | undefined) {
  log('warn', 'heartbeat rejected', { reason, id });
  return { status: 'rejected', reason };
}
