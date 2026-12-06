import type { IncidentState, Severity } from './api/types';

export const money = (n: number) => n.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export function timeAgo(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** "82%, about 2 years 7 months left" */
export function lifeLeft(months: number) {
  if (months <= 0) return 'replace now';
  const y = Math.floor(months / 12), m = months % 12;
  const parts = [y ? `${y} year${y > 1 ? 's' : ''}` : '', m ? `${m} month${m > 1 ? 's' : ''}` : ''].filter(Boolean);
  return `about ${parts.join(' ')} left`;
}

export const SEVERITY: Record<Severity, { label: string; color: string; icon: string }> = {
  critical: { label: 'Critical', color: 'var(--critical)', icon: '◆' },
  high: { label: 'High', color: 'var(--serious)', icon: '▲' },
  medium: { label: 'Medium', color: 'var(--warning)', icon: '●' },
  low: { label: 'Low', color: 'var(--good)', icon: '○' },
};

export const STATE_LABEL: Record<IncidentState, string> = {
  open: 'Awaiting monitor', identifying: 'Identifying', tracking: 'Tracking', stolen: 'Stolen (committed)',
  handed_off: 'With police', recovered: 'Recovered', false_alarm: 'False alarm', no_theft: 'No theft', expired: 'Expired', closed: 'Closed',
};
export const TRIGGER_LABEL = { tamper: 'Tamper', left_zone: 'Left zone', perimeter: 'Perimeter breach', missed_heartbeat: 'Missed heartbeat' } as const;

export function batteryStatus(pct: number, warn = 20, crit = 10) {
  if (pct <= crit) return { color: 'var(--critical)', label: 'Replace now' };
  if (pct <= warn) return { color: 'var(--serious)', label: 'Plan swap' };
  return { color: 'var(--good)', label: 'Healthy' };
}
export function signalStatus(dbm: number) {
  if (dbm >= -65) return { color: 'var(--good)', label: 'Strong' };
  if (dbm >= -80) return { color: 'var(--warning)', label: 'Fair' };
  return { color: 'var(--critical)', label: 'Weak' };
}
