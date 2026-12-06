import { describe, expect, it } from 'vitest';
import { canonicalize, verifyModuleSignature } from '../src/domain/signature.js';
import { parseTopic } from '../src/domain/topics.js';
import { allowedActions, nextState, prefillItemsTaken, validateDecision, DecisionError, secondsUntilDeadline } from '../src/domain/incident.js';
import { crossedAlertLevel, dischargeRatePctPerDay, estimateBattery, formatBatteryLife } from '../src/domain/battery.js';
import { checkAssignable, checkItem, checkPallet, AssignmentError, MAX_PALLET_MODULES } from '../src/domain/assignment.js';
import { moduleKeys } from './helpers.js';
import type { DeviceRecord, InventoryItem } from '../src/domain/types.js';

describe('signature', () => {
  it('canonicalizes with sorted keys and no undefined', () => {
    expect(canonicalize({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });

  it('verifies a module signature and rejects tampering', () => {
    const { publicKeyB64, signPayload } = moduleKeys();
    const msg = signPayload({ moduleId: 'm1', storeId: 's1', eventType: 'tamper_cable_cut', seq: 5, deviceTs: 1 });
    expect(verifyModuleSignature(msg, publicKeyB64)).toBe(true);
    // topic is added by the IoT rule and is not part of the signed bytes
    expect(verifyModuleSignature({ ...msg, topic: 'stores/s1/modules/m1/alert' }, publicKeyB64)).toBe(true);
    expect(verifyModuleSignature({ ...msg, seq: 6 }, publicKeyB64)).toBe(false);
    expect(verifyModuleSignature({ ...msg, signature: '' }, publicKeyB64)).toBe(false);
    expect(verifyModuleSignature(msg, moduleKeys().publicKeyB64)).toBe(false);
  });
});

describe('topics', () => {
  it('parses known topics', () => {
    expect(parseTopic('stores/s1/modules/m1/alert')).toEqual({ kind: 'module_alert', storeId: 's1', sourceId: 'm1' });
    expect(parseTopic('stores/s1/modules/m1/heartbeat')?.kind).toBe('module_heartbeat');
    expect(parseTopic('stores/s1/modules/m1/location')?.kind).toBe('module_location');
    expect(parseTopic('stores/s1/perimeter/g1/alert')?.kind).toBe('perimeter_alert');
    expect(parseTopic('stores/s1/gateways/g1/status')?.kind).toBe('gateway_status');
  });
  it('rejects unknown or malformed topics', () => {
    expect(parseTopic('stores/s1/modules/m1/other')).toBeUndefined();
    expect(parseTopic('stores/s 1/modules/m1/alert')).toBeUndefined();
    expect(parseTopic('stores/s1/modules/m1/alert/x')).toBeUndefined();
    expect(parseTopic('')).toBeUndefined();
  });
});

describe('incident lifecycle', () => {
  it('follows the documented transitions', () => {
    expect(nextState('OPEN', 'confirm_subject')).toBe('TRACKING');
    expect(nextState('OPEN', 'false_alarm')).toBe('PURGED');
    expect(nextState('TRACKING', 'no_theft')).toBe('PURGED');
    expect(nextState('TRACKING', 'stolen')).toBe('STOLEN');
    expect(nextState('STOLEN', 'recovered')).toBe('RECOVERED');
    expect(nextState('STOLEN', 'false_alarm')).toBeUndefined();
    expect(nextState('PURGED', 'stolen')).toBeUndefined();
    expect(allowedActions('RECOVERED')).toEqual([]);
  });

  it('only a monitor can press Stolen, and it needs a reason and items', () => {
    const base = { action: 'stolen' as const, actor: 'u', at: 1, reason: 'Seen on camera leaving', itemsTaken: [{ description: 'TV', quantity: 1 }] };
    expect(validateDecision('TRACKING', ['monitor'], base)).toBe('STOLEN');
    expect(() => validateDecision('TRACKING', ['staff'], base)).toThrow(DecisionError);
    expect(() => validateDecision('TRACKING', ['org_admin'], base)).toThrow(/not permitted/);
    expect(() => validateDecision('TRACKING', ['monitor'], { ...base, reason: '' })).toThrow(/reason/);
    expect(() => validateDecision('TRACKING', ['monitor'], { ...base, itemsTaken: [] })).toThrow(/item/);
    expect(() => validateDecision('TRACKING', ['monitor'], { ...base, itemsTaken: [{ description: 'TV', quantity: 0 }] })).toThrow(/quantity/);
    expect(() => validateDecision('STOLEN', ['monitor'], base)).toThrow(/cannot stolen/);
  });

  it('staff can mark recovered but not decide', () => {
    expect(validateDecision('STOLEN', ['staff'], { action: 'recovered', actor: 'u', at: 1 })).toBe('RECOVERED');
    expect(() => validateDecision('OPEN', ['staff'], { action: 'false_alarm', actor: 'u', at: 1 })).toThrow(/not permitted/);
  });

  it('prefills items taken from module merchandise, grouping by SKU', () => {
    const merch = (sku: string, description: string, unitPrice?: number) => ({ assignmentId: 'a', sku, description, unitPrice });
    const items = prefillItemsTaken([
      { moduleId: 'm1', tier: 'standard', merchandise: merch('TV55', '55-inch LED TV', 399) },
      { moduleId: 'm2', tier: 'standard', merchandise: merch('TV55', '55-inch LED TV', 399) },
      { moduleId: 'm3', tier: 'premium', merchandise: merch('OLED65', '65-inch OLED TV') },
      { moduleId: 'm4', tier: 'standard' },
    ]);
    expect(items).toEqual([
      { sku: 'TV55', description: '55-inch LED TV', quantity: 2, unitPrice: 399, moduleId: 'm1' },
      { sku: 'OLED65', description: '65-inch OLED TV', quantity: 1, unitPrice: undefined, moduleId: 'm3' },
    ]);
  });

  it('never waits less than a second', () => {
    expect(secondsUntilDeadline(1000, 5000)).toBe(1);
    expect(secondsUntilDeadline(61_000, 1_000)).toBe(60);
  });
});

describe('battery', () => {
  const DAY = 86_400_000;
  it('estimates from discharge rate when there is enough history', () => {
    const samples = Array.from({ length: 31 }, (_, i) => ({ ts: i * DAY, pct: 90 - i * 0.1 }));
    expect(dischargeRatePctPerDay(samples)).toBeCloseTo(0.1, 5);
    const est = estimateBattery({ tier: 'standard', currentPct: 87, samples });
    expect(est.method).toBe('discharge_rate');
    expect(est.remainingDays).toBe(870);
  });

  it('falls back to rated life for new modules', () => {
    const est = estimateBattery({ tier: 'standard', currentPct: 100, samples: [{ ts: 0, pct: 100 }, { ts: DAY, pct: 100 }] });
    expect(est.method).toBe('rated_life');
    expect(est.remainingDays).toBe(1095);
  });

  it('does not count tracking sessions as idle drain, and keeps a Premium reserve', () => {
    const samples = Array.from({ length: 31 }, (_, i) => ({ ts: i * DAY, pct: 90 - i * 0.1 - (i >= 15 ? 6 : 0) }));
    const withTracking = estimateBattery({ tier: 'premium', currentPct: 81, samples, trackingPctUsed: 6 });
    const without = estimateBattery({ tier: 'premium', currentPct: 81, samples });
    expect(withTracking.reservePct).toBe(36);
    expect(withTracking.trackingReserveOk).toBe(true);
    // The chase's 6% is taken out of the idle rate, so the life estimate is longer.
    expect(without.idleDrainPctPerDay! - withTracking.idleDrainPctPerDay!).toBeCloseTo(0.2, 5);
    expect(withTracking.remainingDays).toBeGreaterThan(without.remainingDays);
    const low = estimateBattery({ tier: 'premium', currentPct: 30, samples: [] });
    expect(low.trackingReserveOk).toBe(false);
    expect(low.remainingDays).toBe(0);
  });

  it('formats life like the doc', () => {
    expect(formatBatteryLife({ pct: 82, remainingDays: 960 })).toBe('82%, about 2 years 7 months left');
    expect(formatBatteryLife({ pct: 9, remainingDays: 12 })).toBe('9%, about 12 days left');
  });

  it('alerts once at 20% and once at 10%', () => {
    expect(crossedAlertLevel(25, undefined)).toBeUndefined();
    expect(crossedAlertLevel(19, undefined)).toBe(20);
    expect(crossedAlertLevel(18, 20)).toBeUndefined();
    expect(crossedAlertLevel(9, 20)).toBe(10);
    expect(crossedAlertLevel(8, undefined)).toBe(10);
    expect(crossedAlertLevel(5, 10)).toBeUndefined();
  });
});

describe('assignment rules', () => {
  const device = (over: Partial<DeviceRecord> = {}): DeviceRecord => ({ moduleId: 'm1', storeId: 's1', tier: 'standard', publicKey: 'k', armed: false, ...over });
  it('refuses modules that are still assigned, in an incident, or in another store', () => {
    expect(checkAssignable(device(), 'm1', 's1').moduleId).toBe('m1');
    expect(() => checkAssignable(undefined, 'm1', 's1')).toThrow(/not registered/);
    expect(() => checkAssignable(device({ storeId: 's2' }), 'm1', 's1')).toThrow(/another store/);
    expect(() => checkAssignable(device({ currentAssignmentId: 'a1' }), 'm1', 's1')).toThrow(/release it first/);
    expect(() => checkAssignable(device({ openIncidentId: 'i1' }), 'm1', 's1')).toThrow(/incident/);
  });
  it('refuses inactive items', () => {
    const item = { storeId: 's1', sku: 'X', description: 'x', active: false, updatedAt: 0, searchText: 'x' } as InventoryItem;
    expect(() => checkItem(item, 'X')).toThrow(/inactive/);
    expect(() => checkItem(undefined, 'X')).toThrow(AssignmentError);
  });
  it('validates pallets', () => {
    expect(checkPallet(['a', 'b'])).toEqual(['a', 'b']);
    expect(() => checkPallet([])).toThrow(/no modules/);
    expect(() => checkPallet(['a', 'a'])).toThrow(/more than once/);
    expect(() => checkPallet(Array.from({ length: MAX_PALLET_MODULES + 1 }, (_, i) => `m${i}`))).toThrow(/at most/);
  });
});
