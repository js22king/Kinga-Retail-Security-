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
