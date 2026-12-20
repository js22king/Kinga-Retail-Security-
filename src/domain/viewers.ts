/**
 * Simultaneous multi-angle viewing. Several authorised people can watch the same incident at once
 * without affecting each other:
 *
 *   - The AI's track is shared and read-only: everyone sees the same subject path and the same
 *     recommended camera, pushed over the WebSocket as "Track Updated".
 *   - Each viewer has their own ViewerState: layout, mode and playback position. Changing it never
 *     touches anyone else's screen.
 *       follow  the main tile follows the AI's primary camera; others show its neighbours.
 *       pinned  the main tile stays on the camera this viewer chose; the AI's pick is a side tile.
 *       grid    every camera the track has used, most recent first.
 *   - Each viewer gets their own short-lived video session per camera (Kinesis Video HLS:
 *     LIVE, or ON_DEMAND from a point on the backtracked path), so pausing or rewinding one
 *     person's view does not pause anybody else's.
 */
import type { SubjectTrack } from './tracking.js';
import { fullPath } from './tracking.js';

export type ViewMode = 'follow' | 'pinned' | 'grid';
export type Layout = 1 | 4 | 9;

export interface ViewerState {
  incidentId: string;
  viewerId: string;
  sub: string;
  mode: ViewMode;
  layout: Layout;
  pinnedCameraId?: string;
  /** Epoch ms to replay from, or undefined for live. */
  replayFrom?: number;
  joinedAt: number;
  updatedAt: number;
  /** DynamoDB TTL (epoch seconds); refreshed on every heartbeat. */
  expiresAt: number;
}

export interface Tile {
  slot: number;
  cameraId: string;
  role: 'main' | 'ai_pick' | 'neighbour' | 'history';
  playback: { mode: 'LIVE' } | { mode: 'ON_DEMAND'; start: number; end: number };
}

export const VIEWER_TTL_S = 120;
export const LAYOUTS: readonly Layout[] = [1, 4, 9];
export const VIEW_MODES: readonly ViewMode[] = ['follow', 'pinned', 'grid'];
/** Replay window per HLS session. */
const REPLAY_WINDOW_MS = 10 * 60_000;

/** Cameras the track has used, most recent first. */
export function trackCameras(t: Pick<SubjectTrack, 'forward' | 'backward' | 'triggerCameraIds'>): string[] {
  const ids = [...fullPath(t as SubjectTrack)].reverse().map((p) => p.cameraId);
  return [...new Set([...ids, ...t.triggerCameraIds])];
}

/** Which camera to show for a replay moment: the one that saw the subject closest to it. */
export function cameraAt(t: SubjectTrack, at: number): string | undefined {
  let best: { cameraId: string; dt: number } | undefined;
  for (const p of fullPath(t)) {
    const dt = Math.abs(p.at - at);
    if (!best || dt < best.dt) best = { cameraId: p.cameraId, dt };
  }
  return best?.cameraId;
}

/** This viewer's tiles. Depends only on the shared track and this viewer's own state. */
export function resolveTiles(track: SubjectTrack, v: Pick<ViewerState, 'mode' | 'layout' | 'pinnedCameraId' | 'replayFrom'>, available?: ReadonlySet<string>): Tile[] {
  const ok = (id: string | undefined): id is string => Boolean(id) && (!available || available.has(id!));
  const playback: Tile['playback'] = v.replayFrom ? { mode: 'ON_DEMAND', start: v.replayFrom, end: v.replayFrom + REPLAY_WINDOW_MS } : { mode: 'LIVE' };
  const aiPick = v.replayFrom ? cameraAt(track, v.replayFrom) : track.primaryCameraId ?? track.triggerCameraIds[0];
  const order: { id: string; role: Tile['role'] }[] = [];
  const push = (id: string | undefined, role: Tile['role']) => { if (ok(id) && !order.some((o) => o.id === id)) order.push({ id, role }); };

  if (v.mode === 'grid') {
    for (const id of trackCameras(track)) push(id, 'history');
    for (const id of track.watchCameraIds) push(id, 'neighbour');
  } else {
    if (v.mode === 'pinned') {
      push(v.pinnedCameraId, 'main');
      push(aiPick, 'ai_pick');
    } else {
      push(aiPick, 'main');
    }
    for (const id of track.watchCameraIds) push(id, 'neighbour');
    for (const id of trackCameras(track)) push(id, 'history');
  }
  return order.slice(0, v.layout).map((o, slot) => ({ slot, cameraId: o.id, role: o.role, playback }));
}

export class ViewerError extends Error {
  readonly status = 400 as const;
}

export function applyViewerPatch(v: ViewerState, patch: Partial<Pick<ViewerState, 'mode' | 'layout' | 'pinnedCameraId' | 'replayFrom'>>, now: number, track?: SubjectTrack): ViewerState {
  const next = { ...v };
  if (patch.mode !== undefined) {
    if (!VIEW_MODES.includes(patch.mode)) throw new ViewerError('mode must be follow, pinned or grid');
    next.mode = patch.mode;
  }
  if (patch.layout !== undefined) {
    if (!LAYOUTS.includes(patch.layout)) throw new ViewerError('layout must be 1, 4 or 9');
    next.layout = patch.layout;
  }
  if (patch.pinnedCameraId !== undefined) {
    if (typeof patch.pinnedCameraId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(patch.pinnedCameraId)) throw new ViewerError('invalid pinnedCameraId');
    next.pinnedCameraId = patch.pinnedCameraId;
    if (patch.mode === undefined) next.mode = 'pinned';
  }
  if (next.mode === 'pinned' && !next.pinnedCameraId) throw new ViewerError('pinned mode needs pinnedCameraId');
  if ('replayFrom' in patch) {
    if (patch.replayFrom === null || patch.replayFrom === undefined) delete next.replayFrom;
    else {
      if (!Number.isFinite(patch.replayFrom) || patch.replayFrom > now) throw new ViewerError('replayFrom must be a past time');
      if (track && patch.replayFrom < track.triggerAt - 3 * 3600_000) throw new ViewerError('replay is limited to the incident and the 3 hours before it');
      next.replayFrom = patch.replayFrom;
    }
  }
  next.updatedAt = now;
  next.expiresAt = Math.floor(now / 1000) + VIEWER_TTL_S;
  return next;
}
