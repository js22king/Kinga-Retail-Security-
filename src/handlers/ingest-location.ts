import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { BatchUpdateDevicePositionCommand } from '@aws-sdk/client-location';
import { PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { ddb, iot, location } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { verifyModuleMessage } from '../lib/devices.js';
import { getIncident, openOrJoinIncident } from '../lib/incidents.js';
import { log } from '../lib/log.js';
import { epochSeconds } from '../lib/env.js';
import { moduleCommandTopic, parseTopic } from '../domain/topics.js';
import type { GnssFix, LocationPayload } from '../domain/types.js';

/** After a stop, fixes still in flight are ignored for this long while the stop is re-sent. */
const STOP_GRACE_MS = 10 * 60 * 1000;
const MAX_FIXES_PER_MESSAGE = 120;
const TRANSIT_ROUTE_RETENTION_MS = 90 * 86_400_000;

/**
 * ingest-location. IoT rule `SELECT *, topic() AS topic FROM 'stores/+/modules/+/location'`.
 * Premium modules publish batched 1 Hz GNSS breadcrumbs over cellular once they leave BLE
 * range or are tampered with. Fixes are incident data: they are staged with the incident's TTL,
 * purged with it, or kept forever once the incident is committed as Stolen.
 */
export async function handler(event: LocationPayload & { topic: string }) {
  const now = Date.now();
  const topic = parseTopic(event.topic ?? '');
  if (topic?.kind !== 'module_location') return reject('bad_topic', event.topic);
  const fixes = (Array.isArray(event.fixes) ? event.fixes : []).filter(validFix).slice(0, MAX_FIXES_PER_MESSAGE);
  if (fixes.length === 0) return reject('no_valid_fixes', topic.sourceId);

  const v = await verifyModuleMessage(event as unknown as Record<string, unknown>, { storeId: topic.storeId, moduleId: topic.sourceId }, now);
  if (!v.ok) return reject(v.reason, topic.sourceId);
  let device = v.device;

  try {
    if (device.tier !== 'premium') return reject('not_premium', device.moduleId);

    if (!device.openIncidentId && device.stopTrackingAt && now - device.stopTrackingAt < STOP_GRACE_MS) {
      await sendStop(device.storeId, device.moduleId);
      return { status: 'ignored', reason: 'tracking_stopped' };
    }

    if (!device.openIncidentId && device.transferId) {
      // Expected movement between stores: keep the route on the transfer, not an incident.
      for (const fix of fixes) {
        await ddb.send(
          new PutCommand({
            TableName: tables.breadcrumbs,
            Item: {
              incidentId: `transfer#${device.transferId}`,
              sk: `${String(fix.ts).padStart(15, '0')}#${device.moduleId}`,
              moduleId: device.moduleId,
              ...fix,
              expiresAt: epochSeconds(now + TRANSIT_ROUTE_RETENTION_MS),
            },
          }),
        );
      }
      return { status: 'ok', transferId: device.transferId, fixes: fixes.length };
    }

    if (!device.openIncidentId) {
      // The module powered up its modem on its own (left BLE range), and its left_zone alert was lost
      // or has not arrived yet. A Premium module leaving the zone opens an incident.
      if (!device.armed) return { status: 'ignored', reason: 'module_released' };
      const res = await openOrJoinIncident({
        storeId: device.storeId,
        zone: device.zone,
        eventType: 'left_zone',
        source: 'module',
        sourceId: device.moduleId,
        device,
        at: now,
        detail: { via: 'location' },
      });
      device = { ...device, openIncidentId: res.incidentId };
    }

    const incident = await getIncident(device.openIncidentId!);
    if (!incident || incident.state === 'PURGED') {
      await sendStop(device.storeId, device.moduleId);
      return { status: 'ignored', reason: 'incident_ended' };
    }

    for (const fix of fixes) {
      await ddb.send(
        new PutCommand({
          TableName: tables.breadcrumbs,
          Item: {
            incidentId: incident.incidentId,
            sk: `${String(fix.ts).padStart(15, '0')}#${device.moduleId}`,
            moduleId: device.moduleId,
            ...fix,
            expiresAt: incident.committed ? undefined : incident.expiresAt,
          },
        }),
      );
    }

    await ddb.send(
      new UpdateCommand({
        TableName: tables.devices,
        Key: { moduleId: device.moduleId },
        UpdateExpression: 'ADD trackingSecondsSinceEstimate :n SET lastFixAt = :t',
        ExpressionAttributeValues: { ':n': fixes.length, ':t': fixes.at(-1)!.ts },
      }),
    );

    const tracker = process.env.TRACKER_NAME;
    if (tracker) {
      for (let i = 0; i < fixes.length; i += 10) {
        await location.send(
          new BatchUpdateDevicePositionCommand({
            TrackerName: tracker,
            Updates: fixes.slice(i, i + 10).map((f) => ({
              DeviceId: device.moduleId,
              Position: [f.lon, f.lat],
              SampleTime: new Date(f.ts),
              Accuracy: f.accuracyM !== undefined ? { Horizontal: f.accuracyM } : undefined,
              PositionProperties: { incidentId: incident.incidentId },
            })),
          }),
        );
      }
    }
    return { status: 'ok', incidentId: incident.incidentId, fixes: fixes.length };
  } catch (err) {
    await v.release().catch(() => undefined);
    throw err;
  }
}

export async function sendStop(storeId: string, moduleId: string) {
  await iot().send(
    new PublishCommand({
      topic: moduleCommandTopic(storeId, moduleId),
      qos: 1,
      payload: Buffer.from(JSON.stringify({ cmd: 'stop_tracking', at: Date.now() })),
    }),
  );
}

function validFix(f: GnssFix): boolean {
  return (
    !!f &&
    Number.isFinite(f.lat) && f.lat >= -90 && f.lat <= 90 &&
    Number.isFinite(f.lon) && f.lon >= -180 && f.lon <= 180 &&
    Number.isFinite(f.ts)
  );
}

function reject(reason: string, id: string | undefined) {
  log('warn', 'location rejected', { reason, id });
  return { status: 'rejected', reason };
}
