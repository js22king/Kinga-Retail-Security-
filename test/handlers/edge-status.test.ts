import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { IoTDataPlaneClient, PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { TABLE_ENV } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const iotMock = mockClient(IoTDataPlaneClient);
const busMock = mockClient(EventBridgeClient);
const handler = (await import('../../src/handlers/edge-status.js')).handler;

const conditional = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
const track = { incidentId: 'i1', storeId: 's1', status: 'locked', triggerAt: 1000, lockedAt: 2000, triggerCameraIds: ['c-elec'], watchCameraIds: ['c-door', 'c-lot'], forward: [], backward: [], keyframes: [], fenceAlerts: [] };

describe('edge-status', () => {
  beforeEach(() => {
    ddbMock.reset(); iotMock.reset(); busMock.reset();
    ddbMock.on(PutCommand).resolves({}); ddbMock.on(GetCommand).resolves({}); iotMock.on(PublishCommand).resolves({}); busMock.on(PutEventsCommand).resolves({});
    ddbMock.on(QueryCommand, { TableName: 'incidents' }).resolves({ Items: [{ incidentId: 'i1', storeId: 's1', state: 'TRACKING' }] });
    ddbMock.on(GetCommand, { TableName: 'tracks' }).resolves({ Item: track });
  });

  it('alerts the dashboards when the box drops, and marks open incidents', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { edgeBoxes: { 'edge-1': { state: 'online', at: 1 } } } });
    const r = await handler({ topic: 'stores/s1/edge/edge-1/status', state: 'offline' });
    expect(r).toMatchObject({ status: 'offline', previous: 'online', openIncidents: 1 });
    const ev = busMock.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]!;
    expect(ev.DetailType).toBe('Edge Box Offline');
    expect(JSON.parse(ev.Detail!)).toMatchObject({ storeId: 's1', edgeId: 'edge-1', openIncidents: ['i1'] });
    expect(iotMock.commandCalls(PublishCommand)).toHaveLength(0);
  });

  it('re-sends open incidents to the box when it comes back', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { edgeBoxes: { 'edge-1': { state: 'offline', at: 1 } } } });
    const r = await handler({ topic: 'stores/s1/edge/edge-1/status', state: 'online' });
    expect(r).toMatchObject({ status: 'online', resumed: 1 });
    const sent = iotMock.commandCalls(PublishCommand).map((c) => ({ topic: c.args[0].input.topic, body: JSON.parse(Buffer.from(c.args[0].input.payload as Uint8Array).toString()) }));
    expect(sent.map((s) => s.topic)).toEqual(['stores/s1/edge/edge-1/command', 'stores/s1/edge/edge-1/command']);
    expect(sent[0]!.body).toMatchObject({ type: 'lock_on', incidentId: 'i1', cameraIds: ['c-door', 'c-lot'] });
    expect(sent[1]!.body).toMatchObject({ type: 'backtrack', cameraIds: ['c-elec'], to: 2000 });
    expect(busMock.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]!.DetailType).toBe('Edge Box Online');
  });

  it('stays quiet on repeats and on a first-ever online', async () => {
    ddbMock.on(UpdateCommand).rejects(conditional());
    expect(await handler({ topic: 'stores/s1/edge/edge-1/status', state: 'offline' })).toEqual({ status: 'unchanged' });
    ddbMock.reset(); ddbMock.on(UpdateCommand).rejectsOnce(conditional()).resolves({});
    expect(await handler({ topic: 'stores/s1/edge/edge-2/status', state: 'online' })).toEqual({ status: 'first_online' });
    expect(busMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(await handler({ topic: 'stores/s1/gateways/g1/status', state: 'offline' })).toEqual({ status: 'rejected' });
  });
});
