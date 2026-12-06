/**
 * Over-the-air updates. Firmware images and configuration patches go out as AWS IoT Jobs to
 * gateways and Premium modules (IoT things). Standard modules have no cellular link, so their
 * jobs target the store's gateways, which flash them over BLE (DFU) and report per-module results.
 *
 * Rollouts are staged by default (canary rate, abort on failure rate) because a bad image on
 * every module at once would leave stores unprotected. "All at once" is allowed but explicit.
 */

export type DeviceClass = 'gateway' | 'module_standard' | 'module_premium';
export type PackageKind = 'firmware' | 'config';

export interface FirmwareRecord {
  firmwareId: string;
  orgId: string;
  deviceClass: DeviceClass;
  version: string;
  s3Key: string;
  sha256?: string;
  sizeBytes?: number;
  status: 'AWAITING_FILE' | 'READY' | 'REVOKED';
  notes?: string;
  createdBy: string;
  createdAt: number;
}

export interface RolloutPlan {
  /** Devices started per minute. */
  maxPerMinute: number;
  /** Abort when this share of finished executions failed (after minExecuted). */
  abortFailurePct: number;
  minExecuted: number;
  /** Minutes a device has to finish before the execution times out. */
  timeoutMinutes: number;
}

export const STAGED: RolloutPlan = { maxPerMinute: 20, abortFailurePct: 10, minExecuted: 10, timeoutMinutes: 60 };
export const ALL_AT_ONCE: RolloutPlan = { maxPerMinute: 1000, abortFailurePct: 20, minExecuted: 25, timeoutMinutes: 60 };

export class OtaError extends Error {
  readonly status = 400 as const;
}

export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function planFor(mode: 'staged' | 'all_at_once' | undefined, overrides: Partial<RolloutPlan> = {}): RolloutPlan {
  const base = mode === 'all_at_once' ? ALL_AT_ONCE : STAGED;
  const plan = { ...base, ...overrides };
  if (!Number.isInteger(plan.maxPerMinute) || plan.maxPerMinute < 1 || plan.maxPerMinute > 1000) throw new OtaError('maxPerMinute must be 1 to 1000');
  if (!(plan.abortFailurePct > 0 && plan.abortFailurePct <= 100)) throw new OtaError('abortFailurePct must be above 0 and at most 100');
  if (!Number.isInteger(plan.minExecuted) || plan.minExecuted < 1) throw new OtaError('minExecuted must be at least 1');
  if (!Number.isInteger(plan.timeoutMinutes) || plan.timeoutMinutes < 1 || plan.timeoutMinutes > 10080) throw new OtaError('timeoutMinutes must be 1 to 10080');
  return plan;
}

/** Thing group names. Each store has one per device class; Standard modules ride on the gateway group. */
export const storeGroup = (storeId: string, cls: 'gateway' | 'module_premium') => `kinga-${cls === 'gateway' ? 'gw' : 'pm'}-${storeId}`;

export function targetGroups(deviceClass: DeviceClass, storeIds: readonly string[]): string[] {
  const cls = deviceClass === 'module_premium' ? 'module_premium' : 'gateway';
  return storeIds.map((s) => storeGroup(s, cls));
}

/** The job document every device receives. Standard-module jobs carry the module list for the gateway to flash. */
export function jobDocument(input: {
  kind: PackageKind;
  deviceClass: DeviceClass;
  firmware?: Pick<FirmwareRecord, 'firmwareId' | 'version' | 'sha256' | 's3Key'>;
  bucket?: string;
  config?: Record<string, unknown>;
  moduleIds?: string[];
}) {
  if (input.kind === 'firmware') {
    if (!input.firmware || !input.bucket) throw new OtaError('firmware deployment needs a firmware image');
    return {
      operation: input.deviceClass === 'module_standard' ? 'relay_module_firmware' : 'install_firmware',
      deviceClass: input.deviceClass,
      firmwareId: input.firmware.firmwareId,
      version: input.firmware.version,
      sha256: input.firmware.sha256,
      // IoT Jobs replaces this placeholder with a pre-signed URL for each device.
      url: `\${aws:iot:s3-presigned-url:https://s3.amazonaws.com/${input.bucket}/${input.firmware.s3Key}}`,
      moduleIds: input.moduleIds,
    };
  }
  if (!input.config || Object.keys(input.config).length === 0) throw new OtaError('config deployment needs a config patch');
  if (JSON.stringify(input.config).length > 16_000) throw new OtaError('config patch is too large');
  return { operation: input.deviceClass === 'module_standard' ? 'relay_module_config' : 'apply_config', deviceClass: input.deviceClass, config: input.config, moduleIds: input.moduleIds };
}

/** Rolls IoT job execution counts into a dashboard-friendly status. */
export function rolloutStatus(counts: { queued?: number; inProgress?: number; succeeded?: number; failed?: number; rejected?: number; timedOut?: number; canceled?: number; removed?: number }, jobStatus?: string) {
  const done = (counts.succeeded ?? 0) + (counts.failed ?? 0) + (counts.rejected ?? 0) + (counts.timedOut ?? 0);
  const total = done + (counts.queued ?? 0) + (counts.inProgress ?? 0);
  const failed = (counts.failed ?? 0) + (counts.rejected ?? 0) + (counts.timedOut ?? 0);
  return {
    total,
    succeeded: counts.succeeded ?? 0,
    failed,
    pending: (counts.queued ?? 0) + (counts.inProgress ?? 0),
    percentComplete: total ? Math.round((done / total) * 1000) / 10 : 0,
    failureRatePct: done ? Math.round((failed / done) * 1000) / 10 : 0,
    state: jobStatus ?? 'UNKNOWN',
  };
}
