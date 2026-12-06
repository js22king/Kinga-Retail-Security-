import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { SignCommand } from '@aws-sdk/client-kms';
import { kms, s3 } from './aws.js';
import { canonicalize } from '../domain/signature.js';

export const stagingPrefix = (incidentId: string) => `incidents/${incidentId}/`;
export const vaultPrefix = (incidentId: string) => `cases/${incidentId}/`;

export interface ManifestFile {
  key: string;
  sha256: string;
  size: number;
  kind: string;
}

export const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export async function listKeys(bucket: string, prefix: string): Promise<{ key: string; size: number }[]> {
  const out: { key: string; size: number }[] = [];
  let ContinuationToken: string | undefined;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken }));
    for (const o of res.Contents ?? []) if (o.Key) out.push({ key: o.Key, size: o.Size ?? 0 });
    ContinuationToken = res.NextContinuationToken;
  } while (ContinuationToken);
  return out;
}

export async function sha256OfObject(bucket: string, key: string): Promise<string> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const hash = createHash('sha256');
  for await (const chunk of res.Body as Readable) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** COMPLIANCE in production (nobody can delete, not even root); GOVERNANCE in dev stages so test stacks can be torn down. */
const lockMode = () => (process.env.OBJECT_LOCK_MODE === 'GOVERNANCE' ? 'GOVERNANCE' : 'COMPLIANCE');

export function retainUntil(now: number, days: number): Date {
  return new Date(now + days * 86_400_000);
}

/** Copies a staged object into the Object Lock vault. */
export async function copyToVault(src: { bucket: string; key: string }, vaultBucket: string, destKey: string, until: Date) {
  await s3.send(
    new CopyObjectCommand({
      Bucket: vaultBucket,
      Key: destKey,
      CopySource: `${src.bucket}/${encodeURIComponent(src.key).replace(/%2F/g, '/')}`,
      ObjectLockMode: lockMode(),
      ObjectLockRetainUntilDate: until,
      ChecksumAlgorithm: 'SHA256',
    }),
  );
}

export async function putLocked(vaultBucket: string, key: string, body: string | Buffer, until: Date, contentType = 'application/json') {
  await s3.send(
    new PutObjectCommand({
      Bucket: vaultBucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      ObjectLockMode: lockMode(),
      ObjectLockRetainUntilDate: until,
      ChecksumAlgorithm: 'SHA256',
    }),
  );
}

/**
 * Signs the canonical manifest with the KMS asymmetric evidence key (ECC_NIST_P256 / ECDSA_SHA_256),
 * so anyone with the public key can verify the bundle was not altered.
 */
export async function signManifest(keyId: string, manifest: unknown): Promise<{ canonical: string; digestHex: string; signature: string }> {
  const canonical = canonicalize(manifest);
  const digest = createHash('sha256').update(canonical).digest();
  const res = await kms.send(
    new SignCommand({ KeyId: keyId, Message: digest, MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' }),
  );
  return { canonical, digestHex: digest.toString('hex'), signature: Buffer.from(res.Signature!).toString('base64') };
}

/** Deletes every version and delete marker under a prefix (staging bucket is versioned). */
export async function deleteAllVersions(bucket: string, prefix: string): Promise<number> {
  let deleted = 0;
  let KeyMarker: string | undefined;
  let VersionIdMarker: string | undefined;
  do {
    const res = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker }));
    const objects = [...(res.Versions ?? []), ...(res.DeleteMarkers ?? [])]
      .filter((v) => v.Key)
      .map((v) => ({ Key: v.Key!, VersionId: v.VersionId }));
    for (let i = 0; i < objects.length; i += 1000) {
      const batch = objects.slice(i, i + 1000);
      const del = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }));
      if (del.Errors?.length) throw new Error(`failed to delete ${del.Errors.length} staged objects under ${prefix}`);
      deleted += batch.length;
    }
    KeyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
    VersionIdMarker = res.IsTruncated ? res.NextVersionIdMarker : undefined;
  } while (KeyMarker);
  return deleted;
}
