import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { TABLE_ENV, conditionalFailure, moduleKeys } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sfnMock = mockClient(SFNClient);
const { handler } = await import('../../src/handlers/ingest-alert.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');

const keys = moduleKeys();
const NOW = Date.now();

function device(over: Record<string, unknown> = {}) {
  return { moduleId: 'm1', storeId: 's1', tier: 'standard', publicKey: keys.publicKeyB64, armed: true, zone: 'electronics', displayId: 'd14', ...over };
}

function alert(over: Record<string, unknown> = {}) {
  return {
    ...keys.signPayload({ moduleId: 'm1', storeId: 's1', zone: 'electronics', eventType: 'tamper_cable_cut', deviceTs: NOW, seq: 10, ...over }),
    topic: 'stores/s1/modules/m1/alert',
  };
}

describe('ingest-alert', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    sfnMock.reset();
    clearStoreCache();
    sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'arn:exec' });
    ddbMock.on(GetCommand, { TableName: 'stores' }).resolves({ Item: { storeId: 's1', orgId: 'acme', settings: { decisionWindowHours: 12 } } });
    ddbMock.on(GetCommand, { TableName: 'devices' }).resolves({ Item: device() });
  });

  it('opens an incident, snapshots the module, starts the workflow', async () => {
    ddbMock.on(GetCommand, { TableName: 'devices' }).resolves({ Item: device({ currentAssignmentId: 'a1' }) });
    ddbMock.on(GetCommand, { TableName: 'assignments' }).resolves({ Item: { assignmentId: 'a1', storeId: 's1', sku: 'OLED65', moduleId: 'm1' } });
    ddbMock.on(GetCommand, { TableName: 'inventory' }).resolves({ Item: { sku: 'OLED65', description: '65-inch OLED TV', unitPrice: 1899 } });

    const res = await handler(alert() as never);
    expect(res.status).toBe('opened');

    const incidentPut = ddbMock.commandCalls(PutCommand).find((c) => c.args[0].input.TableName === 'incidents')!;
    const item = incidentPut.args[0].input.Item!;
    expect(item).toMatchObject({ orgId: 'acme', storeId: 's1', state: 'OPEN', moduleIds: ['m1'] });
    expect(item.modules[0].merchandise).toMatchObject({ sku: 'OLED65', description: '65-inch OLED TV', assignmentId: 'a1' });
    expect(item.decisionDeadline - item.openedAt).toBe(12 * 3_600_000);

    const lockPut = ddbMock.commandCalls(PutCommand).find((c) => c.args[0].input.TableName === 'locks' && String(c.args[0].input.Item!.pk).startsWith('dedup#'))!;
    expect(lockPut.args[0].input.Item!.pk).toBe('dedup#s1#electronics');

    const start = sfnMock.commandCalls(StartExecutionCommand)[0]!.args[0].input;
    expect(start.name).toBe(res.status === 'opened' ? res.incidentId : '');
    expect(JSON.parse(start.input!)).toEqual({ incidentId: (res as { incidentId: string }).incidentId });
  });

  it('joins the open incident within the dedup window instead of opening another', async () => {
    ddbMock.on(PutCommand, { TableName: 'locks' }).callsFake((input) => {
      if (String(input.Item.pk).startsWith('dedup#')) throw conditionalFailure();
      return {};
    });
    ddbMock.on(GetCommand, { TableName: 'locks' }).resolves({ Item: { pk: 'dedup#s1#electronics', incidentId: 'INC1' } });
    ddbMock.on(UpdateCommand, { TableName: 'incidents' }).resolves({ Attributes: { incidentId: 'INC1', state: 'OPEN', executionArn: 'x', expiresAt: 1 } });

    const res = await handler(alert({ moduleId: 'm1' }) as never);
    expect(res).toEqual({ status: 'joined', incidentId: 'INC1' });
    expect(ddbMock.commandCalls(PutCommand).some((c) => c.args[0].input.TableName === 'incidents')).toBe(false);
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('rejects a bad signature, a replay, a stale message and a topic mismatch', async () => {
    expect(await handler({ ...alert(), seq: 11 } as never)).toEqual({ status: 'rejected', reason: 'bad_signature' });
    expect(await handler(alert({ deviceTs: NOW - 2 * 60 * 60 * 1000 }) as never)).toEqual({ status: 'rejected', reason: 'stale' });
    expect(await handler({ ...alert(), topic: 'stores/s2/modules/m1/alert' } as never)).toEqual({ status: 'rejected', reason: 'topic_mismatch' });

    ddbMock.on(PutCommand, { TableName: 'locks' }).callsFake((input) => {
      if (String(input.Item.pk).startsWith('seen#')) throw conditionalFailure();
      return {};
    });
    expect(await handler(alert() as never)).toEqual({ status: 'rejected', reason: 'replay' });
    expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('ignores alerts from a released module', async () => {
    ddbMock.on(GetCommand, { TableName: 'devices' }).resolves({ Item: device({ armed: false }) });
    expect(await handler(alert() as never)).toEqual({ status: 'ignored', reason: 'module_released' });
  });

  it('frees the replay marker when opening fails so the async retry is not refused', async () => {
    sfnMock.on(StartExecutionCommand).rejects(new Error('throttled'));
    await expect(handler(alert() as never)).rejects.toThrow('throttled');
    const del = ddbMock.commandCalls(DeleteCommand).find((c) => c.args[0].input.TableName === 'locks');
    expect(del?.args[0].input.Key).toEqual({ pk: 'seen#m1#10' });
  });

  it('opens a perimeter incident without a module', async () => {
    const res = await handler({ topic: 'stores/s1/perimeter/g7/alert', gatewayId: 'g7', storeId: 's1', zone: 'loading-bay', sensorId: 'door-3', deviceTs: NOW } as never);
    expect(res.status).toBe('opened');
    const item = ddbMock.commandCalls(PutCommand).find((c) => c.args[0].input.TableName === 'incidents')!.args[0].input.Item!;
    expect(item.trigger).toEqual({ eventType: 'perimeter_breach', source: 'perimeter', sourceId: 'g7', zone: 'loading-bay' });
    expect(item.modules).toEqual([]);
  });

  it('handles geofence exits from Amazon Location', async () => {
    const res = await handler({ 'detail-type': 'Location Geofence Event', detail: { EventType: 'EXIT', DeviceId: 'm1', GeofenceId: 'lot', SampleTime: 't', Position: [0, 0] } } as never);
    expect(res.status).toBe('opened');
    vi.restoreAllMocks();
  });
});
