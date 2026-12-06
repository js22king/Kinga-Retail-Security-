import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { TABLE_ENV, apiEvent } from './helpers.js';
import { DEFAULT_PREFERENCES, mergePreferences } from '../src/domain/preferences.js';
import { incidentMetrics } from '../src/domain/analytics.js';
import type { IncidentRecord } from '../src/domain/incident.js';

Object.assign(process.env, TABLE_ENV);
const ddbMock = mockClient(DynamoDBDocumentClient);
const incidents = (await import('../src/handlers/incidents-api.js')).handler;
const { clearStoreCache } = await import('../src/lib/stores.js');

const incident = {
  incidentId: 'INC1', orgId: 'acme', storeId: 's1', state: 'OPEN', taskToken: 'tok',
  trigger: { eventType: 'left_zone', source: 'module', sourceId: 'm1' }, openedAt: 1, decisionDeadline: 2, eventCount: 1, version: 1,
  moduleIds: ['m1'], modules: [{ moduleId: 'm1', tier: 'premium' }],
};
const monitor = { 'cognito:groups': 'monitor', 'custom:orgId': 'acme', 'custom:stores': '*' };

describe('frontend gaps', () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    clearStoreCache();
    ddbMock.on(GetCommand, { TableName: 'incidents' }).resolves({ Item: incident });
    ddbMock.on(GetCommand, { TableName: 'stores' }).resolves({ Item: { storeId: 's1', orgId: 'acme' } });
    ddbMock.on(QueryCommand, { TableName: 'breadcrumbs' }).resolves({ Items: [{ lat: 2, lon: 2, ts: 20, moduleId: 'm1', expiresAt: 9 }, { lat: 1, lon: 1, ts: 10, moduleId: 'm1', expiresAt: 9 }] });
  });

  it('returns the GPS track oldest first without storage fields', async () => {
    const res = (await incidents(apiEvent('GET /incidents/{incidentId}', { path: { incidentId: 'INC1' }, claims: monitor }))) as { body: string };
    const body = JSON.parse(res.body);
    expect(body.track.map((f: { ts: number }) => f.ts)).toEqual([10, 20]);
    expect(body.track[0]).not.toHaveProperty('expiresAt');
    expect(body.acknowledged).toBe(false);
  });

  it('lets a monitor acknowledge without changing state; staff cannot', async () => {
    const res = (await incidents(apiEvent('POST /incidents/{incidentId}/acknowledge', { path: { incidentId: 'INC1' }, claims: monitor }))) as { statusCode: number };
    expect(res.statusCode).toBe(200);
    const upd = ddbMock.commandCalls(UpdateCommand).find((c) => c.args[0].input.TableName === 'incidents')!.args[0].input;
    expect(upd.UpdateExpression).toContain('acknowledgedAt');
    expect(upd.UpdateExpression).not.toContain('#s');
    const staff = (await incidents(apiEvent('POST /incidents/{incidentId}/acknowledge', { path: { incidentId: 'INC1' }, claims: { ...monitor, 'cognito:groups': 'staff' } }))) as { statusCode: number };
    expect(staff.statusCode).toBe(403);
  });

  it('acknowledged incidents leave the unacknowledged counter', () => {
    const base = incident as unknown as IncidentRecord;
    expect(incidentMetrics([base, { ...base, acknowledgedAt: 5 } as IncidentRecord]).activeUnacknowledged).toBe(1);
  });

  it('validates notification preferences', () => {
    expect(mergePreferences(DEFAULT_PREFERENCES, { theme: 'light', batteryAlerts: ['email', 'email'] }, ['staff'])).toMatchObject({ theme: 'light', batteryAlerts: ['email'] });
    expect(() => mergePreferences(DEFAULT_PREFERENCES, { incidentAlerts: [] }, ['monitor'])).toThrow(/monitors/);
    expect(() => mergePreferences(DEFAULT_PREFERENCES, { incidentAlerts: ['pager' as never] }, ['staff'])).toThrow();
    expect(() => mergePreferences(DEFAULT_PREFERENCES, { quietHours: { start: '25:00', end: '06:00', timezone: 'America/New_York' } }, ['staff'])).toThrow(/HH:MM/);
  });
});
