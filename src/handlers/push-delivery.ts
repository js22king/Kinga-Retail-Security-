import type { EventBridgeEvent } from 'aws-lambda';
import { appendCustody } from '../lib/custody.js';
import { log } from '../lib/log.js';
import { listDevices, preferencesOf, sendToDevice, type SendResult } from '../lib/push.js';
import { buildPush, pushRecipients, type AlertDetail } from '../domain/push.js';

/**
 * Phone push for alarm events. EventBridge routes Alarm Alert, Geofence Approach / Breach,
 * Keep Distance Notice and Backtrack Complete here (the WebSocket broadcast gets the same events
 * for open dashboards). Every device the recipient registered gets the banner; a user who took
 * push out of their incident alert channels is skipped. Delivery counts go on the custody log.
 */
export async function handler(event: EventBridgeEvent<string, AlertDetail & { push?: string[]; recipients?: string[] }>) {
  const msg = buildPush(event['detail-type'], event.detail);
  const subs = pushRecipients(event['detail-type'], event.detail);
  if (!msg || !subs.length) return { sent: 0, skipped: subs.length };

  const tally: Record<SendResult | 'opted_out' | 'no_device', number> = { sent: 0, gone: 0, failed: 0, not_configured: 0, opted_out: 0, no_device: 0 };
  const reached: string[] = [];
  await Promise.all(subs.map(async (sub) => {
    const prefs = await preferencesOf(sub).catch(() => undefined);
    if (prefs && !prefs.incidentAlerts.includes('push')) { tally.opted_out++; return; }
    const devices = await listDevices(sub);
    if (!devices.length) { tally.no_device++; return; }
    const results = await Promise.all(devices.map((d) => sendToDevice(d, msg)));
    for (const r of results) tally[r]++;
    if (results.includes('sent')) reached.push(sub);
  }));

  log('info', 'push delivered', { incidentId: msg.incidentId, kind: msg.kind, recipients: subs.length, ...tally });
  if (msg.kind !== 'backtrack_complete') {
    await appendCustody(msg.incidentId, { actor: 'system', action: 'push_sent', detail: { kind: msg.kind, reached, ...tally } }).catch((err) => log('warn', 'custody append failed', { error: (err as Error).message }));
  }
  return { ...tally, reached: reached.length };
}
