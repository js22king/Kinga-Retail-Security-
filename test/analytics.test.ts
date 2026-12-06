import { describe, expect, it } from 'vitest';
import { ewma, falseAlarmRate, handoffs, incidentMetrics, meshTopology, moduleHealth, packetLoss, recoveredAssets, severityOf, signalQuality } from '../src/domain/analytics.js';
import type { IncidentRecord } from '../src/domain/incident.js';
import type { DeviceRecord } from '../src/domain/types.js';

const inc = (over: Partial<IncidentRecord>): IncidentRecord => ({
  incidentId: 'i', orgId: 'acme', storeId: 's1', state: 'OPEN',
  trigger: { eventType: 'tamper_cable_cut', source: 'module', sourceId: 'm1' },
  openedAt: 0, decisionDeadline: 0, modules: [{ moduleId: 'm1', tier: 'standard' }], moduleIds: ['m1'], eventCount: 1, version: 1,
  ...over,
});

describe('analytics', () => {
  it('rates severity', () => {
    expect(severityOf(inc({ state: 'STOLEN' }))).toBe('critical');
    expect(severityOf(inc({ trigger: { eventType: 'left_zone', source: 'module', sourceId: 'm1' }, modules: [{ moduleId: 'm1', tier: 'premium' }] }))).toBe('high');
    expect(severityOf(inc({ modules: [1, 2, 3].map((n) => ({ moduleId: `m${n}`, tier: 'standard' as const })) }))).toBe('high');
    expect(severityOf(inc({ trigger: { eventType: 'heartbeat_lost', source: 'watchdog', sourceId: 'm1' }, likelyDeadBattery: true }))).toBe('low');
    expect(severityOf(inc({}))).toBe('medium');
  });

  it('counts unacknowledged alerts, temporary vs verified', () => {
    const m = incidentMetrics([
      inc({ incidentId: 'a' }),
      inc({ incidentId: 'b', trigger: { eventType: 'perimeter_breach', source: 'perimeter', sourceId: 'g1' } }),
      inc({ incidentId: 'c', state: 'TRACKING' }),
      { ...inc({ incidentId: 'd' }), lastDecision: { action: 'confirm_subject' } } as IncidentRecord,
      inc({ incidentId: 'e', state: 'STOLEN' }),
      inc({ incidentId: 'f', state: 'RECOVERED' }),
    ]);
    expect(m.activeUnacknowledged).toBe(2);
    expect(m.activeUnacknowledgedByType).toEqual({ tamper_cable_cut: 1, perimeter_breach: 1 });
    expect(m.temporary).toBe(4);
    expect(m.verifiedTheft).toBe(2);
    expect(m.bySeverity.critical).toBe(1);
  });

  it('computes false alarm rate from human decisions only', () => {
    const t = (outcome: 'false_alarm' | 'no_theft' | 'timeout') => ({ incidentId: 'x', storeId: 's1', outcome, purgedAt: 1 });
    const r = falseAlarmRate([t('false_alarm'), t('false_alarm'), t('no_theft'), t('timeout')], 1);
    expect(r).toMatchObject({ falseAlarms: 2, noTheft: 1, timedOut: 1, verifiedTheft: 1, falseAlarmRate: 0.75 });
    expect(falseAlarmRate([], 0).falseAlarmRate).toBe(0);
  });

  it('lists handoffs and recovered value', () => {
    const stolen = inc({ state: 'STOLEN', modules: [{ moduleId: 'm1', tier: 'premium' }], stolen: { reason: 'r', actor: 'u', at: 5, itemsTaken: [{ description: 'TV', quantity: 2, unitPrice: 399 }] } });
    expect(handoffs([stolen])[0]).toMatchObject({ liveTracking: true, cadStatus: 'pending_integration', committedAt: 5 });
    const rec = recoveredAssets([{ ...stolen, state: 'RECOVERED' }]);
    expect(rec.totalValue).toBe(798);
    expect(rec.totalItems).toBe(2);
  });

  it('summarizes module and gateway health', () => {
    const now = 1_000_000;
    const d = (over: Partial<DeviceRecord>): DeviceRecord => ({ moduleId: 'm', storeId: 's1', tier: 'standard', publicKey: 'k', armed: true, ...over });
    const h = moduleHealth(
      [d({ batteryPct: 5 }), d({ batteryPct: 15, armed: false }), d({ batteryPct: 80, heartbeatLostAt: 1 }), d({ tier: 'premium' })],
      [
        { gatewayId: 'g1', storeId: 's1', lastSeenAt: now, wifiRssi: -50, packetLossAvgPct: 1 },
        { gatewayId: 'g2', storeId: 's1', lastSeenAt: now, uplink: 'cellular', cellularRssi: -80, packetLossAvgPct: 9 },
        { gatewayId: 'g3', storeId: 's1', lastSeenAt: now - 10 * 60_000 },
      ],
      now,
    );
    expect(h.modules).toMatchObject({ total: 4, active: 3, inactive: 1, offline: 1, byTier: { standard: 3, premium: 1 } });
    expect(h.battery).toEqual({ replace_now: 1, plan_swap: 1, ok: 0, good: 1, unknown: 1 });
    expect(h.lowBattery.map((x) => x.batteryPct)).toEqual([5, 15]);
    expect(h.gateways.signal).toEqual({ excellent: 1, good: 0, fair: 0, poor: 1, offline: 1 });
    expect(h.gateways.onCellularBackup).toBe(1);
    expect(h.gateways.avgPacketLossPct).toBe(5);
    expect(h.gateways.highPacketLoss.map((g) => g.gatewayId)).toEqual(['g2']);
  });

  it('computes packet loss and mesh links', () => {
    expect(packetLoss(95, 100)).toBe(5);
    expect(packetLoss(120, 100)).toBe(0);
    expect(packetLoss(1, 0)).toBeUndefined();
    expect(ewma(undefined, 10)).toBe(10);
    expect(ewma(10, 0)).toBe(7);
    expect(signalQuality({ gatewayId: 'g', storeId: 's', lastSeenAt: 0 }, 10 * 60_000)).toBe('offline');
    const mesh = meshTopology(
      [
        { gatewayId: 'g1', storeId: 's1', lastSeenAt: 1, neighbors: [{ gatewayId: 'g2', rssi: -70 }] },
        { gatewayId: 'g2', storeId: 's1', lastSeenAt: 1, neighbors: [{ gatewayId: 'g1', rssi: -71 }] },
        { gatewayId: 'g3', storeId: 's1', lastSeenAt: 1, neighbors: [{ gatewayId: 'g1', rssi: -92 }] },
      ],
      1,
    );
    expect(mesh.links).toHaveLength(2);
    expect(mesh.nodes.find((n) => n.gatewayId === 'g3')?.isolated).toBe(true);
    expect(mesh.nodes.find((n) => n.gatewayId === 'g1')?.isolated).toBe(false);
  });
});
