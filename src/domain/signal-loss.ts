/**
 * Signal-loss response (Faraday bag and shielding). PATENT PENDING. Kinga Retail Security.
 *
 * When an armed module goes silent, the store administrator and the on-duty monitor are alerted at
 * once, the module's last position is pinned from gateway signal strength, and the AI reviews the
 * store's own recorded CCTV for the cameras covering that spot. The store stays silent on-site:
 * every alert is a remote notification.
 *
 * Privacy stance: the response starts only from a module event, reviews only the cameras and time
 * window tied to that module, and follows a person by appearance within this one incident. There
 * is no facial recognition and no watchlist.
 */
import type { FloorPoint } from './location.js';

/** Tags beacon to gateways about once a second. */
export const TAG_BEACON_MS = 1000;
/** Three missed beacons in a row raise "Tag shielded". */
export const MISSED_BEACONS = 3;
/** Recorded footage is reviewed from this long before the last beacon. */
export const PRE_ROLL_MS = 2 * 60 * 1000;
/** Several tags dropping inside this window, with a noise-floor jump, means possible jamming. */
export const JAMMING_WINDOW_MS = 5000;
export const JAMMING_MIN_TAGS = 3;
export const JAMMING_NOISE_JUMP_DB = 10;

export interface TagState {
  moduleId: string;
  armed: boolean;
  released: boolean;
  /** Last beacon any gateway heard, epoch ms. */
  lastBeaconAt: number;
  /** The tag's motion sensor reported handling in the last few seconds before it went silent. */
  recentMotion?: boolean;
}

/** True when an armed, unreleased tag has missed enough beacons to count as shielded. */
export function isSignalLost(tag: TagState, now: number): boolean {
  if (!tag.armed || tag.released) return false;
  return now - tag.lastBeaconAt >= MISSED_BEACONS * TAG_BEACON_MS;
}

export interface TagDrop {
  moduleId: string;
  at: number;
}

/** Several tags going silent together while the gateway noise floor jumps points at a jammer. */
export function isPossibleJamming(drops: readonly TagDrop[], noiseFloorJumpDb: number): boolean {
  if (noiseFloorJumpDb < JAMMING_NOISE_JUMP_DB) return false;
  const latest = new Map<string, number>();
  for (const d of drops) latest.set(d.moduleId, Math.max(latest.get(d.moduleId) ?? -Infinity, d.at));
  const times = [...latest.values()].sort((a, b) => a - b);
  for (let i = JAMMING_MIN_TAGS - 1; i < times.length; i++) {
    if (times[i]! - times[i - JAMMING_MIN_TAGS + 1]! <= JAMMING_WINDOW_MS) return true;
  }
  return false;
}

export type SignalLossKind = 'tag_shielded' | 'possible_jamming';

export interface SignalLossAlert {
  kind: SignalLossKind;
  severity: 'critical';
  /** Critical signal-loss alerts can never be muted for the on-duty monitor. */
  mutable: false;
  /** No siren, strobe or sound on-site; remote silent push only. */
  onSite: 'silent';
  recipients: readonly ('store_admin' | 'on_duty_monitor')[];
  title: string;
}

export function signalLossAlert(kind: SignalLossKind, itemName: string | undefined, zone: string): SignalLossAlert {
  const what = itemName ?? 'A tagged item';
  return {
    kind,
    severity: 'critical',
    mutable: false,
    onSite: 'silent',
    recipients: ['store_admin', 'on_duty_monitor'],
    title: kind === 'possible_jamming' ? `Possible jamming in ${zone}` : `Signal lost: possible shielding. ${what}, ${zone}`,
  };
}

/** Footage to pull from the store's recorded CCTV. */
export function footageWindow(lastBeaconAt: number, now: number): { start: number; end: number } {
  return { start: lastBeaconAt - PRE_ROLL_MS, end: now };
}

export interface CameraCone extends FloorPoint {
  cameraId: string;
  /** Direction the camera faces, degrees clockwise from +y. */
  headingDeg: number;
  /** Full field-of-view width in degrees. */
  fovDeg: number;
  /** Useful range in metres. */
  rangeM: number;
}

/** Cameras whose mapped cone covers the point, allowing for the position's accuracy radius. Nearest first. */
export function camerasCovering(point: FloorPoint, accuracyM: number, cameras: readonly CameraCone[]): CameraCone[] {
  const hits: { cam: CameraCone; dist: number }[] = [];
  for (const cam of cameras) {
    if (cam.floor !== undefined && point.floor !== undefined && cam.floor !== point.floor) continue;
    const dx = point.x - cam.x;
    const dy = point.y - cam.y;
    const dist = Math.hypot(dx, dy);
    if (dist - accuracyM > cam.rangeM) continue;
    if (dist <= accuracyM) {
      hits.push({ cam, dist });
      continue;
    }
    const bearing = (Math.atan2(dx, dy) * 180) / Math.PI;
    const off = Math.abs(((bearing - cam.headingDeg + 540) % 360) - 180);
    const slack = (Math.atan2(accuracyM, dist) * 180) / Math.PI;
    if (off <= cam.fovDeg / 2 + slack) hits.push({ cam, dist });
  }
  return hits.sort((a, b) => a.dist - b.dist).map((h) => h.cam);
}

/** What the video review found in the footage window. */
export interface ReviewFindings {
  recordingAvailable: boolean;
  personPresent: boolean;
  concealmentSeen: boolean;
}

export type SignalLossCause = 'concealment_seen' | 'person_present_unclear' | 'no_one_present' | 'recording_unavailable';

export interface CauseDecision {
  cause: SignalLossCause;
  /** tracking: follow the person; review: ask a monitor; device_alert: downgrade to a High device alert. */
  next: 'tracking' | 'review' | 'device_alert';
  label: string;
}

/** Labels the likely cause. A monitor can always override it; nothing here marks an incident Stolen. */
export function classifyCause(f: ReviewFindings): CauseDecision {
  if (!f.recordingAvailable) return { cause: 'recording_unavailable', next: 'review', label: 'Recording unavailable: check live cameras' };
  if (f.personPresent && f.concealmentSeen) return { cause: 'concealment_seen', next: 'tracking', label: 'Person seen concealing item' };
  if (f.personPresent) return { cause: 'person_present_unclear', next: 'tracking', label: 'Person present, cause unclear' };
  return { cause: 'no_one_present', next: 'device_alert', label: 'No one present: check battery, gateway or shelf' };
}

/** A gateway's report of tags it stopped hearing, published as soon as beacons stop. */
export interface GatewayLossReport {
  lostTags: readonly { moduleId: string; lastHeardAt: number }[];
  /** Rise in the gateway's 2.4 GHz noise floor over its rolling baseline, dB. */
  noiseFloorJumpDb?: number;
}

export interface LossDecision {
  moduleId: string;
  kind: SignalLossKind;
  lastBeaconAt: number;
}

/**
 * Turns a gateway loss report into the tags that need the signal-loss response. A tag counts only
 * if the registry says it is armed and not released, and its newest beacon (from any gateway) is
 * at least three beacons old. If three or more tags drop together with a noise-floor jump, every
 * one of them is raised as possible jamming.
 */
export function evaluateLossReport(report: GatewayLossReport, registry: ReadonlyMap<string, TagState>, now: number): LossDecision[] {
  const candidates: LossDecision[] = [];
  for (const lost of report.lostTags) {
    const tag = registry.get(lost.moduleId);
    if (!tag) continue;
    const lastBeaconAt = Math.max(tag.lastBeaconAt, lost.lastHeardAt);
    if (!isSignalLost({ ...tag, lastBeaconAt }, now)) continue;
    candidates.push({ moduleId: tag.moduleId, kind: 'tag_shielded', lastBeaconAt });
  }
  const jamming = isPossibleJamming(candidates.map((c) => ({ moduleId: c.moduleId, at: c.lastBeaconAt })), report.noiseFloorJumpDb ?? 0);
  return jamming ? candidates.map((c) => ({ ...c, kind: 'possible_jamming' as const })) : candidates;
}

/** Live-update lines for Watch Mode and the alert, e.g. "Reviewing 3 cameras". */
export function timelineLine(step: 'lost' | 'located' | 'reviewing' | 'finding' | 'no_cameras', detail: { zone?: string; cameras?: number; label?: string }): string {
  switch (step) {
    case 'lost':
      return `Signal lost${detail.zone ? `, ${detail.zone}` : ''}`;
    case 'located':
      return `Last position pinned${detail.zone ? ` in ${detail.zone}` : ''}`;
    case 'reviewing':
      return `Reviewing ${detail.cameras} camera${detail.cameras === 1 ? '' : 's'}`;
    case 'no_cameras':
      return 'No camera covers the last position. Recording unavailable';
    case 'finding':
      return detail.label ?? 'Review finished';
  }
}
