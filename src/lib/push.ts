import { CreatePlatformEndpointCommand, DeleteEndpointCommand, PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import * as webpush from 'web-push';
import { ddb } from './aws.js';
import { queryAll } from './ddb-util.js';
import { log } from './log.js';
import { isGone, snsMessage, webPayload, type PushDevice, type PushMessage, type PushPlatform } from '../domain/push.js';
import type { NotificationPreferences } from '../domain/preferences.js';

export const sns = new SNSClient({});
const secrets = new SecretsManagerClient({});

const pushTable = () => { const t = process.env.PUSH_DEVICES_TABLE; if (!t) throw new Error('missing environment variable PUSH_DEVICES_TABLE'); return t; };

/** SNS platform applications for native builds. Unset until Josh creates them with Apple and Google credentials. */
export function platformArn(p: PushPlatform): string | undefined {
  if (p === 'ios') return process.env.APNS_PLATFORM_ARN || undefined;
  if (p === 'android') return process.env.FCM_PLATFORM_ARN || undefined;
  return undefined;
}

interface Vapid { publicKey: string; privateKey: string; subject: string }
let vapid: Vapid | null | undefined;

/** VAPID keys live in Secrets Manager as JSON {publicKey, privateKey, subject}. null when not configured. */
export async function vapidKeys(): Promise<Vapid | null> {
  if (vapid !== undefined) return vapid;
  const id = process.env.VAPID_SECRET_ARN;
  if (!id) return (vapid = null);
  try {
    const s = await secrets.send(new GetSecretValueCommand({ SecretId: id }));
    const v = JSON.parse(s.SecretString ?? '{}') as Partial<Vapid>;
    vapid = v.publicKey && v.privateKey ? { publicKey: v.publicKey, privateKey: v.privateKey, subject: v.subject || 'mailto:security@kinga.invalid' } : null;
  } catch (err) {
    log('error', 'vapid secret unreadable', { error: (err as Error).message });
    vapid = null;
  }
  return vapid;
}
export function clearPushCache() { vapid = undefined; }

export async function listDevices(sub: string): Promise<PushDevice[]> {
  return queryAll<PushDevice>({ TableName: pushTable(), KeyConditionExpression: '#s = :s', ExpressionAttributeNames: { '#s': 'sub' }, ExpressionAttributeValues: { ':s': sub } });
}
export async function getDevice(sub: string, deviceId: string): Promise<PushDevice | undefined> {
  return (await ddb.send(new GetCommand({ TableName: pushTable(), Key: { sub, deviceId } }))).Item as PushDevice | undefined;
}
export async function putDevice(d: PushDevice) {
  await ddb.send(new PutCommand({ TableName: pushTable(), Item: d }));
}
export async function forgetDevice(d: PushDevice) {
  if (d.endpointArn) await sns.send(new DeleteEndpointCommand({ EndpointArn: d.endpointArn })).catch(() => {});
  await ddb.send(new DeleteCommand({ TableName: pushTable(), Key: { sub: d.sub, deviceId: d.deviceId } }));
}

/** Makes (or reuses: SNS is idempotent on the same token) the SNS endpoint for a native token. */
export async function createEndpoint(platform: PushPlatform, token: string, sub: string): Promise<string> {
  const arn = platformArn(platform);
  if (!arn) throw Object.assign(new Error(`${platform} push is not set up yet`), { status: 503 });
  const r = await sns.send(new CreatePlatformEndpointCommand({ PlatformApplicationArn: arn, Token: token, CustomUserData: sub }));
  return r.EndpointArn!;
}

export async function preferencesOf(sub: string): Promise<NotificationPreferences | undefined> {
  const t = process.env.USER_PREFS_TABLE;
  if (!t) return undefined;
  return ((await ddb.send(new GetCommand({ TableName: t, Key: { sub } }))).Item as { preferences?: NotificationPreferences } | undefined)?.preferences;
}

export type SendResult = 'sent' | 'gone' | 'failed' | 'not_configured';

/** Sends one message to one device. Gone devices are removed so they stop costing a send on every alarm. */
export async function sendToDevice(d: PushDevice, m: PushMessage): Promise<SendResult> {
  try {
    if (d.platform === 'web') {
      const v = await vapidKeys();
      if (!v || !d.subscription) return 'not_configured';
      await webpush.sendNotification(d.subscription, webPayload(m), {
        vapidDetails: v,
        TTL: 300, // an alarm banner older than 5 minutes is not worth waking a phone for
        urgency: m.interruption === 'passive' ? 'normal' : 'high',
        topic: m.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32),
      });
    } else {
      if (!d.endpointArn) return 'not_configured';
      await sns.send(new PublishCommand({ TargetArn: d.endpointArn, MessageStructure: 'json', Message: snsMessage(m) }));
    }
    return 'sent';
  } catch (err) {
    const e = err as { statusCode?: number; name?: string; message?: string };
    if (isGone(e)) {
      await forgetDevice(d).catch(() => {});
      return 'gone';
    }
    log('warn', 'push failed', { sub: d.sub, deviceId: d.deviceId, platform: d.platform, error: e.message });
    return 'failed';
  }
}
