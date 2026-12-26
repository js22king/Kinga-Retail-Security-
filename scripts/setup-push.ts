// One-time setup for phone alerts. Run after `npm run deploy`, with AWS credentials for the account.
//
//   Web push (works today, no Apple/Google account needed):
//     npm run setup-push -- --stage dev --vapid --contact security@yourcompany.com
//
//   Native iOS app (needs an Apple Developer account: APNs auth key .p8, key id, team id, bundle id):
//     npm run setup-push -- --stage dev --apns-key ./AuthKey_ABC123.p8 --apns-key-id ABC123 --apns-team-id TEAM123 --apns-bundle-id com.kinga.app [--apns-sandbox]
//
//   Native Android app (needs a Firebase project: service-account JSON):
//     npm run setup-push -- --stage dev --fcm-service-account ./firebase-sa.json
//
// The script prints the cdk context to deploy with, e.g.
//   npx cdk deploy -c apnsPlatformArn=arn:aws:sns:...:app/APNS/kinga-dev -c fcmPlatformArn=arn:aws:sns:...:app/GCM/kinga-dev
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CreatePlatformApplicationCommand, SNSClient } from '@aws-sdk/client-sns';
import { CreateSecretCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { generateVAPIDKeys } from 'web-push';

const { values: v } = parseArgs({
  options: {
    stage: { type: 'string', default: 'dev' },
    vapid: { type: 'boolean', default: false },
    contact: { type: 'string' },
    'apns-key': { type: 'string' }, 'apns-key-id': { type: 'string' }, 'apns-team-id': { type: 'string' }, 'apns-bundle-id': { type: 'string' }, 'apns-sandbox': { type: 'boolean', default: false },
    'fcm-service-account': { type: 'string' },
  },
});

const sns = new SNSClient({});
const context: string[] = [];

if (v.vapid) {
  if (!v.contact) { console.error('--contact <email> is required with --vapid (push services use it to reach you about problems)'); process.exit(1); }
  const keys = generateVAPIDKeys();
  const name = `kinga/push/vapid-${v.stage}`;
  const secret = JSON.stringify({ ...keys, subject: `mailto:${v.contact}` });
  const sm = new SecretsManagerClient({});
  try {
    await sm.send(new CreateSecretCommand({ Name: name, SecretString: secret, Description: 'Kinga Web Push VAPID key pair' }));
  } catch (err) {
    if ((err as Error).name !== 'ResourceExistsException') throw err;
    console.warn(`${name} exists; rotating it. Every browser must turn alerts on again in Settings.`);
    await sm.send(new PutSecretValueCommand({ SecretId: name, SecretString: secret }));
  }
  console.log(`Web push keys stored in ${name}. Public key: ${keys.publicKey}`);
}

if (v['apns-key']) {
  for (const k of ['apns-key-id', 'apns-team-id', 'apns-bundle-id'] as const) if (!v[k]) { console.error(`--${k} is required with --apns-key`); process.exit(1); }
  const platform = v['apns-sandbox'] ? 'APNS_SANDBOX' : 'APNS';
  const r = await sns.send(new CreatePlatformApplicationCommand({
    Name: `kinga-${v.stage}`, Platform: platform,
    Attributes: { PlatformCredential: readFileSync(v['apns-key'], 'utf8'), PlatformPrincipal: v['apns-key-id']!, ApplePlatformTeamID: v['apns-team-id']!, ApplePlatformBundleID: v['apns-bundle-id']! },
  }));
  console.log(`iOS push app: ${r.PlatformApplicationArn}`);
  context.push(`-c apnsPlatformArn=${r.PlatformApplicationArn}`);
}

if (v['fcm-service-account']) {
  const r = await sns.send(new CreatePlatformApplicationCommand({
    Name: `kinga-${v.stage}`, Platform: 'GCM',
    Attributes: { PlatformCredential: readFileSync(v['fcm-service-account'], 'utf8') },
  }));
  console.log(`Android push app: ${r.PlatformApplicationArn}`);
  context.push(`-c fcmPlatformArn=${r.PlatformApplicationArn}`);
}

if (!v.vapid && !v['apns-key'] && !v['fcm-service-account']) {
  console.error('Nothing to do. Pass --vapid, --apns-key or --fcm-service-account (see the top of this file).');
  process.exit(1);
}
if (context.length) console.log(`\nRedeploy with: npx cdk deploy ${context.join(' ')}`);
