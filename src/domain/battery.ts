import type { Tier } from './types.js';

/**
 * Battery life estimate. One model per tier: Standard spends almost everything on BLE
 * heartbeats; Premium has the same idle draw plus expensive 1 Hz cellular GNSS sessions,
 * and must keep a reserve that can cover a full recovery chase.
 *
 * The constants are placeholders until the hardware's measured current draw is known.
 */
export interface TierBatteryModel {
  ratedLifeDays: number;
  /** Battery percent consumed per hour of 1 Hz GNSS + cellular tracking. */
  pctPerTrackingHour: number;
  /** Hours of tracking the reserve must cover (doc example: 24 h). */
  reserveTrackingHours: number;
}

export const TIER_MODELS: Record<Tier, TierBatteryModel> = {
  standard: { ratedLifeDays: 3 * 365, pctPerTrackingHour: 0, reserveTrackingHours: 0 },
  premium: { ratedLifeDays: 3 * 365, pctPerTrackingHour: 1.5, reserveTrackingHours: 24 },
};

export const BATTERY_ALERT_LEVELS = [20, 10] as const;
export const MIN_HISTORY_DAYS = 7;
export const ESTIMATE_LOOKBACK_DAYS = 30;
const DAY_MS = 86_400_000;

export interface BatterySample {
  ts: number;
  pct: number;
}

export interface BatteryEstimate {
  pct: number;
  remainingDays: number;
  method: 'discharge_rate' | 'rated_life';
  /** Percent per day, idle draw only (tracking sessions excluded). */
  idleDrainPctPerDay?: number;
  /** Premium only: false when the battery can no longer cover a full recovery chase. */
  trackingReserveOk: boolean;
  reservePct: number;
}

/**
 * Least-squares slope of pct over time, in percent per day. Samples taken during a
 * tracking session are expected to be excluded by the caller via `trackingPctUsed`.
 */
export function dischargeRatePctPerDay(samples: readonly BatterySample[]): number | undefined {
  if (samples.length < 2) return undefined;
  const t0 = samples[0]!.ts;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const s of samples) {
    const x = (s.ts - t0) / DAY_MS;
    sx += x; sy += s.pct; sxx += x * x; sxy += x * s.pct;
  }
  const n = samples.length;
  const denom = n * sxx - sx * sx;
  if (denom === 0) return undefined;
  const slope = (n * sxy - sx * sy) / denom;
  return -slope;
}

export function estimateBattery(input: {
  tier: Tier;
  currentPct: number;
  samples: readonly BatterySample[];
  /** Battery percent spent on tracking inside the sample window, subtracted so it does not inflate idle drain. */
  trackingPctUsed?: number;
  ratedLifeDays?: number;
  /** Battery age in days, used with rated life when history is short. */
  ageDays?: number;
}): BatteryEstimate {
  const model = TIER_MODELS[input.tier];
  const pct = clampPct(input.currentPct);
  const reservePct = model.pctPerTrackingHour * model.reserveTrackingHours;
  const usablePct = Math.max(0, pct - reservePct);
  const trackingReserveOk = input.tier === 'standard' || pct >= reservePct;

  const sorted = [...input.samples].sort((a, b) => a.ts - b.ts);
  const spanDays = sorted.length >= 2 ? (sorted.at(-1)!.ts - sorted[0]!.ts) / DAY_MS : 0;
  const rawRate = spanDays >= MIN_HISTORY_DAYS ? dischargeRatePctPerDay(sorted) : undefined;

  if (rawRate !== undefined) {
    const trackingRate = (input.trackingPctUsed ?? 0) / spanDays;
    const idleRate = rawRate - trackingRate;
    if (idleRate > 0.0005) {
      return {
        pct,
        remainingDays: Math.floor(usablePct / idleRate),
        method: 'discharge_rate',
        idleDrainPctPerDay: round(idleRate, 4),
        trackingReserveOk,
        reservePct,
      };
    }
  }

  const rated = input.ratedLifeDays ?? model.ratedLifeDays;
  const ratedDrain = 100 / rated;
  return {
    pct,
    remainingDays: Math.floor(usablePct / ratedDrain),
    method: 'rated_life',
    idleDrainPctPerDay: round(ratedDrain, 4),
    trackingReserveOk,
    reservePct,
  };
}

/** Lowest alert level newly crossed, if any (20% plan a swap, 10% replace now). */
export function crossedAlertLevel(pct: number, lastAlertLevel: number | undefined): number | undefined {
  const crossed = BATTERY_ALERT_LEVELS.filter((lvl) => pct <= lvl && (lastAlertLevel === undefined || lvl < lastAlertLevel));
  return crossed.length ? Math.min(...crossed) : undefined;
}

/** "82%, about 2 years 7 months left" */
export function formatBatteryLife(est: Pick<BatteryEstimate, 'pct' | 'remainingDays'>): string {
  const months = Math.floor(est.remainingDays / 30.44);
  const years = Math.floor(months / 12);
  const rem = months % 12;
  let life: string;
  if (est.remainingDays < 31) life = `about ${est.remainingDays} day${est.remainingDays === 1 ? '' : 's'} left`;
  else if (years === 0) life = `about ${rem} month${rem === 1 ? '' : 's'} left`;
  else life = `about ${years} year${years === 1 ? '' : 's'}${rem ? ` ${rem} month${rem === 1 ? '' : 's'}` : ''} left`;
  return `${Math.round(est.pct)}%, ${life}`;
}

const clampPct = (p: number) => Math.min(100, Math.max(0, p));
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
