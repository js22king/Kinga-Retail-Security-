import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { TABLE_ENV } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sfnMock = mockClient(SFNClient);
const ebMock = mockClient(EventBridgeClient);
const { handler } = await import('../../src/handlers/gateway-offline.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');

const NOW = Date.now();
const gw = (gatewayId: string, extra: Record<string, unknown> = {}) => ({ gatewayId, storeId: 's1', lastSeenAt: NOW - 30_000, label: gatewayId.toUpperCase(), zone: 'front', ...extra });
const lwt = { topic: 'stores/s1/gateways/g1/status', state: 'offline' };
const feedSummaries = () => ddbMock.commandCalls(PutCommand).filter((c) => c.args[0].input.TableName === TABLE_ENV.STORE_FEED_TABLE).map((c) => String(c.args[0].input.Item?.summary));
const busEvents = () => ebMock.commandCalls(PutEventsCommand).flatMap((c) => c.args[0].input.Entries ?? []);

function setup(others: Record<string, unknown>[], armed: number) {
  ddbMock.on(QueryCommand, { TableName: TABLE_ENV.GATEWAYS_TABLE }).resolves({ Items: [gw('g1'), ...others] });
  ddbMock.on(QueryCommand, { TableName: TABLE_ENV.DEVICES_TABLE }).resolves({ Count: armed });
}

describe('gateway-offline (MQTT Last Will)', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    sfnMock.reset();
    sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'x' });
    ebMock.reset();
    ebMock.onAnyCommand().resolves({});
    clearStoreCache();
    ddbMock.on(GetCommand, { TableName: TABLE_ENV.GATEWAYS_TABLE }).resolves({ Item: gw('g1') });
    ddbMock.on(GetCommand, { TableName: TABLE_ENV.STORES_TABLE }).resolves({ Item: { storeId: 's1', orgId: 'acme', settings: {} } });
  });

  it('alerts the store when one of several gateways drops, without opening an incident', async () => {
    setup([gw('g2')], 12);
    const res = await handler(lwt);
    expect(res).toMatchObject({ status: 'offline', onlineGateways: 1, storeUnmonitored: false });
    expect(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input).toMatchObject({ Key: { gatewayId: 'g1' }, UpdateExpression: 'SET offlineAt = :now' });
    expect(feedSummaries()[0]).toMatch(/G1 went offline \(1 still online\)/);
    expect(busEvents()[0]).toMatchObject({ Source: 'kinga.gateways', DetailType: 'Gateway Offline' });
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('opens an incident when the last gateway drops and modules are armed', async () => {
    setup([gw('g2', { offlineAt: NOW - 10_000 })], 3);
    const res = await handler(lwt);
    expect(res).toMatchObject({ status: 'offline', onlineGateways: 0, storeUnmonitored: true });
    expect(res.incidentId).toBeTruthy();
    expect(feedSummaries().some((s) => /not being monitored/.test(s))).toBe(true);
    expect(JSON.parse(busEvents().find((e) => e.Source === 'kinga.gateways')!.Detail!)).toMatchObject({ storeUnmonitored: true, armedModules: 3 });
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(1);
  });

  it('does not open an incident when nothing is armed', async () => {
    setup([], 0);
    const res = await handler(lwt);
    expect(res).toMatchObject({ storeUnmonitored: true, incidentId: undefined });
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('ignores a Last Will that arrives after the gateway already reconnected', async () => {
    ddbMock.on(UpdateCommand).rejects(new ConditionalCheckFailedException({ message: 'no', $metadata: {} }));
    expect(await handler(lwt)).toEqual({ status: 'duplicate' });
    expect(feedSummaries()).toHaveLength(0);
    expect(busEvents()).toHaveLength(0);
  });

  it('rejects other topics and gateways from another store', async () => {
    expect(await handler({ topic: 'stores/s1/gateways/g1/status', state: 'online' })).toEqual({ status: 'rejected' });
    expect(await handler({ topic: 'stores/s9/gateways/g1/status', state: 'offline' })).toEqual({ status: 'rejected' });
  });
});
