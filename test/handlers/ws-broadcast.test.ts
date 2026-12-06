import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ApiGatewayManagementApiClient, GoneException, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { TABLE_ENV } from '../helpers.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const wsMock = mockClient(ApiGatewayManagementApiClient);
const { handler } = await import('../../src/handlers/ws-broadcast.js');
const { clearStoreCache } = await import('../../src/lib/stores.js');

const future = Math.floor(Date.now() / 1000) + 3600;
const conn = (id: string, roles: string[], stores: string[] = [], expiresAt = future) => ({ connectionId: id, sub: id, orgId: 'acme', roles, stores, expiresAt });
const ev = (source: string, detail: Record<string, unknown>) =>
  ({ source, 'detail-type': 'Incident Opened', time: '2026-12-06T00:00:00Z', detail }) as never;

describe('ws-broadcast', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    wsMock.reset();
    wsMock.onAnyCommand().resolves({});
    clearStoreCache();
    ddbMock.on(GetCommand).callsFake((i) => ({ Item: { storeId: i.Key.storeId, orgId: 'acme' } }));
    ddbMock.on(QueryCommand).resolves({
      Items: [
        conn('admin', ['org_admin']),
        conn('mgr-s1', ['store_manager'], ['s1']),
        conn('mgr-s2', ['store_manager'], ['s2']),
        conn('expired', ['org_admin'], [], 1),
        conn('gone', ['monitor'], ['*']),
      ],
    });
  });

  it('sends only to connections whose role and store scope allow the event', async () => {
    wsMock.on(PostToConnectionCommand, { ConnectionId: 'gone' }).rejects(new GoneException({ message: 'gone', $metadata: {} }));
    const res = await handler(ev('kinga.incidents', { incidentId: 'i1', storeId: 's1' }));
    const sentTo = wsMock.commandCalls(PostToConnectionCommand).map((c) => c.args[0].input.ConnectionId).sort();
    expect(sentTo).toEqual(['admin', 'gone', 'mgr-s1']);
    expect(res.sent).toBe(2);
    const body = JSON.parse(Buffer.from(wsMock.commandCalls(PostToConnectionCommand)[0]!.args[0].input.Data as Uint8Array).toString());
    expect(body).toMatchObject({ type: 'Incident Opened', source: 'kinga.incidents', detail: { incidentId: 'i1' } });
    // stale connection is cleaned up
    expect(ddbMock.commandCalls(DeleteCommand).map((c) => c.args[0].input.Key)).toEqual([{ connectionId: 'gone' }]);
  });

  it('reaches both stores of a transfer', async () => {
    await handler(ev('kinga.transfers', { transferId: 't1', fromStoreId: 's1', toStoreId: 's2', orgId: 'acme' }));
    const sentTo = wsMock.commandCalls(PostToConnectionCommand).map((c) => c.args[0].input.ConnectionId).sort();
    expect(sentTo).toEqual(['admin', 'gone', 'mgr-s1', 'mgr-s2']);
  });
});
