import type { EventBridgeEvent } from 'aws-lambda';
import { applyFindings, type FindingsInput } from '../lib/signal-loss.js';
import { log } from '../lib/log.js';

/**
 * signal-loss-findings. EventBridge target for "Recorded Footage Review Finished" events from the
 * video review (store NVR/VMS analytics or the edge box). Labels the cause on the incident and adds
 * the finding to the live timeline. Only a person can mark an incident Stolen.
 * PATENT PENDING. Kinga Retail Security.
 */
export async function handler(event: EventBridgeEvent<'Recorded Footage Review Finished', FindingsInput>) {
  const d = event.detail;
  if (!d?.incidentId || typeof d.findings !== 'object') {
    log('warn', 'malformed review findings', { id: event.id });
    return { status: 'rejected' };
  }
  const findings = {
    recordingAvailable: Boolean(d.findings.recordingAvailable),
    personPresent: Boolean(d.findings.personPresent),
    concealmentSeen: Boolean(d.findings.concealmentSeen),
  };
  // Appearance-only summaries; cap length so nothing like a dossier can be stored.
  const summary = typeof d.summary === 'string' ? d.summary.slice(0, 140) : undefined;
  return applyFindings({ incidentId: d.incidentId, findings, summary, at: Date.parse(event.time) || Date.now() });
}
