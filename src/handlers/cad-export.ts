import { createHmac } from 'node:crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ddb } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { getIncident } from '../lib/incidents.js';
import { getStore } from '../lib/stores.js';
import { putLocked, retainUntil, sha256Hex, vaultPrefix } from '../lib/evidence.js';
import { appendCustody } from '../lib/custody.js';
import { log } from '../lib/log.js';
import { buildCadText, buildEido, type CadInput } from '../domain/cad.js';
import type { IncidentRecord } from '../domain/incident.js';

const secrets = new SecretsManagerClient({});
const PUSH_TIMEOUT_MS = 8000;

/**
 * cad-export. Runs in the incident workflow right after the Stolen commit (and again on seal).
 * Generates the EIDO-aligned JSON and the plain-text CAD log, locks both into the vault, and pushes
 * the configured format to the agency's CAD endpoint with an HMAC-SHA256 signature header.
 * Agencies without an endpoint read the export from the monitor console or the analytics API.
 */
export async function handler(input: { incidentId: string }) {
  const incident = await getIncident(input.incidentId);
  if (!incident?.committed) throw new Error(`incident ${input.incidentId} is not committed`);
  const exportInput = await cadInput(incident);
  const eido = JSON.stringify(buildEido(exportInput), null, 2);
  const text = buildCadText(exportInput);

  const vault = env('VAULT_BUCKET');
  const until = retainUntil(Date.now(), Number(process.env.EVIDENCE_RETENTION_DAYS ?? 365));
  const stamp = new Date(exportInput.generatedAt).toISOString().replace(/[:.]/g, '-');
  await putLocked(vault, `${vaultPrefix(incident.incidentId)}cad/${stamp}-eido.json`, eido, until);
  await putLocked(vault, `${vaultPrefix(incident.incidentId)}cad/${stamp}-incident.txt`, text, until, 'text/plain');

  const store = await getStore(incident.storeId);
  const settings = store?.settings;
  let cadStatus: 'pending_integration' | 'sent' | 'failed' = 'pending_integration';
  let httpStatus: number | undefined;
  if (settings?.cadEndpointUrl && settings.cadSecretArn) {
    const body = settings.cadFormat === 'text' ? text : eido;
    try {
      const secret = await secrets.send(new GetSecretValueCommand({ SecretId: settings.cadSecretArn }));
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', secret.SecretString ?? '').update(`${ts}.${body}`).digest('hex');
      const res = await fetch(settings.cadEndpointUrl, {
        method: 'POST',
        headers: {
          'content-type': settings.cadFormat === 'text' ? 'text/plain' : 'application/json',
          'x-kinga-timestamp': ts,
          'x-kinga-signature': `sha256=${sig}`,
          'x-kinga-incident': incident.incidentId,
        },
        body,
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      httpStatus = res.status;
      cadStatus = res.ok ? 'sent' : 'failed';
    } catch (err) {
      log('error', 'cad push failed', { incidentId: incident.incidentId, error: (err as Error).message });
      cadStatus = 'failed';
    }
  }

  await ddb.send(
    new UpdateCommand({
      TableName: tables.incidents,
      Key: { incidentId: incident.incidentId },
      UpdateExpression: 'SET cadStatus = :s, cadExportedAt = :t',
      ExpressionAttributeValues: { ':s': cadStatus, ':t': exportInput.generatedAt },
    }),
  );
  await appendCustody(incident.incidentId, {
    actor: 'system',
    action: 'cad_export',
    objectHash: sha256Hex(eido),
    detail: { cadStatus, httpStatus, agency: settings?.cadAgencyName },
  });
  // A failed push must not block the incident; the alarm on this metric pages on-call.
  if (cadStatus === 'failed') log('error', 'CAD_HANDOFF_FAILED', { incidentId: incident.incidentId, httpStatus });
  return { incidentId: incident.incidentId, cadStatus, httpStatus };
}

export async function cadInput(incident: IncidentRecord): Promise<CadInput> {
  const store = await getStore(incident.storeId);
  const path = await queryAll<{ lat: number; lon: number; ts: number; speedMps?: number; accuracyM?: number }>({
    TableName: tables.breadcrumbs,
    KeyConditionExpression: 'incidentId = :i',
    ExpressionAttributeValues: { ':i': incident.incidentId },
    ScanIndexForward: false,
    Limit: 1,
  });
  return {
    incident,
    store: {
      storeId: incident.storeId,
      name: store?.name ?? incident.storeId,
      address: store?.address,
      timezone: store?.timezone ?? 'UTC',
      region: store?.region ?? '',
      lat: store?.lat,
      lon: store?.lon,
    },
    lastFix: path[0],
    evidence: { manifestDigest: (incident as IncidentRecord & { manifestDigest?: string }).manifestDigest },
    generatedAt: Date.now(),
  };
}
