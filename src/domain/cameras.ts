import type { IncidentRecord } from './incident.js';
import { ACTIVE_STATES } from './incident.js';
import type { CameraPlacement, CameraSource } from './spatial.js';

export interface CameraRecord {
  storeId: string;
  cameraId: string;
  name: string;
  zone?: string;
  /** Kinesis Video Streams stream the store's edge box writes to. Must start with "kinga-". */
  streamName?: string;
  enabled?: boolean;
  /** Where the camera sits on the camera map and what it sees (see spatial.ts). */
  placement?: CameraPlacement;
  /** store (default), owner (landlord/mall, installed by the property owner) or third_party (neighbour). */
  source?: CameraSource;
  /** Owner or third-party feed name, e.g. "Riverside Mall security". */
  owner?: string;
  /** Third-party feeds are used for backtracking only when this is true (written agreement on file). */
  shareConsent?: boolean;
  /** Zone ids this camera covers, derived from its placement (kept for the zone-based camera wall). */
  coveredZones?: string[];
  updatedAt?: number;
  /** Older, simpler FOV field used by signal-loss review; `placement` supersedes it (same shape). */
  cone?: { x: number; y: number; floor?: number; headingDeg: number; fovDeg: number; rangeM: number };
  /** True when the store NVR/VMS or edge box can serve recorded footage for this camera. */
  recordingAvailable?: boolean;
}

export type CameraStatus = 'dormant' | 'live' | 'offline';

export const STREAM_NAME = /^kinga-[A-Za-z0-9_.-]{1,250}$/;
export const CAMERA_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Privacy-first: a camera is only viewable while an active incident (OPEN or TRACKING) involves
 * it, either because a module in the incident lists it in cameraIds or because it covers the
 * incident's zone. Returns cameraId -> incidentId, newest incident first.
 */
export function liveCameras(cameras: CameraRecord[], incidents: (Pick<IncidentRecord, 'incidentId' | 'state' | 'openedAt' | 'trigger' | 'modules'> & { trackCameraIds?: string[] })[]): Map<string, string> {
  const live = new Map<string, string>();
  const active = incidents.filter((i) => ACTIVE_STATES.has(i.state)).sort((a, b) => b.openedAt - a.openedAt);
  for (const inc of active) {
    const zones = new Set([inc.trigger.zone, ...inc.modules.map((m) => m.zone)].filter((z): z is string => Boolean(z)));
    const ids = new Set([...inc.modules.flatMap((m) => m.cameraIds ?? []), ...(inc.trackCameraIds ?? [])]);
    for (const c of cameras) {
      if (live.has(c.cameraId)) continue;
      const own = (c.source ?? 'store') !== 'third_party';
      if (ids.has(c.cameraId) || (own && ((c.zone && zones.has(c.zone)) || (c.coveredZones ?? []).some((z) => zones.has(z))))) live.set(c.cameraId, inc.incidentId);
    }
  }
  return live;
}
