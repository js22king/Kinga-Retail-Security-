import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { batchWrite } from '../lib/ddb-util.js';
import { epochSeconds } from '../lib/env.js';
import { pushFeed } from '../lib/feed.js';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { log } from '../lib/log.js';
import { parseTopic } from '../domain/topics.js';
import { ewma, packetLoss, type GatewayRecord } from '../domain/analytics.js';

interface GatewayStatusPayload {
  topic: string;
  wifiRssi?: number;
  uplink?: 'wifi' | 'cellular';
  cellularRssi?: number;
  modulesInRange?: number;
  /** Module packets received and expected (from known heartbeat schedules) in this interval. */
  packetsReceived?: number;
  packetsExpected?: number;
  neighbors?: { gatewayId: string; rssi: number }[];
  /** Strongest module signals heard this interval, for the store map. */
  modules?: { moduleId: string; rssi: number }[];
  firmwareVersion?: string;
  zone?: string;
}

/**
 * ingest-gateway-status. IoT rule `SELECT *, topic() AS topic FROM 'stores/+/gateways/+/status'
 * WHERE isUndefined(state) OR state <> 'offline'` (Last Will messages go to gateway-offline),
 * published by each gateway every minute. Gateways authenticate with their own X.509 cert and the
 * IoT policy pins them to their own topic, so there is no payload signature here.
 */
export async function handler(event: GatewayStatusPayload) {
  const topic = parseTopic(event.topic ?? '');
  if (topic?.kind !== 'gateway_status') {
    log('warn', 'gateway status rejected', { topic: event.topic });
    return { status: 'rejected' };
  }
  const prev = (await ddb.send(new GetCommand({ TableName: tables.gateways, Key: { gatewayId: topic.sourceId } }))).Item as GatewayRecord | undefined;
  if (prev && prev.storeId !== topic.storeId) {
    log('warn', 'gateway reported from another store', { gatewayId: topic.sourceId, storeId: topic.storeId });
    return { status: 'rejected' };
  }
  const loss = packetLoss(Number(event.packetsReceived), Number(event.packetsExpected));
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const now = Date.now();
  const record: GatewayRecord & { firmwareVersion?: string } = {
    // Map placement is set by admins and must survive status updates.
    x: prev?.x,
    y: prev?.y,
    floor: prev?.floor,
    label: prev?.label,
    gatewayId: topic.sourceId,
    storeId: topic.storeId,
    zone: prev?.zone ?? (typeof event.zone === 'string' ? event.zone : undefined),
    lastSeenAt: now,
    wifiRssi: num(event.wifiRssi),
    uplink: event.uplink === 'cellular' ? 'cellular' : 'wifi',
    cellularRssi: num(event.cellularRssi),
    modulesInRange: num(event.modulesInRange),
    packetLossPct: loss,
    packetLossAvgPct: loss === undefined ? prev?.packetLossAvgPct : ewma(prev?.packetLossAvgPct, loss),
    neighbors: (Array.isArray(event.neighbors) ? event.neighbors : [])
      .filter((n) => typeof n?.gatewayId === 'string' && Number.isFinite(n.rssi))
      .slice(0, 32),
    firmwareVersion: typeof event.firmwareVersion === 'string' ? event.firmwareVersion.slice(0, 64) : undefined,
  };
  await ddb.send(new PutCommand({ TableName: tables.gateways, Item: record }));

  const heard = (Array.isArray(event.modules) ? event.modules : [])
    .filter((m) => typeof m?.moduleId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(m.moduleId) && Number.isFinite(m.rssi))
    .slice(0, 200);
  await batchWrite(
    tables.sightings,
    heard.map((m) => ({ PutRequest: { Item: { moduleId: m.moduleId, gatewayId: topic.sourceId, storeId: topic.storeId, rssi: m.rssi, at: now, expiresAt: epochSeconds(now + 15 * 60_000) } } })),
  );

  if (prev?.lastSeenAt && (now - prev.lastSeenAt > 5 * 60_000 || (prev.offlineAt ?? 0) >= prev.lastSeenAt)) {
    await pushFeed(topic.storeId, 'gateway', `Gateway ${prev.label ?? topic.sourceId} back online`, { gatewayId: topic.sourceId }, now);
  }
  if (loss !== undefined && loss >= 20) {
    await pushFeed(topic.storeId, 'gateway', `Gateway ${prev?.label ?? topic.sourceId} losing ${loss}% of module packets`, { gatewayId: topic.sourceId }, now);
  }
  return { status: 'ok', packetLossPct: loss };
}
