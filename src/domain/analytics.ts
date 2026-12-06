import type { IncidentRecord, IncidentState, ItemTaken } from './incident.js';
import type { DeviceRecord } from './types.js';

/**
 * Aggregations behind the admin dashboard widgets. Pure functions over records so they can be
 * unit tested and later moved to a streaming aggregate (DynamoDB Streams) without changing shape.
 */

export type Severity = 'critical' | 'high' | 'medium' | 'low';

/**
 * critical: verified theft (Stolen) still being tracked or worked
 * high:     a Premium module off-site, or several modules in one incident (organized grab)
 * medium:   a single tamper or perimeter breach
 * low:      heartbeat lost that looks like a dead battery
 */
export function severityOf(i: Pick<IncidentRecord, 'state' | 'trigger' | 'modules' | 'likelyDeadBattery'>): Severity {
  if (i.state === 'STOLEN') return 'critical';
  const offsite = i.trigger.eventType === 'left_zone' || i.trigger.eventType === 'geofence_exit';
  if ((offsite && i.modules.some((m) => m.tier === 'premium')) || i.modules.length >= 3) return 'high';
  if (i.trigger.eventType === 'heartbeat_lost' && i.likelyDeadBattery) return 'low';
  return 'medium';
}

export interface IncidentMetrics {
  /** Open incidents nobody has acted on yet (the live "Active Tamper Alerts" counter). */
  activeUnacknowledged: number;
  activeUnacknowledgedByType: Record<string, number>;
  /** Temporary = OPEN or TRACKING (evidence still purgeable). Verified = STOLEN and later. */
  temporary: number;
  verifiedTheft: number;
  byState: Record<IncidentState, number>;
  bySeverity: Record<Severity, number>;
}

export function incidentMetrics(incidents: readonly IncidentRecord[]): IncidentMetrics {
  const byState: Record<IncidentState, number> = { OPEN: 0, TRACKING: 0, STOLEN: 0, RECOVERED: 0, CLOSED: 0, PURGED: 0 };
  const bySeverity: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const activeUnacknowledgedByType: Record<string, number> = {};
  let activeUnacknowledged = 0;
  for (const i of incidents) {
    byState[i.state] += 1;
    if (i.state === 'OPEN' || i.state === 'TRACKING' || i.state === 'STOLEN') bySeverity[severityOf(i)] += 1;
    if (i.state === 'OPEN' && !(i as IncidentRecord & { lastDecision?: unknown; acknowledgedAt?: number }).lastDecision && !(i as IncidentRecord & { acknowledgedAt?: number }).acknowledgedAt) {
      activeUnacknowledged += 1;
      activeUnacknowledgedByType[i.trigger.eventType] = (activeUnacknowledgedByType[i.trigger.eventType] ?? 0) + 1;
    }
  }
  return {
    activeUnacknowledged,
    activeUnacknowledgedByType,
    temporary: byState.OPEN + byState.TRACKING,
    verifiedTheft: byState.STOLEN + byState.RECOVERED + byState.CLOSED,
    byState,
    bySeverity,
  };
}

export interface HandoffRow {
  incidentId: string;
  storeId: string;
  committedAt?: number;
  /** True while a Premium module in the incident is still reporting GNSS fixes. */
  liveTracking: boolean;
  itemsTaken: ItemTaken[];
  cadStatus: 'pending_integration' | 'sent' | 'acknowledged';
}

export function handoffs(incidents: readonly IncidentRecord[]): HandoffRow[] {
  return incidents
    .filter((i) => i.state === 'STOLEN')
    .map((i) => ({
      incidentId: i.incidentId,
      storeId: i.storeId,
      committedAt: i.stolen?.at,
      liveTracking: i.modules.some((m) => m.tier === 'premium'),
      itemsTaken: i.stolen?.itemsTaken ?? [],
      cadStatus: ((i as IncidentRecord & { cadStatus?: HandoffRow['cadStatus'] }).cadStatus ?? 'pending_integration'),
    }))
    .sort((a, b) => (b.committedAt ?? 0) - (a.committedAt ?? 0));
}

export interface RecoveredRow {
  incidentId: string;
  storeId: string;
  recoveredAt?: number;
  items: ItemTaken[];
  value: number;
}

export function recoveredAssets(incidents: readonly IncidentRecord[]): { rows: RecoveredRow[]; totalValue: number; totalItems: number } {
  const rows = incidents
    .filter((i) => i.state === 'RECOVERED')
    .map((i) => {
      const items = i.stolen?.itemsTaken ?? [];
      return {
        incidentId: i.incidentId,
        storeId: i.storeId,
        recoveredAt: (i as IncidentRecord & { endedAt?: number }).endedAt,
        items,
        value: round2(items.reduce((s, it) => s + (it.unitPrice ?? 0) * it.quantity, 0)),
      };
    })
    .sort((a, b) => (b.recoveredAt ?? 0) - (a.recoveredAt ?? 0));
  return {
    rows,
    totalValue: round2(rows.reduce((s, r) => s + r.value, 0)),
    totalItems: rows.reduce((s, r) => s + r.items.reduce((n, it) => n + it.quantity, 0), 0),
  };
}

export interface Tombstone {
  incidentId: string;
  storeId: string;
  outcome: 'false_alarm' | 'no_theft' | 'timeout';
  purgedAt: number;
}

/** Share of decided incidents that were purged as false alarms or no theft. */
export function falseAlarmRate(tombstones: readonly Tombstone[], committedCount: number) {
  const falseAlarms = tombstones.filter((t) => t.outcome === 'false_alarm').length;
  const noTheft = tombstones.filter((t) => t.outcome === 'no_theft').length;
  const timedOut = tombstones.filter((t) => t.outcome === 'timeout').length;
  const decided = falseAlarms + noTheft + committedCount;
  return {
    falseAlarms,
    noTheft,
    timedOut,
    verifiedTheft: committedCount,
    /** Of incidents a human decided, the share purged as false alarm or no theft. */
    falseAlarmRate: decided ? round4((falseAlarms + noTheft) / decided) : 0,
    totalPurged: tombstones.length,
  };
}

export const BATTERY_BUCKETS = [
  { label: 'replace_now', max: 10 },
  { label: 'plan_swap', max: 20 },
  { label: 'ok', max: 50 },
  { label: 'good', max: 100 },
] as const;

export interface GatewayRecord {
  gatewayId: string;
  storeId: string;
  lastSeenAt?: number;
  /** Set by the MQTT Last Will when the gateway drops off without disconnecting cleanly. */
  offlineAt?: number;
  /** Wi-Fi RSSI in dBm reported by the gateway. */
  wifiRssi?: number;
  /** Which backhaul it is using: store Wi-Fi or cellular backup. */
  uplink?: 'wifi' | 'cellular';
  cellularRssi?: number;
  modulesInRange?: number;
  /** Module packets lost over the last reporting interval, 0-100. */
  packetLossPct?: number;
  /** Exponentially weighted packet loss, smooths one bad interval. */
  packetLossAvgPct?: number;
  /** Neighbouring gateways this one hears, for the mesh topology view. */
  neighbors?: { gatewayId: string; rssi: number }[];
  zone?: string;
  /** Map placement, set by an admin (PUT /stores/{storeId}/gateways/{gatewayId}). */
  x?: number;
  y?: number;
  floor?: number;
  label?: string;
}

export const HIGH_PACKET_LOSS_PCT = 5;

/** Packet loss for one interval from what the gateway received versus heartbeats it expected. */
export function packetLoss(received: number, expected: number): number | undefined {
  if (!Number.isFinite(received) || !Number.isFinite(expected) || expected <= 0) return undefined;
  return round2(Math.min(100, Math.max(0, (1 - received / expected) * 100)));
}

export function ewma(prev: number | undefined, sample: number, alpha = 0.3): number {
  return round2(prev === undefined ? sample : alpha * sample + (1 - alpha) * prev);
}

/**
 * Mesh view: each gateway's health and links. A gateway with no neighbour above -85 dBm is
 * isolated (a coverage hole if it goes down).
 */
export function meshTopology(gateways: readonly GatewayRecord[], now: number) {
  const nodes = gateways.map((g) => ({
    gatewayId: g.gatewayId,
    storeId: g.storeId,
    zone: g.zone,
    quality: signalQuality(g, now),
    uplink: g.uplink,
    packetLossAvgPct: g.packetLossAvgPct,
    modulesInRange: g.modulesInRange,
    isolated: !(g.neighbors ?? []).some((n) => n.rssi >= -85),
  }));
  const seen = new Set<string>();
  const links: { a: string; b: string; rssi: number }[] = [];
  for (const g of gateways) {
    for (const n of g.neighbors ?? []) {
      const key = [g.gatewayId, n.gatewayId].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ a: g.gatewayId, b: n.gatewayId, rssi: n.rssi });
    }
  }
  return { nodes, links };
}

export type SignalQuality = 'excellent' | 'good' | 'fair' | 'poor' | 'offline';

export const GATEWAY_OFFLINE_MS = 5 * 60 * 1000;

/** Offline when its Last Will fired after the last status, or it has been silent too long. */
export function isGatewayOffline(g: Pick<GatewayRecord, 'lastSeenAt' | 'offlineAt'>, now: number): boolean {
  if (!g.lastSeenAt || now - g.lastSeenAt > GATEWAY_OFFLINE_MS) return true;
  return g.offlineAt !== undefined && g.offlineAt >= g.lastSeenAt;
}

export function signalQuality(g: GatewayRecord, now: number): SignalQuality {
  if (isGatewayOffline(g, now)) return 'offline';
  const rssi = g.uplink === 'cellular' ? g.cellularRssi : g.wifiRssi;
  if (rssi === undefined) return 'fair';
  if (rssi >= -55) return 'excellent';
  if (rssi >= -67) return 'good';
  if (rssi >= -75) return 'fair';
  return 'poor';
}

export function moduleHealth(devices: readonly DeviceRecord[], gateways: readonly GatewayRecord[], now: number) {
  const battery: Record<string, number> = { replace_now: 0, plan_swap: 0, ok: 0, good: 0, unknown: 0 };
  let active = 0;
  let inactive = 0;
  let offline = 0;
  let inIncident = 0;
  const byTier = { standard: 0, premium: 0 };
  for (const d of devices) {
    byTier[d.tier] += 1;
    if (d.armed) active += 1;
    else inactive += 1;
    if (d.heartbeatLostAt) offline += 1;
    if (d.openIncidentId) inIncident += 1;
    if (d.batteryPct === undefined) battery.unknown! += 1;
    else battery[BATTERY_BUCKETS.find((b) => d.batteryPct! <= b.max)!.label]! += 1;
  }
  const signal: Record<SignalQuality, number> = { excellent: 0, good: 0, fair: 0, poor: 0, offline: 0 };
  let onCellularBackup = 0;
  let lossSum = 0;
  let lossCount = 0;
  const highPacketLoss: { gatewayId: string; storeId: string; packetLossAvgPct: number }[] = [];
  for (const g of gateways) {
    const q = signalQuality(g, now);
    signal[q] += 1;
    if (q !== 'offline' && g.uplink === 'cellular') onCellularBackup += 1;
    if (q !== 'offline' && g.packetLossAvgPct !== undefined) {
      lossSum += g.packetLossAvgPct;
      lossCount += 1;
      if (g.packetLossAvgPct >= HIGH_PACKET_LOSS_PCT) highPacketLoss.push({ gatewayId: g.gatewayId, storeId: g.storeId, packetLossAvgPct: g.packetLossAvgPct });
    }
  }
  const lowBattery = devices
    .filter((d) => d.batteryPct !== undefined && d.batteryPct <= 20)
    .sort((a, b) => a.batteryPct! - b.batteryPct!)
    .slice(0, 50)
    .map((d) => ({ moduleId: d.moduleId, storeId: d.storeId, batteryPct: d.batteryPct, estimatedLifeDays: d.estimatedLifeDays, displayId: d.displayId }));
  return {
    modules: { total: devices.length, active, inactive, offline, inIncident, byTier },
    battery,
    lowBattery,
    gateways: {
      total: gateways.length,
      signal,
      onCellularBackup,
      avgPacketLossPct: lossCount ? round2(lossSum / lossCount) : undefined,
      highPacketLoss: highPacketLoss.sort((a, b) => b.packetLossAvgPct - a.packetLossAvgPct),
    },
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
