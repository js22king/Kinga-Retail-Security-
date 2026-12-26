import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { CreatePlatformEndpointCommand, DeleteEndpointCommand, PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { TABLE_ENV, apiEvent } from './helpers.js';
import { buildPush, deviceKey, isGone, pushRecipients, snsMessage, validateRegistration, webPayload } from '../src/domain/push.js';

const sendNotification = vi.fn();
vi.mock('web-push', () => ({ sendNotification: (...a: unknown[]) => sendNotification(...a) }));

Object.assign(process.env, TABLE_ENV, { VAPID_SECRET_ARN: 'kinga/push/vapid-test', APNS_PLATFORM_ARN: 'arn:aws:sns:us-east-1:123456789012:app/APNS/kinga', FCM_PLATFORM_ARN: '' });
const ddbMock = mockClient(DynamoDBDocumentClient);
const snsMock = mockClient(SNSClient);
const secretsMock = mockClient(SecretsManagerClient);
const api = (await import('../src/handlers/push-api.js')).handler;
const deliver = (await import('../src/handlers/push-delivery.js')).handler;
const { clearPushCache } = await import('../src/lib/push.js');

const claims = { sub: 'u-watch', 'custom:orgId': 'acme', 'custom:stores': 's1', 'cognito:groups': 'monitor' };
const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } };
const webDevice = { sub: 'u-watch', deviceId: 'web-1', platform: 'web', subscription: sub, createdAt: 1, lastSeenAt: 1 };
const iosDevice = { sub: 'u-watch', deviceId: 'ios-1', platform: 'ios', token: 'a'.repeat(64), endpointArn: 'arn:aws:sns:us-east-1:123456789012:endpoint/APNS/kinga/1', createdAt: 1, lastSeenAt: 1 };

describe('push domain', () => {
  it('validates web and native registrations', () => {
    expect(validateRegistration({ platform: 'web', subscription: sub }).subscription!.endpoint).toBe(sub.endpoint);
    expect(() => validateRegistration({ platform: 'web', subscription: { ...sub, endpoint: 'http://x.test/a' } })).toThrow(/https/);
    expect(() => validateRegistration({ platform: 'ios', token: 'short' })).toThrow(/token/);
    expect(() => validateRegistration({ platform: 'pager' })).toThrow(/platform/);
    const a = validateRegistration({ platform: 'ios', token: 'a'.repeat(64) });
    expect(deviceKey(a)).toBe(deviceKey({ ...a, label: 'other' }));
    expect(deviceKey(a)).not.toBe(deviceKey({ platform: 'ios', token: 'b'.repeat(64) }));
  });

  it('builds silent banners that point at the tracking view and carry nothing about the person', () => {
    const m = buildPush('Alarm Alert', { incidentId: 'inc-1', zone: 'Electronics', primaryCameraId: 'CAM-04', eventType: 'tamper_sensor_removed' })!;
    expect(m.title).toBe('Tag ripped off in Electronics');
    expect(m.body).toMatch(/CAM-04/);
    expect(m.url).toBe('/track/inc-1');
    expect(m.requireInteraction).toBe(true);
    expect(JSON.parse(webPayload(m)).silent).toBe(true);
    const sns = JSON.parse(snsMessage(m));
    const aps = JSON.parse(sns.APNS).aps;
    expect(aps.sound).toBeUndefined();
    expect(aps['interruption-level']).toBe('time-sensitive');
    expect(JSON.parse(sns.GCM).fcmV1Message.message.android.notification.default_sound).toBe(false);
    expect(buildPush('Alarm Alert', { incidentId: 'i', escalation: true })!.title).toMatch(/^Unanswered/);
    expect(buildPush('Keep Distance Notice', { incidentId: 'i', zone: 'Aisle 4' })!.title).toMatch(/keep your distance/);
    expect(buildPush('Geofence Approach', { incidentId: 'i', zone: 'Exit', distanceM: 2.6 })!.body).toMatch(/About 3 m/);
    expect(buildPush('Track Updated', { incidentId: 'i' })).toBeNull();
  });

  it('picks recipients per event type and recognises dead devices', () => {
    expect(pushRecipients('Alarm Alert', { push: ['a', 'a', 'b'], recipients: ['c'] })).toEqual(['a', 'b']);
    expect(pushRecipients('Geofence Breach', { recipients: ['c'] })).toEqual(['c']);
    expect(pushRecipients('Geofence Breach', {})).toEqual([]);
    expect(isGone({ statusCode: 410 })).toBe(true);
    expect(isGone({ name: 'EndpointDisabledException' })).toBe(true);
    expect(isGone({ statusCode: 500 })).toBe(false);
  });
});

describe('push API and delivery', () => {
  beforeEach(() => {
    ddbMock.reset(); snsMock.reset(); secretsMock.reset(); sendNotification.mockReset(); clearPushCache();
    secretsMock.on(GetSecretValueCommand).resolves({ SecretString: JSON.stringify({ publicKey: 'BPUB', privateKey: 'priv', subject: 'mailto:ops@example.test' }) });
  });

  it('reports which push kinds are configured', async () => {
    const r = await api(apiEvent('GET /push/config', { claims }));
    expect(JSON.parse((r as { body: string }).body)).toEqual({ web: true, vapidPublicKey: 'BPUB', ios: true, android: false });
  });

  it('registers a web subscription and an iOS token, refuses Android until it is set up', async () => {
    ddbMock.on(GetCommand).resolves({}); ddbMock.on(QueryCommand).resolves({ Items: [] }); ddbMock.on(PutCommand).resolves({});
    const w = await api(apiEvent('POST /me/devices', { body: { platform: 'web', label: 'Josh phone', subscription: sub }, claims })) as { statusCode: number; body: string };
    expect(w.statusCode).toBe(201);
    expect(JSON.parse(w.body)).not.toHaveProperty('subscription');
    snsMock.on(CreatePlatformEndpointCommand).resolves({ EndpointArn: iosDevice.endpointArn });
    const i = await api(apiEvent('POST /me/devices', { body: { platform: 'ios', token: iosDevice.token }, claims })) as { statusCode: number };
    expect(i.statusCode).toBe(201);
    const put = ddbMock.commandCalls(PutCommand).at(-1)!.args[0].input.Item!;
    expect(put.endpointArn).toBe(iosDevice.endpointArn);
    const a = await api(apiEvent('POST /me/devices', { body: { platform: 'android', token: 'f'.repeat(140) }, claims })) as { statusCode: number };
    expect(a.statusCode).toBe(503);
  });

  it('delivers an alarm to every device of each push recipient, skips opted-out users, forgets dead devices', async () => {
    ddbMock.on(GetCommand, { TableName: 'prefs', Key: { sub: 'u-watch' } }).resolves({});
    ddbMock.on(GetCommand, { TableName: 'prefs', Key: { sub: 'u-quiet' } }).resolves({ Item: { sub: 'u-quiet', preferences: { incidentAlerts: ['email'] } } });
    ddbMock.on(QueryCommand, { TableName: 'push-devices' }).resolves({ Items: [webDevice, iosDevice] });
    ddbMock.on(PutCommand).resolves({}); ddbMock.on(DeleteCommand).resolves({});
    ddbMock.on(GetCommand, { TableName: 'audit-heads' }).resolves({});
    snsMock.on(PublishCommand).rejects(Object.assign(new Error('Endpoint is disabled'), { name: 'EndpointDisabledException' }));
    snsMock.on(DeleteEndpointCommand).resolves({});
    sendNotification.mockResolvedValue({ statusCode: 201 });

    const r = await deliver({ 'detail-type': 'Alarm Alert', detail: { incidentId: 'inc-1', zone: 'Electronics', primaryCameraId: 'CAM-04', push: ['u-watch', 'u-quiet'], recipients: ['u-watch', 'u-quiet'] } } as never);
    expect(r).toMatchObject({ sent: 1, gone: 1, opted_out: 1, reached: 1 });
    const [subscription, payload, opts] = sendNotification.mock.calls[0]!;
    expect(subscription).toEqual(sub);
    expect(JSON.parse(payload as string)).toMatchObject({ url: '/track/inc-1', silent: true });
    expect(opts).toMatchObject({ urgency: 'high', TTL: 300 });
    expect(ddbMock.commandCalls(DeleteCommand)[0]!.args[0].input.Key).toEqual({ sub: 'u-watch', deviceId: 'ios-1' });
    const apns = JSON.parse(JSON.parse(snsMock.commandCalls(PublishCommand)[0]!.args[0].input.Message!).APNS);
    expect(apns.url).toBe('/track/inc-1');
  });

  it('sends nothing for events without push recipients', async () => {
    const r = await deliver({ 'detail-type': 'Geofence Breach', detail: { incidentId: 'inc-1' } } as never);
    expect(r).toEqual({ sent: 0, skipped: 0 });
    expect(sendNotification).not.toHaveBeenCalled();
  });
});
