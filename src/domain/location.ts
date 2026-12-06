/**
 * Indoor positioning for the store map and asset finder. Gateways sit at known floor-plan
 * coordinates (metres). Each gateway reports the strongest module signals it hears; a module's
 * position is the RSSI-weighted centroid of the gateways that heard it recently. Good enough to
 * walk staff to the right aisle; not survey-grade.
 */

export interface FloorPoint {
  x: number;
  y: number;
  floor?: number;
}

export interface GatewayPlacement extends FloorPoint {
  gatewayId: string;
  zone?: string;
  label?: string;
}

export interface Sighting {
  gatewayId: string;
  rssi: number;
  at: number;
}

export const SIGHTING_MAX_AGE_MS = 5 * 60 * 1000;
export const MAX_SIGHTINGS_PER_MODULE = 4;

/** Log-distance weighting: every 20 dB weaker counts ten times less. */
export const rssiWeight = (rssi: number) => 10 ** (rssi / 20);

export interface PositionEstimate extends FloorPoint {
  /** Rough radius in metres: spread of contributing gateways, at least 2 m. */
  accuracyM: number;
  gateways: number;
  at: number;
  nearestGatewayId: string;
  zone?: string;
}

export function estimatePosition(sightings: readonly Sighting[], placements: ReadonlyMap<string, GatewayPlacement>, now: number): PositionEstimate | undefined {
  const fresh = bestSightings(sightings, now).filter((s) => placements.has(s.gatewayId));
  if (fresh.length === 0) return undefined;
  const strongest = [...fresh].sort((a, b) => b.rssi - a.rssi)[0]!;
  const nearest = placements.get(strongest.gatewayId)!;
  // Only average gateways on the strongest gateway's floor.
  const sameFloor = fresh.filter((s) => (placements.get(s.gatewayId)!.floor ?? 0) === (nearest.floor ?? 0));
  let wx = 0, wy = 0, w = 0;
  for (const s of sameFloor) {
    const g = placements.get(s.gatewayId)!;
    const weight = rssiWeight(s.rssi);
    wx += g.x * weight;
    wy += g.y * weight;
    w += weight;
  }
  const x = wx / w;
  const y = wy / w;
  const spread = Math.max(...sameFloor.map((s) => Math.hypot(placements.get(s.gatewayId)!.x - x, placements.get(s.gatewayId)!.y - y)));
  return {
    x: round1(x),
    y: round1(y),
    floor: nearest.floor,
    accuracyM: round1(Math.max(2, sameFloor.length === 1 ? 8 : spread / 2)),
    gateways: sameFloor.length,
    at: Math.max(...sameFloor.map((s) => s.at)),
    nearestGatewayId: nearest.gatewayId,
    zone: nearest.zone,
  };
}

/** Strongest recent sightings first, capped so a module heard store-wide stays cheap to place. */
export function bestSightings(all: readonly Sighting[], now: number): Sighting[] {
  return all.filter((s) => now - s.at <= SIGHTING_MAX_AGE_MS).sort((a, b) => b.rssi - a.rssi).slice(0, MAX_SIGHTINGS_PER_MODULE);
}

export interface FloorPlan {
  widthM: number;
  heightM: number;
  floors?: number;
  /** Perimeter polygon in metres, drawn on the map. */
  perimeter?: FloorPoint[];
  /** S3 key of an optional background image or SVG. */
  imageKey?: string;
}

export function validFloorPoint(p: Partial<FloorPoint>, plan?: FloorPlan): p is FloorPoint {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  if (plan && (p.x! < 0 || p.y! < 0 || p.x! > plan.widthM || p.y! > plan.heightM)) return false;
  return true;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
