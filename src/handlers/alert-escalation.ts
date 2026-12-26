import { queryAll } from '../lib/ddb-util.js';
import { tables } from '../lib/env.js';
import { updateTrack, type TrackRecord } from '../lib/tracks.js';
import { getIncident } from '../lib/incidents.js';
import { appendCustody } from '../lib/custody.js';
import { log } from '../lib/log.js';
import { dueRecipients, type Recipient } from '../domain/alert-routing.js';
import { notify } from './alarm-dispatch.js';

/**
 * alert-escalation. Every minute: for alarms no monitor has acknowledged, notify the next tier
 * (store/regional managers after ackTimeoutSeconds, org admins after twice that). Reads only the
 * sparse EscalationIndex, so it costs nothing when no alarm is pending.
 */
export async function handler() {
  const now = Date.now();
  const pending = await queryAll<Pick<TrackRecord, 'incidentId' | 'nextEscalationAt'>>({
    TableName: tables.tracks,
    IndexName: 'EscalationIndex',
    KeyConditionExpression: 'escalationShard = :d AND nextEscalationAt <= :now',
    ExpressionAttributeValues: { ':d': 'due', ':now': now },
  });
  let sent = 0;
  for (const p of pending) {
    const incident = await getIncident(p.incidentId, false);
    let due: Recipient[] = [];
    const t = await updateTrack(p.incidentId, (cur) => {
      // A monitor's POST /incidents/{id}/acknowledge stops escalation.
      const stop = cur.acknowledgedBy || (incident as { acknowledgedBy?: string } | undefined)?.acknowledgedBy || !incident || !['OPEN', 'TRACKING'].includes(incident.state);
      due = stop ? [] : dueRecipients(cur.recipients, Math.floor((now - cur.triggerAt) / 1000), false, new Set(cur.notified));
      const notified = [...cur.notified, ...due.map((r) => r.sub)];
      const rest = stop ? [] : cur.recipients.filter((r) => !notified.includes(r.sub));
      const next: TrackRecord = { ...cur, notified, version: cur.version + 1 };
      if (rest.length) next.nextEscalationAt = cur.triggerAt + Math.min(...rest.map((r) => r.notifyAfterS)) * 1000;
      else { delete next.escalationShard; delete next.nextEscalationAt; }
      return next;
    });
    if (!t || !due.length) continue;
    await notify(t, due, { cameraIds: t.watchCameraIds, zoneName: t.forward[t.forward.length - 1]?.zoneId, position: t.forward[t.forward.length - 1]?.position, escalation: true });
    await appendCustody(t.incidentId, { actor: 'system', action: 'alarm_escalated', detail: { notified: due.map((r) => r.sub), tier: Math.max(...due.map((r) => r.tier)) } });
    sent += due.length;
  }
  if (pending.length) log('info', 'escalation run', { pending: pending.length, sent });
  return { pending: pending.length, sent };
}
