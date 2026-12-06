import type { EventBridgeEvent } from 'aws-lambda';
import { openOrJoinIncident } from '../lib/incidents.js';
import { verifyModuleMessage, getDevice } from '../lib/devices.js';
import { log } from '../lib/log.js';
import { markTampered, noteHeard } from '../lib/transit.js';
import { parseTopic } from '../domain/topics.js';
import { MODULE_ALERT_TYPES, type AlertEventType, type ModuleAlertPayload, type PerimeterAlertPayload } from '../domain/types.js';

/**
 * ingest-alert. Invoked by:
 *  - the IoT rule `SELECT *, topic() AS topic FROM 'stores/+/+/+/alert'` (module tamper / left-zone
 *    alerts and gateway perimeter alerts);
 *  - EventBridge "Location Geofence Event" (tagged merchandise or staff devices crossing a fence).
 *
 * Validates, de-duplicates and then opens an incident (starting its state machine) or adds the
 * event to one already open. Invalid messages are logged and dropped, never retried.
 */

type IotAlert = (ModuleAlertPayload | PerimeterAlertPayload) & { topic: string };
type GeofenceEvent = EventBridgeEvent<
  'Location Geofence Event',
  { EventType: 'ENTER' | 'EXIT'; DeviceId: string; GeofenceId: string; SampleTime: string; Position: [number, number]; PositionProperties?: Record<string, string> }
>;

export type IngestResult = { status: 'opened' | 'joined'; incidentId: string } | { status: 'ignored' | 'rejected'; reason: string };

export async function handler(event: IotAlert | GeofenceEvent): Promise<IngestResult> {
  const now = Date.now();
  if ('detail-type' in event) return handleGeofence(event, now);
  return handleIot(event, now);
}

async function handleIot(event: IotAlert, now: number): Promise<IngestResult> {
  const topic = parseTopic(event.topic ?? '');
  if (!topic) return reject('bad_topic', { topic: event.topic });

  if (topic.kind === 'perimeter_alert') {
    const p = event as PerimeterAlertPayload & { topic: string };
    // Gateways authenticate with their own X.509 certificate; IoT policy pins them to their store topic.
    if (p.storeId && p.storeId !== topic.storeId) return reject('topic_mismatch', { topic: event.topic });
    const res = await openOrJoinIncident({
      storeId: topic.storeId,
      zone: typeof p.zone === 'string' ? p.zone : undefined,
      eventType: 'perimeter_breach',
      source: 'perimeter',
      sourceId: topic.sourceId,
      at: now,
      detail: { sensorId: p.sensorId, deviceTs: p.deviceTs },
    });
    return done(res);
  }

  if (topic.kind !== 'module_alert') return reject('wrong_topic_kind', { topic: event.topic });
  const payload = event as ModuleAlertPayload & { topic: string };
  if (!MODULE_ALERT_TYPES.has(payload.eventType)) return reject('unknown_event_type', { eventType: payload.eventType });

  const v = await verifyModuleMessage(payload as unknown as Record<string, unknown>, { storeId: topic.storeId, moduleId: topic.sourceId }, now);
  if (!v.ok) return reject(v.reason, { moduleId: topic.sourceId, storeId: topic.storeId });

  try {
    if (v.device.transferId) {
      await noteHeard(v.device, topic.storeId, now);
      // Leaving the source store is the point of a transfer.
      if (payload.eventType === 'left_zone') return { status: 'ignored', reason: 'in_transit' };
      await markTampered(v.device, now);
    }
    // Released (disarmed) modules are being removed on purpose: no alert, unless already in an incident.
    if (!v.device.armed && !v.device.openIncidentId) {
      log('info', 'alert from released module ignored', { moduleId: v.device.moduleId, eventType: payload.eventType });
      return { status: 'ignored', reason: 'module_released' };
    }
    const res = await openOrJoinIncident({
      storeId: topic.storeId,
      zone: payload.zone || v.device.zone,
      eventType: payload.eventType,
      source: 'module',
      sourceId: v.device.moduleId,
      device: v.device,
      at: now,
      detail: { deviceTs: payload.deviceTs, seq: payload.seq, battery: payload.battery, displayId: payload.displayId, transferId: v.device.transferId },
    });
    return done(res);
  } catch (err) {
    await v.release().catch(() => undefined);
    throw err;
  }
}

async function handleGeofence(event: GeofenceEvent, now: number): Promise<IngestResult> {
  const d = event.detail;
  if (d.EventType !== 'EXIT') return { status: 'ignored', reason: 'geofence_enter' };
  // Tracker DeviceId is the moduleId for tagged merchandise.
  const device = await getDevice(d.DeviceId);
  if (!device) return reject('unknown_module', { deviceId: d.DeviceId });
  if (!device.armed && !device.openIncidentId) return { status: 'ignored', reason: 'module_released' };
  const eventType: AlertEventType = 'geofence_exit';
  const res = await openOrJoinIncident({
    storeId: device.storeId,
    zone: device.zone,
    eventType,
    source: 'geofence',
    sourceId: device.moduleId,
    device,
    at: now,
    detail: { geofenceId: d.GeofenceId, sampleTime: d.SampleTime },
  });
  return done(res);
}

function done(res: { incidentId: string; created: boolean }): IngestResult {
  return { status: res.created ? 'opened' : 'joined', incidentId: res.incidentId };
}

function reject(reason: string, fields: Record<string, unknown>): IngestResult {
  log('warn', 'alert rejected', { reason, ...fields });
  return { status: 'rejected', reason };
}
