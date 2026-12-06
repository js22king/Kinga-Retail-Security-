import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { CreateJobCommand, DescribeJobCommand, CancelJobCommand, IoTClient } from '@aws-sdk/client-iot';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ulid } from 'ulid';
import { ddb, s3 } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { appendChained } from '../lib/chain.js';
import { orgStream } from '../domain/audit.js';
import { authorize, canAccessOrg, visibleStores, type Principal } from '../domain/rbac.js';
import { jobDocument, planFor, rolloutStatus, targetGroups, OtaError, SEMVER, type DeviceClass, type FirmwareRecord, type PackageKind } from '../domain/ota.js';
import type { StoreRecord } from '../domain/store.js';

const iot = new IoTClient({});
const CLASSES: DeviceClass[] = ['gateway', 'module_standard', 'module_premium'];

/**
 * OTA firmware and configuration management (org_admin, `ota:manage`).
 *
 *   POST /orgs/{orgId}/firmware                       { deviceClass, version, notes? } -> pre-signed upload URL
 *   POST /orgs/{orgId}/firmware/{firmwareId}/ready    hash the uploaded image and mark it deployable
 *   GET  /orgs/{orgId}/firmware                       list images
 *   POST /orgs/{orgId}/ota/deployments                { kind, deviceClass, firmwareId? | config?, storeIds? (default all), moduleIds?, mode?: staged|all_at_once, plan? }
 *   GET  /orgs/{orgId}/ota/deployments                list with live progress
 *   GET  /ota/deployments/{deploymentId}              one deployment with live progress
 *   POST /ota/deployments/{deploymentId}/cancel
 */
export const handler = router({
  'POST /orgs/{orgId}/firmware': async (event, p) => {
    const orgId = requireOrg(event.pathParameters?.orgId, p);
    const req = body<{ deviceClass?: DeviceClass; version?: string; notes?: string }>(event);
    if (!req.deviceClass || !CLASSES.includes(req.deviceClass)) throw new HttpError(400, `deviceClass must be one of ${CLASSES.join(', ')}`);
    if (!req.version || !SEMVER.test(req.version)) throw new HttpError(400, 'version must be semantic, e.g. 1.4.2');
    const firmwareId = ulid();
    const rec: FirmwareRecord = {
      firmwareId,
      orgId,
      deviceClass: req.deviceClass,
      version: req.version,
      s3Key: `firmware/${orgId}/${req.deviceClass}/${req.version}/${firmwareId}.bin`,
      status: 'AWAITING_FILE',
      notes: req.notes?.slice(0, 2000),
      createdBy: p.sub,
      createdAt: Date.now(),
    };
    await ddb.send(new PutCommand({ TableName: tables.firmware, Item: rec }));
    const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: env('FIRMWARE_BUCKET'), Key: rec.s3Key, ContentType: 'application/octet-stream' }), { expiresIn: 900 });
    return json(201, { ...rec, uploadUrl, method: 'PUT', headers: { 'content-type': 'application/octet-stream' } });
  },

  'POST /orgs/{orgId}/firmware/{firmwareId}/ready': async (event, p) => {
    const orgId = requireOrg(event.pathParameters?.orgId, p);
    const fw = await getFirmware(pathParam(event, 'firmwareId'), orgId);
    const head = await s3.send(new HeadObjectCommand({ Bucket: env('FIRMWARE_BUCKET'), Key: fw.s3Key })).catch(() => undefined);
    if (!head) throw new HttpError(409, 'upload the image first');
    const obj = await s3.send(new GetObjectCommand({ Bucket: env('FIRMWARE_BUCKET'), Key: fw.s3Key }));
    const hash = createHash('sha256');
    for await (const chunk of obj.Body as Readable) hash.update(chunk as Buffer);
    const sha256 = hash.digest('hex');
    await ddb.send(
      new UpdateCommand({
        TableName: tables.firmware,
        Key: { firmwareId: fw.firmwareId },
        UpdateExpression: 'SET #s = :ready, sha256 = :h, sizeBytes = :n',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':ready': 'READY', ':h': sha256, ':n': head.ContentLength ?? 0 },
      }),
    );
    await audit(orgId, p, 'firmware_ready', { firmwareId: fw.firmwareId, version: fw.version, sha256 });
    return json(200, { ...fw, status: 'READY', sha256, sizeBytes: head.ContentLength });
  },

  'GET /orgs/{orgId}/firmware': async (event, p) => {
    const orgId = requireOrg(event.pathParameters?.orgId, p);
    const items = await queryAll<FirmwareRecord>({ TableName: tables.firmware, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId }, ScanIndexForward: false, Limit: 200 });
    return json(200, { firmware: items });
  },

  'POST /orgs/{orgId}/ota/deployments': async (event, p) => {
    const orgId = requireOrg(event.pathParameters?.orgId, p);
    const req = body<{ kind?: PackageKind; deviceClass?: DeviceClass; firmwareId?: string; config?: Record<string, unknown>; storeIds?: string[]; moduleIds?: string[]; mode?: 'staged' | 'all_at_once'; plan?: Record<string, number> }>(event);
    if (req.kind !== 'firmware' && req.kind !== 'config') throw new HttpError(400, 'kind must be firmware or config');
    if (!req.deviceClass || !CLASSES.includes(req.deviceClass)) throw new HttpError(400, 'deviceClass is required');
    const storeIds = await resolveStores(orgId, p, req.storeIds);
    let firmware: FirmwareRecord | undefined;
    if (req.kind === 'firmware') {
      firmware = await getFirmware(req.firmwareId ?? '', orgId);
      if (firmware.status !== 'READY') throw new HttpError(409, 'firmware is not ready');
      if (firmware.deviceClass !== req.deviceClass) throw new HttpError(400, 'firmware is for a different device class');
    }
    let plan;
    let document;
    try {
      plan = planFor(req.mode, req.plan);
      document = jobDocument({ kind: req.kind, deviceClass: req.deviceClass, firmware, bucket: env('FIRMWARE_BUCKET'), config: req.config, moduleIds: req.moduleIds?.slice(0, 5000) });
    } catch (err) {
      if (err instanceof OtaError) throw new HttpError(400, err.message);
      throw err;
    }

    const deploymentId = `kinga-${ulid().toLowerCase()}`;
    const groupArn = (name: string) => `arn:aws:iot:${env('AWS_REGION')}:${env('ACCOUNT_ID')}:thinggroup/${name}`;
    const job = await iot.send(
      new CreateJobCommand({
        jobId: deploymentId,
        targets: targetGroups(req.deviceClass, storeIds).map(groupArn),
        document: JSON.stringify(document),
        targetSelection: 'SNAPSHOT',
        presignedUrlConfig: firmware ? { roleArn: env('OTA_PRESIGN_ROLE_ARN'), expiresInSec: 3600 } : undefined,
        jobExecutionsRolloutConfig: { maximumPerMinute: plan.maxPerMinute },
        abortConfig: { criteriaList: [{ failureType: 'ALL', action: 'CANCEL', thresholdPercentage: plan.abortFailurePct, minNumberOfExecutedThings: plan.minExecuted }] },
        timeoutConfig: { inProgressTimeoutInMinutes: plan.timeoutMinutes },
        description: `${req.kind} ${firmware?.version ?? ''} to ${req.deviceClass} in ${storeIds.length} store(s)`.slice(0, 2000),
      }),
    );
    const rec = { deploymentId, orgId, kind: req.kind, deviceClass: req.deviceClass, firmwareId: firmware?.firmwareId, version: firmware?.version, storeIds, plan, jobArn: job.jobArn, createdBy: p.sub, createdAt: Date.now() };
    await ddb.send(new PutCommand({ TableName: tables.otaDeployments, Item: rec }));
    await audit(orgId, p, 'ota_deployment_created', { deploymentId, kind: req.kind, deviceClass: req.deviceClass, version: firmware?.version, stores: storeIds.length, mode: req.mode ?? 'staged' });
    return json(201, rec);
  },

  'GET /orgs/{orgId}/ota/deployments': async (event, p) => {
    const orgId = requireOrg(event.pathParameters?.orgId, p);
    const items = await queryAll<{ deploymentId: string }>({ TableName: tables.otaDeployments, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId }, ScanIndexForward: false, Limit: 50 });
    const withProgress = await Promise.all(items.map(async (d) => ({ ...d, progress: await progress(d.deploymentId) })));
    return json(200, { deployments: withProgress });
  },

  'GET /ota/deployments/{deploymentId}': async (event, p) => {
    const d = await getDeployment(pathParam(event, 'deploymentId'), p);
    return json(200, { ...d, progress: await progress(d.deploymentId) });
  },

  'POST /ota/deployments/{deploymentId}/cancel': async (event, p) => {
    const d = await getDeployment(pathParam(event, 'deploymentId'), p);
    await iot.send(new CancelJobCommand({ jobId: d.deploymentId, reasonCode: 'USER_CANCELLED', comment: `cancelled by ${p.sub}`.slice(0, 2028) }));
    await audit(d.orgId, p, 'ota_deployment_cancelled', { deploymentId: d.deploymentId });
    return json(200, { deploymentId: d.deploymentId, cancelled: true });
  },
});

function requireOrg(orgId: string | undefined, p: Principal): string {
  if (!orgId || !canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
  authorize(p, 'ota:manage');
  return orgId;
}

async function resolveStores(orgId: string, p: Principal, requested?: string[]): Promise<string[]> {
  if (requested?.length) {
    for (const s of requested) {
      const store = await authorizeStore(p, 'ota:manage', s);
      if (store.orgId !== orgId) throw new HttpError(400, `store ${s} is not in this organization`);
    }
    return [...new Set(requested)];
  }
  const all = await queryAll<StoreRecord>({ TableName: tables.stores, IndexName: 'OrgIndex', KeyConditionExpression: 'orgId = :o', ExpressionAttributeValues: { ':o': orgId } });
  const ids = visibleStores(p, all).filter((s) => s.status === 'active').map((s) => s.storeId);
  if (!ids.length) throw new HttpError(400, 'no active stores to deploy to');
  return ids;
}

async function getFirmware(firmwareId: string, orgId: string): Promise<FirmwareRecord> {
  const res = await ddb.send(new GetCommand({ TableName: tables.firmware, Key: { firmwareId } }));
  const fw = res.Item as FirmwareRecord | undefined;
  if (!fw || fw.orgId !== orgId) throw new HttpError(404, 'firmware not found');
  return fw;
}

async function getDeployment(deploymentId: string, p: Principal) {
  const res = await ddb.send(new GetCommand({ TableName: tables.otaDeployments, Key: { deploymentId } }));
  const d = res.Item as { deploymentId: string; orgId: string } | undefined;
  if (!d || !canAccessOrg(p, d.orgId)) throw new HttpError(404, 'deployment not found');
  authorize(p, 'ota:manage');
  return d;
}

async function progress(jobId: string) {
  try {
    const res = await iot.send(new DescribeJobCommand({ jobId }));
    const c = res.job?.jobProcessDetails;
    return rolloutStatus(
      { queued: c?.numberOfQueuedThings, inProgress: c?.numberOfInProgressThings, succeeded: c?.numberOfSucceededThings, failed: c?.numberOfFailedThings, rejected: c?.numberOfRejectedThings, timedOut: c?.numberOfTimedOutThings, canceled: c?.numberOfCanceledThings, removed: c?.numberOfRemovedThings },
      res.job?.status,
    );
  } catch {
    return undefined;
  }
}

async function audit(orgId: string, p: Principal, action: string, detail: Record<string, unknown>) {
  await appendChained(orgStream(orgId), { actor: p.sub, action, ...detail });
}
