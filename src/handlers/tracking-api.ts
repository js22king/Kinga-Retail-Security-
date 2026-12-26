import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { getIncident } from '../lib/incidents.js';
import { getTrack, publishIncidentEvent, updateTrack, type TrackRecord } from '../lib/tracks.js';
import { camerasOf, emptyMap, type SpatialStore } from '../lib/spatial-store.js';
import { appendCustody } from '../lib/custody.js';
import { hlsUrl } from '../lib/video.js';
import { hasPermission, type Principal } from '../domain/rbac.js';
import { ACTIVE_STATES, type IncidentRecord } from '../domain/incident.js';
import { publicTrack } from '../domain/tracking.js';
import { beamPolygon } from '../domain/spatial.js';
import { VIEWER_TTL_S, ViewerError, applyViewerPatch, resolveTiles, type ViewerState } from '../domain/viewers.js';

/**
 * AI tracking and multi-angle viewing for one incident.
 *
 *   GET    /incidents/{incidentId}/track                       shared AI track (path, primary camera, entry, vehicle) + camera map
 *   POST   /incidents/{incidentId}/ack                         "I'm on it": stops escalation
 *   POST   /incidents/{incidentId}/viewers                     { mode?, layout? } join as a viewer -> { viewer, tiles }
 *   PUT    /incidents/{incidentId}/viewers/{viewerId}          { mode?, layout?, pinnedCameraId?, replayFrom? } -> { viewer, tiles }
 *   DELETE /incidents/{incidentId}/viewers/{viewerId}          leave
 *   GET    /incidents/{incidentId}/viewers                     who else is watching and how (no video)
 *
 * Every viewer has their own state and their own video sessions, so nobody's choices change
 * anyone else's screen. Video is only issued to roles that may view it, only while the incident
 * is active or Stolen, and every issue goes on the chain of custody.
 */
export const handler = router({
  'GET /incidents/{incidentId}/track': async (event, p) => {
    const { incident, store } = await load(event, p);
    const [track, cameras] = await Promise.all([getTrack(incident.incidentId), camerasOf(store.storeId)]);
    const map = store.cameraMap ?? emptyMap();
    return json(200, {
      incidentId: incident.incidentId,
      state: incident.state,
      track: track ? { ...publicTrack(track), recipients: undefined, acknowledgedBy: track.acknowledgedBy, acknowledgedAt: track.acknowledgedAt, plateVisible: canSeePlate(p) } : null,
      vehicle: track?.vehicle ? { ...track.vehicle, plate: canSeePlate(p) ? track.vehicle.plate : undefined } : null,
      floorPlan: store.floorPlan ?? null,
      zones: map.zones,
      walls: map.walls,
      cameras: cameras.map((c) => ({ cameraId: c.cameraId, name: c.name, source: c.source ?? 'store', placement: c.placement ?? null, beam: c.placement ? beamPolygon(c.placement) : null })),
    });
  },

  'POST /incidents/{incidentId}/ack': async (event, p) => {
    const { incident } = await load(event, p);
    const now = Date.now();
    const t = await updateTrack(incident.incidentId, (cur) => {
      if (cur.acknowledgedBy) return undefined;
      const next: TrackRecord = { ...cur, acknowledgedBy: p.sub, acknowledgedAt: now, version: cur.version + 1 };
      delete next.escalationShard;
      delete next.nextEscalationAt;
      return next;
    });
    if (!t) throw new HttpError(404, 'no alarm to acknowledge');
    if (t.acknowledgedBy === p.sub && t.acknowledgedAt === now) {
      await appendCustody(incident.incidentId, { actor: p.sub, action: 'alarm_acknowledged' }, now);
      await publishIncidentEvent('Alarm Acknowledged', { incidentId: t.incidentId, storeId: t.storeId, orgId: t.orgId, by: p.sub });
    }
    return json(200, { acknowledgedBy: t.acknowledgedBy, acknowledgedAt: t.acknowledgedAt });
  },

  'POST /incidents/{incidentId}/viewers': async (event, p) => {
    const { incident, store } = await load(event, p, true);
    const now = Date.now();
    const req = event.body ? body<Partial<ViewerState>>(event) : {};
    const track = await getTrack(incident.incidentId);
    if (!track) throw new HttpError(409, 'tracking has not started for this incident');
    const fresh: ViewerState = { incidentId: incident.incidentId, viewerId: ulid(now), sub: p.sub, mode: 'follow', layout: 4, joinedAt: now, updatedAt: now, expiresAt: Math.floor(now / 1000) + VIEWER_TTL_S };
    const viewer = guard(() => applyViewerPatch(fresh, { mode: req.mode, layout: req.layout, pinnedCameraId: req.pinnedCameraId }, now, track));
    await ddb.send(new PutCommand({ TableName: tables.viewers, Item: viewer }));
    return json(201, { viewer, tiles: await tilesFor(track, viewer, store, p) });
  },

  'PUT /incidents/{incidentId}/viewers/{viewerId}': async (event, p) => {
    const { incident, store } = await load(event, p, true);
    const viewerId = pathParam(event, 'viewerId');
    const now = Date.now();
    const cur = (await ddb.send(new GetCommand({ TableName: tables.viewers, Key: { incidentId: incident.incidentId, viewerId } }))).Item as ViewerState | undefined;
    if (!cur || cur.sub !== p.sub) throw new HttpError(404, 'viewer not found');
    const track = await getTrack(incident.incidentId);
    if (!track) throw new HttpError(409, 'tracking has not started for this incident');
    const req = event.body ? body<Record<string, unknown>>(event) : {};
    const viewer = guard(() => applyViewerPatch(cur, req as Partial<ViewerState>, now, track));
    await ddb.send(new PutCommand({ TableName: tables.viewers, Item: viewer }));
    return json(200, { viewer, tiles: await tilesFor(track, viewer, store, p) });
  },

  'DELETE /incidents/{incidentId}/viewers/{viewerId}': async (event, p) => {
    const { incident } = await load(event, p);
    const viewerId = pathParam(event, 'viewerId');
    await ddb.send(new DeleteCommand({ TableName: tables.viewers, Key: { incidentId: incident.incidentId, viewerId }, ConditionExpression: 'attribute_not_exists(viewerId) OR #s = :s', ExpressionAttributeNames: { '#s': 'sub' }, ExpressionAttributeValues: { ':s': p.sub } }))
      .catch((err) => { if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err; throw new HttpError(404, 'viewer not found'); });
    return { statusCode: 204, body: '' };
  },

  'GET /incidents/{incidentId}/viewers': async (event, p) => {
    const { incident } = await load(event, p);
    const nowSec = Math.floor(Date.now() / 1000);
    const viewers = await queryAll<ViewerState>({ TableName: tables.viewers, KeyConditionExpression: 'incidentId = :i', ExpressionAttributeValues: { ':i': incident.incidentId } });
    return json(200, { viewers: viewers.filter((v) => v.expiresAt >= nowSec).map((v) => ({ viewerId: v.viewerId, sub: v.sub, mode: v.mode, layout: v.layout, pinnedCameraId: v.pinnedCameraId, replaying: Boolean(v.replayFrom), you: v.sub === p.sub })) });
  },
});

/** Roles that may open video. Floor staff only ever get the keep-distance notice. */
const VIDEO_ROLES = new Set(['monitor', 'org_admin', 'store_manager', 'regional_manager', 'security_admin', 'police']);
const canWatch = (p: Principal) => p.roles.some((r) => VIDEO_ROLES.has(r));
const canSeePlate = (p: Principal) => p.roles.includes('monitor') || p.roles.includes('police') || p.roles.includes('org_admin');

async function load(event: Parameters<Parameters<typeof router>[0][string]>[0], p: Principal, video = false): Promise<{ incident: IncidentRecord; store: SpatialStore }> {
  const incidentId = pathParam(event, 'incidentId');
  const incident = await getIncident(incidentId, false);
  if (!incident) throw new HttpError(404, 'incident not found');
  const store = (await authorizeStore(p, 'incident:read', incident.storeId).catch((err) => {
    if ((err as { status?: number }).status === 403) throw new HttpError(404, 'incident not found');
    throw err;
  })) as SpatialStore;
  if (video) {
    if (!canWatch(p) || !hasPermission(p, 'incident:read')) throw new HttpError(403, 'your role cannot view incident video');
    if (!ACTIVE_STATES.has(incident.state) && incident.state !== 'STOLEN') throw new HttpError(409, 'video is only available while the incident is active');
  }
  return { incident, store };
}

async function tilesFor(track: TrackRecord, viewer: ViewerState, store: SpatialStore, p: Principal) {
  const cameras = await camerasOf(store.storeId);
  const streams = new Map(cameras.filter((c) => c.enabled !== false && c.streamName && ((c.source ?? 'store') !== 'third_party' || c.shareConsent)).map((c) => [c.cameraId, c]));
  const tiles = resolveTiles(track, viewer, new Set(streams.keys()));
  const out = await Promise.all(tiles.map(async (t) => {
    const cam = streams.get(t.cameraId)!;
    const url = await hlsUrl(cam.streamName!, t.playback);
    return { ...t, name: cam.name, source: cam.source ?? 'store', hlsUrl: url, status: url ? 'live' : 'offline' };
  }));
  const issued = out.filter((t) => t.hlsUrl).map((t) => t.cameraId);
  if (issued.length) {
    await appendCustody(track.incidentId, { actor: p.sub, action: viewer.replayFrom ? 'replay_view_issued' : 'live_view_issued', detail: { viewerId: viewer.viewerId, cameraIds: issued, replayFrom: viewer.replayFrom } });
  }
  return out;
}

function guard<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (err instanceof ViewerError) throw new HttpError(400, err.message);
    throw err;
  }
}
