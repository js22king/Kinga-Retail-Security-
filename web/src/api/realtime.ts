// Real-time alerts. With VITE_REALTIME_URL set (the backend's RealtimeUrl stack
// output) the app keeps a WebSocket open: incident events trigger an immediate
// refetch of the store's incidents, and battery/transfer events surface as
// notices. Polling continues as a safety net (every 30 s while the socket is
// up, every 4 s without it, 15 s in a background tab).
import { api, usingMock } from './client';
import type { Incident } from './types';
import { idToken } from '../auth';

const REALTIME_URL = import.meta.env.VITE_REALTIME_URL as string | undefined;
const ACTIVE = new Set(['open', 'identifying', 'tracking']);
const RANK = { low: 0, medium: 1, high: 2, critical: 3 } as const;

export interface AlertEvent { incident: Incident; reason: 'new' | 'escalated' }
/** A pushed event that isn't an incident (Battery Low, Transfer Overdue, ...). */
export interface Notice { type: string; text: string; storeId?: string; at: string; incidentId?: string; urgent?: boolean }
export type LiveStatus = 'live' | 'polling' | 'reconnecting';

/* Last known link status, shared so the dashboard's status strip can show it without opening a second socket. */
let currentStatus: LiveStatus = 'polling';
const statusListeners = new Set<() => void>();
export const liveStatus = {
  get: () => currentStatus,
  subscribe: (fn: () => void) => { statusListeners.add(fn); return () => { statusListeners.delete(fn); }; },
};
function publishStatus(s: LiveStatus) { currentStatus = s; statusListeners.forEach((fn) => fn()); }

interface PushMessage { type: string; source: string; at: string; detail?: Record<string, unknown> }

function noticeText(m: PushMessage): string {
  const d = m.detail ?? {};
  if (m.type === 'Battery Low') return `Battery low on ${d.moduleId ?? 'a module'}${d.batteryPct !== undefined ? ` (${d.batteryPct}%)` : ''}`;
  if (m.type === 'Transfer Overdue') return `Transfer ${d.transferId ?? ''} is overdue`.replace('  ', ' ');
  if (m.type === 'Transfer Module Misrouted') return `Module ${d.moduleId ?? ''} on transfer ${d.transferId ?? ''} was seen at the wrong store`;
  if (m.type === 'Alarm Alert') return `${d.escalation ? 'Escalated: ' : ''}alarm in ${d.zone ?? 'the store'}. AI is tracking the subject on camera ${d.primaryCameraId ?? ''}. Watch live.`.replace(' .', '.');
  if (m.type === 'Keep Distance Notice') return `Security alert in ${d.zone ?? 'the store'}. Do not approach or follow anyone. Keep your distance.`;
  if (m.type === 'Geofence Approach') return `Subject is ${d.distanceM} m from ${d.zone}${d.primaryCameraId ? ` (camera ${d.primaryCameraId})` : ''}`;
  if (m.type === 'Geofence Breach') return `Subject entered ${d.zone}${d.primaryCameraId ? ` (camera ${d.primaryCameraId})` : ''}`;
  if (m.type === 'Backtrack Complete') return `Path traced back to the ${d.entryKind === 'parking' ? 'parking lot' : d.entryKind === 'entrance' ? 'entrance' : 'earliest sighting'}${d.vehicleFound ? ', vehicle found' : ''}`;
  if (m.type === 'Edge Box Offline') return `Video box ${d.edgeId ?? ''} went offline. Cameras keep recording, but AI tracking is paused${Array.isArray(d.openIncidents) && d.openIncidents.length ? ` for ${d.openIncidents.length} open incident${d.openIncidents.length > 1 ? 's' : ''}` : ''}.`.replace('  ', ' ');
  if (m.type === 'Edge Box Online') return `Video box ${d.edgeId ?? ''} is back online${d.resumed ? `. AI tracking resumed for ${d.resumed} open incident${Number(d.resumed) > 1 ? 's' : ''}` : ''}.`.replace('  ', ' ');
  return m.type;
}
const URGENT = new Set(['Alarm Alert', 'Geofence Breach', 'Keep Distance Notice']);
/** Incident events that are notices in their own right (the rest just refresh the incident list). */
const INCIDENT_NOTICES = new Set(['Alarm Alert', 'Keep Distance Notice', 'Geofence Approach', 'Geofence Breach', 'Backtrack Complete']);

/** Opens the push socket; reconnects with a fresh token and backoff. Returns a closer. */
function connectPush(onMessage: (m: PushMessage) => void, onStatus: (s: LiveStatus) => void): () => void {
  if (!REALTIME_URL || usingMock) { onStatus('polling'); return () => {}; }
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function open() {
    const token = await idToken();
    if (closed) return;
    if (!token) { onStatus('polling'); return; }
    const sep = REALTIME_URL!.includes('?') ? '&' : '?';
    ws = new WebSocket(`${REALTIME_URL}${sep}token=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      attempt = 0; onStatus('live');
      ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ action: 'ping' })), 5 * 60_000);
    };
    ws.onmessage = (ev) => {
      try { const m = JSON.parse(ev.data) as PushMessage; if (m.type !== 'pong') onMessage(m); } catch { /* ignore non-JSON */ }
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (closed) return;
      onStatus('reconnecting');
      const wait = Math.min(30_000, 1000 * 2 ** attempt++); // closes after 2 h or token expiry: reconnect with a fresh token
      retry = setTimeout(open, wait);
    };
  }
  open();
  return () => { closed = true; clearInterval(ping); clearTimeout(retry); ws?.close(); };
}

export function subscribeIncidents(
  storeIds: string[],
  onAlert: (e: AlertEvent) => void,
  onList?: (l: Incident[]) => void,
  onNotice?: (n: Notice) => void,
  onStatus?: (s: LiveStatus) => void,
): () => void {
  const seen = new Map<string, Incident['severity']>();
  let primed = false;
  let stopped = false;
  let live = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function tick() {
    clearTimeout(timer);
    try {
      const list = await api.incidents(storeIds);
      onList?.(list);
      for (const i of list) {
        if (!ACTIVE.has(i.state)) continue;
        const prev = seen.get(i.id);
        if (primed && prev === undefined) onAlert({ incident: i, reason: 'new' });
        else if (primed && prev && RANK[i.severity] > RANK[prev]) onAlert({ incident: i, reason: 'escalated' });
        seen.set(i.id, i.severity);
      }
      primed = true;
    } catch { /* keep going; pages show their own errors */ }
    if (!stopped) timer = setTimeout(tick, document.hidden ? 15000 : live ? 30000 : 4000);
  }

  const stopPush = connectPush((m) => {
    const sid = m.detail?.storeId as string | undefined;
    if (sid && !storeIds.includes(sid)) return;
    if (m.source === 'kinga.incidents') {
      if (m.type === 'Track Updated') return;
      tick();
      if (INCIDENT_NOTICES.has(m.type)) onNotice?.({ type: m.type, text: noticeText(m), storeId: sid, at: m.at, incidentId: m.detail?.incidentId as string | undefined, urgent: URGENT.has(m.type) });
    } else onNotice?.({ type: m.type, text: noticeText(m), storeId: sid, at: m.at, urgent: m.type === 'Edge Box Offline' });
  }, (s) => { live = s === 'live'; publishStatus(s); onStatus?.(s); });

  const wake = () => { if (!document.hidden) tick(); };
  document.addEventListener('visibilitychange', wake);
  tick();
  return () => { stopped = true; clearTimeout(timer); stopPush(); document.removeEventListener('visibilitychange', wake); };
}
