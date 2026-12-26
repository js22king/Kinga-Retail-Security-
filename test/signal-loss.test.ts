import { describe, expect, it } from 'vitest';
import { camerasCovering, classifyCause, footageWindow, isPossibleJamming, isSignalLost, signalLossAlert, type CameraCone } from '../src/domain/signal-loss.js';

describe('signal-loss detection', () => {
  const tag = { moduleId: 'm1', armed: true, released: false, lastBeaconAt: 10_000 };

  it('raises after three missed beacons, only for armed and unreleased tags', () => {
    expect(isSignalLost(tag, 12_500)).toBe(false);
    expect(isSignalLost(tag, 13_000)).toBe(true);
    expect(isSignalLost({ ...tag, released: true }, 60_000)).toBe(false);
    expect(isSignalLost({ ...tag, armed: false }, 60_000)).toBe(false);
  });

  it('calls jamming only when several tags drop together and the noise floor jumps', () => {
    const drops = [{ moduleId: 'a', at: 0 }, { moduleId: 'b', at: 2000 }, { moduleId: 'c', at: 4000 }];
    expect(isPossibleJamming(drops, 12)).toBe(true);
    expect(isPossibleJamming(drops, 3)).toBe(false);
    expect(isPossibleJamming([{ moduleId: 'a', at: 0 }, { moduleId: 'b', at: 9000 }, { moduleId: 'c', at: 20000 }], 15)).toBe(false);
  });

  it('builds a silent, unmutable critical alert for the admin and on-duty monitor', () => {
    const a = signalLossAlert('tag_shielded', 'M18 drill kit', 'Aisle 14');
    expect(a).toMatchObject({ severity: 'critical', mutable: false, onSite: 'silent' });
    expect(a.recipients).toEqual(['store_admin', 'on_duty_monitor']);
    expect(a.title).toContain('M18 drill kit');
  });

  it('reviews footage from two minutes before the last beacon', () => {
    expect(footageWindow(200_000, 260_000)).toEqual({ start: 80_000, end: 260_000 });
  });
});

describe('camera selection', () => {
  const cams: CameraCone[] = [
    { cameraId: 'north', x: 0, y: 0, headingDeg: 0, fovDeg: 60, rangeM: 20 },
    { cameraId: 'east', x: 30, y: 10, headingDeg: 270, fovDeg: 90, rangeM: 25 },
    { cameraId: 'south', x: 10, y: 30, headingDeg: 0, fovDeg: 60, rangeM: 20 },
  ];

  it('picks cameras whose cone covers the spot, nearest first', () => {
    expect(camerasCovering({ x: 2, y: 10 }, 2, cams).map((c) => c.cameraId)).toEqual(['north']);
    expect(camerasCovering({ x: 6, y: 15 }, 2, cams).map((c) => c.cameraId)).toEqual(['north', 'east']);
  });

  it('skips cameras facing away or out of range', () => {
    expect(camerasCovering({ x: 10, y: 25 }, 1, cams).map((c) => c.cameraId)).not.toContain('south');
  });
});

describe('cause labelling', () => {
  it('tracks when a person is seen and downgrades when no one is there', () => {
    expect(classifyCause({ recordingAvailable: true, personPresent: true, concealmentSeen: true }).next).toBe('tracking');
    expect(classifyCause({ recordingAvailable: true, personPresent: true, concealmentSeen: false }).cause).toBe('person_present_unclear');
    expect(classifyCause({ recordingAvailable: true, personPresent: false, concealmentSeen: false }).next).toBe('device_alert');
    expect(classifyCause({ recordingAvailable: false, personPresent: false, concealmentSeen: false }).next).toBe('review');
  });
});

import { evaluateLossReport, timelineLine } from '../src/domain/signal-loss.js';
import { pickCameras } from '../src/lib/signal-loss.js';

describe('gateway loss reports', () => {
  const now = 1_800_000_000_000;
  const tag = (id: string, over: Partial<{ armed: boolean; released: boolean; lastBeaconAt: number }> = {}) =>
    [id, { moduleId: id, armed: true, released: false, lastBeaconAt: now - 4000, ...over }] as const;

  it('raises tag_shielded for an armed tag that missed three beacons', () => {
    const reg = new Map([tag('m1')]);
    expect(evaluateLossReport({ lostTags: [{ moduleId: 'm1', lastHeardAt: now - 4000 }] }, reg, now)).toEqual([{ moduleId: 'm1', kind: 'tag_shielded', lastBeaconAt: now - 4000 }]);
  });
  it('ignores released, disarmed, unknown and recently heard tags', () => {
    const reg = new Map([tag('a', { released: true }), tag('b', { armed: false }), tag('c', { lastBeaconAt: now - 500 })]);
    const out = evaluateLossReport({ lostTags: ['a', 'b', 'c', 'zz'].map((m) => ({ moduleId: m, lastHeardAt: now - 4000 })) }, reg, now);
    expect(out).toEqual([]);
  });
  it('upgrades a group drop with a noise-floor jump to possible jamming', () => {
    const reg = new Map([tag('a'), tag('b'), tag('c')]);
    const lost = ['a', 'b', 'c'].map((m) => ({ moduleId: m, lastHeardAt: now - 4000 }));
    expect(evaluateLossReport({ lostTags: lost, noiseFloorJumpDb: 14 }, reg, now).every((d) => d.kind === 'possible_jamming')).toBe(true);
    expect(evaluateLossReport({ lostTags: lost, noiseFloorJumpDb: 2 }, reg, now).every((d) => d.kind === 'tag_shielded')).toBe(true);
  });
  it('writes timeline lines in the spec wording', () => {
    expect(timelineLine('lost', { zone: 'Aisle 14' })).toBe('Signal lost, Aisle 14');
    expect(timelineLine('reviewing', { cameras: 3 })).toBe('Reviewing 3 cameras');
  });
});

describe('camera choice for the last position', () => {
  const cams = [
    { storeId: 's', cameraId: 'c1', name: 'C1', zone: 'A14', cone: { x: 0, y: 0, headingDeg: 0, fovDeg: 60, rangeM: 20 } },
    { storeId: 's', cameraId: 'c2', name: 'C2', zone: 'A14' },
    { storeId: 's', cameraId: 'c3', name: 'C3', zone: 'A9' },
  ];
  it('prefers cones that cover the spot', () => {
    expect(pickCameras(cams, { zone: 'A14' }, { x: 0, y: 10, accuracyM: 2 }).map((c) => c.cameraId)).toEqual(['c1']);
  });
  it('falls back to the module cameras, then the zone', () => {
    expect(pickCameras(cams, { zone: 'A14', cameraIds: ['c3'] }, { x: 50, y: -50, accuracyM: 2 }).map((c) => c.cameraId)).toEqual(['c3']);
    expect(pickCameras(cams, { zone: 'A14' }).map((c) => c.cameraId)).toEqual(['c1', 'c2']);
  });
});
