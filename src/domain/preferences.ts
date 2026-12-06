/** Per-user notification preferences. Alerts that protect people (incident opened for a monitor) cannot be turned off. */

export type Channel = 'push' | 'sms' | 'email';

export interface NotificationPreferences {
  incidentAlerts: Channel[];
  batteryAlerts: Channel[];
  transitAlerts: Channel[];
  otaAlerts: Channel[];
  dailyDigest: boolean;
  /** Local quiet hours "HH:MM"; incident alerts still come through. */
  quietHours?: { start: string; end: string; timezone: string };
  haptics: boolean;
  theme: 'dark' | 'light' | 'system';
}

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  incidentAlerts: ['push'],
  batteryAlerts: ['push'],
  transitAlerts: ['push'],
  otaAlerts: ['email'],
  dailyDigest: false,
  haptics: true,
  theme: 'dark',
};

const CHANNELS: Channel[] = ['push', 'sms', 'email'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class PreferencesError extends Error {
  readonly status = 400 as const;
}

export function mergePreferences(current: NotificationPreferences, patch: Partial<NotificationPreferences>, roles: readonly string[]): NotificationPreferences {
  const next = { ...current, ...patch };
  for (const k of ['incidentAlerts', 'batteryAlerts', 'transitAlerts', 'otaAlerts'] as const) {
    if (!Array.isArray(next[k]) || !next[k].every((c) => CHANNELS.includes(c))) throw new PreferencesError(`${k} must list push, sms or email`);
    next[k] = [...new Set(next[k])];
  }
  if (roles.includes('monitor') && next.incidentAlerts.length === 0) throw new PreferencesError('monitors must keep at least one incident alert channel');
  if (typeof next.dailyDigest !== 'boolean' || typeof next.haptics !== 'boolean') throw new PreferencesError('dailyDigest and haptics must be true or false');
  if (!['dark', 'light', 'system'].includes(next.theme)) throw new PreferencesError('theme must be dark, light or system');
  if (next.quietHours) {
    const q = next.quietHours;
    if (!HHMM.test(q.start) || !HHMM.test(q.end) || typeof q.timezone !== 'string' || !q.timezone) throw new PreferencesError('quietHours needs start and end as HH:MM and a timezone');
  }
  return next;
}
