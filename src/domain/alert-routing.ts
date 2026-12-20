/**
 * Who gets an alarm, and how. The store is silent: no siren, no strobe. Alerts only go to people
 * who are authorised and on duty, as remote notifications.
 *
 *   Tier 0, immediately:
 *     - anyone watching the monitoring console for this store right now (open WebSocket) with
 *       incident:read: at least the administrator who is watching always gets the pop-up;
 *     - monitors and managers whose shift covers this moment in the store's time zone;
 *     - on-shift floor staff get a silent "keep your distance" notice only (no video, no subject
 *       details), so nobody confronts the subject.
 *   Tier 1, if nobody acknowledges within the store's ackTimeoutSeconds:
 *     - store managers and regional managers with the store in scope, on shift or not.
 *   Tier 2, after twice the timeout:
 *     - the organisation's admins.
 *   Fallback: if tier 0 would be empty, org admins are promoted to tier 0, so an alarm never
 *   reaches nobody.
 */
import { canAccessStore, hasPermission, type Principal, type Role } from './rbac.js';

export interface ShiftEntry {
  shiftId: string;
  sub: string;
  displayName?: string;
  /** 0 = Sunday .. 6 = Saturday, in the store's time zone. */
  days: number[];
  /** Local "HH:MM". An end at or before the start runs past midnight. */
  start: string;
  end: string;
}

export interface Staffer extends Principal {
  displayName?: string;
}

export interface Watcher {
  sub: string;
  connectionId: string;
}

export type Delivery = 'console_popup' | 'push' | 'keep_distance';

export interface Recipient {
  sub: string;
  displayName?: string;
  tier: 0 | 1 | 2;
  delivery: Delivery[];
  reason: 'watching' | 'on_shift' | 'escalation' | 'fallback';
  /** Seconds after the alarm at which this recipient is notified. */
  notifyAfterS: number;
  /** Whether this person may open the video and the subject's location. */
  canView: boolean;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const validTime = (t: string) => HHMM.test(t);
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Weekday (0..6) and minute of day in a time zone. */
export function localClock(at: number, timeZone: string): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { day, minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** True when the shift covers this moment. Overnight shifts belong to the day they start. */
export function onShift(s: ShiftEntry, at: number, timeZone: string): boolean {
  const { day, minute } = localClock(at, timeZone);
  const start = minutes(s.start), end = minutes(s.end);
  if (end > start) return s.days.includes(day) && minute >= start && minute < end;
  const yesterday = (day + 6) % 7;
  return (s.days.includes(day) && minute >= start) || (s.days.includes(yesterday) && minute < end);
}

const VIEW_ROLES: ReadonlySet<Role> = new Set(['monitor', 'org_admin', 'store_manager', 'regional_manager', 'security_admin']);
const isViewer = (p: Principal) => p.roles.some((r) => VIEW_ROLES.has(r)) && hasPermission(p, 'incident:read');
const isFloorStaff = (p: Principal) => p.roles.includes('staff') && !isViewer(p);

export interface RoutingInput {
  store: { storeId: string; orgId: string; timezone: string; ackTimeoutSeconds: number };
  /** Everyone in the organisation with a role (from the user directory). */
  staff: readonly Staffer[];
  shifts: readonly ShiftEntry[];
  /** Open console connections right now. */
  watchers: readonly Watcher[];
  at: number;
}

export function alertRecipients(input: RoutingInput): Recipient[] {
  const { store, at } = input;
  const scoped = input.staff.filter((p) => canAccessStore(p, store) && !p.roles.includes('police') && !p.roles.includes('platform_admin'));
  const bySub = new Map(scoped.map((p) => [p.sub, p]));
  const watching = new Set(input.watchers.map((w) => w.sub).filter((s) => bySub.has(s)));
  const shifting = new Set(input.shifts.filter((s) => bySub.has(s.sub) && onShift(s, at, store.timezone)).map((s) => s.sub));
  const names = new Map(input.shifts.filter((s) => s.displayName).map((s) => [s.sub, s.displayName!]));
  const ack = store.ackTimeoutSeconds;
  const out = new Map<string, Recipient>();
  const put = (r: Recipient) => {
    const prev = out.get(r.sub);
    if (!prev || r.tier < prev.tier) out.set(r.sub, r);
    else if (r.tier === prev.tier) prev.delivery = [...new Set([...prev.delivery, ...r.delivery])];
  };
  const name = (p: Staffer) => p.displayName ?? names.get(p.sub);

  for (const p of scoped) {
    if (isViewer(p) && watching.has(p.sub)) put({ sub: p.sub, displayName: name(p), tier: 0, delivery: ['console_popup', 'push'], reason: 'watching', notifyAfterS: 0, canView: true });
    if (isViewer(p) && shifting.has(p.sub)) put({ sub: p.sub, displayName: name(p), tier: 0, delivery: ['push'], reason: 'on_shift', notifyAfterS: 0, canView: true });
    if (isFloorStaff(p) && shifting.has(p.sub)) put({ sub: p.sub, displayName: name(p), tier: 0, delivery: ['keep_distance'], reason: 'on_shift', notifyAfterS: 0, canView: false });
  }
  const tier0Viewers = [...out.values()].some((r) => r.tier === 0 && r.canView);
  for (const p of scoped) {
    if (p.roles.includes('store_manager') || p.roles.includes('regional_manager')) {
      put({ sub: p.sub, displayName: name(p), tier: 1, delivery: ['push'], reason: 'escalation', notifyAfterS: ack, canView: true });
    }
    if (p.roles.includes('org_admin')) {
      put(tier0Viewers
        ? { sub: p.sub, displayName: name(p), tier: 2, delivery: ['push'], reason: 'escalation', notifyAfterS: ack * 2, canView: true }
        : { sub: p.sub, displayName: name(p), tier: 0, delivery: ['push'], reason: 'fallback', notifyAfterS: 0, canView: true });
    }
  }
  return [...out.values()].sort((a, b) => a.tier - b.tier || a.sub.localeCompare(b.sub));
}

/** Recipients still to notify at `elapsedS` seconds, if nobody has acknowledged. */
export function dueRecipients(all: readonly Recipient[], elapsedS: number, acknowledged: boolean, alreadyNotified: ReadonlySet<string>): Recipient[] {
  return all.filter((r) => !alreadyNotified.has(r.sub) && r.notifyAfterS <= elapsedS && (r.tier === 0 || !acknowledged));
}

export class ShiftError extends Error {
  readonly status = 400 as const;
}

export function validateShifts(raw: unknown): ShiftEntry[] {
  if (!Array.isArray(raw)) throw new ShiftError('shifts must be a list');
  if (raw.length > 500) throw new ShiftError('at most 500 shifts per store');
  return raw.map((s, i) => {
    const e = s as Partial<ShiftEntry>;
    if (typeof e.sub !== 'string' || !e.sub) throw new ShiftError(`shift ${i}: sub (user id) is required`);
    if (!Array.isArray(e.days) || e.days.length === 0 || !e.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new ShiftError(`shift ${i}: days must be 0 (Sun) to 6 (Sat)`);
    if (typeof e.start !== 'string' || !validTime(e.start) || typeof e.end !== 'string' || !validTime(e.end)) throw new ShiftError(`shift ${i}: start and end must be HH:MM`);
    if (e.start === e.end) throw new ShiftError(`shift ${i}: start and end are the same`);
    return {
      shiftId: typeof e.shiftId === 'string' && e.shiftId ? e.shiftId.slice(0, 64) : `shift-${i + 1}`,
      sub: e.sub.slice(0, 128),
      displayName: typeof e.displayName === 'string' ? e.displayName.slice(0, 64) : undefined,
      days: [...new Set(e.days)].sort(),
      start: e.start,
      end: e.end,
    };
  });
}
