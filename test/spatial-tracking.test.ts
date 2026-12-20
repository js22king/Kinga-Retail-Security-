import { describe, expect, it } from 'vitest';
import {
  autoSetup, beamPolygon, bearing, cameraAdjacency, camerasForTrigger, coverageReport, deriveZoneLinks, geofenceCheck,
  validateMap, validatePlacement, viewScore, type CameraMap, type SpatialCamera,
} from '../src/domain/spatial.js';
import { applyLive, backtrack, checkLost, cosine, newTrack, publicTrack, type Detection, type TrackContext } from '../src/domain/tracking.js';
import { alertRecipients, dueRecipients, onShift, validateShifts, type ShiftEntry, type Staffer } from '../src/domain/alert-routing.js';
import { applyViewerPatch, resolveTiles, type ViewerState } from '../src/domain/viewers.js';

// A 40 x 20 m store: entrance on the left, electronics on the right, exit door bottom-left,
// parking lot outside to the left (negative x).
const rect = (x: number, y: number, w: number, h: number) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const map: CameraMap = {
  zones: [
    { zoneId: 'lot', name: 'Parking lot', kind: 'parking', polygon: rect(-30, 0, 28, 20) },
    { zoneId: 'entry', name: 'Entrance', kind: 'entrance', polygon: rect(0, 6, 6, 8) },
    { zoneId: 'aisle', name: 'Main aisle', kind: 'sales', polygon: rect(6, 6, 22, 8) },
    { zoneId: 'elec', name: 'Electronics', kind: 'sales', polygon: rect(28, 0, 12, 20) },
    { zoneId: 'exit', name: 'Exit door', kind: 'exit', polygon: rect(0, 0, 3, 3), warnDistanceM: 4 },
  ],
  walls: [{ a: { x: 20, y: 0 }, b: { x: 20, y: 5 } }],
};
const cams: SpatialCamera[] = [
  { cameraId: 'c-lot', placement: { x: -2, y: 10, headingDeg: 270, fovDeg: 100, rangeM: 30 }, source: 'owner' },
  { cameraId: 'c-door', placement: { x: 3, y: 10, headingDeg: 90, fovDeg: 120, rangeM: 12 } },
  { cameraId: 'c-aisle', placement: { x: 17, y: 10, headingDeg: 90, fovDeg: 90, rangeM: 14 } },
  { cameraId: 'c-elec', placement: { x: 39, y: 10, headingDeg: 270, fovDeg: 110, rangeM: 14 } },
  { cameraId: 'c-neighbour', placement: { x: -25, y: 2, headingDeg: 135, fovDeg: 90, rangeM: 20 }, source: 'third_party', shareConsent: false },
];

describe('spatial camera map', () => {
  it('scores points inside the beam and nothing outside it, behind walls or beyond range', () => {
    const p = { x: 0, y: 0, headingDeg: 90, fovDeg: 60, rangeM: 10 };
    expect(bearing({ x: 0, y: 0 }, { x: 5, y: 0 })).toBe(90);
    expect(viewScore(p, { x: 5, y: 0 })).toBeGreaterThan(0.6);
    expect(viewScore(p, { x: 0, y: 5 })).toBe(0); // 90 degrees off axis
    expect(viewScore(p, { x: 12, y: 0 })).toBe(0); // out of range
    expect(viewScore(p, { x: 5, y: 0 }, [{ a: { x: 3, y: -1 }, b: { x: 3, y: 1 } }])).toBe(0);
    expect(viewScore({ ...p, fovDeg: 360 }, { x: 0, y: 5 })).toBeGreaterThan(0);
    expect(beamPolygon(p, 4)).toHaveLength(6);
  });

  it('links cameras to the zones they cover and reports coverage', () => {
    const links = deriveZoneLinks(cams, map);
    expect(links.get('c-elec')).toContain('elec');
    expect(links.get('c-door')).toContain('entry');
    const report = coverageReport(cams, map);
    expect(report.find((r) => r.zoneId === 'elec')!.coveredPct).toBeGreaterThan(50);
  });

  it('picks the cameras for an alarm: module links first, then the module position, then the zone', () => {
    const picks = camerasForTrigger(cams, map, { zone: 'Electronics', position: { x: 33, y: 10 }, moduleCameraIds: ['c-aisle'] });
    expect(picks[0]).toMatchObject({ cameraId: 'c-aisle', why: 'module_link' });
    expect(picks.map((p) => p.cameraId)).toContain('c-elec');
    expect(picks.map((p) => p.cameraId)).not.toContain('c-neighbour');
  });

  it('aims unset cameras automatically, keeps manual ones, and finds gaps', () => {
    const raw: SpatialCamera[] = [
      { cameraId: 'a', placement: { x: 39, y: 10, headingDeg: 90, fovDeg: 90, rangeM: 14 } }, // pointing at the wall
      { cameraId: 'm', placement: { x: 3, y: 10, headingDeg: 90, fovDeg: 120, rangeM: 12, setBy: 'manual' } },
    ];
    const res = autoSetup(raw, map);
    const a = res.suggestions.find((s) => s.cameraId === 'a')!;
    expect(a.placement.headingDeg).toBeGreaterThan(180); // turned to face into the store
    expect(a.zoneIds).toContain('elec');
    expect(res.suggestions.some((s) => s.cameraId === 'm')).toBe(false);
    expect(res.gaps.map((g) => g.zoneId)).toContain('lot');
  });

  it('builds the handoff graph from overlapping or nearby views', () => {
    const adj = cameraAdjacency(cams, map);
    expect(adj.get('c-door')!.map((n) => n.cameraId)).toEqual(expect.arrayContaining(['c-lot', 'c-aisle']));
  });

  it('warns on approach to a fenced zone and flags a breach inside it', () => {
    expect(geofenceCheck({ x: 5, y: 2 }, map.zones)).toEqual([expect.objectContaining({ zoneId: 'exit', status: 'approaching' })]);
    expect(geofenceCheck({ x: 1, y: 1 }, map.zones)[0]).toMatchObject({ zoneId: 'exit', status: 'inside' });
    expect(geofenceCheck({ x: 20, y: 10 }, map.zones)).toEqual([]);
  });

  it('validates maps and placements', () => {
    expect(() => validatePlacement({ x: 1, y: 1, headingDeg: 0, fovDeg: 5, rangeM: 10 })).toThrow(/fovDeg/);
    expect(validatePlacement({ x: 1, y: 1, headingDeg: -90, fovDeg: 90, rangeM: 10 })).toMatchObject({ headingDeg: 270, setBy: 'manual' });
    expect(() => validateMap({ zones: [{ zoneId: 'z', kind: 'nope', polygon: rect(0, 0, 1, 1) }] })).toThrow(/kind/);
    expect(validateMap(map).zones).toHaveLength(5);
  });
});

// Appearance vectors: the subject, and a different shopper.
const SUBJ = [0.9, 0.1, 0.4, 0.1];
const OTHER = [0.1, 0.9, 0.1, 0.4];
const jitter = (v: number[], k: number) => v.map((x, i) => x + (i === k % 4 ? 0.03 : 0));
const det = (id: string, cameraId: string, at: number, x: number, y: number, emb = SUBJ, extra: Partial<Detection> = {}): Detection => ({ detectionId: id, cameraId, at, kind: 'person', position: { x, y }, embedding: jitter(emb, at), confidence: 0.9, ...extra });
const T = 1_800_000_000_000;
const ctx: TrackContext = { cameras: cams, map, faceStills: true, plateReads: false };

describe('subject tracking', () => {
  it('locks on to the person at the module, not a bystander', () => {
    const t = newTrack('i1', 's1', T, ['c-elec']);
    const { track, locked } = applyLive(t, [det('far', 'c-elec', T + 1000, 29, 3, OTHER), det('near', 'c-elec', T + 1500, 33, 10)], ctx, { x: 33, y: 10 });
    expect(locked).toBe(true);
    expect(track.status).toBe('locked');
    expect(track.forward[0]!.detectionId).toBe('near');
    expect(track.primaryCameraId).toBe('c-elec');
  });

  it('follows the subject across cameras, ignores look-alikes that could not get there, and hands off', () => {
    let { track } = applyLive(newTrack('i1', 's1', T, ['c-elec']), [det('d0', 'c-elec', T, 33, 10)], ctx, { x: 33, y: 10 });
    const step = applyLive(track, [
      det('teleport', 'c-door', T + 1000, 4, 10), // 29 m in 1 s: impossible
      det('d1', 'c-aisle', T + 6000, 22, 10),
      det('bystander', 'c-aisle', T + 6500, 23, 9, OTHER),
      det('d2', 'c-door', T + 12000, 6, 10),
    ], ctx);
    track = step.track;
    expect(track.forward.map((p) => p.detectionId)).toEqual(['d0', 'd1', 'd2']);
    expect(step.handoff?.to).toBe('c-door');
    expect(track.watchCameraIds[0]).toBe('c-door');
    expect(checkLost(track, T + 12000 + 60_000).status).toBe('lost');
    expect(publicTrack(track)).not.toHaveProperty('signature');
  });

  it('backtracks to the entrance and the vehicle in the lot, skipping non-consenting third-party feeds', () => {
    const { track } = applyLive(newTrack('i1', 's1', T, ['c-elec']), [det('d0', 'c-elec', T, 33, 10)], ctx, { x: 33, y: 10 });
    const buffered: Detection[] = [
      det('b-aisle', 'c-aisle', T - 120_000, 15, 10),
      det('b-aisle-other', 'c-aisle', T - 118_000, 15, 11, OTHER),
      det('b-door', 'c-door', T - 150_000, 4, 10),
      det('b-lot', 'c-lot', T - 170_000, -8, 10, SUBJ, { faceVisible: true, quality: 0.95 }),
      det('b-neighbour', 'c-neighbour', T - 200_000, -20, 5),
      { detectionId: 'car', cameraId: 'c-lot', at: T - 200_000, kind: 'vehicle', position: { x: -12, y: 12 }, embedding: [], plate: 'ABC1234' },
    ];
    const res = backtrack(track, buffered, ctx);
    expect(res.track.backward.map((p) => p.detectionId)).toEqual(['b-lot', 'b-door', 'b-aisle']);
    expect(res.complete).toBe(true);
    expect(res.track.entry).toMatchObject({ kind: 'parking', cameraId: 'c-lot' });
    expect(res.track.vehicle).toMatchObject({ detectionId: 'car', plate: undefined }); // plate reads off
    expect(backtrack(track, buffered, { ...ctx, plateReads: true }).track.vehicle?.plate).toBe('ABC1234');
    expect(res.track.keyframes.some((k) => k.kind === 'face' && k.detectionId === 'b-lot')).toBe(true);
    expect(backtrack(track, buffered, { ...ctx, faceStills: false }).track.keyframes.some((k) => k.kind === 'face')).toBe(false);
  });

  it('cosine similarity', () => {
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([], [])).toBe(0);
  });
});

describe('alert routing', () => {
  const store = { storeId: 's1', orgId: 'acme', timezone: 'America/Chicago', ackTimeoutSeconds: 60 };
  const staff: Staffer[] = [
    { sub: 'admin', orgId: 'acme', roles: ['org_admin'], stores: [] },
    { sub: 'mon-day', orgId: 'acme', roles: ['monitor'], stores: ['s1'] },
    { sub: 'mon-night', orgId: 'acme', roles: ['monitor'], stores: ['s1'] },
    { sub: 'mgr', orgId: 'acme', roles: ['store_manager'], stores: ['s1'] },
    { sub: 'floor', orgId: 'acme', roles: ['staff'], stores: ['s1'] },
    { sub: 'other-store', orgId: 'acme', roles: ['monitor'], stores: ['s2'] },
    { sub: 'cop', orgId: 'acme', roles: ['police'], stores: ['*'] },
  ];
  const shifts: ShiftEntry[] = [
    { shiftId: 'a', sub: 'mon-day', days: [1, 2, 3, 4, 5], start: '08:00', end: '16:00' },
    { shiftId: 'b', sub: 'mon-night', days: [1, 2, 3, 4, 5], start: '22:00', end: '06:00' },
    { shiftId: 'c', sub: 'floor', days: [1, 2, 3, 4, 5], start: '08:00', end: '16:00' },
  ];
  // Wednesday 2026-12-16 10:00 in Chicago = 16:00 UTC.
  const wedMorning = Date.UTC(2026, 11, 16, 16, 0);
  // Thursday 2026-12-17 02:00 in Chicago = 08:00 UTC (Wednesday's night shift).
  const thuNight = Date.UTC(2026, 11, 17, 8, 0);

  it('handles day and overnight shifts in the store time zone', () => {
    expect(onShift(shifts[0]!, wedMorning, store.timezone)).toBe(true);
    expect(onShift(shifts[1]!, wedMorning, store.timezone)).toBe(false);
    expect(onShift(shifts[1]!, thuNight, store.timezone)).toBe(true);
  });

  it('alerts the watching admin and on-shift monitor at once, staff get keep-distance only, then escalates', () => {
    const r = alertRecipients({ store, staff, shifts, watchers: [{ sub: 'admin', connectionId: 'x' }], at: wedMorning });
    const by = Object.fromEntries(r.map((x) => [x.sub, x]));
    expect(by.admin).toMatchObject({ tier: 0, reason: 'watching', delivery: ['console_popup', 'push'] });
    expect(by['mon-day']).toMatchObject({ tier: 0, reason: 'on_shift', canView: true });
    expect(by.floor).toMatchObject({ tier: 0, delivery: ['keep_distance'], canView: false });
    expect(by.mgr).toMatchObject({ tier: 1, notifyAfterS: 60 });
    expect(by['mon-night']).toBeUndefined();
    expect(by['other-store']).toBeUndefined();
    expect(by.cop).toBeUndefined();
    expect(dueRecipients(r, 0, false, new Set()).map((x) => x.sub).sort()).toEqual(['admin', 'floor', 'mon-day']);
    expect(dueRecipients(r, 61, false, new Set(['admin', 'floor', 'mon-day'])).map((x) => x.sub)).toEqual(['mgr']);
    expect(dueRecipients(r, 61, true, new Set(['admin', 'floor', 'mon-day']))).toEqual([]);
  });

  it('never leaves an alarm with nobody: falls back to org admins', () => {
    const r = alertRecipients({ store, staff, shifts: [], watchers: [], at: wedMorning });
    expect(r.find((x) => x.sub === 'admin')).toMatchObject({ tier: 0, reason: 'fallback' });
  });

  it('validates shifts', () => {
    expect(() => validateShifts([{ sub: 'a', days: [7], start: '08:00', end: '16:00' }])).toThrow(/days/);
    expect(() => validateShifts([{ sub: 'a', days: [1], start: '8am', end: '16:00' }])).toThrow(/HH:MM/);
    expect(validateShifts([{ sub: 'a', days: [3, 1, 1], start: '08:00', end: '16:00' }])[0]!.days).toEqual([1, 3]);
  });
});

describe('multi-viewer', () => {
  const track = {
    ...newTrack('i1', 's1', T, ['c-elec']),
    status: 'locked' as const,
    primaryCameraId: 'c-door',
    watchCameraIds: ['c-door', 'c-lot', 'c-aisle'],
    forward: [{ detectionId: 'd0', cameraId: 'c-elec', at: T, similarity: 1 }, { detectionId: 'd2', cameraId: 'c-door', at: T + 12000, similarity: 0.9 }],
    backward: [{ detectionId: 'b-lot', cameraId: 'c-lot', at: T - 170_000, similarity: 0.9 }],
  };
  const base: ViewerState = { incidentId: 'i1', viewerId: 'v1', sub: 'admin', mode: 'follow', layout: 4, joinedAt: T, updatedAt: T, expiresAt: 0 };

  it('gives each viewer their own tiles from the same shared track', () => {
    const follow = resolveTiles(track, base);
    expect(follow[0]).toMatchObject({ cameraId: 'c-door', role: 'main', playback: { mode: 'LIVE' } });
    const pinned = resolveTiles(track, { ...base, mode: 'pinned', pinnedCameraId: 'c-elec' });
    expect(pinned.slice(0, 2).map((t) => [t.cameraId, t.role])).toEqual([['c-elec', 'main'], ['c-door', 'ai_pick']]);
    const replay = resolveTiles(track, { ...base, replayFrom: T - 170_000 });
    expect(replay[0]).toMatchObject({ cameraId: 'c-lot', playback: { mode: 'ON_DEMAND', start: T - 170_000 } });
    expect(resolveTiles(track, { ...base, layout: 1 })).toHaveLength(1);
  });

  it('validates viewer changes and refreshes the TTL', () => {
    expect(() => applyViewerPatch(base, { mode: 'pinned' }, T)).toThrow(/pinnedCameraId/);
    expect(applyViewerPatch(base, { pinnedCameraId: 'c-lot' }, T + 1000)).toMatchObject({ mode: 'pinned', pinnedCameraId: 'c-lot', expiresAt: Math.floor((T + 1000) / 1000) + 120 });
    expect(() => applyViewerPatch(base, { replayFrom: T + 10_000 }, T)).toThrow(/past/);
    expect(applyViewerPatch({ ...base, replayFrom: T - 1 }, { replayFrom: undefined }, T).replayFrom).toBeUndefined();
  });
});
