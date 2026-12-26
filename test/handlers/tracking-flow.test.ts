import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { IoTDataPlaneClient, PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { CognitoIdentityProviderClient, ListUsersInGroupCommand } from '@aws-sdk/client-cognito-identity-provider';
import { KinesisVideoClient, GetDataEndpointCommand } from '@aws-sdk/client-kinesis-video';
import { KinesisVideoArchivedMediaClient, GetHLSStreamingSessionURLCommand } from '@aws-sdk/client-kinesis-video-archived-media';
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { TABLE_ENV, apiEvent } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const iotMock = mockClient(IoTDataPlaneClient);
const busMock = mockClient(EventBridgeClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);
const kvsMock = mockClient(KinesisVideoClient);
const mediaMock = mockClient(KinesisVideoArchivedMediaClient);
const wsMock = mockClient(ApiGatewayManagementApiClient);
const dispatch = (await import('../../src/handlers/alarm-dispatch.js')).handler;
const ingest = (await import('../../src/handlers/ingest-detections.js')).handler;
const spatial = (await import('../../src/handlers/spatial-api.js')).handler;
const tracking = (await import('../../src/handlers/tracking-api.js')).handler;
const broadcast = (await import('../../src/handlers/ws-broadcast.js')).handler;
const { clearStoreCache } = await import('../../src/lib/stores.js');
const { clearDirectoryCache } = await import('../../src/lib/directory.js');

const rect = (x: number, y: number, w: number, h: number) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const store = {
  storeId: 's1', orgId: 'acme', name: 'Flagship', region: 'OH', timezone: 'America/New_York', status: 'active',
  settings: { faceMode: 'capture', plateReadsEnabled: false, ackTimeoutSeconds: 60, videoBufferDays: 7 },
  floorPlan: { widthM: 40, heightM: 20 },
  cameraMap: {
    zones: [
      { zoneId: 'entry', name: 'Entrance', kind: 'entrance', polygon: rect(0, 6, 6, 8) },
      { zoneId: 'elec', name: 'Electronics', kind: 'sales', polygon: rect(28, 0, 12, 20) },
      { zoneId: 'exit', name: 'Exit door', kind: 'exit', polygon: rect(0, 0, 3, 3), warnDistanceM: 4 },
    ],
    walls: [],
  },
  shifts: [{ shiftId: 'a', sub: 'mon', days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59' }],
};
const cameras = [
  { storeId: 's1', cameraId: 'c-door', name: 'Door', streamName: 'kinga-s1-door', placement: { x: 3, y: 10, headingDeg: 90, fovDeg: 120, rangeM: 12 } },
  { storeId: 's1', cameraId: 'c-elec', name: 'Electronics', streamName: 'kinga-s1-elec', placement: { x: 39, y: 10, headingDeg: 270, fovDeg: 110, rangeM: 14 } },
  { storeId: 's1', cameraId: 'c-mall', name: 'Mall corridor', streamName: 'kinga-mall', source: 'third_party', shareConsent: false, placement: { x: -5, y: 10, headingDeg: 90, fovDeg: 90, rangeM: 10 } },
];
const now = Date.now();
const incident = { incidentId: 'i1', orgId: 'acme', storeId: 's1', state: 'OPEN', openedAt: now - 5000, expiresAt: Math.floor(now / 1000) + 3600, trigger: { eventType: 'tamper_cable_cut', source: 'perimeter', sourceId: 'gw1', zone: 'elec' }, modules: [], moduleIds: [] };
const user = (sub: string) => ({ Username: sub, Enabled: true, Attributes: [{ Name: 'sub', Value: sub }, { Name: 'custom:orgId', Value: 'acme' }, { Name: 'custom:stores', Value: 's1' }] });
let tracks: Record<string, Record<string, unknown>>;
const events = () => busMock.commandCalls(PutEventsCommand).map((c) => ({ type: c.args[0].input.Entries![0]!.DetailType, detail: JSON.parse(c.args[0].input.Entries![0]!.Detail!) }));
const edge = () => iotMock.commandCalls(PublishCommand).map((c) => ({ topic: c.args[0].input.topic, ...JSON.parse(Buffer.from(c.args[0].input.payload as Uint8Array).toString()) }));
const SUBJ = [0.9, 0.1, 0.4, 0.1];

describe('alarm to tracking flow', () => {
  beforeEach(() => {
    for (const m of [ddbMock, iotMock, busMock, cognitoMock, kvsMock, mediaMock, wsMock]) m.reset();
    clearStoreCache();
    clearDirectoryCache();
    tracks = {};
    ddbMock.onAnyCommand().resolves({});
    ddbMock.on(GetCommand, { TableName: 'stores' }).resolves({ Item: store });
    ddbMock.on(GetCommand, { TableName: 'incidents' }).resolves({ Item: incident });
    ddbMock.on(GetCommand, { TableName: 'tracks' }).callsFake((i) => ({ Item: tracks[i.Key.incidentId] && structuredClone(tracks[i.Key.incidentId]) }));
    ddbMock.on(PutCommand, { TableName: 'tracks' }).callsFake((i) => { tracks[i.Item.incidentId] = i.Item; return {}; });
    ddbMock.on(QueryCommand, { TableName: 'cameras' }).resolves({ Items: cameras });
    ddbMock.on(QueryCommand, { TableName: 'connections' }).resolves({ Items: [{ connectionId: 'cx', sub: 'admin', orgId: 'acme', roles: ['org_admin'], stores: [], expiresAt: Math.floor(now / 1000) + 3600 }] });
    cognitoMock.on(ListUsersInGroupCommand).callsFake((i) => ({ Users: i.GroupName === 'org_admin' ? [user('admin')] : i.GroupName === 'monitor' ? [user('mon')] : i.GroupName === 'store_manager' ? [user('mgr')] : [] }));
    kvsMock.on(GetDataEndpointCommand).resolves({ DataEndpoint: 'https://kvs.example' });
    mediaMock.on(GetHLSStreamingSessionURLCommand).callsFake((i) => ({ HLSStreamingSessionURL: `https://hls.example/${i.StreamName}/${i.PlaybackMode}` }));
  });

  it('dispatch links the zone to its cameras, starts lock-on and backtracking, and alerts the watching admin and on-shift monitor', async () => {
    const res = await dispatch({ detail: { incidentId: 'i1', storeId: 's1' } } as never);
    expect(res).toMatchObject({ status: 'dispatched', cameraIds: ['c-elec'] });
    const cmds = edge();
    expect(cmds.find((c) => c.type === 'lock_on')).toMatchObject({ topic: 'stores/s1/edge/all/command', cameraIds: ['c-elec'] });
    expect(cmds.find((c) => c.type === 'backtrack')!.cameraIds).toEqual(['c-door', 'c-elec']); // no non-consenting third-party feed
    const alert = events().find((e) => e.type === 'Alarm Alert')!;
    expect(alert.detail.recipients.sort()).toEqual(['admin', 'mon']);
    expect(alert.detail).toMatchObject({ zone: 'Electronics', primaryCameraId: 'c-elec' });
    expect(tracks.i1).toMatchObject({ escalationShard: 'due', notified: expect.arrayContaining(['admin', 'mon']) });
    expect(await dispatch({ detail: { incidentId: 'i1', storeId: 's1' } } as never)).toMatchObject({ status: 'already_dispatched' });
  });

  it('edge detections lock on, hand off between cameras, and alert on approaching and breaching the exit', async () => {
    await dispatch({ detail: { incidentId: 'i1', storeId: 's1' } } as never);
    busMock.resetHistory();
    iotMock.resetHistory();
    const topic = 'stores/s1/edge/box1/detections';
    const d = (id: string, cameraId: string, at: number, x: number, y: number) => ({ detectionId: id, cameraId, at, kind: 'person' as const, position: { x, y }, embedding: SUBJ, confidence: 0.9 });
    let r = await ingest({ topic, incidentId: 'i1', phase: 'live', detections: [d('d0', 'c-elec', incident.openedAt + 1000, 33, 10)] });
    expect(r).toMatchObject({ status: 'ok', accepted: 1 });
    r = await ingest({ topic, incidentId: 'i1', phase: 'live', detections: [d('d1', 'c-door', incident.openedAt + 12_000, 6, 5), d('d2', 'c-door', incident.openedAt + 14_000, 2, 2)] });
    expect(r).toMatchObject({ accepted: 2 });
    const types = events().map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['Track Updated', 'Geofence Approach', 'Geofence Breach']));
    expect(events().filter((e) => e.type === 'Track Updated' && e.detail.handoff).map((e) => e.detail.handoff.to)).toEqual(['c-elec', 'c-door']);
    expect(edge().some((c) => c.type === 'watch' && c.cameraIds[0] === 'c-door')).toBe(true);
    // Each fence alert fires once.
    busMock.resetHistory();
    await ingest({ topic, incidentId: 'i1', phase: 'live', detections: [d('d3', 'c-door', incident.openedAt + 16_000, 1, 1)] });
    expect(events().filter((e) => e.type?.startsWith('Geofence'))).toHaveLength(0);
  });

  it('ignores detections for an ended incident and tells the edge box to stop', async () => {
    ddbMock.on(GetCommand, { TableName: 'incidents' }).resolves({ Item: { ...incident, state: 'PURGED' } });
    const r = await ingest({ topic: 'stores/s1/edge/box1/detections', incidentId: 'i1', phase: 'live', detections: [] });
    expect(r).toMatchObject({ status: 'ignored' });
    expect(edge()[0]).toMatchObject({ type: 'stop', topic: 'stores/s1/edge/box1/command' });
  });

  it('gives two viewers independent tiles and separate video sessions', async () => {
    await dispatch({ detail: { incidentId: 'i1', storeId: 's1' } } as never);
    const claims = (sub: string, role: string) => ({ sub, 'custom:orgId': 'acme', 'custom:stores': 's1', 'cognito:groups': role });
    const a = JSON.parse((await tracking(apiEvent('POST /incidents/{incidentId}/viewers', { path: { incidentId: 'i1' }, body: { layout: 1 }, claims: claims('admin', 'org_admin') })) as { body: string }).body);
    const b = JSON.parse((await tracking(apiEvent('POST /incidents/{incidentId}/viewers', { path: { incidentId: 'i1' }, body: { pinnedCameraId: 'c-door', layout: 4 }, claims: claims('mon', 'monitor') })) as { body: string }).body);
    expect(a.tiles.map((t: { cameraId: string }) => t.cameraId)).toEqual(['c-elec']);
    expect(b.viewer.mode).toBe('pinned');
    expect(b.tiles[0]).toMatchObject({ cameraId: 'c-door', role: 'main', hlsUrl: 'https://hls.example/kinga-s1-door/LIVE' });
    expect(b.tiles.some((t: { cameraId: string }) => t.cameraId === 'c-mall')).toBe(false);
    expect(mediaMock.commandCalls(GetHLSStreamingSessionURLCommand).length).toBe(1 + b.tiles.length);
    const staff = await tracking(apiEvent('POST /incidents/{incidentId}/viewers', { path: { incidentId: 'i1' }, body: {}, claims: claims('floor', 'staff') })) as { statusCode: number };
    expect(staff.statusCode).toBe(403);
  });

  it('camera map API validates zones, places cameras by hand and auto-aims the rest', async () => {
    const admin = { 'custom:orgId': 'acme', 'custom:stores': '*', 'cognito:groups': 'org_admin' };
    const bad = await spatial(apiEvent('PUT /stores/{storeId}/camera-map', { path: { storeId: 's1' }, body: { zones: [{ zoneId: 'x', kind: 'bogus', polygon: rect(0, 0, 1, 1) }] }, claims: admin })) as { statusCode: number };
    expect(bad.statusCode).toBe(400);
    ddbMock.on(GetCommand, { TableName: 'cameras' }).resolves({ Item: cameras[0] });
    const placed = await spatial(apiEvent('PUT /stores/{storeId}/cameras/{cameraId}/placement', { path: { storeId: 's1', cameraId: 'c-door' }, body: { placement: { x: 3, y: 10, headingDeg: 90, fovDeg: 100, rangeM: 12 } }, claims: admin })) as { statusCode: number; body: string };
    expect(placed.statusCode).toBe(200);
    expect(JSON.parse(placed.body)).toMatchObject({ placement: { setBy: 'manual', fovDeg: 100 }, coveredZones: expect.arrayContaining(['entry']) });
    const auto = JSON.parse(((await spatial(apiEvent('POST /stores/{storeId}/camera-map/auto-setup', { path: { storeId: 's1' }, body: { apply: true }, claims: admin }))) as { body: string }).body);
    expect(auto.applied).toBe(true);
    expect(auto.coverage.find((z: { zoneId: string }) => z.zoneId === 'elec').coveredPct).toBeGreaterThan(50);
    expect(ddbMock.commandCalls(UpdateCommand, { TableName: 'cameras' }).length).toBeGreaterThan(1);
    const resolve = JSON.parse(((await spatial(apiEvent('POST /stores/{storeId}/camera-map/resolve', { path: { storeId: 's1' }, body: { zone: 'Electronics' }, claims: admin }))) as { body: string }).body);
    expect(resolve.cameras[0].cameraId).toBe('c-elec');
  });

  it('realtime delivers recipient-addressed alerts only to those users, without the recipient list', async () => {
    ddbMock.on(QueryCommand, { TableName: 'connections' }).resolves({ Items: ['admin', 'mon', 'mgr'].map((s) => ({ connectionId: s, sub: s, orgId: 'acme', roles: [s === 'admin' ? 'org_admin' : s === 'mon' ? 'monitor' : 'store_manager'], stores: ['s1'], expiresAt: Math.floor(now / 1000) + 3600 })) });
    wsMock.onAnyCommand().resolves({});
    await broadcast({ source: 'kinga.incidents', 'detail-type': 'Alarm Alert', time: 't', detail: { incidentId: 'i1', storeId: 's1', orgId: 'acme', recipients: ['admin', 'mon'] } } as never);
    const sent = wsMock.commandCalls(PostToConnectionCommand);
    expect(sent.map((c) => c.args[0].input.ConnectionId).sort()).toEqual(['admin', 'mon']);
    expect(Buffer.from(sent[0]!.args[0].input.Data as Uint8Array).toString()).not.toContain('recipients');
  });
});
