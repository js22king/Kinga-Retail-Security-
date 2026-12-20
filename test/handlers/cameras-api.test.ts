import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { KinesisVideoClient, GetDataEndpointCommand } from '@aws-sdk/client-kinesis-video';
import { KinesisVideoArchivedMediaClient, GetHLSStreamingSessionURLCommand } from '@aws-sdk/client-kinesis-video-archived-media';
import { TABLE_ENV, apiEvent } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const kvsMock = mockClient(KinesisVideoClient);
const mediaMock = mockClient(KinesisVideoArchivedMediaClient);
const { handler } = await import('../../src/handlers/cameras-api.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');
const { liveCameras } = await import('../../src/domain/cameras.js');

const cams = [
  { storeId: 's1', cameraId: 'c-front', name: 'Front door', zone: 'front', streamName: 'kinga-s1-front' },
  { storeId: 's1', cameraId: 'c-elec', name: 'Electronics', zone: 'electronics', streamName: 'kinga-s1-elec' },
  { storeId: 's1', cameraId: 'c-back', name: 'Back room', zone: 'back' },
];
const incident = { incidentId: 'i1', state: 'OPEN', openedAt: Date.now() - 60_000, trigger: { eventType: 'tamper_cable_cut', source: 'module', sourceId: 'm1', zone: 'electronics' }, modules: [{ moduleId: 'm1', tier: 'standard', cameraIds: ['c-front'] }] };
const get = (claims: Record<string, string>) => handler(apiEvent('GET /stores/{storeId}/cameras', { path: { storeId: 's1' }, claims: { 'custom:orgId': 'acme', 'custom:stores': 's1', ...claims } }));
const cameras = (res: unknown) => JSON.parse((res as { body: string }).body).cameras as Record<string, unknown>[];

describe('camera wall', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    kvsMock.reset();
    kvsMock.on(GetDataEndpointCommand).resolves({ DataEndpoint: 'https://b-1234.kinesisvideo.us-east-2.amazonaws.com' });
    mediaMock.reset();
    mediaMock.on(GetHLSStreamingSessionURLCommand).callsFake((i) => ({ HLSStreamingSessionURL: `https://hls.example/${i.StreamName}.m3u8` }));
    clearStoreCache();
    ddbMock.on(GetCommand, { TableName: 'stores' }).resolves({ Item: { storeId: 's1', orgId: 'acme', settings: {} } });
    ddbMock.on(QueryCommand, { TableName: 'cameras' }).resolves({ Items: cams });
    ddbMock.on(QueryCommand, { TableName: TABLE_ENV.INCIDENTS_TABLE }).resolves({ Items: [incident] });
  });

  it('is dormant until an incident involves the camera (by zone or by module)', () => {
    const live = liveCameras(cams, [incident as never]);
    expect([...live.entries()]).toEqual([['c-front', 'i1'], ['c-elec', 'i1']]);
    expect(liveCameras(cams, [{ ...incident, state: 'PURGED' } as never]).size).toBe(0);
  });

  it('gives monitors a LIVE HLS URL for incident cameras and logs it to custody', async () => {
    const out = cameras(await get({ 'cognito:groups': 'monitor' }));
    expect(out.map((c) => [c.cameraId, c.status])).toEqual([['c-back', 'offline'], ['c-elec', 'live'], ['c-front', 'live']]);
    expect(out.find((c) => c.cameraId === 'c-elec')).toMatchObject({ incidentId: 'i1', hlsUrl: 'https://hls.example/kinga-s1-elec.m3u8' });
    expect(mediaMock.commandCalls(GetHLSStreamingSessionURLCommand)[0]!.args[0].input).toMatchObject({ PlaybackMode: 'LIVE', Expires: 300 });
    const custody = ddbMock.commandCalls(TransactWriteCommand).map((c) => JSON.stringify(c.args[0].input)).filter((s) => s.includes('live_view_issued'));
    expect(custody).toHaveLength(1);
    expect(custody[0]).toContain('incident#i1');
    expect(custody[0]).toContain('c-elec');
  });

  it('never issues a URL for a dormant camera', async () => {
    ddbMock.on(QueryCommand, { TableName: TABLE_ENV.INCIDENTS_TABLE }).resolves({ Items: [] });
    const out = cameras(await get({ 'cognito:groups': 'monitor' }));
    expect(out.filter((c) => c.status === 'dormant')).toHaveLength(2);
    expect(out.some((c) => c.hlsUrl)).toBe(false);
    expect(mediaMock.commandCalls(GetHLSStreamingSessionURLCommand)).toHaveLength(0);
  });

  it('marks a live camera offline when its stream has no media', async () => {
    mediaMock.on(GetHLSStreamingSessionURLCommand).rejects(Object.assign(new Error('none'), { name: 'ResourceNotFoundException' }));
    const out = cameras(await get({ 'cognito:groups': 'monitor' }));
    expect(out.find((c) => c.cameraId === 'c-elec')).toMatchObject({ status: 'offline', incidentId: 'i1' });
  });

  it('hides other tenants\' stores', async () => {
    const res = (await get({ 'cognito:groups': 'monitor', 'custom:orgId': 'other' })) as { statusCode: number };
    expect(res.statusCode).toBe(404);
  });

  it('validates registration', async () => {
    const put = (b: unknown) => handler(apiEvent('PUT /stores/{storeId}/cameras/{cameraId}', { path: { storeId: 's1', cameraId: 'c1' }, body: b, claims: { 'custom:orgId': 'acme', 'custom:stores': '*', 'cognito:groups': 'org_admin' } })) as Promise<{ statusCode: number }>;
    expect((await put({ name: 'Front', streamName: 'not-ours' })).statusCode).toBe(400);
    expect((await put({ name: 'Front', zone: 'front', streamName: 'kinga-s1-front' })).statusCode).toBe(200);
  });
});
