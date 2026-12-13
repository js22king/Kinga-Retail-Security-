import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, events } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { pushFeed } from '../lib/feed.js';
import { openOrJoinIncident } from '../lib/incidents.js';
import { log } from '../lib/log.js';
import { parseTopic } from '../domain/topics.js';
import { isGatewayOffline, type GatewayRecord } from '../domain/analytics.js';

interface OfflineEvent {
  topic?: string;
  state?: string;
}

/**
 * gateway-offline. IoT rule `SELECT *, topic() AS topic FROM 'stores/+/gateways/+/status'
 * WHERE state = 'offline'`. Gateways register an MQTT Last Will of {"state":"offline"} (retained,
 * QoS 1) on their own status topic, so AWS IoT publishes it the moment the connection drops
 * without a clean disconnect (power cut, jamming, backhaul and cellular both lost) instead of
 * waiting for the 5-minute silence check.
 *
 * Alerts the store feed and the realtime dashboards. If that was the last gateway online and the
 * store has armed modules, nothing is watching them any more, so it also opens an incident.
 */
export async function handler(event: OfflineEvent) {
  const topic = parseTopic(event.topic ?? '');
  if (topic?.kind !== 'gateway_status' || event.state !== 'offline') {
    log('warn', 'gateway offline rejected', { topic: event.topic });
    return { status: 'rejected' };
  }
  const { storeId, sourceId: gatewayId } = topic;
  const now = Date.now();
  const prev = (await ddb.send(new GetCommand({ TableName: tables.gateways, Key: { gatewayId } }))).Item as GatewayRecord | undefined;
  if (!prev || prev.storeId !== storeId) {
    log('warn', 'offline for unknown gateway', { gatewayId, storeId });
    return { status: 'rejected' };
  }

  // Only record it if no status arrived after the drop (the gateway may already be back).
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tables.gateways,
        Key: { gatewayId },
        UpdateExpression: 'SET offlineAt = :now',
        ConditionExpression: '(attribute_not_exists(lastSeenAt) OR lastSeenAt < :now) AND (attribute_not_exists(offlineAt) OR offlineAt < lastSeenAt)',
        ExpressionAttributeValues: { ':now': now },
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return { status: 'duplicate' };
    throw err;
  }

  const others = (await queryAll<GatewayRecord>({ TableName: tables.gateways, IndexName: 'StoreIndex', KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } }))
    .filter((g) => g.gatewayId !== gatewayId);
  const onlineGateways = others.filter((g) => !isGatewayOffline(g, now)).length;
  const storeUnmonitored = onlineGateways === 0;
  const armedModules = storeUnmonitored ? await countArmed(storeId) : undefined;
  const name = prev.label ?? gatewayId;

  await pushFeed(
    storeId,
    'gateway',
    storeUnmonitored ? `Gateway ${name} went offline. No gateways are online: modules in this store are not being monitored` : `Gateway ${name} went offline (${onlineGateways} still online)`,
    { gatewayId },
    now,
  );
  await events.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: 'kinga.gateways',
          DetailType: 'Gateway Offline',
          EventBusName: process.env.EVENT_BUS_NAME,
          Detail: JSON.stringify({ gatewayId, storeId, label: prev.label, zone: prev.zone, onlineGateways, storeUnmonitored, armedModules }),
        },
      ],
    }),
  );

  let incidentId: string | undefined;
  if (storeUnmonitored && armedModules) {
    const res = await openOrJoinIncident({
      storeId,
      zone: prev.zone,
      eventType: 'gateway_offline',
      source: 'perimeter',
      sourceId: gatewayId,
      at: now,
      detail: { armedModules, lastSeenAt: prev.lastSeenAt },
    });
    incidentId = res.incidentId;
  }
  log('warn', 'gateway offline', { gatewayId, storeId, onlineGateways, armedModules, incidentId });
  return { status: 'offline', onlineGateways, storeUnmonitored, incidentId };
}

async function countArmed(storeId: string): Promise<number> {
  let count = 0;
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tables.devices,
        IndexName: 'StoreIndex',
        KeyConditionExpression: 'storeId = :s',
        FilterExpression: 'armed = :t',
        ExpressionAttributeValues: { ':s': storeId, ':t': true },
        Select: 'COUNT',
        ExclusiveStartKey,
      }),
    );
    count += res.Count ?? 0;
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return count;
}
