import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from './aws.js';
import { tables } from './env.js';
import type { StoreRecord } from '../domain/store.js';

const cache = new Map<string, { at: number; store: StoreRecord | undefined }>();
const TTL_MS = 30_000;

/** Store lookup with a short in-memory cache; settings changes take effect within 30 s. */
export async function getStore(storeId: string, fresh = false): Promise<StoreRecord | undefined> {
  const hit = cache.get(storeId);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.store;
  const res = await ddb.send(new GetCommand({ TableName: tables.stores, Key: { storeId } }));
  const store = res.Item as StoreRecord | undefined;
  cache.set(storeId, { at: Date.now(), store });
  return store;
}

export function clearStoreCache() {
  cache.clear();
}
