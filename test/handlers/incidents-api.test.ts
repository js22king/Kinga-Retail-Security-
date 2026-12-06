import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SFNClient, SendTaskSuccessCommand } from '@aws-sdk/client-sfn';
import { TABLE_ENV, apiEvent, conditionalFailure } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sfnMock = mockClient(SFNClient);
const { handler } = await import('../../src/handlers/incidents-api.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');

const incident = {
  incidentId: 'INC1', orgId: 'acme', storeId: 's1', state: 'TRACKING', taskToken: 'tok',
  trigger: { eventType: 'tamper_cable_cut', source: 'module', sourceId: 'm1' },
  openedAt: 1, decisionDeadline: 2, eventCount: 1, version: 1, moduleIds: ['m1'],
  modules: [{ moduleId: 'm1', tier: 'standard', merchandise: { assignmentId: 'a', sku: 'TV55', description: '55-inch LED TV', unitPrice: 399 } }],
};
const monitor = { 'cognito:groups': '[monitor]', 'custom:orgId': 'acme', 'custom:stores': '*' };
const stolen = { action: 'stolen', reason: 'Left through the garden center', itemsTaken: [{ sku: 'TV55', description: '55-inch LED TV', quantity: 1 }] };
const post = (claims: Record<string, string>, body: unknown) => handler(apiEvent('POST /incidents/{incidentId}/actions', { path: { incidentId: 'INC1' }, body, claims })) as Promise<{ statusCode: number; body: string }>;

describe('incidents API', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    sfnMock.reset();
    clearStoreCache();
    ddbMock.on(GetCommand, { TableName: 'incidents' }).resolves({ Item: incident });
    ddbMock.on(GetCommand, { TableName: 'stores' }).resolves({ Item: { storeId: 's1', orgId: 'acme' } });
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});
    sfnMock.on(SendTaskSuccessCommand).resolves({});
  });

  it('shows the caller only the actions they may take, plus the prefilled Stolen list', async () => {
    const res = (await handler(apiEvent('GET /incidents/{incidentId}', { path: { incidentId: 'INC1' }, claims: monitor }))) as { body: string };
    const body = JSON.parse(res.body);
    expect(body.allowedActions).toEqual(['false_alarm', 'no_theft', 'stolen']);
    expect(body.prefillItemsTaken).toEqual([expect.objectContaining({ sku: 'TV55', quantity: 1 })]);
    expect(body).not.toHaveProperty('taskToken');

    const staff = (await handler(apiEvent('GET /incidents/{incidentId}', { path: { incidentId: 'INC1' }, claims: { ...monitor, 'cognito:groups': 'staff' } }))) as { body: string };
    expect(JSON.parse(staff.body).allowedActions).toEqual([]);
  });

  it('lets a monitor press Stolen: claims the token, then resumes the workflow', async () => {
    const res = await post(monitor, stolen);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).nextState).toBe('STOLEN');
    const claim = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(claim.ConditionExpression).toContain('taskToken = :t');
    const sent = sfnMock.commandCalls(SendTaskSuccessCommand)[0]!.args[0].input;
    expect(sent.taskToken).toBe('tok');
    expect(JSON.parse(sent.output!)).toMatchObject({ action: 'stolen', actor: 'user-1', reason: stolen.reason });
  });

  it('refuses Stolen from anyone but a monitor', async () => {
    for (const groups of ['staff', 'store_manager', 'org_admin', 'regional_manager']) {
      const res = await post({ ...monitor, 'cognito:groups': groups }, stolen);
      expect(res.statusCode).toBe(403);
    }
    expect(sfnMock.commandCalls(SendTaskSuccessCommand)).toHaveLength(0);
  });

  it('hides incidents from other tenants and other stores', async () => {
    expect((await post({ ...monitor, 'custom:orgId': 'rival' }, stolen)).statusCode).toBe(404);
    expect((await post({ ...monitor, 'custom:stores': 's2' }, stolen)).statusCode).toBe(404);
  });

  it('returns 409 when another monitor already decided', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionalFailure());
    expect((await post(monitor, { action: 'false_alarm' })).statusCode).toBe(409);
    expect(sfnMock.commandCalls(SendTaskSuccessCommand)).toHaveLength(0);
  });

  it('returns 409 for an action not allowed in the current state', async () => {
    expect((await post(monitor, { action: 'recovered' })).statusCode).toBe(409);
  });

  it('requires a reason and items for Stolen', async () => {
    expect((await post(monitor, { action: 'stolen' })).statusCode).toBe(400);
  });
});
