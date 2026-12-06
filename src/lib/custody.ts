import { appendChained } from './chain.js';
import { incidentStream } from '../domain/audit.js';

/**
 * Chain of custody: who did what to an incident and its evidence. Every entry is hash-chained
 * per incident (see domain/audit.ts), so the record is tamper-evident for evidentiary use.
 */
export async function appendCustody(incidentId: string, entry: { actor: string; action: string; objectHash?: string; detail?: Record<string, unknown> }, at = Date.now()) {
  return appendChained(incidentStream(incidentId), { incidentId, ...entry }, at);
}
