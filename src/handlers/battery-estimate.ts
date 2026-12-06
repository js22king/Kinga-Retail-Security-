import { ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { log } from '../lib/log.js';
import { ESTIMATE_LOOKBACK_DAYS, TIER_MODELS, estimateBattery, type BatterySample } from '../domain/battery.js';
import type { DeviceRecord } from '../domain/types.js';

/**
 * battery-estimate. Nightly. For each store passed in (default: every store), estimates remaining life from the last 30 days of heartbeats, subtracting
 * Premium GNSS tracking time so a chase does not look like a failing battery.
 */
export async function handler(input: { storeIds?: string[] } = {}) {
  const now = Date.now();
  let updated = 0;
  for (const storeId of input.storeIds ?? (await allStoreIds())) {
    const devices = await queryAll<DeviceRecord>({
      TableName: tables.devices,
      IndexName: 'StoreIndex',
      KeyConditionExpression: 'storeId = :s',
      ExpressionAttributeValues: { ':s': storeId },
    });
    for (const d of devices) {
      if (d.batteryPct === undefined) continue;
      const samples = await queryAll<BatterySample>({
        TableName: tables.batteryHistory,
        KeyConditionExpression: 'moduleId = :m AND ts >= :from',
        ExpressionAttributeValues: { ':m': d.moduleId, ':from': now - ESTIMATE_LOOKBACK_DAYS * 86_400_000 },
        ProjectionExpression: 'ts, pct',
      });
      const trackingHours = (d.trackingSecondsSinceEstimate ?? 0) / 3600;
      const est = estimateBattery({
        tier: d.tier,
        currentPct: d.batteryPct,
        samples,
        trackingPctUsed: trackingHours * TIER_MODELS[d.tier].pctPerTrackingHour,
        ratedLifeDays: d.ratedLifeDays,
      });
      await ddb.send(
        new UpdateCommand({
          TableName: tables.devices,
          Key: { moduleId: d.moduleId },
          UpdateExpression: 'SET estimatedLifeDays = :d, trackingReserveOk = :r, batteryEstimateMethod = :m, batteryEstimatedAt = :t REMOVE trackingSecondsSinceEstimate',
          ExpressionAttributeValues: { ':d': est.remainingDays, ':r': est.trackingReserveOk, ':m': est.method, ':t': now },
        }),
      );
      updated++;
    }
  }
  log('info', 'battery estimates updated', { updated });
  return { updated };
}

async function allStoreIds(): Promise<string[]> {
  const ids: string[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new ScanCommand({ TableName: tables.stores, ProjectionExpression: 'storeId', ExclusiveStartKey }));
    ids.push(...(res.Items ?? []).map((i) => i.storeId as string));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return ids;
}
