import type { EventBridgeEvent } from 'aws-lambda';
import { getIncident } from '../lib/incidents.js';
import { getStore } from '../lib/stores.js';
import { camerasOf, emptyMap, modulePosition, type SpatialStore } from '../lib/spatial-store.js';
import { orgStaff } from '../lib/directory.js';
import { sendEdge } from '../lib/edge.js';
import { getTrack, publishIncidentEvent, putTrack, type TrackRecord } from '../lib/tracks.js';
import { appendCustody } from '../lib/custody.js';
import { pushFeed } from '../lib/feed.js';
import { log } from '../lib/log.js';
import { consoleWatchers } from './spatial-api.js';
import { camerasForTrigger, zoneAt } from '../domain/spatial.js';
import { DEFAULT_TRACKING, newTrack } from '../domain/tracking.js';
import { alertRecipients, dueRecipients, type Recipient } from '../domain/alert-routing.js';
import type { FloorPoint } from '../domain/location.js';

/**
 * alarm-dispatch. EventBridge "Incident Opened" (after the workflow provisions the incident).
 *
 *  1. Camera ID linkage: the triggered zone and module position -> the cameras that see it.
 *  2. Tells the edge box to lock on to the subject in those cameras and to start backtracking
 *     through its rolling buffer (store, owner and consenting third-party cameras).
 *  3. Works out who must be alerted now (watching console users, on-shift monitors/managers,
 *     silent keep-distance notices for on-shift floor staff; admin fallback) and who later.
 *  4. Sends "Alarm Alert" (console pop-up with the zone, position and cameras) and
 *     "Keep Distance Notice" over realtime, and records the recipients for escalation.
 *
 * Idempotent: a retried event finds the track and does nothing.
 */
export async function handler(event: EventBridgeEvent<'Incident Opened', { incidentId: string; storeId: string }>) {
  const { incidentId } = event.detail;
  if (await getTrack(incidentId)) return { incidentId, status: 'already_dispatched' };
  const incident = await getIncident(incidentId);
  if (!incident) return { incidentId, status: 'gone' };
  const store = (await getStore(incident.storeId)) as SpatialStore | undefined;
  if (!store) {
    log('warn', 'dispatch for unknown store', { incidentId, storeId: incident.storeId });
    return { incidentId, status: 'no_store' };
  }
  const now = Date.now();
  const map = store.cameraMap ?? emptyMap();
  const cameras = await camerasOf(store.storeId);
  const module = incident.trigger.source === 'module' || incident.trigger.source === 'geofence' ? incident.trigger.sourceId : undefined;
  const position: FloorPoint | undefined = module ? await modulePosition(store.storeId, module, now).catch(() => undefined) : undefined;
  const picks = camerasForTrigger(cameras, map, {
    zone: incident.trigger.zone,
    position,
    moduleCameraIds: incident.modules.flatMap((m) => m.cameraIds ?? []),
  });
  const cameraIds = picks.map((p) => p.cameraId);
  const zone = position ? zoneAt(position, map.zones) : map.zones.find((z) => z.zoneId === incident.trigger.zone || z.name === incident.trigger.zone);

  const recipients = alertRecipients({
    store: { storeId: store.storeId, orgId: store.orgId, timezone: store.timezone, ackTimeoutSeconds: store.settings.ackTimeoutSeconds },
    staff: await orgStaff(store.orgId).catch((err) => { log('error', 'directory failed', { error: (err as Error).message }); return []; }),
    shifts: store.shifts ?? [],
    watchers: await consoleWatchers(store.orgId),
    at: now,
  });
  const due = dueRecipients(recipients, 0, false, new Set());
  const later = recipients.filter((r) => !due.includes(r));

  const record: TrackRecord = {
    ...newTrack(incidentId, store.storeId, incident.openedAt, cameraIds),
    orgId: store.orgId,
    recipients,
    notified: due.map((r) => r.sub),
    expiresAt: incident.expiresAt,
    ...(later.length ? { escalationShard: 'due' as const, nextEscalationAt: incident.openedAt + Math.min(...later.map((r) => r.notifyAfterS)) * 1000 } : {}),
  };
  if (!(await putTrack(record, undefined))) return { incidentId, status: 'already_dispatched' };

  // Edge box: lock on now, and search back through the buffer from the alarm time.
  const usable = cameras.filter((c) => c.enabled !== false && ((c.source ?? 'store') !== 'third_party' || c.shareConsent === true)).map((c) => c.cameraId);
  if (cameraIds.length) {
    await sendEdge(store.storeId, { type: 'lock_on', incidentId, cameraIds, triggerAt: incident.openedAt, modulePosition: position, lockWindowS: DEFAULT_TRACKING.lockWindowS });
  }
  await sendEdge(store.storeId, { type: 'backtrack', incidentId, cameraIds: usable, from: incident.openedAt - Math.min(DEFAULT_TRACKING.backtrackLimitMs, store.settings.videoBufferDays * 86_400_000), to: incident.openedAt });
  await notify(record, due, { zoneName: zone?.name ?? incident.trigger.zone, position, cameraIds, eventType: incident.trigger.eventType });
  await appendCustody(incidentId, { actor: 'system', action: 'alarm_dispatched', detail: { cameraIds, notified: due.map((r) => r.sub), escalations: later.length } });
  await pushFeed(store.storeId, 'alert', `Cameras ${cameraIds.join(', ') || '(none mapped)'} locked on for ${zone?.name ?? incident.trigger.zone ?? 'the alarm'}`, { incidentId });
  return { incidentId, status: 'dispatched', cameraIds, notified: due.length, escalations: later.length };
}

/** Sends the pop-up to viewers and the keep-distance notice to floor staff. Media-free. */
export async function notify(t: Pick<TrackRecord, 'incidentId' | 'storeId' | 'orgId' | 'primaryCameraId'>, due: readonly Recipient[], info: { zoneName?: string; position?: FloorPoint; cameraIds: string[]; eventType?: string; escalation?: boolean }) {
  const viewers = due.filter((r) => r.canView).map((r) => r.sub);
  const staff = due.filter((r) => !r.canView && r.delivery.includes('keep_distance')).map((r) => r.sub);
  if (viewers.length) {
    await publishIncidentEvent('Alarm Alert', {
      incidentId: t.incidentId, storeId: t.storeId, orgId: t.orgId, recipients: viewers,
      zone: info.zoneName, position: info.position, cameraIds: info.cameraIds, primaryCameraId: t.primaryCameraId ?? info.cameraIds[0],
      eventType: info.eventType, escalation: info.escalation ?? false,
      push: due.filter((r) => r.canView && r.delivery.includes('push')).map((r) => r.sub),
    });
  }
  if (staff.length) {
    await publishIncidentEvent('Keep Distance Notice', { incidentId: t.incidentId, storeId: t.storeId, orgId: t.orgId, recipients: staff, zone: info.zoneName });
  }
}
