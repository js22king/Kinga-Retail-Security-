import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { ddb, s3 } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { putLocked, retainUntil, signManifest } from '../lib/evidence.js';
import { log } from '../lib/log.js';
import type { ChainHead } from '../domain/audit.js';

/**
 * audit-anchor. Nightly: writes every audit stream head changed since the last run into the
 * Object Lock vault as one signed, locked anchor file. Rewriting DynamoDB history after an anchor
 * no longer matches it. `anchors/latest/` keeps an unlocked copy per stream for quick lookups;
 * the locked dated file is the authority.
 */
export async function handler() {
  const now = Date.now();
  const since = now - 26 * 3_600_000;
  const heads: (ChainHead & { updatedAt: number })[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new ScanCommand({ TableName: tables.auditHeads, ExclusiveStartKey, FilterExpression: 'updatedAt >= :since', ExpressionAttributeValues: { ':since': since } }));
    heads.push(...((res.Items ?? []) as (ChainHead & { updatedAt: number })[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  if (!heads.length) return { anchored: 0 };

  const vault = env('VAULT_BUCKET');
  const anchor = { schema: 'kinga.audit-anchor/1', anchoredAt: new Date(now).toISOString(), heads: heads.map(({ stream, seq, hash }) => ({ stream, seq, hash })) };
  const signed = await signManifest(env('EVIDENCE_SIGNING_KEY_ID'), anchor);
  const day = new Date(now).toISOString().slice(0, 10);
  const until = retainUntil(now, Number(process.env.AUDIT_RETENTION_DAYS ?? 2555));
  await putLocked(vault, `anchors/${day}/${now}.json`, JSON.stringify({ ...anchor, digest: signed.digestHex, signature: signed.signature }), until);
  for (const h of heads) {
    await s3.send(new PutObjectCommand({ Bucket: vault, Key: `anchors/latest/${encodeURIComponent(h.stream)}.json`, Body: JSON.stringify({ stream: h.stream, seq: h.seq, hash: h.hash, anchoredAt: anchor.anchoredAt }), ContentType: 'application/json' }));
  }
  log('info', 'audit anchored', { streams: heads.length, digest: signed.digestHex });
  return { anchored: heads.length, digest: signed.digestHex };
}
