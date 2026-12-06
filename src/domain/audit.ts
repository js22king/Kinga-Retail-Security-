import { createHash } from 'node:crypto';
import { canonicalize } from './signature.js';

/**
 * Tamper-evident audit log for evidentiary standards.
 *
 * Each stream (one per incident for chain of custody, one per organization for admin actions)
 * is a hash chain: entry n stores sha256(canonical(entry n without hash) ) where the canonical
 * form includes entry n-1's hash. Changing, deleting or reordering any entry breaks every hash
 * after it. A nightly job anchors each stream head into the Object Lock vault, so even someone
 * with write access to DynamoDB cannot rewrite history without the mismatch showing.
 */

export const GENESIS = '0'.repeat(64);

export interface ChainHead {
  stream: string;
  seq: number;
  hash: string;
}

export interface ChainEntry {
  stream: string;
  seq: number;
  at: number;
  prevHash: string;
  hash: string;
  body: Record<string, unknown>;
}

export function hashEntry(e: Omit<ChainEntry, 'hash'>): string {
  return createHash('sha256').update(canonicalize({ stream: e.stream, seq: e.seq, at: e.at, prevHash: e.prevHash, body: e.body })).digest('hex');
}

export function chainEntry(stream: string, head: ChainHead | undefined, body: Record<string, unknown>, at: number): ChainEntry {
  const base = { stream, seq: (head?.seq ?? 0) + 1, at, prevHash: head?.hash ?? GENESIS, body };
  return { ...base, hash: hashEntry(base) };
}

export type ChainProblem = { seq: number; problem: 'gap' | 'prev_hash_mismatch' | 'hash_mismatch' | 'anchor_mismatch' };

/** Verifies a whole stream, optionally against an anchored head from the vault. */
export function verifyChain(entries: readonly ChainEntry[], anchor?: { seq: number; hash: string }): { ok: boolean; problems: ChainProblem[]; head?: ChainHead } {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const problems: ChainProblem[] = [];
  let prev = GENESIS;
  let expectedSeq = 1;
  for (const e of sorted) {
    if (e.seq !== expectedSeq) problems.push({ seq: e.seq, problem: 'gap' });
    if (e.prevHash !== prev) problems.push({ seq: e.seq, problem: 'prev_hash_mismatch' });
    const { hash, ...rest } = e;
    if (hashEntry(rest) !== hash) problems.push({ seq: e.seq, problem: 'hash_mismatch' });
    prev = e.hash;
    expectedSeq = e.seq + 1;
  }
  const last = sorted.at(-1);
  if (anchor) {
    const at = sorted.find((e) => e.seq === anchor.seq);
    if (!at || at.hash !== anchor.hash) problems.push({ seq: anchor.seq, problem: 'anchor_mismatch' });
  }
  return { ok: problems.length === 0, problems, head: last && { stream: last.stream, seq: last.seq, hash: last.hash } };
}

export const incidentStream = (incidentId: string) => `incident#${incidentId}`;
export const orgStream = (orgId: string) => `org#${orgId}`;
