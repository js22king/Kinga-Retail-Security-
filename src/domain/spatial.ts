/**
 * Spatial camera map: where each CCTV camera sits on the store's floor plan, which way it points
 * and how wide it sees (its field of view, drawn as a flashlight beam), plus named zones and walls.
 *
 * Everything is in floor-plan metres, the same frame as gateways (see location.ts). The functions
 * here are pure so the dashboard editor and the backend compute identical coverage.
 *
 *   - Manual mapping: the user drags a camera node and adjusts heading, FOV angle and range.
 *   - Automated setup: autoSetup() aims every camera to cover the most zone area the others miss,
 *     links each camera to the zones it sees, and reports coverage gaps.
 *   - Camera ID linkage: camerasForTrigger() turns an alarm's zone (or the module's position) into
 *     the ranked cameras that see it.
 *   - Handoff graph: cameraAdjacency() says which cameras a person can walk between and how far,
 *     which the tracker uses to switch feeds and to check backtracking is physically possible.
 */
import type { FloorPoint } from './location.js';

export interface CameraPlacement {
  x: number;
  y: number;
  floor?: number;
  /** Direction the lens points, degrees clockwise from plan "north" (negative y). 0..359. */
  headingDeg: number;
  /** Horizontal field of view, degrees. 10..360 (360 = fisheye / dome). */
  fovDeg: number;
  /** Useful identification range, metres. */
  rangeM: number;
  /** How the placement was set: by hand in the editor or by autoSetup. */
  setBy?: 'manual' | 'auto';
}

export type ZoneKind = 'sales' | 'stockroom' | 'entrance' | 'exit' | 'parking' | 'restricted' | 'geofence' | 'other';

export interface MapZone {
  zoneId: string;
  name: string;
  kind: ZoneKind;
  polygon: FloorPoint[];
  floor?: number;
  /**
   * Geofence early warning: notify when the tracked subject comes within this many metres of the
   * zone (exit, restricted or geofence kinds). Entering the zone is a breach.
   */
  warnDistanceM?: number;
}

export interface Wall {
  a: FloorPoint;
  b: FloorPoint;
  floor?: number;
}

export interface SpatialCamera {
  cameraId: string;
  name?: string;
  placement?: CameraPlacement;
  /** Explicit zone links (manual), unioned with derived coverage links. */
  zone?: string;
  enabled?: boolean;
  /** Who owns the feed. Third-party feeds join backtracking only with shareConsent. */
  source?: CameraSource;
  shareConsent?: boolean;
}

export type CameraSource = 'store' | 'owner' | 'third_party';

export interface CameraMap {
  zones: MapZone[];
  walls: Wall[];
}

export const ZONE_KINDS: readonly ZoneKind[] = ['sales', 'stockroom', 'entrance', 'exit', 'parking', 'restricted', 'geofence', 'other'];
export const ZONE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Sample grid step when measuring how much of a zone a camera sees. */
export const SAMPLE_STEP_M = 1;
/** A camera counts as covering a zone when it sees at least this share of it. */
export const LINK_MIN_COVERAGE = 0.15;

const DEG = Math.PI / 180;
const round2 = (n: number) => Math.round(n * 100) / 100;
export const normDeg = (d: number) => ((d % 360) + 360) % 360;

/** Bearing from a to b in the same convention as headingDeg (0 = -y, clockwise). */
export function bearing(a: FloorPoint, b: FloorPoint): number {
  return normDeg(Math.atan2(b.x - a.x, -(b.y - a.y)) / DEG);
}

const angleDiff = (a: number, b: number) => {
  const d = Math.abs(normDeg(a) - normDeg(b));
  return d > 180 ? 360 - d : d;
};

function segmentsCross(p1: FloorPoint, p2: FloorPoint, p3: FloorPoint, p4: FloorPoint): boolean {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (d === 0) return false;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
  return t > 1e-9 && t < 1 - 1e-9 && u >= 0 && u <= 1;
}

const sameFloor = (a: { floor?: number }, b: { floor?: number }) => (a.floor ?? 0) === (b.floor ?? 0);

export function lineOfSight(from: FloorPoint, to: FloorPoint, walls: readonly Wall[]): boolean {
  return !walls.some((w) => sameFloor(w, from) && segmentsCross(from, to, w.a, w.b));
}

/**
 * How well a camera sees a point, 0 (not at all) to 1 (dead centre, close by). Zero outside the
 * beam, beyond range, on another floor or behind a wall.
 */
export function viewScore(p: CameraPlacement, pt: FloorPoint, walls: readonly Wall[] = []): number {
  if (!sameFloor(p, pt)) return 0;
  const dist = Math.hypot(pt.x - p.x, pt.y - p.y);
  if (dist > p.rangeM) return 0;
  if (dist < 0.05) return 1;
  const off = angleDiff(bearing(p, pt), p.headingDeg);
  if (p.fovDeg < 360 && off > p.fovDeg / 2) return 0;
  if (!lineOfSight(p, pt, walls)) return 0;
  const centre = p.fovDeg >= 360 ? 1 : 1 - (off / (p.fovDeg / 2)) * 0.5;
  const near = 1 - (dist / p.rangeM) * 0.6;
  return round2(centre * near);
}

export function pointInPolygon(pt: FloorPoint, poly: readonly FloorPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Distance from a point to a polygon's edge; 0 inside. */
export function distanceToPolygon(pt: FloorPoint, poly: readonly FloorPoint[]): number {
  if (pointInPolygon(pt, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    best = Math.min(best, distanceToSegment(pt, poly[j]!, poly[i]!));
  }
  return best;
}

function distanceToSegment(p: FloorPoint, a: FloorPoint, b: FloorPoint): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function centroid(poly: readonly FloorPoint[]): FloorPoint {
  const n = poly.length || 1;
  return { x: poly.reduce((s, p) => s + p.x, 0) / n, y: poly.reduce((s, p) => s + p.y, 0) / n, floor: poly[0]?.floor };
}

/** Grid points inside a zone, so coverage can be measured as a share of area. */
export function samplePoints(zone: Pick<MapZone, 'polygon' | 'floor'>, step = SAMPLE_STEP_M): FloorPoint[] {
  const xs = zone.polygon.map((p) => p.x), ys = zone.polygon.map((p) => p.y);
  const out: FloorPoint[] = [];
  for (let x = Math.min(...xs) + step / 2; x < Math.max(...xs); x += step) {
    for (let y = Math.min(...ys) + step / 2; y < Math.max(...ys); y += step) {
      const pt = { x, y, floor: zone.floor };
      if (pointInPolygon(pt, zone.polygon)) out.push(pt);
    }
  }
  return out.length ? out : [centroid(zone.polygon)];
}

/** Share (0..1) of a zone's area the camera sees. */
export function zoneCoverage(p: CameraPlacement, zone: MapZone, walls: readonly Wall[] = [], pts = samplePoints(zone)): number {
  return round2(pts.filter((pt) => viewScore(p, pt, walls) > 0).length / pts.length);
}

const placed = <T extends SpatialCamera>(cams: readonly T[]) => cams.filter((c): c is T & { placement: CameraPlacement } => Boolean(c.placement) && c.enabled !== false);

/** Zone ids each camera covers (coverage at least LINK_MIN_COVERAGE), plus any manual zone link. */
export function deriveZoneLinks(cameras: readonly SpatialCamera[], map: CameraMap): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const samples = new Map(map.zones.map((z) => [z.zoneId, samplePoints(z)]));
  for (const c of cameras) {
    const ids = new Set<string>();
    if (c.zone) ids.add(c.zone);
    if (c.placement && c.enabled !== false) {
      for (const z of map.zones) if (zoneCoverage(c.placement, z, map.walls, samples.get(z.zoneId)) >= LINK_MIN_COVERAGE) ids.add(z.zoneId);
    }
    out.set(c.cameraId, [...ids]);
  }
  return out;
}

export interface ZoneCoverageReport {
  zoneId: string;
  name: string;
  kind: ZoneKind;
  /** Share of the zone seen by at least one camera. */
  coveredPct: number;
  /** Share seen by two or more cameras (good for handoff and identification). */
  overlapPct: number;
  cameraIds: string[];
}

export function coverageReport(cameras: readonly SpatialCamera[], map: CameraMap): ZoneCoverageReport[] {
  const cams = placed(cameras);
  return map.zones.map((z) => {
    const pts = samplePoints(z);
    const seenBy = pts.map((pt) => cams.filter((c) => viewScore(c.placement, pt, map.walls) > 0).map((c) => c.cameraId));
    const ids = new Set(seenBy.flat());
    return {
      zoneId: z.zoneId,
      name: z.name,
      kind: z.kind,
      coveredPct: Math.round((seenBy.filter((s) => s.length > 0).length / pts.length) * 100),
      overlapPct: Math.round((seenBy.filter((s) => s.length > 1).length / pts.length) * 100),
      cameraIds: cams.map((c) => c.cameraId).filter((id) => ids.has(id)),
    };
  });
}

/** Zone weights for automated aiming: exits, entrances and parking matter most for tracking. */
const ZONE_WEIGHT: Record<ZoneKind, number> = { exit: 3, entrance: 3, parking: 2.5, restricted: 2, geofence: 2, sales: 1.5, stockroom: 1, other: 0.5 };

export interface AutoSetupSuggestion {
  cameraId: string;
  placement: CameraPlacement;
  zoneIds: string[];
  /** Weighted share of zone area this camera newly covers. */
  gain: number;
}

export interface AutoSetupResult {
  suggestions: AutoSetupSuggestion[];
  coverage: ZoneCoverageReport[];
  /** Zones still under 60 % covered after aiming: where another camera is needed. */
  gaps: { zoneId: string; name: string; coveredPct: number; suggestedPoint: FloorPoint }[];
}

/**
 * Automated setup. Cameras keep their position (installers know where the hardware is); for each
 * camera not set by hand, try every heading in 5 degree steps and pick the one that covers the
 * most still-uncovered, weighted zone area. Greedy in order of potential, so cameras complement
 * rather than duplicate each other. Manual placements are kept as they are and counted first.
 */
export function autoSetup(cameras: readonly SpatialCamera[], map: CameraMap, opts: { overrideManual?: boolean; defaultFovDeg?: number; defaultRangeM?: number } = {}): AutoSetupResult {
  const samples = map.zones.flatMap((z) => samplePoints(z).map((pt) => ({ pt, w: ZONE_WEIGHT[z.kind] })));
  const covered = new Array<boolean>(samples.length).fill(false);
  const fixed = placed(cameras).filter((c) => c.placement.setBy === 'manual' && !opts.overrideManual);
  for (const c of fixed) samples.forEach((s, i) => { if (viewScore(c.placement, s.pt, map.walls) > 0) covered[i] = true; });

  let todo = placed(cameras).filter((c) => !fixed.includes(c));
  const chosen = new Map<string, { placement: CameraPlacement; gain: number }>();
  const best = (c: (typeof todo)[number]) => {
    const fov = c.placement.fovDeg || opts.defaultFovDeg || 90;
    const range = c.placement.rangeM || opts.defaultRangeM || 15;
    let top = { placement: { ...c.placement, fovDeg: fov, rangeM: range, setBy: 'auto' as const }, gain: -1 };
    const headings = fov >= 360 ? [0] : Array.from({ length: 72 }, (_, i) => i * 5);
    for (const h of headings) {
      const pl = { ...c.placement, headingDeg: h, fovDeg: fov, rangeM: range, setBy: 'auto' as const };
      let gain = 0;
      samples.forEach((s, i) => { if (!covered[i] && viewScore(pl, s.pt, map.walls) > 0) gain += s.w; });
      if (gain > top.gain) top = { placement: pl, gain };
    }
    return top;
  };
  while (todo.length) {
    const ranked = todo.map((c) => ({ c, ...best(c) })).sort((a, b) => b.gain - a.gain);
    const pick = ranked[0]!;
    chosen.set(pick.c.cameraId, { placement: pick.placement, gain: pick.gain });
    samples.forEach((s, i) => { if (viewScore(pick.placement, s.pt, map.walls) > 0) covered[i] = true; });
    todo = todo.filter((c) => c !== pick.c);
  }

  const totalW = samples.reduce((s, x) => s + x.w, 0) || 1;
  const after = cameras.map((c) => (chosen.has(c.cameraId) ? { ...c, placement: chosen.get(c.cameraId)!.placement } : c));
  const links = deriveZoneLinks(after, map);
  const coverage = coverageReport(after, map);
  const cams = placed(after);
  return {
    suggestions: [...chosen].map(([cameraId, v]) => ({ cameraId, placement: v.placement, zoneIds: links.get(cameraId) ?? [], gain: round2(v.gain / totalW) })),
    coverage,
    gaps: coverage
      .filter((r) => r.coveredPct < 60)
      .map((r) => {
        const z = map.zones.find((x) => x.zoneId === r.zoneId)!;
        const blind = samplePoints(z).filter((pt) => !cams.some((c) => viewScore(c.placement, pt, map.walls) > 0));
        return { zoneId: r.zoneId, name: r.name, coveredPct: r.coveredPct, suggestedPoint: centroid(blind.length ? blind : z.polygon) };
      }),
  };
}

export interface CameraPick {
  cameraId: string;
  score: number;
  why: 'module_link' | 'sees_position' | 'covers_zone' | 'zone_link';
}

/**
 * Camera ID linkage for an alarm. Given the trigger's zone and, when known, the module's estimated
 * position, rank the cameras to open: cameras the module is explicitly linked to, then cameras
 * whose beam contains the position, then cameras covering the zone. Third-party feeds are never
 * picked here (they only join backtracking, with consent).
 */
export function camerasForTrigger(
  cameras: readonly SpatialCamera[],
  map: CameraMap,
  trigger: { zone?: string; position?: FloorPoint; moduleCameraIds?: readonly string[] },
  limit = 6,
): CameraPick[] {
  const own = cameras.filter((c) => c.enabled !== false && (c.source ?? 'store') !== 'third_party');
  const picks = new Map<string, CameraPick>();
  const add = (p: CameraPick) => { const prev = picks.get(p.cameraId); if (!prev || prev.score < p.score) picks.set(p.cameraId, p); };
  for (const id of trigger.moduleCameraIds ?? []) if (own.some((c) => c.cameraId === id)) add({ cameraId: id, score: 2, why: 'module_link' });
  if (trigger.position) {
    for (const c of placed(own)) {
      const s = viewScore(c.placement, trigger.position, map.walls);
      if (s > 0) add({ cameraId: c.cameraId, score: 1 + s, why: 'sees_position' });
    }
  }
  const zone = trigger.zone ? map.zones.find((z) => z.zoneId === trigger.zone || z.name.toLowerCase() === trigger.zone!.toLowerCase()) : undefined;
  if (zone) {
    const pts = samplePoints(zone);
    for (const c of placed(own)) {
      const cov = zoneCoverage(c.placement, zone, map.walls, pts);
      if (cov > 0) add({ cameraId: c.cameraId, score: cov, why: 'covers_zone' });
    }
  }
  if (trigger.zone) {
    for (const c of own) if (c.zone && (c.zone === trigger.zone || c.zone === zone?.zoneId)) add({ cameraId: c.cameraId, score: 0.5, why: 'zone_link' });
  }
  return [...picks.values()].sort((a, b) => b.score - a.score || a.cameraId.localeCompare(b.cameraId)).slice(0, limit);
}

/** Ranked cameras that see a floor point right now (used for feed handoff). */
export function camerasSeeing(cameras: readonly SpatialCamera[], map: Pick<CameraMap, 'walls'>, pt: FloorPoint): { cameraId: string; score: number }[] {
  return placed(cameras)
    .map((c) => ({ cameraId: c.cameraId, score: viewScore(c.placement, pt, map.walls) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

export interface Adjacent {
  cameraId: string;
  /** Shortest walking gap between the two views, metres (0 when they overlap). */
  gapM: number;
}

/**
 * Handoff graph: two cameras are neighbours when their views overlap or sit within maxGapM of
 * each other on the same floor. Third-party and owner cameras are included so backtracking can
 * walk from the store's door camera to a neighbouring lot camera.
 */
export function cameraAdjacency(cameras: readonly SpatialCamera[], map: Pick<CameraMap, 'walls'>, maxGapM = 10): Map<string, Adjacent[]> {
  const cams = placed(cameras);
  const footprint = new Map(cams.map((c) => [c.cameraId, beamPoints(c.placement, map.walls)]));
  const out = new Map<string, Adjacent[]>(cams.map((c) => [c.cameraId, []]));
  for (let i = 0; i < cams.length; i++) {
    for (let j = i + 1; j < cams.length; j++) {
      const a = cams[i]!, b = cams[j]!;
      if (!sameFloor(a.placement, b.placement)) continue;
      const fa = footprint.get(a.cameraId)!, fb = footprint.get(b.cameraId)!;
      let gap = Infinity;
      for (const p of fa) {
        for (const q of fb) {
          gap = Math.min(gap, Math.hypot(p.x - q.x, p.y - q.y));
          if (gap < 0.75) break;
        }
        if (gap < 0.75) break;
      }
      if (gap <= maxGapM) {
        const g = gap < 0.75 ? 0 : round2(gap);
        out.get(a.cameraId)!.push({ cameraId: b.cameraId, gapM: g });
        out.get(b.cameraId)!.push({ cameraId: a.cameraId, gapM: g });
      }
    }
  }
  for (const list of out.values()) list.sort((x, y) => x.gapM - y.gapM);
  return out;
}

/** Coarse sample of the area a beam sees (for adjacency). */
function beamPoints(p: CameraPlacement, walls: readonly Wall[]): FloorPoint[] {
  const out: FloorPoint[] = [{ x: p.x, y: p.y, floor: p.floor }];
  const half = p.fovDeg >= 360 ? 180 : p.fovDeg / 2;
  for (let a = -half; a <= half; a += Math.max(5, half / 4)) {
    for (let r = 1.5; r <= p.rangeM; r += 1.5) {
      const h = (p.headingDeg + a) * DEG;
      const pt = { x: p.x + Math.sin(h) * r, y: p.y - Math.cos(h) * r, floor: p.floor };
      if (viewScore(p, pt, walls) > 0) out.push(pt);
    }
  }
  return out;
}

/** The beam outline for drawing: camera point, arc points, back to the camera. */
export function beamPolygon(p: CameraPlacement, steps = 16): FloorPoint[] {
  const half = p.fovDeg >= 360 ? 180 : p.fovDeg / 2;
  const pts: FloorPoint[] = p.fovDeg >= 360 ? [] : [{ x: p.x, y: p.y }];
  for (let i = 0; i <= steps; i++) {
    const h = (p.headingDeg - half + (2 * half * i) / steps) * DEG;
    pts.push({ x: round2(p.x + Math.sin(h) * p.rangeM), y: round2(p.y - Math.cos(h) * p.rangeM) });
  }
  return pts;
}

export type GeofenceStatus = 'inside' | 'approaching';

export interface GeofenceHit {
  zoneId: string;
  name: string;
  kind: ZoneKind;
  status: GeofenceStatus;
  distanceM: number;
}

/** Zones that alert on approach or entry (exit, restricted, geofence; any zone with warnDistanceM). */
export const isFenced = (z: MapZone) => z.warnDistanceM !== undefined || z.kind === 'exit' || z.kind === 'restricted' || z.kind === 'geofence';

/** Where a tracked subject stands relative to every fenced zone. Default warning distance 3 m. */
export function geofenceCheck(pt: FloorPoint, zones: readonly MapZone[]): GeofenceHit[] {
  const out: GeofenceHit[] = [];
  for (const z of zones) {
    if (!isFenced(z) || !sameFloor(z, pt)) continue;
    const d = distanceToPolygon(pt, z.polygon);
    const warn = z.warnDistanceM ?? 3;
    if (d === 0) out.push({ zoneId: z.zoneId, name: z.name, kind: z.kind, status: 'inside', distanceM: 0 });
    else if (d <= warn) out.push({ zoneId: z.zoneId, name: z.name, kind: z.kind, status: 'approaching', distanceM: round2(d) });
  }
  return out.sort((a, b) => a.distanceM - b.distanceM);
}

export function zoneAt(pt: FloorPoint, zones: readonly MapZone[]): MapZone | undefined {
  return zones.find((z) => sameFloor(z, pt) && pointInPolygon(pt, z.polygon));
}

export class MapError extends Error {
  readonly status = 400 as const;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const pointOk = (p: unknown, bounds?: { widthM: number; heightM: number }): p is FloorPoint => {
  const q = p as FloorPoint;
  if (!q || !finite(q.x) || !finite(q.y)) return false;
  // Outdoor cameras and parking lots may sit outside the building; allow a 200 m margin.
  return !bounds || (q.x >= -200 && q.y >= -200 && q.x <= bounds.widthM + 200 && q.y <= bounds.heightM + 200);
};

export function validatePlacement(raw: unknown, bounds?: { widthM: number; heightM: number }): CameraPlacement {
  const p = (raw ?? {}) as Partial<CameraPlacement>;
  if (!pointOk(raw, bounds)) throw new MapError('placement x and y must be on (or within 200 m of) the floor plan');
  if (!finite(p.headingDeg)) throw new MapError('headingDeg is required');
  if (!finite(p.fovDeg) || p.fovDeg < 10 || p.fovDeg > 360) throw new MapError('fovDeg must be 10 to 360');
  if (!finite(p.rangeM) || p.rangeM < 1 || p.rangeM > 150) throw new MapError('rangeM must be 1 to 150 metres');
  return {
    x: round2(p.x!), y: round2(p.y!), floor: finite(p.floor) ? p.floor : undefined,
    headingDeg: round2(normDeg(p.headingDeg)), fovDeg: round2(p.fovDeg), rangeM: round2(p.rangeM),
    setBy: p.setBy === 'auto' ? 'auto' : 'manual',
  };
}

export function validateMap(raw: unknown, bounds?: { widthM: number; heightM: number }): CameraMap {
  const m = (raw ?? {}) as Partial<CameraMap>;
  const zones = Array.isArray(m.zones) ? m.zones : [];
  const walls = Array.isArray(m.walls) ? m.walls : [];
  if (zones.length > 200) throw new MapError('at most 200 zones');
  if (walls.length > 1000) throw new MapError('at most 1000 walls');
  const ids = new Set<string>();
  const outZones = zones.map((z) => {
    if (!z || typeof z.zoneId !== 'string' || !ZONE_ID.test(z.zoneId)) throw new MapError('each zone needs a zoneId of letters, digits, - or _');
    if (ids.has(z.zoneId)) throw new MapError(`duplicate zoneId ${z.zoneId}`);
    ids.add(z.zoneId);
    if (!ZONE_KINDS.includes(z.kind)) throw new MapError(`zone ${z.zoneId}: kind must be one of ${ZONE_KINDS.join(', ')}`);
    if (!Array.isArray(z.polygon) || z.polygon.length < 3 || z.polygon.length > 100 || !z.polygon.every((p) => pointOk(p, bounds))) {
      throw new MapError(`zone ${z.zoneId}: polygon must be 3 to 100 points`);
    }
    if (z.warnDistanceM !== undefined && (!finite(z.warnDistanceM) || z.warnDistanceM < 0 || z.warnDistanceM > 50)) throw new MapError(`zone ${z.zoneId}: warnDistanceM must be 0 to 50`);
    const zone: MapZone = {
      zoneId: z.zoneId,
      name: (typeof z.name === 'string' && z.name.trim() ? z.name.trim() : z.zoneId).slice(0, 64),
      kind: z.kind,
      polygon: z.polygon.map((p) => ({ x: round2(p.x), y: round2(p.y) })),
    };
    if (finite(z.floor)) zone.floor = z.floor;
    if (z.warnDistanceM !== undefined) zone.warnDistanceM = z.warnDistanceM;
    return zone;
  });
  const outWalls = walls.map((w, i) => {
    if (!w || !pointOk(w.a, bounds) || !pointOk(w.b, bounds)) throw new MapError(`wall ${i}: needs points a and b`);
    const wall: Wall = { a: { x: round2(w.a.x), y: round2(w.a.y) }, b: { x: round2(w.b.x), y: round2(w.b.y) } };
    if (finite(w.floor)) wall.floor = w.floor;
    return wall;
  });
  return { zones: outZones, walls: outWalls };
}
