/**
 * Event-driven subject tracking. Nothing here runs until an alarm opens an incident; there is no
 * tracking of shoppers in general.
 *
 * The store's edge box runs person/vehicle detection on its cameras and, only for an active
 * incident, publishes Detections: which camera, when, where on the floor (projected from the
 * camera's mapped FOV), and an appearance embedding (clothing, build, gait: a re-identification
 * vector, not a face template). The cloud keeps one SubjectTrack per incident:
 *
 *   1. lockOn         pick the person nearest the triggered module, in the cameras that cover it,
 *                     within a few seconds of the alarm.
 *   2. extendForward  follow the subject live: accept detections that look the same and are
 *                     physically reachable, and choose which camera is the primary feed (with
 *                     hysteresis so the view does not flicker between two cameras).
 *   3. backtrack      search the rolling buffer backwards from the moment of the lock, hopping
 *                     between neighbouring cameras, until the subject's entry point: the door, or
 *                     a vehicle in the lot (plate read only where the store allows plate reads).
 *
 * The embedding exists only on the track, which is deleted with the incident when it is purged.
 */
import type { FloorPoint } from './location.js';
import { camerasSeeing, cameraAdjacency, zoneAt, type Adjacent, type CameraMap, type SpatialCamera } from './spatial.js';

export interface Detection {
  detectionId: string;
  cameraId: string;
  at: number;
  kind: 'person' | 'vehicle';
  /** Floor-plan position from the camera's mapped FOV (ground contact point). */
  position?: FloorPoint;
  /** Appearance re-ID vector (unit length preferred). Never a face template. */
  embedding: number[];
  /** Detector confidence 0..1. */
  confidence?: number;
  /** Image quality 0..1: sharpness and size of the crop, for picking evidence keyframes. */
  quality?: number;
  /** Whether a usable frontal face is visible in this frame (a still, not a template). */
  faceVisible?: boolean;
  /** Plate text from the edge box's ALPR, vehicles only; dropped unless plate reads are enabled. */
  plate?: string;
}

export interface TrackPoint {
  detectionId: string;
  cameraId: string;
  at: number;
  position?: FloorPoint;
  zoneId?: string;
  similarity: number;
}

export type TrackStatus = 'acquiring' | 'locked' | 'lost' | 'ended';

export interface Keyframe {
  detectionId: string;
  cameraId: string;
  at: number;
  kind: 'face' | 'body' | 'vehicle';
  quality: number;
}

export interface SubjectTrack {
  incidentId: string;
  storeId: string;
  status: TrackStatus;
  triggerAt: number;
  triggerCameraIds: string[];
  lockedAt?: number;
  /** Running appearance signature (mean of accepted embeddings). */
  signature?: number[];
  /** Live path, oldest first, starting at the lock. */
  forward: TrackPoint[];
  /** Reconstructed path before the lock, oldest first, ending just before the lock. */
  backward: TrackPoint[];
  primaryCameraId?: string;
  primarySince?: number;
  /** Cameras the edge box should watch next: primary plus its neighbours. */
  watchCameraIds: string[];
  entry?: { at: number; cameraId: string; zoneId?: string; kind: 'entrance' | 'parking' | 'unknown' };
  vehicle?: { detectionId: string; cameraId: string; at: number; plate?: string };
  keyframes: Keyframe[];
  /** Geofence events already raised, so each fires once per zone and status. */
  fenceAlerts: string[];
  lastSeenAt?: number;
  updatedAt: number;
  version: number;
}

export interface TrackingOptions {
  /** Minimum cosine similarity to accept a detection as the subject. */
  minSimilarity: number;
  /** Seconds either side of the alarm to search for the person to lock on. */
  lockWindowS: number;
  /** Fastest plausible walking pace including a brisk exit, m/s. */
  maxSpeedMps: number;
  /** A new camera must score this much better than the current primary to take over. */
  switchMargin: number;
  /** Primary camera is replaced if it has not seen the subject for this long, ms. */
  primaryStaleMs: number;
  /** Subject is lost after this long unseen, ms. */
  lostAfterMs: number;
  /** How far back backtracking may search, ms (bounded by the store's video buffer). */
  backtrackLimitMs: number;
  /** Maximum keyframes kept per kind. */
  keyframesPerKind: number;
}

export const DEFAULT_TRACKING: TrackingOptions = {
  minSimilarity: 0.72,
  lockWindowS: 20,
  maxSpeedMps: 3,
  switchMargin: 0.15,
  primaryStaleMs: 3000,
  lostAfterMs: 45_000,
  backtrackLimitMs: 2 * 3600_000,
  keyframesPerKind: 3,
};

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export function newTrack(incidentId: string, storeId: string, triggerAt: number, triggerCameraIds: string[]): SubjectTrack {
  return { incidentId, storeId, status: 'acquiring', triggerAt, triggerCameraIds, forward: [], backward: [], watchCameraIds: [...triggerCameraIds], keyframes: [], fenceAlerts: [], updatedAt: triggerAt, version: 0 };
}

/**
 * Lock on: among person detections in the trigger cameras near the alarm time, take the one
 * closest to the module (when positions are known), then closest in time. Returns undefined when
 * nobody is in view yet; the edge box keeps sending until someone is.
 */
export function lockOn(track: SubjectTrack, detections: readonly Detection[], modulePosition: FloorPoint | undefined, opts = DEFAULT_TRACKING): Detection | undefined {
  const cams = new Set(track.triggerCameraIds);
  const window = opts.lockWindowS * 1000;
  const candidates = detections.filter((d) => d.kind === 'person' && cams.has(d.cameraId) && Math.abs(d.at - track.triggerAt) <= window && d.embedding.length > 0);
  if (!candidates.length) return undefined;
  const score = (d: Detection) => {
    const dist = modulePosition && d.position ? Math.hypot(d.position.x - modulePosition.x, d.position.y - modulePosition.y) : 5;
    const dt = Math.abs(d.at - track.triggerAt) / 1000;
    return dist + dt * 0.5 - (d.confidence ?? 0.5);
  };
  return [...candidates].sort((a, b) => score(a) - score(b))[0];
}

/** Can a person get from a to b in the time between them? Uses floor distance or the camera graph. */
export function reachable(a: TrackPoint | Detection, b: TrackPoint | Detection, adjacency: ReadonlyMap<string, Adjacent[]>, opts = DEFAULT_TRACKING): boolean {
  const dt = Math.abs(b.at - a.at) / 1000;
  if (a.position && b.position && (a.position.floor ?? 0) === (b.position.floor ?? 0)) {
    return Math.hypot(b.position.x - a.position.x, b.position.y - a.position.y) <= opts.maxSpeedMps * dt + 1.5;
  }
  if (a.cameraId === b.cameraId) return true;
  const edge = adjacency.get(a.cameraId)?.find((n) => n.cameraId === b.cameraId);
  if (edge) return edge.gapM <= opts.maxSpeedMps * dt + 1.5;
  // Not neighbours: allow it only after enough time to cross unmapped space (stairs, outdoors).
  return dt >= 20;
}

function updateSignature(sig: number[] | undefined, emb: readonly number[], n: number): number[] {
  if (!sig || sig.length !== emb.length) return [...emb];
  const w = 1 / Math.min(n + 1, 10);
  return sig.map((v, i) => v * (1 - w) + emb[i]! * w);
}

function toPoint(d: Detection, similarity: number, map: CameraMap): TrackPoint {
  const zone = d.position ? zoneAt(d.position, map.zones) : undefined;
  return { detectionId: d.detectionId, cameraId: d.cameraId, at: d.at, position: d.position, zoneId: zone?.zoneId, similarity: Math.round(similarity * 1000) / 1000 };
}

function addKeyframe(track: SubjectTrack, d: Detection, faceAllowed: boolean, opts: TrackingOptions) {
  const kind: Keyframe['kind'] = d.kind === 'vehicle' ? 'vehicle' : d.faceVisible && faceAllowed ? 'face' : 'body';
  const quality = d.quality ?? d.confidence ?? 0.5;
  const same = track.keyframes.filter((k) => k.kind === kind);
  if (same.length >= opts.keyframesPerKind) {
    const worst = same.reduce((w, k) => (k.quality < w.quality ? k : w));
    if (worst.quality >= quality) return;
    track.keyframes = track.keyframes.filter((k) => k !== worst);
  }
  track.keyframes.push({ detectionId: d.detectionId, cameraId: d.cameraId, at: d.at, kind, quality });
}

export interface TrackContext {
  cameras: readonly SpatialCamera[];
  map: CameraMap;
  adjacency?: ReadonlyMap<string, Adjacent[]>;
  /** Store setting: face stills allowed during an incident (faceMode is not "off"). */
  faceStills: boolean;
  /** Store setting: plate reads allowed. */
  plateReads: boolean;
  opts?: TrackingOptions;
}

export interface TrackChange {
  track: SubjectTrack;
  accepted: TrackPoint[];
  /** Set when the primary feed changed: dashboards in "follow" mode switch to this camera. */
  handoff?: { from?: string; to: string; at: number };
  locked: boolean;
}

/**
 * Applies a batch of live detections to the track: locks on if needed, then extends forward and
 * picks the primary camera. Pure: returns a new track.
 */
export function applyLive(prev: SubjectTrack, batch: readonly Detection[], ctx: TrackContext, modulePosition?: FloorPoint): TrackChange {
  const opts = ctx.opts ?? DEFAULT_TRACKING;
  const adjacency = ctx.adjacency ?? cameraAdjacency(ctx.cameras, ctx.map);
  const track: SubjectTrack = structuredClone(prev);
  const accepted: TrackPoint[] = [];
  let locked = false;
  const sorted = [...batch].sort((a, b) => a.at - b.at);

  if (track.status === 'acquiring') {
    const seed = lockOn(track, sorted, modulePosition, opts);
    if (!seed) return { track, accepted, locked };
    track.status = 'locked';
    track.lockedAt = seed.at;
    track.signature = [...seed.embedding];
    const pt = toPoint(seed, 1, ctx.map);
    track.forward.push(pt);
    accepted.push(pt);
    addKeyframe(track, seed, ctx.faceStills, opts);
    locked = true;
  }

  for (const d of sorted) {
    if (d.kind !== 'person' || !track.signature) continue;
    if (track.forward.some((p) => p.detectionId === d.detectionId)) continue;
    const last = track.forward[track.forward.length - 1];
    if (last && d.at < last.at) continue;
    const sim = cosine(track.signature, d.embedding);
    if (sim < opts.minSimilarity) continue;
    if (last && !reachable(last, d, adjacency, opts)) continue;
    const pt = toPoint(d, sim, ctx.map);
    track.forward.push(pt);
    accepted.push(pt);
    track.signature = updateSignature(track.signature, d.embedding, track.forward.length);
    addKeyframe(track, d, ctx.faceStills, opts);
  }

  const before = track.primaryCameraId;
  const latest = track.forward[track.forward.length - 1];
  if (latest) {
    track.lastSeenAt = latest.at;
    if (track.status === 'lost') track.status = 'locked';
    const next = choosePrimary(track, latest, ctx, opts);
    if (next !== track.primaryCameraId) {
      track.primaryCameraId = next;
      track.primarySince = latest.at;
    }
    track.watchCameraIds = [next, ...(adjacency.get(next) ?? []).map((n) => n.cameraId)].filter((v, i, a) => a.indexOf(v) === i).slice(0, 6);
  }
  track.updatedAt = Math.max(track.updatedAt, latest?.at ?? 0);
  track.version += 1;
  const handoff = track.primaryCameraId && track.primaryCameraId !== before ? { from: before, to: track.primaryCameraId, at: track.primarySince! } : undefined;
  return { track, accepted, handoff, locked };
}

/** Best camera for the subject's latest point, keeping the current one unless another is clearly better. */
function choosePrimary(track: SubjectTrack, latest: TrackPoint, ctx: TrackContext, opts: TrackingOptions): string {
  const ranked = latest.position ? camerasSeeing(ctx.cameras, ctx.map, latest.position) : [];
  if (!ranked.length) return latest.cameraId;
  const current = track.primaryCameraId;
  const top = ranked[0]!;
  if (!current) return top.cameraId;
  const cur = ranked.find((r) => r.cameraId === current);
  const lastByCurrent = [...track.forward].reverse().find((p) => p.cameraId === current);
  const stale = !lastByCurrent || latest.at - lastByCurrent.at > opts.primaryStaleMs;
  if (!cur) return stale || latest.cameraId !== current ? top.cameraId : current;
  return top.score > cur.score + opts.switchMargin ? top.cameraId : current;
}

/** Marks the track lost after lostAfterMs unseen (the edge box widens its search). */
export function checkLost(track: SubjectTrack, now: number, opts = DEFAULT_TRACKING): SubjectTrack {
  if (track.status !== 'locked' || !track.lastSeenAt || now - track.lastSeenAt < opts.lostAfterMs) return track;
  return { ...track, status: 'lost', watchCameraIds: [], version: track.version + 1, updatedAt: now };
}

export interface BacktrackResult {
  track: SubjectTrack;
  added: TrackPoint[];
  /** True when the path reached an entrance, the lot or a vehicle. */
  complete: boolean;
}

/**
 * Retrogressive tracking. From the earliest known point (the lock, or the earliest backtracked
 * point), repeatedly find the best earlier detection that matches the subject's signature and is
 * reachable in the time available, preferring the same or neighbouring cameras. Walks past the
 * entrance into the parking lot when lot cameras exist, and stops in the lot or when nothing matches. Then, if the earliest point is in the lot,
 * attach the vehicle the subject came from: the vehicle detection on the same camera shortly
 * before they first appear, within 15 m.
 *
 * `buffered` are detections the edge box found in its rolling buffer, including owner-installed
 * and consenting third-party cameras (outdoor lot, neighbouring units).
 */
export function backtrack(prev: SubjectTrack, buffered: readonly Detection[], ctx: TrackContext): BacktrackResult {
  const opts = ctx.opts ?? DEFAULT_TRACKING;
  const usable = ctx.cameras.filter((c) => c.enabled !== false && ((c.source ?? 'store') !== 'third_party' || c.shareConsent === true));
  const usableIds = new Set(usable.map((c) => c.cameraId));
  const adjacency = ctx.adjacency ?? cameraAdjacency(usable, ctx.map);
  const track: SubjectTrack = structuredClone(prev);
  if (!track.signature || !track.lockedAt) return { track, added: [], complete: false };

  const floor = track.lockedAt - opts.backtrackLimitMs;
  const seen = new Set([...track.forward, ...track.backward].map((p) => p.detectionId));
  const people = buffered
    .filter((d) => d.kind === 'person' && usableIds.has(d.cameraId) && d.at >= floor && !seen.has(d.detectionId))
    .sort((a, b) => b.at - a.at);
  let cursor: TrackPoint = track.backward[0] ?? track.forward[0]!;
  const added: TrackPoint[] = [];
  let complete = isEntry(cursor, ctx.map);

  while (!complete) {
    let best: { d: Detection; score: number; sim: number } | undefined;
    for (const d of people) {
      if (d.at >= cursor.at || seen.has(d.detectionId)) continue;
      // Do not jump further back than needed: only consider the next 5 minutes before the cursor.
      if (cursor.at - d.at > 5 * 60_000) break;
      const sim = cosine(track.signature, d.embedding);
      if (sim < opts.minSimilarity) continue;
      if (!reachable(d, cursor, adjacency, opts)) continue;
      const near = d.cameraId === cursor.cameraId ? 0.06 : adjacency.get(cursor.cameraId)?.some((n) => n.cameraId === d.cameraId) ? 0.03 : 0;
      const recency = 0.04 * (1 - (cursor.at - d.at) / (5 * 60_000));
      const score = sim + near + recency;
      if (!best || score > best.score) best = { d, score, sim };
    }
    if (!best) break;
    seen.add(best.d.detectionId);
    const pt = toPoint(best.d, best.sim, ctx.map);
    track.backward.unshift(pt);
    added.push(pt);
    addKeyframe(track, best.d, ctx.faceStills, opts);
    cursor = pt;
    complete = isEntry(pt, ctx.map);
  }

  const first = track.backward[0] ?? track.forward[0]!;
  const firstZone = first.zoneId ? ctx.map.zones.find((z) => z.zoneId === first.zoneId) : undefined;
  const kind = firstZone?.kind === 'parking' ? 'parking' : firstZone?.kind === 'entrance' || firstZone?.kind === 'exit' ? 'entrance' : 'unknown';
  track.entry = { at: first.at, cameraId: first.cameraId, zoneId: first.zoneId, kind };

  const vehicle = buffered
    .filter((d) => d.kind === 'vehicle' && d.cameraId === first.cameraId && d.at <= first.at && first.at - d.at <= 120_000 && usableIds.has(d.cameraId))
    .filter((d) => !d.position || !first.position || Math.hypot(d.position.x - first.position.x, d.position.y - first.position.y) <= 15)
    .sort((a, b) => b.at - a.at)[0];
  if (vehicle) {
    track.vehicle = { detectionId: vehicle.detectionId, cameraId: vehicle.cameraId, at: vehicle.at, plate: ctx.plateReads ? vehicle.plate : undefined };
    track.entry.kind = 'parking';
    addKeyframe(track, vehicle, ctx.faceStills, opts);
    complete = true;
  }
  track.version += 1;
  return { track, added, complete: complete || kind !== 'unknown' };
}

/** The search keeps going past the door into the lot; it only stops early once the subject is in the lot. */
function isEntry(p: TrackPoint, map: CameraMap): boolean {
  const z = p.zoneId ? map.zones.find((x) => x.zoneId === p.zoneId) : undefined;
  return z?.kind === 'parking';
}

/** Full path oldest first: backtracked points, then live points. */
export const fullPath = (t: SubjectTrack): TrackPoint[] => [...t.backward, ...t.forward];

/** Media-free summary for push messages and the custody log (no embedding, no plate). */
export function trackSummary(t: SubjectTrack) {
  const last = t.forward[t.forward.length - 1];
  return {
    incidentId: t.incidentId,
    storeId: t.storeId,
    status: t.status,
    primaryCameraId: t.primaryCameraId,
    watchCameraIds: t.watchCameraIds,
    lastPosition: last?.position,
    lastZoneId: last?.zoneId,
    lastSeenAt: t.lastSeenAt,
    pathPoints: t.backward.length + t.forward.length,
    entryKind: t.entry?.kind,
    vehicleFound: Boolean(t.vehicle),
    version: t.version,
  };
}

/** Public view for the dashboard: everything except the appearance signature. */
export function publicTrack(t: SubjectTrack): Omit<SubjectTrack, 'signature'> {
  const { signature: _s, ...rest } = t;
  return rest;
}
