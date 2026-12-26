import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { appendChained } from '../lib/chain.js';
import { clearStoreCache, getStore } from '../lib/stores.js';
import { camerasOf, emptyMap, modulePosition, saveStoreField, type SpatialStore } from '../lib/spatial-store.js';
import { orgStaff } from '../lib/directory.js';
import { queryAll } from '../lib/ddb-util.js';
import { orgStream } from '../domain/audit.js';
import { hasPermission, type Principal } from '../domain/rbac.js';
import { CAMERA_ID, type CameraRecord } from '../domain/cameras.js';
import {
  MapError, autoSetup, beamPolygon, cameraAdjacency, camerasForTrigger, coverageReport, deriveZoneLinks, validateMap, validatePlacement,
  type CameraMap, type CameraSource,
} from '../domain/spatial.js';
import { alertRecipients, validateShifts, ShiftError, type Watcher } from '../domain/alert-routing.js';
import type { DeviceRecord } from '../domain/types.js';
import type { FloorPoint } from '../domain/location.js';

/**
 * Spatial camera map and alert roster.
 *
 *   GET  /stores/{storeId}/camera-map                       plan, zones, walls, cameras with beams, coverage, handoff graph
 *   PUT  /stores/{storeId}/camera-map                       { zones, walls }                       (store:update)
 *   PUT  /stores/{storeId}/cameras/{cameraId}/placement     { placement, source?, owner?, shareConsent? } manual FOV (store:update)
 *   POST /stores/{storeId}/camera-map/auto-setup            { apply?, overrideManual?, defaultFovDeg?, defaultRangeM? }  (store:update)
 *   POST /stores/{storeId}/camera-map/resolve               { zone?, x?, y?, floor?, moduleId? } which cameras an alarm here opens
 *   GET  /stores/{storeId}/shifts                           roster
 *   PUT  /stores/{storeId}/shifts                           { shifts: [...] }  (store:update, or store_manager for their store)
 *   GET  /stores/{storeId}/on-duty                          who an alarm would reach right now, by tier
 */
export const handler = router({
  'GET /stores/{storeId}/camera-map': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = (await authorizeStore(p, 'store:read', storeId)) as SpatialStore;
    const map = store.cameraMap ?? emptyMap();
    const cameras = await camerasOf(storeId);
    const adjacency = cameraAdjacency(cameras, map);
    return json(200, {
      storeId,
      floorPlan: store.floorPlan ?? null,
      zones: map.zones,
      walls: map.walls,
      cameras: cameras.map((c) => ({
        cameraId: c.cameraId, name: c.name, zone: c.zone, enabled: c.enabled !== false, hasStream: Boolean(c.streamName),
        source: c.source ?? 'store', owner: c.owner, shareConsent: c.shareConsent, placement: c.placement ?? null,
        beam: c.placement ? beamPolygon(c.placement) : null, coveredZones: c.coveredZones ?? [],
        neighbours: adjacency.get(c.cameraId) ?? [],
      })),
      coverage: coverageReport(cameras, map),
    });
  },

  'PUT /stores/{storeId}/camera-map': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = await authorizeStore(p, 'store:update', storeId);
    const map = guard(() => validateMap(body<CameraMap>(event), store.floorPlan));
    await saveStoreField(storeId, 'cameraMap', map);
    clearStoreCache();
    await relink(storeId, map);
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'camera_map_updated', storeId, zones: map.zones.length, walls: map.walls.length });
    return json(200, map);
  },

  'PUT /stores/{storeId}/cameras/{cameraId}/placement': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const cameraId = pathParam(event, 'cameraId');
    const store = (await authorizeStore(p, 'store:update', storeId)) as SpatialStore;
    if (!CAMERA_ID.test(cameraId)) throw new HttpError(400, 'invalid cameraId');
    const req = body<{ placement?: unknown; source?: CameraSource; owner?: string; shareConsent?: boolean }>(event);
    const existing = (await ddb.send(new GetCommand({ TableName: tables.cameras, Key: { storeId, cameraId } }))).Item as CameraRecord | undefined;
    if (!existing) throw new HttpError(404, 'register the camera first (PUT /stores/{storeId}/cameras/{cameraId})');
    const placement = req.placement === null ? undefined : guard(() => validatePlacement({ ...(req.placement as object), setBy: 'manual' }, store.floorPlan));
    if (req.source !== undefined && !['store', 'owner', 'third_party'].includes(req.source)) throw new HttpError(400, 'source must be store, owner or third_party');
    const source = req.source ?? existing.source ?? 'store';
    const shareConsent = req.shareConsent ?? existing.shareConsent;
    if (shareConsent !== undefined && typeof shareConsent !== 'boolean') throw new HttpError(400, 'shareConsent must be true or false');
    const next: CameraRecord = { ...existing, placement, source, owner: typeof req.owner === 'string' ? req.owner.slice(0, 64) : existing.owner, shareConsent, updatedAt: Date.now() };
    next.coveredZones = deriveZoneLinks([next], store.cameraMap ?? emptyMap()).get(cameraId)?.filter((z) => z !== next.zone);
    await putCamera(next);
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'camera_placed', storeId, cameraId, source, shareConsent });
    return json(200, { ...next, beam: placement ? beamPolygon(placement) : null });
  },

  'POST /stores/{storeId}/camera-map/auto-setup': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = (await authorizeStore(p, 'store:update', storeId)) as SpatialStore;
    const req = event.body ? body<{ apply?: boolean; overrideManual?: boolean; defaultFovDeg?: number; defaultRangeM?: number }>(event) : {};
    const map = store.cameraMap ?? emptyMap();
    if (!map.zones.length) throw new HttpError(400, 'draw the store zones first, so auto setup knows what to cover');
    const cameras = await camerasOf(storeId);
    if (!cameras.some((c) => c.placement)) throw new HttpError(400, 'place at least one camera on the map first (position only; auto setup aims it)');
    const result = autoSetup(cameras, map, { overrideManual: req.overrideManual === true, defaultFovDeg: num(req.defaultFovDeg), defaultRangeM: num(req.defaultRangeM) });
    if (req.apply) {
      for (const s of result.suggestions) {
        const c = cameras.find((x) => x.cameraId === s.cameraId)!;
        await putCamera({ ...c, placement: s.placement, coveredZones: s.zoneIds.filter((z) => z !== c.zone), updatedAt: Date.now() });
      }
      await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'camera_auto_setup', storeId, cameras: result.suggestions.length });
    }
    return json(200, { applied: req.apply === true, ...result });
  },

  'POST /stores/{storeId}/camera-map/resolve': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = (await authorizeStore(p, 'store:read', storeId)) as SpatialStore;
    const req = body<{ zone?: string; x?: number; y?: number; floor?: number; moduleId?: string }>(event);
    let position: FloorPoint | undefined = Number.isFinite(req.x) && Number.isFinite(req.y) ? { x: req.x!, y: req.y!, floor: req.floor } : undefined;
    let moduleCameraIds: string[] | undefined;
    let zone = req.zone;
    if (req.moduleId) {
      const d = (await ddb.send(new GetCommand({ TableName: tables.devices, Key: { moduleId: req.moduleId } }))).Item as DeviceRecord | undefined;
      if (!d || d.storeId !== storeId) throw new HttpError(404, 'module not found');
      moduleCameraIds = d.cameraIds;
      zone ??= d.zone;
      position ??= await modulePosition(storeId, d.moduleId);
    }
    const cameras = await camerasOf(storeId);
    const picks = camerasForTrigger(cameras, store.cameraMap ?? emptyMap(), { zone, position, moduleCameraIds });
    return json(200, { zone: zone ?? null, position: position ?? null, cameras: picks });
  },

  'GET /stores/{storeId}/shifts': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = (await authorizeStore(p, 'store:read', storeId)) as SpatialStore;
    return json(200, { storeId, timezone: store.timezone, shifts: store.shifts ?? [] });
  },

  'PUT /stores/{storeId}/shifts': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = await authorizeStore(p, 'store:read', storeId);
    if (!canManageRoster(p)) throw new HttpError(403, 'only admins and store managers can edit the alert roster');
    const shifts = guard(() => validateShifts(body<{ shifts?: unknown }>(event).shifts));
    await saveStoreField(storeId, 'shifts', shifts);
    clearStoreCache();
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'alert_roster_updated', storeId, shifts: shifts.length });
    return json(200, { storeId, shifts });
  },

  'GET /stores/{storeId}/on-duty': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'store:read', storeId);
    const store = (await getStore(storeId, true)) as SpatialStore;
    const recipients = alertRecipients({
      store: { storeId, orgId: store.orgId, timezone: store.timezone, ackTimeoutSeconds: store.settings.ackTimeoutSeconds },
      staff: await orgStaff(store.orgId),
      shifts: store.shifts ?? [],
      watchers: await consoleWatchers(store.orgId),
      at: Date.now(),
    });
    return json(200, { storeId, at: Date.now(), recipients });
  },
});

const canManageRoster = (p: Principal) => hasPermission(p, 'store:update') || p.roles.includes('store_manager') || p.roles.includes('regional_manager');
const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);

function guard<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (err instanceof MapError || err instanceof ShiftError) throw new HttpError(400, err.message);
    throw err;
  }
}

async function putCamera(c: CameraRecord) {
  const { storeId, cameraId, ...rest } = c;
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];
  for (const [k, v] of Object.entries(rest)) {
    names[`#${k}`] = k;
    if (v === undefined) removes.push(`#${k}`);
    else { values[`:${k}`] = v; sets.push(`#${k} = :${k}`); }
  }
  await ddb.send(new UpdateCommand({
    TableName: tables.cameras,
    Key: { storeId, cameraId },
    UpdateExpression: [sets.length ? `SET ${sets.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : ''].join(' ').trim(),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
  }));
}

/** After the zones change, re-derive which zones each camera covers. */
async function relink(storeId: string, map: CameraMap) {
  const cameras = await camerasOf(storeId);
  const links = deriveZoneLinks(cameras, map);
  for (const c of cameras) {
    const covered = (links.get(c.cameraId) ?? []).filter((z) => z !== c.zone);
    if (JSON.stringify(covered) !== JSON.stringify(c.coveredZones ?? [])) await putCamera({ ...c, coveredZones: covered });
  }
}

/** People with the monitoring console open right now (live WebSocket connections). */
export async function consoleWatchers(orgId: string): Promise<Watcher[]> {
  const nowSec = Math.floor(Date.now() / 1000);
  const conns = await queryAll<{ connectionId: string; sub: string; expiresAt: number }>({
    TableName: tables.connections, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId },
  });
  return conns.filter((c) => c.expiresAt >= nowSec).map((c) => ({ sub: c.sub, connectionId: c.connectionId }));
}
