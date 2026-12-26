import { generateKeyPairSync, sign } from 'node:crypto';
import { signedBytes } from '../src/domain/signature.js';

export function moduleKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const signPayload = <T extends Record<string, unknown>>(payload: T): T & { signature: string } => {
    const signature = sign(null, signedBytes(payload), privateKey).toString('base64');
    return { ...payload, signature };
  };
  return { publicKeyB64, signPayload };
}

export const TABLE_ENV = {
  ORGANIZATIONS_TABLE: 'orgs',
  STORES_TABLE: 'stores',
  GATEWAYS_TABLE: 'gateways',
  DEVICES_TABLE: 'devices',
  INVENTORY_TABLE: 'inventory',
  ASSIGNMENTS_TABLE: 'assignments',
  INVENTORY_UPLOADS_TABLE: 'uploads',
  INCIDENTS_TABLE: 'incidents',
  INCIDENT_EVENTS_TABLE: 'incident-events',
  BREADCRUMBS_TABLE: 'breadcrumbs',
  LOCKS_TABLE: 'locks',
  AUDIT_LOG_TABLE: 'audit-log',
  AUDIT_HEADS_TABLE: 'audit-heads',
  TRANSFERS_TABLE: 'transfers',
  FIRMWARE_TABLE: 'firmware',
  OTA_DEPLOYMENTS_TABLE: 'ota',
  STORE_FEED_TABLE: 'feed',
  SIGHTINGS_TABLE: 'sightings',
  USER_PREFS_TABLE: 'prefs',
  CONNECTIONS_TABLE: 'connections',
  CAMERAS_TABLE: 'cameras',
  TRACKS_TABLE: 'tracks',
  VIEWER_SESSIONS_TABLE: 'viewers',
  PUSH_DEVICES_TABLE: 'push-devices',
  IOT_DATA_ENDPOINT: 'iot.example.test',
  WS_ENDPOINT: 'https://ws.example.test/live',
  USER_POOL_CLIENT_ID: 'client',
  FIRMWARE_BUCKET: 'firmware',
  ACCOUNT_ID: '123456789012',
  OTA_PRESIGN_ROLE_ARN: 'arn:aws:iam::123456789012:role/presign',
  TOMBSTONES_TABLE: 'tombstones',
  BATTERY_HISTORY_TABLE: 'battery',
  INCIDENT_STATE_MACHINE_ARN: 'arn:aws:states:us-east-1:123456789012:stateMachine:incident',
  STAGING_BUCKET: 'staging',
  VAULT_BUCKET: 'vault',
  INVENTORY_BUCKET: 'inventory-files',
  EVIDENCE_SIGNING_KEY_ID: 'arn:aws:kms:us-east-1:123456789012:key/evidence',
  USER_POOL_ID: 'us-east-1_pool',
  AWS_REGION: 'us-east-1',
};

export function apiEvent(routeKey: string, opts: { path?: Record<string, string>; body?: unknown; query?: Record<string, string>; claims?: Record<string, string> }) {
  return {
    routeKey,
    pathParameters: opts.path,
    queryStringParameters: opts.query,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub: 'user-1', auth_time: String(Math.floor(Date.now() / 1000)), ...opts.claims }, scopes: [] } } },
  } as never;
}

export const conditionalFailure = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
