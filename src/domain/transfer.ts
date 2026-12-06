/**
 * Inter-store transit. A transfer moves armed, tagged modules from one store to another. While a
 * transfer is open the modules stay armed (a tamper still opens an incident) but leaving the source
 * store is expected, so left_zone and missed heartbeats do not raise alarms. Premium modules keep
 * reporting GNSS fixes into the transfer's route log instead of an incident.
 *
 * A transfer closes when the destination receives it: every module is scanned in, or the
 * destination's gateways hear it (auto-arrival). Modules not received by the deadline, modules
 * heard at the wrong store, and tampers in transit are exceptions that alert the monitor.
 */

export type TransferState = 'IN_TRANSIT' | 'RECEIVED' | 'RECEIVED_WITH_EXCEPTIONS' | 'CANCELLED';

export type ModuleTransitStatus = 'in_transit' | 'arrived' | 'missing' | 'misrouted' | 'tampered';

export interface TransferRecord {
  transferId: string;
  orgId: string;
  fromStoreId: string;
  toStoreId: string;
  state: TransferState;
  moduleIds: string[];
  modules: Record<string, { status: ModuleTransitStatus; at?: number; heardAtStoreId?: string }>;
  carrier?: string;
  reference?: string;
  createdBy: string;
  createdAt: number;
  departedAt: number;
  expectedArrivalAt: number;
  closedAt?: number;
  /** Present while open: sparse index for the overdue check. */
  openShard?: 'OPEN';
  overdueAlertedAt?: number;
  version: number;
}

export const MAX_TRANSFER_MODULES = 500;
export const MAX_TRANSIT_HOURS = 14 * 24;

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export function validateNewTransfer(input: { fromStoreId: string; toStoreId: string; moduleIds: string[]; expectedArrivalAt: number; now: number }) {
  if (input.fromStoreId === input.toStoreId) throw new TransferError('source and destination must differ');
  const unique = [...new Set(input.moduleIds)];
  if (unique.length === 0) throw new TransferError('a transfer needs at least one module');
  if (unique.length !== input.moduleIds.length) throw new TransferError('a module is listed twice');
  if (unique.length > MAX_TRANSFER_MODULES) throw new TransferError(`at most ${MAX_TRANSFER_MODULES} modules per transfer`);
  if (!Number.isFinite(input.expectedArrivalAt) || input.expectedArrivalAt <= input.now) throw new TransferError('expectedArrivalAt must be in the future');
  if (input.expectedArrivalAt - input.now > MAX_TRANSIT_HOURS * 3_600_000) throw new TransferError(`transit can last at most ${MAX_TRANSIT_HOURS / 24} days`);
  return unique;
}

/** Applies a receiving scan at the destination. Unknown modules in the scan are reported, not added. */
export function receive(t: TransferRecord, scanned: readonly string[], now: number, final: boolean) {
  if (t.state !== 'IN_TRANSIT') throw new TransferError(`transfer is ${t.state}`, 409);
  const modules = structuredClone(t.modules);
  const unexpected: string[] = [];
  for (const id of new Set(scanned)) {
    const m = modules[id];
    if (!m) unexpected.push(id);
    else if (m.status === 'in_transit' || m.status === 'misrouted') modules[id] = { status: 'arrived', at: now };
  }
  let state: TransferState = 'IN_TRANSIT';
  if (final || Object.values(modules).every((m) => m.status === 'arrived')) {
    for (const [id, m] of Object.entries(modules)) if (m.status === 'in_transit') modules[id] = { status: 'missing', at: now };
    state = Object.values(modules).every((m) => m.status === 'arrived') ? 'RECEIVED' : 'RECEIVED_WITH_EXCEPTIONS';
  }
  return { modules, state, unexpected, arrivedIds: Object.entries(modules).filter(([, m]) => m.status === 'arrived').map(([id]) => id) };
}

/** A module heard by gateways at some store while in transit. */
export function heardAt(t: TransferRecord, moduleId: string, storeId: string, now: number): { status: ModuleTransitStatus; changed: boolean } {
  const m = t.modules[moduleId];
  if (!m || t.state !== 'IN_TRANSIT') return { status: m?.status ?? 'in_transit', changed: false };
  if (storeId === t.toStoreId) {
    if (m.status === 'arrived') return { status: 'arrived', changed: false };
    t.modules[moduleId] = { status: 'arrived', at: now, heardAtStoreId: storeId };
    return { status: 'arrived', changed: true };
  }
  if (storeId === t.fromStoreId) return { status: m.status, changed: false };
  if (m.status === 'misrouted' && m.heardAtStoreId === storeId) return { status: 'misrouted', changed: false };
  t.modules[moduleId] = { status: 'misrouted', at: now, heardAtStoreId: storeId };
  return { status: 'misrouted', changed: true };
}

export function isOverdue(t: Pick<TransferRecord, 'state' | 'expectedArrivalAt'>, now: number, graceMs = 2 * 3_600_000): boolean {
  return t.state === 'IN_TRANSIT' && now > t.expectedArrivalAt + graceMs;
}

export function transferSummary(t: TransferRecord) {
  const counts: Record<ModuleTransitStatus, number> = { in_transit: 0, arrived: 0, missing: 0, misrouted: 0, tampered: 0 };
  for (const m of Object.values(t.modules)) counts[m.status] += 1;
  return counts;
}
