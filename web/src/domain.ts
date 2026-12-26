// The same geometry and viewer logic the backend runs (../../src/domain), so the editor's coverage
// numbers and the viewer tiles match what the server computes.
export {
  autoSetup, beamPolygon, bearing, camerasForTrigger, coverageReport, deriveZoneLinks, geofenceCheck, normDeg, viewScore,
  type CameraMap, type CameraPlacement, type CameraSource, type MapZone, type SpatialCamera, type Wall, type ZoneKind, ZONE_KINDS,
} from '../../src/domain/spatial';
export type { FloorPoint } from '../../src/domain/location';
export { resolveTiles, type Tile, type ViewMode, type Layout } from '../../src/domain/viewers';
export type { SubjectTrack, TrackPoint } from '../../src/domain/tracking';
