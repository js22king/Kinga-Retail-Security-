import type { IncidentRecord } from './incident.js';
import { ACTIVE_STATES } from './incident.js';

export interface CameraRecord {
  storeId: string;
  cameraId: string;
  name: string;
  zone?: string;
  /** Kinesis Video Streams stream the store's edge box writes to. Must start with "kinga-". */
  streamName?: string;
  enabled?: boolean;
  updatedAt?: number;
  /** Mapped field of view on the store floor plan (Admin > Store map), used to pick cameras for a spot. */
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
export function liveCameras(cameras: CameraRecord[], incidents: Pick<IncidentRecord, 'incidentId' | 'state' | 'openedAt' | 'trigger' | 'modules'>[]): Map<string, string> {
  const live = new Map<string, string>();
  const active = incidents.filter((i) => ACTIVE_STATES.has(i.state)).sort((a, b) => b.openedAt - a.openedAt);
  for (const inc of active) {
    const zones = new Set([inc.trigger.zone, ...inc.modules.map((m) => m.zone)].filter((z): z is string => Boolean(z)));
    const ids = new Set(inc.modules.flatMap((m) => m.cameraIds ?? []));
    for (const c of cameras) {
      if (live.has(c.cameraId)) continue;
      if (ids.has(c.cameraId) || (c.zone && zones.has(c.zone))) live.set(c.cameraId, inc.incidentId);
    }
  }
  return live;
}
