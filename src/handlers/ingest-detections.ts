import { getIncident } from '../lib/incidents.js';
import { getStore } from '../lib/stores.js';
import { camerasOf, emptyMap, modulePosition, type SpatialStore } from '../lib/spatial-store.js';
import { sendEdge } from '../lib/edge.js';
import { publishIncidentEvent, updateTrack, type TrackRecord } from '../lib/tracks.js';
import { appendCustody } from '../lib/custody.js';
import { pushFeed } from '../lib/feed.js';
import { log } from '../lib/log.js';
import { parseTopic } from '../domain/topics.js';
import { cameraAdjacency, geofenceCheck, type GeofenceHit } from '../domain/spatial.js';
import { applyLive, backtrack, trackSummary, type Detection, type TrackChange } from '../domain/tracking.js';

/**
 * ingest-detections. IoT rule on stores/{storeId}/edge/{edgeId}/detections. The edge box
 * authenticates with its X.509 certificate and the IoT policy pins it to its store's topics.
 *
 *   { incidentId, phase: "live" | "backtrack", detections: Detection[], done?: boolean }
 *
 * Only accepted while the incident is active (OPEN, TRACKING, or STOLEN still tracking). Live
 * batches lock on and follow the subject; on a camera handoff the edge box is told what to watch
 * and every dashboard in "follow" mode switches feed. Each new position is checked against the
 * store's geofences: approaching a fenced zone and entering it each alert once. Backtrack batches
 * extend the path back to the entrance, the lot and the vehicle.
 */
interface EdgeMessage {
  topic: string;
  incidentId?: string;
  phase?: 'live' | 'backtrack';
  detections?: Detection[];
  done?: boolean;
}

const MAX_BATCH = 500;
const TRACKABLE = new Set(['OPEN', 'TRACKING', 'STOLEN']);

export async function handler(event: EdgeMessage) {
  const topic = parseTopic(event.topic ?? '');
  if (!topic || topic.kind !== 'edge_detections') return reject('bad_topic', event.topic);
  if (typeof event.incidentId !== 'string' || !Array.isArray(event.detections)) return reject('bad_payload', event.topic);
  if (event.detections.length > MAX_BATCH) return reject('batch_too_large', event.topic);
  const detections = event.detections.filter(validDetection);
  const incident = await getIncident(event.incidentId, false);
  if (!incident || incident.storeId !== topic.storeId) return reject('unknown_incident', event.incidentId);
  if (!TRACKABLE.has(incident.state)) {
    // Ended or purged: tell the edge box to stop and drop what it holds.
    await sendEdge(topic.storeId, { type: 'stop', incidentId: incident.incidentId }, topic.sourceId).catch(() => undefined);
    return { status: 'ignored', reason: 'incident_not_active' };
  }
  const store = (await getStore(topic.storeId)) as SpatialStore;
  const map = store.cameraMap ?? emptyMap();
  const cameras = await camerasOf(topic.storeId);
  const adjacency = cameraAdjacency(cameras, map);
  const ctx = { cameras, map, adjacency, faceStills: store.settings.faceMode !== 'off', plateReads: store.settings.plateReadsEnabled };
  const phase = event.phase === 'backtrack' ? 'backtrack' : 'live';
  const modulePos = phase === 'live' && incident.trigger.source === 'module' ? await modulePosition(topic.storeId, incident.trigger.sourceId).catch(() => undefined) : undefined;

  let change: TrackChange | undefined;
  let fence: GeofenceHit[] = [];
  let backtrackDone = false;
  let added = 0;
  const updated = await updateTrack(incident.incidentId, (cur) => {
    if (phase === 'live') {
      change = applyLive(cur, detections, ctx, modulePos);
      if (!change.accepted.length && !change.locked) return undefined;
      const next = { ...cur, ...change.track } as TrackRecord;
      fence = newFenceHits(next, change.accepted.map((p) => p.position).filter((p): p is NonNullable<typeof p> => Boolean(p)), map.zones);
      next.fenceAlerts = [...next.fenceAlerts, ...fence.map(fenceKey)];
      return next;
    }
    const res = backtrack(cur, detections, ctx);
    added = res.added.length;
    backtrackDone = res.complete || event.done === true;
    if (!added && !res.track.vehicle && !res.track.entry) return undefined;
    return { ...cur, ...res.track } as TrackRecord;
  });
  if (!updated) return reject('no_track', incident.incidentId);
  const summary = trackSummary(updated);
  const viewers = updated.recipients.filter((r) => r.canView && updated.notified.includes(r.sub)).map((r) => r.sub);
  const base = { incidentId: updated.incidentId, storeId: updated.storeId, orgId: updated.orgId };

  if (phase === 'live' && change) {
    if (change.locked) {
      await appendCustody(updated.incidentId, { actor: 'system', action: 'subject_locked', detail: { cameraId: updated.forward[0]?.cameraId } });
      await pushFeed(updated.storeId, 'alert', `AI locked on to the subject on camera ${updated.forward[0]?.cameraId}`, { incidentId: updated.incidentId });
    }
    if (change.handoff) await sendEdge(updated.storeId, { type: 'watch', incidentId: updated.incidentId, cameraIds: updated.watchCameraIds });
    await publishIncidentEvent('Track Updated', { ...base, ...summary, handoff: change.handoff });
    for (const hit of fence) {
      const type = hit.status === 'inside' ? 'Geofence Breach' : 'Geofence Approach';
      await publishIncidentEvent(type, { ...base, recipients: viewers.length ? viewers : undefined, zoneId: hit.zoneId, zone: hit.name, kind: hit.kind, distanceM: hit.distanceM, position: summary.lastPosition, primaryCameraId: updated.primaryCameraId });
      await pushFeed(updated.storeId, 'alert', hit.status === 'inside' ? `Subject entered ${hit.name}` : `Subject is ${hit.distanceM} m from ${hit.name}`, { incidentId: updated.incidentId });
      await appendCustody(updated.incidentId, { actor: 'system', action: hit.status === 'inside' ? 'geofence_breach' : 'geofence_approach', detail: { zoneId: hit.zoneId, distanceM: hit.distanceM } });
    }
  } else {
    await publishIncidentEvent('Track Updated', { ...base, ...summary });
    if (backtrackDone) {
      await publishIncidentEvent('Backtrack Complete', { ...base, recipients: viewers.length ? viewers : undefined, entryKind: updated.entry?.kind, entryCameraId: updated.entry?.cameraId, vehicleFound: Boolean(updated.vehicle), points: updated.backward.length });
      await appendCustody(updated.incidentId, { actor: 'system', action: 'backtrack_complete', detail: { points: updated.backward.length, entry: updated.entry?.kind, vehicle: Boolean(updated.vehicle) } });
    }
  }
  return { status: 'ok', phase, accepted: phase === 'live' ? change?.accepted.length ?? 0 : added, version: updated.version };
}

const fenceKey = (h: GeofenceHit) => `${h.zoneId}:${h.status}`;

/** Fence hits on the new points that have not alerted before (a breach always follows an approach). */
function newFenceHits(t: TrackRecord, points: { x: number; y: number; floor?: number }[], zones: Parameters<typeof geofenceCheck>[1]): GeofenceHit[] {
  const done = new Set(t.fenceAlerts);
  const out: GeofenceHit[] = [];
  for (const pt of points) {
    for (const hit of geofenceCheck(pt, zones)) {
      const k = fenceKey(hit);
      if (done.has(k)) continue;
      done.add(k);
      out.push(hit);
    }
  }
  return out;
}

function validDetection(d: unknown): d is Detection {
  const x = d as Detection;
  return Boolean(x) && typeof x.detectionId === 'string' && x.detectionId.length <= 128 && typeof x.cameraId === 'string' && Number.isFinite(x.at)
    && (x.kind === 'person' || x.kind === 'vehicle') && Array.isArray(x.embedding) && x.embedding.length <= 2048 && x.embedding.every(Number.isFinite)
    && (x.position === undefined || (Number.isFinite(x.position.x) && Number.isFinite(x.position.y)));
}

function reject(reason: string, ref: unknown) {
  log('warn', 'detections rejected', { reason, ref });
  return { status: 'rejected', reason };
}
