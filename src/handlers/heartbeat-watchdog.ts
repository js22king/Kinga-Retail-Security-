import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { tables } from '../lib/env.js';
import { ddb } from '../lib/aws.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { openOrJoinIncident } from '../lib/incidents.js';
import { log } from '../lib/log.js';
import type { DeviceRecord } from '../domain/types.js';

/** Heartbeats are every 60 s; three missed in a row is a possible tamper (cutting power is the easiest attack). */
export const HEARTBEAT_GRACE_MS = 3 * 60 * 1000;
export const DEAD_BATTERY_PCT = 10;

/**
 * heartbeat-watchdog. Runs every minute. Queries the sparse ArmedIndex (only armed modules carry
 * armedShard) for modules whose last heartbeat is older than the grace period.
 */
export async function handler() {
  const now = Date.now();
  const silent = await queryAll<DeviceRecord>({
    TableName: tables.devices,
    IndexName: 'ArmedIndex',
    KeyConditionExpression: 'armedShard = :s AND lastHeartbeatAt < :cutoff',
    FilterExpression: 'attribute_not_exists(heartbeatLostAt)',
    ExpressionAttributeValues: { ':s': 'ARMED', ':cutoff': now - HEARTBEAT_GRACE_MS },
  });

  let opened = 0;
  for (const device of silent) {
    try {
      // Claim it so the next run does not raise it again until a heartbeat clears the flag.
      await ddb.send(
        new UpdateCommand({
          TableName: tables.devices,
          Key: { moduleId: device.moduleId },
          UpdateExpression: 'SET heartbeatLostAt = :t',
          ConditionExpression: 'attribute_not_exists(heartbeatLostAt) AND armed = :true AND lastHeartbeatAt < :cutoff',
          ExpressionAttributeValues: { ':t': now, ':true': true, ':cutoff': now - HEARTBEAT_GRACE_MS },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) continue;
      throw err;
    }
    const likelyDeadBattery = (device.batteryPct ?? 100) <= DEAD_BATTERY_PCT;
    await openOrJoinIncident({
      storeId: device.storeId,
      zone: device.zone,
      eventType: 'heartbeat_lost',
      source: 'watchdog',
      sourceId: device.moduleId,
      device,
      at: now,
      likelyDeadBattery,
      detail: { lastHeartbeatAt: device.lastHeartbeatAt, batteryPct: device.batteryPct, likelyDeadBattery },
    });
    opened++;
  }
  if (silent.length) log('info', 'watchdog run', { silent: silent.length, raised: opened });
  return { silent: silent.length, raised: opened };
}
