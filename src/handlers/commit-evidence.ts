import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import {
  copyToVault,
  deleteAllVersions,
  listKeys,
  putLocked,
  retainUntil,
  sha256Hex,
  sha256OfObject,
  signManifest,
  stagingPrefix,
  vaultPrefix,
  type ManifestFile,
} from '../lib/evidence.js';
import { appendCustody } from '../lib/custody.js';
import { readStream } from '../lib/chain.js';
import { incidentStream, verifyChain } from '../domain/audit.js';
import { getIncident } from '../lib/incidents.js';
import { log } from '../lib/log.js';
import type { IncidentRecord, MonitorDecision } from '../domain/incident.js';
import { publish } from './incident-steps.js';

export type CommitInput =
  | { op: 'commit'; incidentId: string; decision: MonitorDecision }
  | { op: 'seal'; incidentId: string };

/**
 * commit-evidence. The Stolen protocol: only reached after a monitor pressed Stolen (validated in
 * the API and again here). Freezes the incident, copies staged evidence into the Object Lock vault,
 * writes a timeline, builds a SHA-256 manifest with chain of custody, signs it with the KMS
 * evidence key and purges whatever stays in staging.
 *
 * `seal` runs when the case ends (recovered or closed): it writes the final GNSS path and events
 * recorded after the commit, with a second signed manifest that references the first.
 *
 * Later slices add: blurred derived copies, the police ZIP with index page, and the CAD handoff.
 */
export async function handler(input: CommitInput) {
  if (input.op === 'seal') return seal(input.incidentId);
  return commit(input.incidentId, input.decision);
}

async function commit(incidentId: string, decision: MonitorDecision) {
  if (decision.action !== 'stolen' || !decision.reason || !decision.itemsTaken?.length) {
    throw new Error('commit requires a Stolen decision with reason and items taken');
  }
  const committedAt = decision.at ?? Date.now();

  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: 'SET #s = :stolen, committed = :true, outcome = :stolenOutcome, stolen = :info ADD version :one REMOVE expiresAt, taskToken, waitingFor',
        ConditionExpression: '#s IN (:open, :tracking)',
        ExpressionAttributeNames: { '#s': 'state' },
        ExpressionAttributeValues: {
          ':stolen': 'STOLEN',
          ':stolenOutcome': 'stolen',
          ':true': true,
          ':one': 1,
          ':open': 'OPEN',
          ':tracking': 'TRACKING',
          ':info': { reason: decision.reason, itemsTaken: decision.itemsTaken, actor: decision.actor, at: committedAt },
        },
      }),
    );
  } catch (err) {
    if (!isConditionalFailure(err)) throw err;
    const current = await getIncident(incidentId);
    if (!(current?.state === 'STOLEN' && current.committed)) throw new Error(`incident ${incidentId} is ${current?.state}; cannot commit`);
    // Retry of a commit that already flipped state: carry on with the copy.
  }
  // Stolen keeps the AI track (path, entry point, vehicle, keyframe references) as evidence.
  await ddb.send(new UpdateCommand({ TableName: tables.tracks, Key: { incidentId }, UpdateExpression: 'REMOVE expiresAt', ConditionExpression: 'attribute_exists(incidentId)' }))
    .catch((err) => { if (!isConditionalFailure(err)) throw err; });
  const incident = (await getIncident(incidentId))!;

  // Committed data no longer expires.
  await clearTtl(tables.incidentEvents, incidentId);
  await clearTtl(tables.breadcrumbs, incidentId);
  await appendCustody(incidentId, { actor: decision.actor, action: 'stolen_commit', detail: { reason: decision.reason } }, committedAt);

  const staging = env('STAGING_BUCKET');
  const vault = env('VAULT_BUCKET');
  const until = retainUntil(committedAt, Number(process.env.EVIDENCE_RETENTION_DAYS ?? 365));
  const prefix = vaultPrefix(incidentId);
  const files: ManifestFile[] = [];

  for (const obj of await listKeys(staging, stagingPrefix(incidentId))) {
    const rel = obj.key.slice(stagingPrefix(incidentId).length);
    const sha256 = await sha256OfObject(staging, obj.key);
    const dest = `${prefix}staged/${rel}`;
    await copyToVault({ bucket: staging, key: obj.key }, vault, dest, until);
    files.push({ key: dest, sha256, size: obj.size, kind: kindOf(rel) });
  }

  const timeline = await buildTimeline(incident);
  const timelineBody = JSON.stringify(timeline, null, 2);
  const timelineKey = `${prefix}timeline.json`;
  await putLocked(vault, timelineKey, timelineBody, until);
  files.push({ key: timelineKey, sha256: sha256Hex(timelineBody), size: Buffer.byteLength(timelineBody), kind: 'timeline' });

  const custody = await custodyRecord(incidentId);

  const manifest = {
    schema: 'kinga.evidence-manifest/1',
    incidentId,
    storeId: incident.storeId,
    openedAt: incident.openedAt,
    committedAt,
    committedBy: decision.actor,
    reason: decision.reason,
    itemsTaken: decision.itemsTaken,
    trigger: incident.trigger,
    modules: incident.modules,
    retainUntil: until.toISOString(),
    files,
    custody,
  };
  const signed = await signManifest(env('EVIDENCE_SIGNING_KEY_ID'), manifest);
  await putLocked(vault, `${prefix}manifest.json`, signed.canonical, until);
  await putLocked(vault, `${prefix}manifest.sig`, JSON.stringify({ algorithm: 'ECDSA_SHA_256', keyId: env('EVIDENCE_SIGNING_KEY_ID'), digest: signed.digestHex, signature: signed.signature }), until);
  await appendCustody(incidentId, { actor: 'system', action: 'manifest_signed', objectHash: signed.digestHex });

  // Everything worth keeping is in the vault; nothing uncommitted stays in staging.
  await deleteAllVersions(staging, stagingPrefix(incidentId));
  await ddb.send(
    new UpdateCommand({
      TableName: tables.incidents,
      Key: { incidentId },
      UpdateExpression: 'SET manifestDigest = :d, vaultPrefix = :p, evidenceFiles = :n, evidenceClips = :c, retainUntil = :r',
      ExpressionAttributeValues: { ':d': signed.digestHex, ':p': prefix, ':n': files.length, ':c': files.filter((f) => f.kind === 'clips').length, ':r': until.getTime() },
    }),
  );
  await publish('Incident Stolen', incident);
  log('info', 'evidence committed', { incidentId, files: files.length, digest: signed.digestHex });
  return { incidentId, manifestDigest: signed.digestHex, files: files.length };
}

async function seal(incidentId: string) {
  const incident = await getIncident(incidentId);
  if (!incident?.committed) throw new Error(`incident ${incidentId} is not committed`);
  const vault = env('VAULT_BUCKET');
  const prefix = vaultPrefix(incidentId);
  const until = retainUntil(Date.now(), Number(process.env.EVIDENCE_RETENTION_DAYS ?? 365));

  const timeline = await buildTimeline(incident);
  const body = JSON.stringify(timeline, null, 2);
  const key = `${prefix}timeline-final.json`;
  await putLocked(vault, key, body, until);
  const custody = await custodyRecord(incidentId);
  const manifest = {
    schema: 'kinga.evidence-manifest-final/1',
    incidentId,
    previousManifestDigest: (incident as IncidentRecord & { manifestDigest?: string }).manifestDigest,
    outcome: incident.outcome,
    sealedAt: Date.now(),
    files: [{ key, sha256: sha256Hex(body), size: Buffer.byteLength(body), kind: 'timeline' }],
    custody,
  };
  const signed = await signManifest(env('EVIDENCE_SIGNING_KEY_ID'), manifest);
  await putLocked(vault, `${prefix}manifest-final.json`, signed.canonical, until);
  await putLocked(vault, `${prefix}manifest-final.sig`, JSON.stringify({ algorithm: 'ECDSA_SHA_256', digest: signed.digestHex, signature: signed.signature }), until);
  await appendCustody(incidentId, { actor: 'system', action: 'sealed', objectHash: signed.digestHex });
  log('info', 'evidence sealed', { incidentId, digest: signed.digestHex });
  return { incidentId, sealed: true, manifestDigest: signed.digestHex };
}

async function buildTimeline(incident: IncidentRecord) {
  const [events, path] = await Promise.all([
    queryAll<Record<string, unknown>>({ TableName: tables.incidentEvents, KeyConditionExpression: 'incidentId = :i', ExpressionAttributeValues: { ':i': incident.incidentId } }),
    queryAll<Record<string, unknown>>({ TableName: tables.breadcrumbs, KeyConditionExpression: 'incidentId = :i', ExpressionAttributeValues: { ':i': incident.incidentId } }),
  ]);
  const strip = ({ expiresAt: _e, incidentId: _i, ...rest }: Record<string, unknown>) => rest;
  return {
    incidentId: incident.incidentId,
    storeId: incident.storeId,
    state: incident.state,
    events: events.map(strip),
    gnssPath: path.map(strip),
  };
}

async function clearTtl(table: string, incidentId: string) {
  const items = await queryAll<{ incidentId: string; sk: string }>({
    TableName: table,
    KeyConditionExpression: 'incidentId = :i',
    ExpressionAttributeValues: { ':i': incidentId },
    ProjectionExpression: 'incidentId, sk',
  });
  for (const { sk } of items) {
    await ddb.send(new UpdateCommand({ TableName: table, Key: { incidentId, sk }, UpdateExpression: 'REMOVE expiresAt' }));
  }
}

function kindOf(rel: string): string {
  const top = rel.split('/')[0] ?? '';
  return ['clips', 'faces', 'plates', 'sightings', 'actions'].includes(top) ? top : 'other';
}

/** The incident's hash-chained custody log, verified before it is sealed into a manifest. */
async function custodyRecord(incidentId: string) {
  const entries = await readStream(incidentStream(incidentId));
  const check = verifyChain(entries);
  if (!check.ok) throw new Error(`custody chain for ${incidentId} failed verification: ${JSON.stringify(check.problems)}`);
  return { head: check.head, entries: entries.map(({ stream: _s, ...e }) => e) };
}
