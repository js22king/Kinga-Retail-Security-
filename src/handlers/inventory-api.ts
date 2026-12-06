import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb, s3 } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { batchWrite, isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { matchesSearch, type InventoryDiff } from '../domain/inventory.js';
import type { InventoryItem } from '../domain/types.js';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const CONTENT_TYPES: Record<string, string> = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * Inventory API.
 *
 *   POST /stores/{storeId}/inventory/uploads                  { fileName } -> pre-signed PUT URL (CSV or .xlsx)
 *   GET  /stores/{storeId}/inventory/uploads/{uploadId}       status and preview (new / changed / inactive / rejected)
 *   POST /stores/{storeId}/inventory/uploads/{uploadId}/apply save the previewed changes
 *   GET  /stores/{storeId}/inventory?q=                       drop-down search by name or SKU
 *   GET  /stores/{storeId}/inventory/barcode/{upc}            product barcode scan
 */
export const handler = router({
  'POST /stores/{storeId}/inventory/uploads': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'inventory:upload', storeId);
    const { fileName } = body<{ fileName?: string }>(event);
    const ext = fileName?.split('.').pop()?.toLowerCase() ?? '';
    if (!(ext in CONTENT_TYPES)) throw new HttpError(400, 'upload a .csv or .xlsx file');
    const uploadId = ulid();
    const key = `uploads/${storeId}/${uploadId}.${ext}`;
    await ddb.send(
      new PutCommand({
        TableName: tables.inventoryUploads,
        Item: { storeId, uploadId, status: 'AWAITING_FILE', fileName, key, createdBy: p.sub, createdAt: Date.now() },
      }),
    );
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: env('INVENTORY_BUCKET'), Key: key, ContentType: CONTENT_TYPES[ext] }),
      { expiresIn: 900 },
    );
    return json(201, { uploadId, uploadUrl: url, method: 'PUT', headers: { 'content-type': CONTENT_TYPES[ext] }, maxBytes: MAX_UPLOAD_BYTES });
  },

  'GET /stores/{storeId}/inventory/uploads/{uploadId}': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'inventory:upload', storeId);
    const upload = await getUpload(storeId, pathParam(event, 'uploadId'));
    const preview = upload.status === 'PREVIEW' ? await loadPreview(upload.previewKey) : undefined;
    return json(200, {
      uploadId: upload.uploadId,
      status: upload.status,
      summary: upload.summary,
      error: upload.error,
      preview: preview && {
        created: preview.created.slice(0, 200),
        changed: preview.changed.slice(0, 200),
        deactivated: preview.deactivated.slice(0, 200),
        rejected: preview.rejected.slice(0, 200),
      },
    });
  },

  'POST /stores/{storeId}/inventory/uploads/{uploadId}/apply': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'inventory:upload', storeId);
    const uploadId = pathParam(event, 'uploadId');
    const upload = await getUpload(storeId, uploadId);
    if (upload.status !== 'PREVIEW') throw new HttpError(409, `upload is ${upload.status}, not ready to apply`);
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tables.inventoryUploads,
          Key: { storeId, uploadId },
          UpdateExpression: 'SET #s = :applying, appliedBy = :by',
          ConditionExpression: '#s = :preview',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':applying': 'APPLYING', ':preview': 'PREVIEW', ':by': p.sub },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new HttpError(409, 'upload is already being applied');
      throw err;
    }
    const diff = await loadPreview(upload.previewKey);
    const puts: InventoryItem[] = [...diff.created, ...diff.changed.map((c) => c.after), ...diff.deactivated];
    await batchWrite(tables.inventory, puts.map((Item) => ({ PutRequest: { Item } })));
    await ddb.send(
      new UpdateCommand({
        TableName: tables.inventoryUploads,
        Key: { storeId, uploadId },
        UpdateExpression: 'SET #s = :applied, appliedAt = :t',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':applied': 'APPLIED', ':t': Date.now() },
      }),
    );
    return json(200, { uploadId, status: 'APPLIED', written: puts.length, summary: upload.summary });
  },

  'GET /stores/{storeId}/inventory': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'inventory:read', storeId);
    const q = (event.queryStringParameters?.q ?? '').trim().slice(0, 100);
    const items = await queryAll<InventoryItem>({
      TableName: tables.inventory,
      KeyConditionExpression: 'storeId = :s',
      ExpressionAttributeValues: { ':s': storeId },
    });
    const hits = items.filter((i) => matchesSearch(i, q)).slice(0, 25);
    return json(200, { items: hits.map(({ searchText: _s, storeUpc: _u, extra: _e, ...rest }) => rest) });
  },

  'GET /stores/{storeId}/inventory/barcode/{upc}': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'inventory:read', storeId);
    const upc = pathParam(event, 'upc').replace(/\s/g, '');
    const items = await queryAll<InventoryItem>({
      TableName: tables.inventory,
      IndexName: 'UpcIndex',
      KeyConditionExpression: 'storeUpc = :u',
      ExpressionAttributeValues: { ':u': `${storeId}#${upc}` },
    });
    const active = items.filter((i) => i.active);
    if (active.length === 0) throw new HttpError(404, 'no active item with that barcode');
    return json(200, { items: active.map(({ searchText: _s, storeUpc: _u, ...rest }) => rest) });
  },
});

interface UploadRecord {
  storeId: string;
  uploadId: string;
  status: 'AWAITING_FILE' | 'PARSING' | 'PREVIEW' | 'APPLYING' | 'APPLIED' | 'FAILED';
  previewKey: string;
  summary?: Record<string, number>;
  error?: string;
}

async function getUpload(storeId: string, uploadId: string): Promise<UploadRecord> {
  const res = await ddb.send(new GetCommand({ TableName: tables.inventoryUploads, Key: { storeId, uploadId } }));
  if (!res.Item) throw new HttpError(404, 'upload not found');
  return res.Item as UploadRecord;
}

async function loadPreview(key: string): Promise<InventoryDiff> {
  const res = await s3.send(new GetObjectCommand({ Bucket: env('INVENTORY_BUCKET'), Key: key }));
  return JSON.parse(await res.Body!.transformToString()) as InventoryDiff;
}
