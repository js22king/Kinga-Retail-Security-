import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { GetDataEndpointCommand, KinesisVideoClient } from '@aws-sdk/client-kinesis-video';
import { GetHLSStreamingSessionURLCommand, KinesisVideoArchivedMediaClient } from '@aws-sdk/client-kinesis-video-archived-media';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { appendChained } from '../lib/chain.js';
import { appendCustody } from '../lib/custody.js';
import { log } from '../lib/log.js';
import { orgStream } from '../domain/audit.js';
import { hasPermission } from '../domain/rbac.js';
import { CAMERA_ID, STREAM_NAME, liveCameras, type CameraRecord, type CameraStatus } from '../domain/cameras.js';
import type { IncidentRecord } from '../domain/incident.js';

const kvs = new KinesisVideoClient({});
const endpoints = new Map<string, KinesisVideoArchivedMediaClient>();
/** Live HLS sessions last 5 minutes; the dashboard refetches the list to renew. */
const HLS_EXPIRES_SECONDS = 300;
/** Incidents older than this are not checked (an OPEN or TRACKING one is far younger). */
const LOOKBACK_MS = 3 * 24 * 3600_000;

/**
 * Camera wall.
 *
 *   PUT /stores/{storeId}/cameras/{cameraId}   { name, zone?, streamName?, enabled? }   register or update (store:update)
 *   GET /stores/{storeId}/cameras              { cameras: [{ cameraId, name, zone, status, incidentId?, hlsUrl?, expiresAt? }] }
 *
 * Cameras are dormant until an active incident involves them. Only then, and only for callers
 * with incident:read on the store, is a short-lived Kinesis Video LIVE HLS URL issued, and each
 * issue is written to the incident's chain of custody.
 */
export const handler = router({
  'PUT /stores/{storeId}/cameras/{cameraId}': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const cameraId = pathParam(event, 'cameraId');
    const store = await authorizeStore(p, 'store:update', storeId);
    if (!CAMERA_ID.test(cameraId)) throw new HttpError(400, 'invalid cameraId');
    const req = body<Partial<CameraRecord>>(event);
    const name = typeof req.name === 'string' ? req.name.trim().slice(0, 64) : '';
    if (!name) throw new HttpError(400, 'name is required');
    if (req.streamName !== undefined && (typeof req.streamName !== 'string' || !STREAM_NAME.test(req.streamName))) {
      throw new HttpError(400, 'streamName must be a Kinesis Video stream name starting with "kinga-"');
    }
    const item: CameraRecord = {
      storeId,
      cameraId,
      name,
      zone: typeof req.zone === 'string' ? req.zone.slice(0, 64) : undefined,
      streamName: req.streamName,
      enabled: req.enabled !== false,
      updatedAt: Date.now(),
    };
    await ddb.send(new PutCommand({ TableName: tables.cameras, Item: item }));
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'camera_updated', storeId, cameraId });
    return json(200, item);
  },

  'GET /stores/{storeId}/cameras': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'store:read', storeId);
    const canView = hasPermission(p, 'incident:read');
    const now = Date.now();
    const [cameras, incidents] = await Promise.all([
      queryAll<CameraRecord>({ TableName: tables.cameras, KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } }),
      queryAll<IncidentRecord>({
        TableName: tables.incidents,
        IndexName: 'StoreIndex',
        KeyConditionExpression: 'storeId = :s AND openedAt >= :since',
        FilterExpression: '#st IN (:o, :t)',
        ExpressionAttributeNames: { '#st': 'state' },
        ExpressionAttributeValues: { ':s': storeId, ':since': now - LOOKBACK_MS, ':o': 'OPEN', ':t': 'TRACKING' },
      }),
    ]);
    const live = liveCameras(cameras, incidents);
    const issued = new Map<string, string[]>();
    const out = await Promise.all(
      cameras
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(async (c) => {
          const base = { cameraId: c.cameraId, name: c.name, zone: c.zone };
          if (c.enabled === false || !c.streamName) return { ...base, status: 'offline' as CameraStatus };
          const incidentId = live.get(c.cameraId);
          if (!incidentId) return { ...base, status: 'dormant' as CameraStatus };
          if (!canView) return { ...base, status: 'live' as CameraStatus, incidentId };
          const hlsUrl = await liveUrl(c.streamName);
          if (!hlsUrl) return { ...base, status: 'offline' as CameraStatus, incidentId };
          issued.set(incidentId, [...(issued.get(incidentId) ?? []), c.cameraId]);
          return { ...base, status: 'live' as CameraStatus, incidentId, hlsUrl, expiresAt: now + HLS_EXPIRES_SECONDS * 1000 };
        }),
    );
    // One custody entry per incident per request, written in turn so the chain never contends.
    for (const [incidentId, cameraIds] of issued) {
      await appendCustody(incidentId, { actor: p.sub, action: 'live_view_issued', detail: { cameraIds } });
    }
    return json(200, { cameras: out });
  },
});

/** LIVE HLS session URL, or undefined when the stream doesn't exist or has no recent media. */
async function liveUrl(streamName: string): Promise<string | undefined> {
  try {
    let media = endpoints.get(streamName);
    if (!media) {
      const ep = await kvs.send(new GetDataEndpointCommand({ StreamName: streamName, APIName: 'GET_HLS_STREAMING_SESSION_URL' }));
      media = new KinesisVideoArchivedMediaClient({ endpoint: ep.DataEndpoint });
      endpoints.set(streamName, media);
    }
    const res = await media.send(new GetHLSStreamingSessionURLCommand({ StreamName: streamName, PlaybackMode: 'LIVE', Expires: HLS_EXPIRES_SECONDS }));
    return res.HLSStreamingSessionURL;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'ResourceNotFoundException' || name === 'NoDataRetentionException') return undefined;
    log('warn', 'hls url failed', { streamName, error: (err as Error).message });
    return undefined;
  }
}
