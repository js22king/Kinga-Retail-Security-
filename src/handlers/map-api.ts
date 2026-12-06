import { BatchGetCommand, GetCommand, UpdateCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { clearStoreCache } from '../lib/stores.js';
import { appendChained } from '../lib/chain.js';
import { orgStream } from '../domain/audit.js';
import { estimatePosition, validFloorPoint, type FloorPlan, type GatewayPlacement, type Sighting } from '../domain/location.js';
import { matchesSearch } from '../domain/inventory.js';
import { signalQuality, type GatewayRecord } from '../domain/analytics.js';
import { DISCLAIMER_VERSION, LIMITATION_OF_LIABILITY } from '../domain/legal.js';
import type { Assignment, DeviceRecord, InventoryItem } from '../domain/types.js';

/**
 * Interactive store map, asset finder and live feed.
 *
 *   PUT /stores/{storeId}/floor-plan                  { widthM, heightM, floors?, perimeter?, imageKey? }
 *   PUT /stores/{storeId}/gateways/{gatewayId}        { x, y, floor?, zone?, label? } place a gateway on the plan
 *   GET /stores/{storeId}/map                         plan, gateways with signal quality, modules with estimated positions
 *   GET /stores/{storeId}/locate?q=                   asset finder: SKU or description -> modules and positions
 *   GET /stores/{storeId}/feed?since=                 live event ticker (last 7 days, newest first)
 *   GET /legal/disclaimer                             limitation of liability text
 */
export const handler = router({
  'PUT /stores/{storeId}/floor-plan': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = await authorizeStore(p, 'store:update', storeId);
    const req = body<Partial<FloorPlan>>(event);
    if (!(Number(req.widthM) > 0 && Number(req.heightM) > 0 && Number(req.widthM) <= 2000 && Number(req.heightM) <= 2000)) {
      throw new HttpError(400, 'widthM and heightM must be 0 to 2000 metres');
    }
    const plan: FloorPlan = { widthM: Number(req.widthM), heightM: Number(req.heightM), floors: req.floors, imageKey: req.imageKey?.slice(0, 512) };
    if (req.perimeter) {
      if (!Array.isArray(req.perimeter) || req.perimeter.length < 3 || req.perimeter.length > 500 || !req.perimeter.every((pt) => validFloorPoint(pt, plan))) {
        throw new HttpError(400, 'perimeter must be 3 to 500 points inside the plan');
      }
      plan.perimeter = req.perimeter.map((pt) => ({ x: pt.x, y: pt.y, floor: pt.floor }));
    }
    await ddb.send(new UpdateCommand({ TableName: tables.stores, Key: { storeId }, UpdateExpression: 'SET floorPlan = :p, updatedAt = :t', ExpressionAttributeValues: { ':p': plan, ':t': Date.now() } }));
    clearStoreCache();
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'floor_plan_updated', storeId });
    return json(200, plan);
  },

  'PUT /stores/{storeId}/gateways/{gatewayId}': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const gatewayId = pathParam(event, 'gatewayId');
    const store = await authorizeStore(p, 'store:update', storeId);
    const req = body<Partial<GatewayPlacement>>(event);
    const zone = typeof req.zone === 'string' ? req.zone.slice(0, 64) : undefined;
    const label = typeof req.label === 'string' ? req.label.slice(0, 64) : undefined;
    if (!validFloorPoint(req, store.floorPlan)) throw new HttpError(400, 'x and y must be inside the floor plan');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(gatewayId)) throw new HttpError(400, 'invalid gatewayId');
    const existing = (await ddb.send(new GetCommand({ TableName: tables.gateways, Key: { gatewayId } }))).Item as GatewayRecord | undefined;
    if (existing && existing.storeId !== storeId) throw new HttpError(409, 'gateway belongs to another store');
    await ddb.send(
      new PutCommand({
        TableName: tables.gateways,
        Item: { ...(existing ?? { gatewayId, storeId }), x: req.x, y: req.y, floor: req.floor, zone, label },
      }),
    );
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'gateway_placed', storeId, gatewayId });
    return json(200, { gatewayId, storeId, x: req.x, y: req.y, floor: req.floor, zone, label });
  },

  'GET /stores/{storeId}/map': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = await authorizeStore(p, 'module:read', storeId);
    const now = Date.now();
    const [gateways, devices] = await Promise.all([gatewaysOf(storeId), devicesOf(storeId)]);
    const placements = placementMap(gateways);
    const positions = await positionsFor(devices.map((d) => d.moduleId), placements, now);
    const items = await itemsFor(storeId, devices);
    return json(200, {
      storeId,
      floorPlan: store.floorPlan ?? null,
      gateways: gateways.map((g) => ({ gatewayId: g.gatewayId, label: g.label, x: g.x, y: g.y, floor: g.floor, zone: g.zone, quality: signalQuality(g, now), uplink: g.uplink, packetLossAvgPct: g.packetLossAvgPct, placed: g.x !== undefined })),
      modules: devices.map((d) => ({
        moduleId: d.moduleId,
        tier: d.tier,
        displayId: d.displayId,
        armed: d.armed,
        inIncident: Boolean(d.openIncidentId),
        inTransit: Boolean(d.transferId),
        batteryPct: d.batteryPct,
        item: items.get(d.moduleId) ?? null,
        position: positions.get(d.moduleId) ?? null,
      })),
    });
  },

  'GET /stores/{storeId}/locate': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'module:read', storeId);
    const q = (event.queryStringParameters?.q ?? '').trim().slice(0, 100);
    if (q.length < 2) throw new HttpError(400, 'search needs at least 2 characters');
    const items = (await queryAll<InventoryItem>({ TableName: tables.inventory, KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } }))
      .filter((i) => matchesSearch(i, q))
      .slice(0, 10);
    const now = Date.now();
    const placements = placementMap(await gatewaysOf(storeId));
    const results = [];
    for (const item of items) {
      const assignments = (await queryAll<Assignment>({
        TableName: tables.assignments,
        IndexName: 'SkuIndex',
        KeyConditionExpression: 'storeSku = :k',
        ExpressionAttributeValues: { ':k': `${storeId}#${item.sku}` },
      })).filter((a) => !a.endedAt);
      const positions = await positionsFor(assignments.map((a) => a.moduleId), placements, now);
      results.push({
        sku: item.sku,
        description: item.description,
        modules: assignments.map((a) => ({ moduleId: a.moduleId, position: positions.get(a.moduleId) ?? null })),
      });
    }
    return json(200, { query: q, results });
  },

  'GET /stores/{storeId}/feed': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'store:read', storeId);
    const since = Number(event.queryStringParameters?.since ?? 0);
    const items = await queryAll<Record<string, unknown>>({
      TableName: tables.storeFeed,
      KeyConditionExpression: 'storeId = :s AND sk > :since',
      ExpressionAttributeValues: { ':s': storeId, ':since': String(Number.isFinite(since) ? since : 0).padStart(15, '0') },
      ScanIndexForward: false,
      Limit: 100,
    });
    return json(200, { events: items.map(({ expiresAt: _e, storeId: _s, ...rest }) => rest) });
  },

  'GET /legal/disclaimer': async () => json(200, { version: DISCLAIMER_VERSION, text: LIMITATION_OF_LIABILITY }),
}, { publicRoutes: ['GET /legal/disclaimer'] });

function placementMap(gateways: readonly GatewayRecord[]): Map<string, GatewayPlacement> {
  return new Map(
    gateways.filter((g) => g.x !== undefined && g.y !== undefined).map((g) => [g.gatewayId, { gatewayId: g.gatewayId, x: g.x!, y: g.y!, floor: g.floor, zone: g.zone, label: g.label }]),
  );
}

async function positionsFor(moduleIds: readonly string[], placements: ReadonlyMap<string, GatewayPlacement>, now: number) {
  const out = new Map<string, ReturnType<typeof estimatePosition>>();
  if (placements.size === 0) return out;
  for (let i = 0; i < moduleIds.length; i += 20) {
    await Promise.all(
      moduleIds.slice(i, i + 20).map(async (moduleId) => {
        const sightings = await queryAll<Sighting>({ TableName: tables.sightings, KeyConditionExpression: 'moduleId = :m', ExpressionAttributeValues: { ':m': moduleId } });
        const est = estimatePosition(sightings, placements, now);
        if (est) out.set(moduleId, est);
      }),
    );
  }
  return out;
}

/** Current merchandise per module: assignment -> inventory item. */
async function itemsFor(storeId: string, devices: readonly DeviceRecord[]): Promise<Map<string, { sku: string; description: string }>> {
  const out = new Map<string, { sku: string; description: string }>();
  const assigned = devices.filter((d) => d.currentAssignmentId);
  const skuByModule = new Map<string, string>();
  for (let i = 0; i < assigned.length; i += 100) {
    const res = await ddb.send(new BatchGetCommand({ RequestItems: { [tables.assignments]: { Keys: assigned.slice(i, i + 100).map((d) => ({ assignmentId: d.currentAssignmentId })) } } }));
    for (const a of (res.Responses?.[tables.assignments] ?? []) as Assignment[]) if (!a.endedAt) skuByModule.set(a.moduleId, a.sku);
  }
  const skus = [...new Set(skuByModule.values())];
  const desc = new Map<string, string>();
  for (let i = 0; i < skus.length; i += 100) {
    const res = await ddb.send(new BatchGetCommand({ RequestItems: { [tables.inventory]: { Keys: skus.slice(i, i + 100).map((sku) => ({ storeId, sku })) } } }));
    for (const it of (res.Responses?.[tables.inventory] ?? []) as InventoryItem[]) desc.set(it.sku, it.description);
  }
  for (const [moduleId, sku] of skuByModule) out.set(moduleId, { sku, description: desc.get(sku) ?? sku });
  return out;
}

const gatewaysOf = (storeId: string) =>
  queryAll<GatewayRecord>({ TableName: tables.gateways, IndexName: 'StoreIndex', KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } });
const devicesOf = (storeId: string) =>
  queryAll<DeviceRecord>({ TableName: tables.devices, IndexName: 'StoreIndex', KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } });
