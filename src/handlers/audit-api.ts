import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from '../lib/aws.js';
import { env } from '../lib/env.js';
import { readStream } from '../lib/chain.js';
import { HttpError, authorizeStore, json, pathParam, router } from '../lib/http.js';
import { getIncident } from '../lib/incidents.js';
import { incidentStream, orgStream, verifyChain } from '../domain/audit.js';
import { authorize, canAccessOrg } from '../domain/rbac.js';

/**
 * Compliance audit API.
 *
 *   GET /orgs/{orgId}/audit                 admin action log for the organization, verified
 *   GET /incidents/{incidentId}/custody     chain of custody for one incident, verified
 *
 * Verification recomputes every hash and, when a vault anchor exists, checks the anchored head.
 */
export const handler = router({
  'GET /orgs/{orgId}/audit': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
    authorize(p, 'audit:read');
    const stream = orgStream(orgId);
    const entries = await readStream(stream);
    const anchor = await latestAnchor(stream);
    const check = verifyChain(entries, anchor);
    return json(200, { stream, verified: check.ok, problems: check.problems, head: check.head, anchor: anchor ?? null, entries: entries.slice(-500).reverse() });
  },

  'GET /incidents/{incidentId}/custody': async (event, p) => {
    const incidentId = pathParam(event, 'incidentId');
    const incident = await getIncident(incidentId);
    // Purged incidents keep their custody chain; scope it by the tombstone's store when the record is gone.
    const storeId = incident?.storeId ?? event.queryStringParameters?.storeId;
    if (!storeId) throw new HttpError(404, 'incident not found');
    await authorizeStore(p, 'incident:read', storeId).catch(() => {
      throw new HttpError(404, 'incident not found');
    });
    const entries = await readStream(incidentStream(incidentId));
    if (!entries.length) throw new HttpError(404, 'incident not found');
    if (entries[0]!.body.incidentId !== incidentId) throw new HttpError(404, 'incident not found');
    const anchor = await latestAnchor(incidentStream(incidentId));
    const check = verifyChain(entries, anchor);
    return json(200, { incidentId, verified: check.ok, problems: check.problems, head: check.head, anchor: anchor ?? null, entries });
  },
});

/** Anchors are written nightly by audit-anchor into the Object Lock vault. */
async function latestAnchor(stream: string): Promise<{ seq: number; hash: string } | undefined> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: env('VAULT_BUCKET'), Key: `anchors/latest/${encodeURIComponent(stream)}.json` }));
    const a = JSON.parse(await res.Body!.transformToString()) as { seq: number; hash: string };
    return { seq: a.seq, hash: a.hash };
  } catch {
    return undefined;
  }
}
