import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from './aws.js';
import { tables } from './env.js';
import { queryAll } from './ddb-util.js';
import type { CameraRecord } from '../domain/cameras.js';
import type { CameraMap } from '../domain/spatial.js';
import type { ShiftEntry } from '../domain/alert-routing.js';
import type { StoreRecord } from '../domain/store.js';

/** Store records gain the camera map (zones, walls) and the shift roster. */
export type SpatialStore = StoreRecord & { cameraMap?: CameraMap; shifts?: ShiftEntry[] };

export const emptyMap = (): CameraMap => ({ zones: [], walls: [] });

export const camerasOf = (storeId: string) =>
  queryAll<CameraRecord>({ TableName: tables.cameras, KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } });

export async function saveStoreField(storeId: string, field: 'cameraMap' | 'shifts', value: unknown) {
  await ddb.send(new UpdateCommand({
    TableName: tables.stores,
    Key: { storeId },
    UpdateExpression: 'SET #f = :v, updatedAt = :t',
    ConditionExpression: 'attribute_exists(storeId)',
    ExpressionAttributeNames: { '#f': field },
    ExpressionAttributeValues: { ':v': value, ':t': Date.now() },
  }));
}

import { estimatePosition, type GatewayPlacement, type Sighting, type FloorPoint } from '../domain/location.js';
import type { GatewayRecord } from '../domain/analytics.js';

/** A module's current floor position from its recent gateway sightings, if any. */
export async function modulePosition(storeId: string, moduleId: string, now = Date.now()): Promise<FloorPoint | undefined> {
  const [gateways, sightings] = await Promise.all([
    queryAll<GatewayRecord>({ TableName: tables.gateways, IndexName: 'StoreIndex', KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } }),
    queryAll<Sighting>({ TableName: tables.sightings, KeyConditionExpression: 'moduleId = :m', ExpressionAttributeValues: { ':m': moduleId } }),
  ]);
  const placements = new Map<string, GatewayPlacement>(
    gateways.filter((g) => g.x !== undefined && g.y !== undefined).map((g) => [g.gatewayId, { gatewayId: g.gatewayId, x: g.x!, y: g.y!, floor: g.floor, zone: g.zone }]),
  );
  const est = estimatePosition(sightings, placements, now);
  return est ? { x: est.x, y: est.y, floor: est.floor } : undefined;
}
