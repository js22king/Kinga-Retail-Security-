import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { TABLE_ENV, apiEvent, moduleKeys } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sfnMock = mockClient(SFNClient);
const ebMock = mockClient(EventBridgeClient);
const ingest = (await import('../../src/handlers/ingest-alert.js')).handler;
const transfers = (await import('../../src/handlers/transfers-api.js')).handler;
const { clearStoreCache } = await import('../../src/lib/stores.js');

const keys = moduleKeys();
const NOW = Date.now();
const transfer = {
  transferId: 't1', orgId: 'acme', fromStoreId: 's1', toStoreId: 's2', state: 'IN_TRANSIT', moduleIds: ['m1', 'm2'],
  modules: { m1: { status: 'in_transit' }, m2: { status: 'in_transit' } }, createdBy: 'u', createdAt: 1, departedAt: 1, expectedArrivalAt: NOW + 3_600_000, openShard: 'OPEN', version: 4,
};
const device = { moduleId: 'm1', storeId: 's1', tier: 'standard', publicKey: keys.publicKeyB64, armed: true, transferId: 't1', zone: 'z' };
const alert = (storeId: string, eventType: string, seq = 1) => ({
  ...keys.signPayload({ moduleId: 'm1', storeId, zone: 'z', eventType, deviceTs: NOW, seq }),
  topic: `stores/${storeId}/modules/m1/alert`,
});

describe('transit integration', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    sfnMock.reset();
    sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'x' });
    ebMock.reset();
    ebMock.onAnyCommand().resolves({});
    clearStoreCache();
    ddbMock.on(GetCommand, { TableName: 'devices' }).resolves({ Item: device });
    ddbMock.on(GetCommand, { TableName: 'transfers' }).resolves({ Item: structuredClone(transfer) });
    ddbMock.on(GetCommand, { TableName: 'stores' }).callsFake((i) => ({ Item: { storeId: i.Key.storeId, orgId: 'acme', settings: { decisionWindowHours: 24 } } }));
  });

  it('does not alarm when a module in transit leaves the source store', async () => {
    expect(await ingest(alert('s1', 'left_zone') as never)).toEqual({ status: 'ignored', reason: 'in_transit' });
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('a tamper in transit still opens an incident and marks the module tampered', async () => {
    const res = await ingest(alert('s1', 'tamper_cable_cut', 2) as never);
    expect(res.status).toBe('opened');
    const tampered = ddbMock.commandCalls(UpdateCommand).find((c) => c.args[0].input.TableName === 'transfers' && String(c.args[0].input.UpdateExpression).includes('modules.#m'));
    expect(tampered?.args[0].input.ExpressionAttributeValues?.[':v']).toMatchObject({ status: 'tampered' });
  });

  it('auto-arrives when the destination store hears the module', async () => {
    await ingest(alert('s2', 'left_zone', 3) as never);
    const moved = ddbMock.commandCalls(UpdateCommand).find((c) => c.args[0].input.TableName === 'devices' && String(c.args[0].input.UpdateExpression).includes('storeId = :to'));
    expect(moved?.args[0].input.ExpressionAttributeValues).toMatchObject({ ':to': 's2', ':t': 't1' });
    const feed = ddbMock.commandCalls(PutCommand).find((c) => c.args[0].input.TableName === 'feed');
    expect(feed?.args[0].input.Item?.summary).toContain('arrived');
  });

  it('a manager ships armed modules; staff cannot', async () => {
    ddbMock.on(GetCommand, { TableName: 'devices' }).callsFake((i) => ({ Item: { moduleId: i.Key.moduleId, storeId: 's1', armed: true } }));
    const body = { fromStoreId: 's1', toStoreId: 's2', moduleIds: ['m1', 'm2'], expectedArrivalAt: NOW + 3_600_000 };
    const mgr = { 'cognito:groups': 'regional_manager', 'custom:orgId': 'acme', 'custom:stores': 's1,s2' };
    const res = (await transfers(apiEvent('POST /orgs/{orgId}/transfers', { path: { orgId: 'acme' }, body, claims: mgr }))) as { statusCode: number; body: string };
    expect(res.statusCode).toBe(201);
    expect(ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems).toHaveLength(2);
    const staff = (await transfers(apiEvent('POST /orgs/{orgId}/transfers', { path: { orgId: 'acme' }, body, claims: { ...mgr, 'cognito:groups': 'staff' } }))) as { statusCode: number };
    expect(staff.statusCode).toBe(403);
  });
});
