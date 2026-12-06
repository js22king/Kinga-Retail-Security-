import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { TABLE_ENV, apiEvent } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const { handler } = await import('../../src/handlers/modules-api.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');

const staff = { 'cognito:groups': 'staff', 'custom:orgId': 'acme', 'custom:stores': 's1' };
const call = (routeKey: string, path: Record<string, string>, body?: unknown, claims = staff) =>
  handler(apiEvent(routeKey, { path, body, claims })) as Promise<{ statusCode: number; body: string }>;

const devices: Record<string, Record<string, unknown>> = {};

describe('modules API', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    clearStoreCache();
    for (const id of ['m1', 'm2', 'm3']) devices[id] = { moduleId: id, storeId: 's1', tier: 'standard', publicKey: 'k', armed: false };
    ddbMock.on(GetCommand, { TableName: 'stores' }).callsFake((input) => ({ Item: { storeId: input.Key.storeId, orgId: 'acme' } }));
    ddbMock.on(GetCommand, { TableName: 'devices' }).callsFake((input) => ({ Item: devices[input.Key.moduleId] }));
    ddbMock.on(GetCommand, { TableName: 'inventory' }).resolves({ Item: { storeId: 's1', sku: 'TV55', description: '55-inch LED TV', active: true } });
    ddbMock.on(TransactWriteCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
  });

  it('tags a pallet in one all-or-nothing transaction', async () => {
    const res = await call('POST /stores/{storeId}/pallets', { storeId: 's1' }, { sku: 'TV55', moduleIds: ['m1', 'm2', 'm3'] });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).label).toBe('3 modules: 55-inch LED TV');
    const tx = ddbMock.commandCalls(TransactWriteCommand);
    expect(tx).toHaveLength(1);
    expect(tx[0]!.args[0].input.TransactItems).toHaveLength(6);
  });

  it('reports every module that cannot join the pallet and writes nothing', async () => {
    devices.m2!.currentAssignmentId = 'a-old';
    devices.m3!.storeId = 's9';
    const res = await call('POST /stores/{storeId}/pallets', { storeId: 's1' }, { sku: 'TV55', moduleIds: ['m1', 'm2', 'm3'] });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).problems.map((p: { moduleId: string }) => p.moduleId)).toEqual(['m2', 'm3']);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('releases a module: disarms it and closes the assignment', async () => {
    devices.m1 = { ...devices.m1, armed: true, currentAssignmentId: 'a1', armedShard: 'ARMED' };
    const res = await call('POST /stores/{storeId}/modules/{moduleId}/release', { storeId: 's1', moduleId: 'm1' });
    expect(res.statusCode).toBe(200);
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(items[0]!.Update!.UpdateExpression).toContain('REMOVE armedShard, currentAssignmentId');
    expect(items[1]!.Update!.Key).toEqual({ assignmentId: 'a1' });
  });

  it('arms a module with no item', async () => {
    const res = await call('POST /stores/{storeId}/modules/{moduleId}/assign', { storeId: 's1', moduleId: 'm1' }, { sku: null });
    expect(JSON.parse(res.body)).toEqual({ moduleId: 'm1', armed: true, assignment: null });
  });

  it('keeps staff out of other stores and out of module registration', async () => {
    expect((await call('POST /stores/{storeId}/pallets', { storeId: 's2' }, { sku: 'TV55', moduleIds: ['m1'] })).statusCode).toBe(403);
    expect((await call('POST /stores/{storeId}/pallets', { storeId: 's2' }, { sku: 'TV55', moduleIds: ['m1'] }, { ...staff, 'custom:orgId': 'rival' })).statusCode).toBe(404);
    expect((await call('POST /stores/{storeId}/modules', { storeId: 's1' }, { moduleId: 'm9', tier: 'standard', publicKey: 'x' })).statusCode).toBe(403);
  });
});
