import type { S3Event } from 'aws-lambda';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, s3 } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { log } from '../lib/log.js';
import { diffInventory, normalizeRows, parseCsvText, parseXlsxBuffer, summarizeDiff } from '../domain/inventory.js';
import type { InventoryItem } from '../domain/types.js';

const MAX_BYTES = 25 * 1024 * 1024;

/**
 * inventory-import. Triggered when a CSV/XLSX lands under uploads/{storeId}/{uploadId}.{ext}.
 * Parses it, diffs it against the store's current inventory and saves a preview. Nothing is
 * written to the Inventory table until an admin applies the preview.
 */
export async function handler(event: S3Event) {
  for (const rec of event.Records) {
    const bucket = rec.s3.bucket.name;
    const key = decodeURIComponent(rec.s3.object.key.replace(/\+/g, ' '));
    const m = /^uploads\/([A-Za-z0-9_-]+)\/([0-9A-Z]{26})\.(csv|xlsx)$/.exec(key);
    if (!m) {
      log('warn', 'inventory import: unexpected key', { key });
      continue;
    }
    const [, storeId, uploadId, ext] = m as unknown as [string, string, string, 'csv' | 'xlsx'];
    try {
      await setStatus(storeId, uploadId, 'PARSING');
      const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      if ((head.ContentLength ?? 0) > MAX_BYTES) throw new Error('file is larger than 25 MB');
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = Buffer.from(await obj.Body!.transformToByteArray());
      const raw = ext === 'csv' ? parseCsvText(bytes.toString('utf8')) : await parseXlsxBuffer(bytes);
      const parsed = normalizeRows(raw);
      const existing = await queryAll<InventoryItem>({
        TableName: tables.inventory,
        KeyConditionExpression: 'storeId = :s',
        ExpressionAttributeValues: { ':s': storeId },
      });
      const diff = diffInventory(storeId, existing, parsed, Date.now());
      const previewKey = `previews/${storeId}/${uploadId}.json`;
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: previewKey, Body: JSON.stringify(diff), ContentType: 'application/json' }));
      const summary = summarizeDiff(diff);
      await setStatus(storeId, uploadId, 'PREVIEW', { previewKey, summary });
      log('info', 'inventory preview ready', { storeId, uploadId, ...summary });
    } catch (err) {
      log('error', 'inventory import failed', { storeId, uploadId, error: (err as Error).message });
      await setStatus(storeId, uploadId, 'FAILED', { error: (err as Error).message.slice(0, 500) });
    }
  }
}

async function setStatus(storeId: string, uploadId: string, status: string, extra: Record<string, unknown> = {}) {
  const names: Record<string, string> = { '#s': 'status' };
  const values: Record<string, unknown> = { ':s': status };
  const sets = ['#s = :s'];
  for (const [k, v] of Object.entries(extra)) {
    names[`#${k}`] = k;
    values[`:${k}`] = v;
    sets.push(`#${k} = :${k}`);
  }
  await ddb.send(
    new UpdateCommand({
      TableName: tables.inventoryUploads,
      Key: { storeId, uploadId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: 'attribute_exists(uploadId)',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}
