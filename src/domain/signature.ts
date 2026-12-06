import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/**
 * Modules sign every message with their own Ed25519 key so a gateway cannot forge one.
 *
 * Canonical form: the payload without `signature`, serialised as JSON with object keys
 * sorted recursively and no whitespace. Firmware must produce the same bytes.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function signedBytes(payload: Record<string, unknown>): Buffer {
  const { signature: _sig, topic: _topic, ...rest } = payload;
  return Buffer.from(canonicalize(rest), 'utf8');
}

const keyCache = new Map<string, KeyObject>();

function publicKeyFrom(base64Der: string): KeyObject {
  let key = keyCache.get(base64Der);
  if (!key) {
    key = createPublicKey({ key: Buffer.from(base64Der, 'base64'), format: 'der', type: 'spki' });
    keyCache.set(base64Der, key);
  }
  return key;
}

export function verifyModuleSignature(payload: Record<string, unknown>, publicKeyBase64Der: string): boolean {
  const sig = payload.signature;
  if (typeof sig !== 'string' || sig.length === 0) return false;
  try {
    return verify(null, signedBytes(payload), publicKeyFrom(publicKeyBase64Der), Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}
