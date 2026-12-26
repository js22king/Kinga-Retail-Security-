/**
 * Phone push for alarm alerts. Pure: device validation and payload building, no AWS calls.
 *
 * Three kinds of device:
 *   web      the Kinga web app installed on a phone or desktop (Web Push with VAPID keys)
 *   ios      a native iOS build (APNs, through an SNS platform endpoint)
 *   android  a native Android build (FCM, through an SNS platform endpoint)
 *
 * Every alert is silent: no sound, so a phone in the store never gives the watcher away. Watching
 * admins get a time-sensitive banner and a vibration; floor staff get a quiet "keep your distance".
 * Payloads hold no video, no stills and nothing about the person, only where to look.
 */

export type PushPlatform = 'web' | 'ios' | 'android';

export interface WebSubscription { endpoint: string; keys: { p256dh: string; auth: string } }

export interface PushDevice {
  sub: string;
  deviceId: string;
  platform: PushPlatform;
  label?: string;
  /** web only */
  subscription?: WebSubscription;
  /** ios / android only: the token the OS gave the app, and the SNS endpoint made for it */
  token?: string;
  endpointArn?: string;
  createdAt: number;
  lastSeenAt: number;
  lastError?: string;
}

export const MAX_DEVICES_PER_USER = 10;

export class PushError extends Error {
  readonly status = 400 as const;
}

export interface Registration { platform: PushPlatform; label?: string; subscription?: WebSubscription; token?: string }

const B64URL = /^[A-Za-z0-9_-]+=*$/;

/** Checks a POST /me/devices body. Web push endpoints must be https; native tokens are opaque strings. */
export function validateRegistration(raw: unknown): Registration {
  const r = (raw ?? {}) as Partial<Registration>;
  if (r.platform !== 'web' && r.platform !== 'ios' && r.platform !== 'android') throw new PushError('platform must be web, ios or android');
  const label = typeof r.label === 'string' ? r.label.trim().slice(0, 60) || undefined : undefined;
  if (r.platform === 'web') {
    const s = r.subscription;
    if (!s || typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') throw new PushError('web devices need a push subscription with endpoint and keys');
    let url: URL;
    try { url = new URL(s.endpoint); } catch { throw new PushError('subscription endpoint is not a URL'); }
    if (url.protocol !== 'https:') throw new PushError('subscription endpoint must be https');
    if (!B64URL.test(s.keys.p256dh) || !B64URL.test(s.keys.auth)) throw new PushError('subscription keys must be base64url');
    return { platform: 'web', label, subscription: { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } } };
  }
  if (typeof r.token !== 'string' || r.token.length < 16 || r.token.length > 4096 || /\s/.test(r.token)) throw new PushError(`${r.platform} devices need the token the OS gave the app`);
  return { platform: r.platform, label, token: r.token };
}

/** Same subscription or token means the same device, so re-registering replaces instead of duplicating. */
export function deviceKey(r: Registration): string {
  const raw = r.platform === 'web' ? r.subscription!.endpoint : r.token!;
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${r.platform}-${h.toString(36)}-${raw.length.toString(36)}`;
}

export type PushKind = 'alarm' | 'geofence_approach' | 'geofence_breach' | 'keep_distance' | 'backtrack_complete';

export interface PushMessage {
  kind: PushKind;
  title: string;
  body: string;
  /** In-app path opened on tap (HashRouter path, without the #). */
  url: string;
  /** Same tag replaces the earlier banner for the incident instead of stacking. */
  tag: string;
  incidentId: string;
  /** Watching admins: stays on screen until tapped. */
  requireInteraction: boolean;
  /** time-sensitive breaks through Focus on iOS; staff notices stay passive */
  interruption: 'time-sensitive' | 'active' | 'passive';
  vibrate: number[];
}

export interface AlertDetail {
  incidentId: string;
  zone?: string;
  primaryCameraId?: string;
  cameraIds?: string[];
  eventType?: string;
  escalation?: boolean;
  distanceM?: number;
  vehicleFound?: boolean;
}

const EVENT_LABEL: Record<string, string> = {
  tamper_cable_cut: 'Tag cable cut', tamper_sensor_removed: 'Tag ripped off', tamper_case_opened: 'Tag opened', tamper_power_loss: 'Tag lost power',
  left_zone: 'Item left its zone', perimeter_breach: 'Perimeter breach', geofence_exit: 'Geofence breach', tag_shielded: 'Tag signal blocked', possible_jamming: 'Possible jamming',
};

/** Builds the banner for one EventBridge incident event. Returns null for events that never push. */
export function buildPush(detailType: string, d: AlertDetail): PushMessage | null {
  const where = d.zone ?? 'the store';
  const cam = d.primaryCameraId ?? d.cameraIds?.[0];
  const base = { incidentId: d.incidentId, tag: `kinga-${d.incidentId}`, url: `/track/${d.incidentId}` };
  switch (detailType) {
    case 'Alarm Alert': {
      const what = (d.eventType && EVENT_LABEL[d.eventType]) ?? 'Alarm';
      return { ...base, kind: 'alarm', title: `${d.escalation ? 'Unanswered: ' : ''}${what} in ${where}`,
        body: cam ? `AI is following the subject on ${cam}. Tap to watch live.` : 'Tap to watch live and see the subject\'s location.',
        requireInteraction: true, interruption: 'time-sensitive', vibrate: [120, 60, 120, 60, 120] };
    }
    case 'Geofence Approach':
      return { ...base, kind: 'geofence_approach', title: `Subject nearing ${where}`, body: `${d.distanceM != null ? `About ${Math.round(d.distanceM)} m away. ` : ''}Tap to watch live.`,
        requireInteraction: true, interruption: 'time-sensitive', vibrate: [120, 60, 120] };
    case 'Geofence Breach':
      return { ...base, kind: 'geofence_breach', title: `Geofence breached: ${where}`, body: 'The subject crossed the line. Tap to watch and decide on Stolen.',
        requireInteraction: true, interruption: 'time-sensitive', vibrate: [200, 80, 200, 80, 200] };
    case 'Keep Distance Notice':
      return { ...base, kind: 'keep_distance', url: '/', title: 'Alarm nearby: keep your distance', body: `Do not approach or follow anyone near ${where}. Security is watching.`,
        requireInteraction: false, interruption: 'active', vibrate: [60] };
    case 'Backtrack Complete':
      return { ...base, kind: 'backtrack_complete', title: d.vehicleFound ? 'Arrival traced to a vehicle' : 'Arrival traced', body: 'The AI traced the subject back to where they came in. Tap to review.',
        requireInteraction: false, interruption: 'passive', vibrate: [] };
    default:
      return null;
  }
}

/** Web Push body read by the service worker (web/public/sw.js). */
export function webPayload(m: PushMessage): string {
  return JSON.stringify({ title: m.title, body: m.body, url: m.url, tag: m.tag, incidentId: m.incidentId, kind: m.kind, requireInteraction: m.requireInteraction, vibrate: m.vibrate, silent: true });
}

/** SNS message with per-platform bodies (MessageStructure: json). No sound key, so iOS stays silent. */
export function snsMessage(m: PushMessage): string {
  const data = { url: m.url, incidentId: m.incidentId, kind: m.kind };
  const apns = JSON.stringify({ aps: { alert: { title: m.title, body: m.body }, 'interruption-level': m.interruption, 'thread-id': m.tag, 'mutable-content': 0 }, ...data });
  const fcm = JSON.stringify({ fcmV1Message: { message: {
    notification: { title: m.title, body: m.body },
    data,
    android: { priority: m.interruption === 'passive' ? 'NORMAL' : 'HIGH', notification: { tag: m.tag, channel_id: m.kind === 'keep_distance' ? 'kinga_staff' : 'kinga_alarms', default_sound: false, default_vibrate_timings: false, vibrate_timings: m.vibrate.map((ms) => `${ms / 1000}s`) } },
  } } });
  return JSON.stringify({ default: `${m.title}: ${m.body}`, APNS: apns, APNS_SANDBOX: apns, GCM: fcm });
}

/** Push recipients for one event: Alarm Alert names them in detail.push, the rest in detail.recipients. */
export function pushRecipients(detailType: string, d: { push?: unknown; recipients?: unknown }): string[] {
  const list = detailType === 'Alarm Alert' ? d.push : d.recipients;
  return Array.isArray(list) ? [...new Set(list.filter((s): s is string => typeof s === 'string' && s.length > 0))] : [];
}

/** Web Push and SNS errors that mean the device is gone for good and should be forgotten. */
export function isGone(err: { statusCode?: number; name?: string; message?: string }): boolean {
  if (err.statusCode === 404 || err.statusCode === 410) return true;
  return err.name === 'EndpointDisabledException' || /endpoint is disabled|EndpointDisabled|Invalid parameter: TargetArn/i.test(err.message ?? '');
}
