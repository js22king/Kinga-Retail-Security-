import { describe, expect, it } from 'vitest';
import { chainEntry, verifyChain, GENESIS, type ChainEntry } from '../src/domain/audit.js';
import { buildCadText, buildEido, totalValue } from '../src/domain/cad.js';
import { heardAt, isOverdue, receive, validateNewTransfer, type TransferRecord } from '../src/domain/transfer.js';
import { jobDocument, planFor, rolloutStatus, targetGroups } from '../src/domain/ota.js';
import { estimatePosition, rssiWeight, type GatewayPlacement } from '../src/domain/location.js';
import { applySettingsPatch, defaultSettings } from '../src/domain/store.js';
import type { IncidentRecord } from '../src/domain/incident.js';

describe('audit hash chain', () => {
  const build = (n: number) => {
    const out: ChainEntry[] = [];
    for (let i = 0; i < n; i++) {
      const prev = out.at(-1);
      out.push(chainEntry('org#acme', prev && { stream: prev.stream, seq: prev.seq, hash: prev.hash }, { actor: 'u', action: `a${i}` }, 1000 + i));
    }
    return out;
  };

  it('verifies an intact chain from genesis', () => {
    const chain = build(5);
    expect(chain[0]!.prevHash).toBe(GENESIS);
    const r = verifyChain(chain);
    expect(r.ok).toBe(true);
    expect(r.head?.seq).toBe(5);
  });

  it('detects an edited entry, a deleted entry and a mismatched anchor', () => {
    const edited = build(4);
    edited[1] = { ...edited[1]!, body: { actor: 'mallory', action: 'a1' } };
    expect(verifyChain(edited).problems).toContainEqual({ seq: 2, problem: 'hash_mismatch' });

    const deleted = build(4);
    deleted.splice(2, 1);
    const r = verifyChain(deleted);
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.problem)).toEqual(expect.arrayContaining(['gap', 'prev_hash_mismatch']));

    const chain = build(3);
    expect(verifyChain(chain, { seq: 2, hash: chain[1]!.hash }).ok).toBe(true);
    expect(verifyChain(chain, { seq: 2, hash: 'f'.repeat(64) }).problems).toContainEqual({ seq: 2, problem: 'anchor_mismatch' });
  });

  it('a fully recomputed rewrite still fails the vault anchor', () => {
    const chain = build(3);
    const anchor = { seq: 3, hash: chain[2]!.hash };
    const rewritten: ChainEntry[] = [];
    for (const e of chain) {
      const prev = rewritten.at(-1);
      rewritten.push(chainEntry(e.stream, prev && { stream: prev.stream, seq: prev.seq, hash: prev.hash }, e.seq === 1 ? { actor: 'mallory', action: 'x' } : e.body, e.at));
    }
    expect(verifyChain(rewritten).ok).toBe(true);
    expect(verifyChain(rewritten, anchor).ok).toBe(false);
  });
});

describe('CAD export', () => {
  const incident: IncidentRecord = {
    incidentId: '01JABC', orgId: 'acme', storeId: 's1', state: 'STOLEN',
    trigger: { eventType: 'left_zone', source: 'module', sourceId: 'm1', zone: 'electronics' },
    openedAt: Date.UTC(2026, 11, 6, 8), decisionDeadline: 0, modules: [{ moduleId: 'm1', tier: 'premium' }], moduleIds: ['m1'], eventCount: 2, version: 3, committed: true,
    stolen: { reason: 'Seen leaving through exit 2 without paying', actor: 'mon-1', at: Date.UTC(2026, 11, 6, 8, 5), itemsTaken: [{ sku: 'OLED65', description: '65-inch OLED TV', quantity: 1, unitPrice: 1899.99 }, { description: 'Soundbar', quantity: 2, unitPrice: 149.5 }] },
  };
  const input = {
    incident,
    store: { storeId: 's1', name: 'Acme Electronics #12', address: '100 Main St, Springfield, MO', timezone: 'America/Chicago', region: 'MO', lat: 37.2, lon: -93.29 },
    lastFix: { lat: 37.21, lon: -93.3, ts: Date.UTC(2026, 11, 6, 8, 7), accuracyM: 6 },
    liveMapUrl: 'https://example.test/live/abc',
    evidence: { manifestDigest: 'ab'.repeat(32) },
    generatedAt: Date.UTC(2026, 11, 6, 8, 8),
  };

  it('builds the EIDO-aligned object with property, both locations and links', () => {
    const e = buildEido(input);
    expect(e.incidentComponent).toMatchObject({ incidentTrackingIdentifier: 'KINGA-01JABC', incidentStatus: 'Active', incidentTypeCommonRegistryText: 'Theft/Retail' });
    expect(e.incidentComponent.incidentDescription).toContain('$2198.99');
    expect(e.locationComponent.map((l) => l.locationType)).toEqual(['IncidentLocation', 'LastKnownLocation']);
    expect(e.propertyComponent).toHaveLength(2);
    expect(e.linksComponent).toEqual([{ rel: 'live-map', href: 'https://example.test/live/abc' }]);
    expect(e.evidenceManifestSha256).toBe('ab'.repeat(32));
    expect(e.personComponent).toEqual([]);
    expect(totalValue(incident.stolen!.itemsTaken)).toBe(2198.99);
  });

  it('builds a fixed-order text log', () => {
    const text = buildCadText(input);
    const lines = text.trim().split('\n');
    expect(lines[0]).toBe('INCIDENT: KINGA-01JABC');
    expect(text).toContain('LOCATION: Acme Electronics #12, 100 Main St, Springfield, MO (37.2, -93.29)');
    expect(text).toContain('PROPERTY: 1 x 65-inch OLED TV @ $1899.99; 2 x Soundbar @ $149.5');
    expect(text).toContain('VEHICLE: n/a');
  });

  it('refuses incidents that were never committed', () => {
    expect(() => buildEido({ ...input, incident: { ...incident, state: 'TRACKING' } })).toThrow(/committed/);
  });
});

describe('inter-store transit', () => {
  const now = 1_000_000;
  const transfer = (): TransferRecord => ({
    transferId: 't1', orgId: 'acme', fromStoreId: 's1', toStoreId: 's2', state: 'IN_TRANSIT', moduleIds: ['m1', 'm2', 'm3'],
    modules: { m1: { status: 'in_transit' }, m2: { status: 'in_transit' }, m3: { status: 'in_transit' } },
    createdBy: 'u', createdAt: now, departedAt: now, expectedArrivalAt: now + 3_600_000, openShard: 'OPEN', version: 1,
  });

  it('validates new transfers', () => {
    expect(validateNewTransfer({ fromStoreId: 's1', toStoreId: 's2', moduleIds: ['a', 'b'], expectedArrivalAt: now + 1, now })).toEqual(['a', 'b']);
    expect(() => validateNewTransfer({ fromStoreId: 's1', toStoreId: 's1', moduleIds: ['a'], expectedArrivalAt: now + 1, now })).toThrow(/differ/);
    expect(() => validateNewTransfer({ fromStoreId: 's1', toStoreId: 's2', moduleIds: ['a', 'a'], expectedArrivalAt: now + 1, now })).toThrow(/twice/);
    expect(() => validateNewTransfer({ fromStoreId: 's1', toStoreId: 's2', moduleIds: ['a'], expectedArrivalAt: now - 1, now })).toThrow(/future/);
    expect(() => validateNewTransfer({ fromStoreId: 's1', toStoreId: 's2', moduleIds: ['a'], expectedArrivalAt: now + 15 * 86_400_000, now })).toThrow(/at most/);
  });

  it('receives partially, then closes with the rest marked missing', () => {
    const t = transfer();
    const first = receive(t, ['m1', 'mX'], now, false);
    expect(first.state).toBe('IN_TRANSIT');
    expect(first.unexpected).toEqual(['mX']);
    const final = receive({ ...t, modules: first.modules }, ['m2'], now, true);
    expect(final.state).toBe('RECEIVED_WITH_EXCEPTIONS');
    expect(final.modules.m3!.status).toBe('missing');
    const all = receive(t, ['m1', 'm2', 'm3'], now, false);
    expect(all.state).toBe('RECEIVED');
  });

  it('auto-arrives at the destination and flags a wrong store', () => {
    const t = transfer();
    expect(heardAt(t, 'm1', 's2', now)).toEqual({ status: 'arrived', changed: true });
    expect(heardAt(t, 'm1', 's2', now).changed).toBe(false);
    expect(heardAt(t, 'm2', 's1', now).changed).toBe(false);
    expect(heardAt(t, 'm3', 's9', now)).toEqual({ status: 'misrouted', changed: true });
    expect(t.modules.m3).toMatchObject({ status: 'misrouted', heardAtStoreId: 's9' });
  });

  it('is overdue two hours after the expected arrival', () => {
    expect(isOverdue(transfer(), now + 3_600_000 + 2 * 3_600_000 + 1)).toBe(true);
    expect(isOverdue(transfer(), now + 3_600_000 + 60_000)).toBe(false);
  });
});

describe('OTA', () => {
  it('plans staged rollouts by default and validates overrides', () => {
    expect(planFor(undefined).maxPerMinute).toBe(20);
    expect(planFor('all_at_once').maxPerMinute).toBe(1000);
    expect(() => planFor('staged', { maxPerMinute: 0 })).toThrow();
    expect(() => planFor('staged', { abortFailurePct: 0 })).toThrow();
  });

  it('targets gateways for Standard modules and builds job documents', () => {
    expect(targetGroups('module_standard', ['s1'])).toEqual(['kinga-gw-s1']);
    expect(targetGroups('module_premium', ['s1', 's2'])).toEqual(['kinga-pm-s1', 'kinga-pm-s2']);
    const doc = jobDocument({ kind: 'firmware', deviceClass: 'module_standard', firmware: { firmwareId: 'f1', version: '1.2.0', sha256: 'aa', s3Key: 'firmware/x.bin' }, bucket: 'b' });
    expect(doc).toMatchObject({ operation: 'relay_module_firmware', version: '1.2.0' });
    expect((doc as { url: string }).url).toBe('${aws:iot:s3-presigned-url:https://s3.amazonaws.com/b/firmware/x.bin}');
    expect(jobDocument({ kind: 'config', deviceClass: 'gateway', config: { heartbeatSeconds: 60 } })).toMatchObject({ operation: 'apply_config' });
    expect(() => jobDocument({ kind: 'config', deviceClass: 'gateway', config: {} })).toThrow();
  });

  it('summarizes progress', () => {
    expect(rolloutStatus({ queued: 5, inProgress: 5, succeeded: 8, failed: 2 }, 'IN_PROGRESS')).toEqual({ total: 20, succeeded: 8, failed: 2, pending: 10, percentComplete: 50, failureRatePct: 20, state: 'IN_PROGRESS' });
  });
});

describe('store map positioning', () => {
  const g = (gatewayId: string, x: number, y: number, floor = 0): [string, GatewayPlacement] => [gatewayId, { gatewayId, x, y, floor, zone: `z-${gatewayId}` }];
  const placements = new Map([g('a', 0, 0), g('b', 10, 0), g('c', 0, 10), g('up', 5, 5, 1)]);

  it('weights by signal strength', () => {
    expect(rssiWeight(-40) / rssiWeight(-60)).toBeCloseTo(10, 5);
    const est = estimatePosition([{ gatewayId: 'a', rssi: -50, at: 100 }, { gatewayId: 'b', rssi: -70, at: 100 }], placements, 100)!;
    expect(est.x).toBeCloseTo(0.9, 1);
    expect(est.nearestGatewayId).toBe('a');
    expect(est.zone).toBe('z-a');
  });

  it('ignores stale sightings and other floors', () => {
    const est = estimatePosition(
      [{ gatewayId: 'a', rssi: -60, at: 0 }, { gatewayId: 'up', rssi: -45, at: 10 * 60_000 }, { gatewayId: 'c', rssi: -90, at: 10 * 60_000 }],
      placements,
      10 * 60_000,
    )!;
    expect(est.floor).toBe(1);
    expect(est.gateways).toBe(1);
    expect(estimatePosition([{ gatewayId: 'a', rssi: -50, at: 0 }], placements, 60 * 60_000)).toBeUndefined();
  });
});

describe('store settings added in this PR', () => {
  it('defaults the rolling video buffer to 7 days and validates CAD endpoints', () => {
    const s = defaultSettings('FL');
    expect(s.videoBufferDays).toBe(7);
    const store = { region: 'FL', format: 'standard' as const, settings: s };
    expect(() => applySettingsPatch(store, { videoBufferDays: 0 })).toThrow(/1 to 30/);
    expect(() => applySettingsPatch(store, { cadEndpointUrl: 'http://cad.example.test' })).toThrow(/https/);
    expect(() => applySettingsPatch(store, { cadEndpointUrl: 'https://cad.example.test' })).toThrow(/cadSecretArn/);
    expect(applySettingsPatch(store, { cadEndpointUrl: 'https://cad.example.test', cadSecretArn: 'arn:aws:secretsmanager:us-east-1:1:secret:kinga/cad/x' }).cadEndpointUrl).toBe('https://cad.example.test');
  });
});
