import type { AlertEventType, ModuleSnapshot } from './types.js';
import type { Role } from './rbac.js';

/**
 * Incident lifecycle.
 *
 *   OPEN ──confirm_subject──▶ TRACKING
 *    │                          │
 *    ├──false_alarm / no_theft / timeout──▶ PURGED (terminal, evidence deleted, tombstone kept)
 *    │                          │
 *    └──────────stolen──────────┴──▶ STOLEN ──recovered──▶ RECOVERED (terminal, bundle sealed)
 *                                      └──────close───────▶ CLOSED    (terminal, bundle sealed)
 *
 * Only a human with the monitor role can move an incident to STOLEN. STOLEN is the only
 * path that commits evidence; every other ending purges it.
 */
export type IncidentState = 'OPEN' | 'TRACKING' | 'STOLEN' | 'RECOVERED' | 'CLOSED' | 'PURGED';

export type PurgeOutcome = 'false_alarm' | 'no_theft' | 'timeout';

export type MonitorAction = 'confirm_subject' | 'false_alarm' | 'no_theft' | 'stolen' | 'recovered' | 'close';

export const ACTIVE_STATES: ReadonlySet<IncidentState> = new Set(['OPEN', 'TRACKING']);
export const TERMINAL_STATES: ReadonlySet<IncidentState> = new Set(['RECOVERED', 'CLOSED', 'PURGED']);

const TRANSITIONS: Record<IncidentState, Partial<Record<MonitorAction, IncidentState>>> = {
  OPEN: { confirm_subject: 'TRACKING', false_alarm: 'PURGED', no_theft: 'PURGED', stolen: 'STOLEN' },
  TRACKING: { false_alarm: 'PURGED', no_theft: 'PURGED', stolen: 'STOLEN' },
  STOLEN: { recovered: 'RECOVERED', close: 'CLOSED' },
  RECOVERED: {},
  CLOSED: {},
  PURGED: {},
};

export function nextState(current: IncidentState, action: MonitorAction): IncidentState | undefined {
  return TRANSITIONS[current][action];
}

export function allowedActions(current: IncidentState): MonitorAction[] {
  return Object.keys(TRANSITIONS[current]) as MonitorAction[];
}


/** Which roles may perform each monitor action. Stolen is monitor only. */
const ACTION_ROLES: Record<MonitorAction, ReadonlySet<Role>> = {
  confirm_subject: new Set(['monitor']),
  false_alarm: new Set(['monitor']),
  no_theft: new Set(['monitor']),
  stolen: new Set(['monitor']),
  // Staff or police can mark an item recovered.
  recovered: new Set(['monitor', 'staff', 'store_manager', 'regional_manager', 'police']),
  close: new Set(['monitor']),
};

export function roleMayPerform(roles: readonly string[], action: MonitorAction): boolean {
  const allowed = ACTION_ROLES[action];
  return roles.some((r) => allowed.has(r as Role));
}

export interface ItemTaken {
  sku?: string;
  description: string;
  quantity: number;
  unitPrice?: number;
  moduleId?: string;
}

export interface MonitorDecision {
  action: MonitorAction;
  actor: string;
  at: number;
  /** Required for stolen. */
  reason?: string;
  /** Required for stolen; pre-filled from module merchandise snapshots, editable by the monitor. */
  itemsTaken?: ItemTaken[];
  note?: string;
}

export class DecisionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 = 400,
  ) {
    super(message);
  }
}

/** Validates a monitor's request before it is sent to the workflow. Throws DecisionError. */
export function validateDecision(state: IncidentState, roles: readonly string[], decision: MonitorDecision): IncidentState {
  if (!roleMayPerform(roles, decision.action)) {
    throw new DecisionError(`role not permitted to perform ${decision.action}`, 403);
  }
  const target = nextState(state, decision.action);
  if (!target) {
    throw new DecisionError(`cannot ${decision.action} an incident in state ${state}`, 409);
  }
  if (decision.action === 'stolen') {
    if (!decision.reason || decision.reason.trim().length < 3) {
      throw new DecisionError('stolen requires a reason');
    }
    const items = decision.itemsTaken ?? [];
    if (items.length === 0) throw new DecisionError('stolen requires at least one item taken');
    for (const item of items) {
      if (!item.description?.trim()) throw new DecisionError('each item taken needs a description');
      if (!Number.isInteger(item.quantity) || item.quantity < 1) throw new DecisionError('item quantity must be a positive integer');
    }
  }
  return target;
}

/** Items-taken list pre-filled from the merchandise linked to each module in the incident. */
export function prefillItemsTaken(modules: readonly ModuleSnapshot[]): ItemTaken[] {
  const bySku = new Map<string, ItemTaken>();
  const out: ItemTaken[] = [];
  for (const m of modules) {
    const merch = m.merchandise;
    if (!merch) continue;
    const existing = bySku.get(merch.sku);
    if (existing) {
      existing.quantity += 1;
      continue;
    }
    const item: ItemTaken = {
      sku: merch.sku,
      description: merch.description,
      quantity: 1,
      unitPrice: merch.unitPrice,
      moduleId: m.moduleId,
    };
    bySku.set(merch.sku, item);
    out.push(item);
  }
  return out;
}

/** Incidents table record. */
export interface IncidentRecord {
  incidentId: string;
  /** Tenant (retailer) the store belongs to. */
  orgId: string;
  storeId: string;
  state: IncidentState;
  trigger: { eventType: AlertEventType; source: 'module' | 'perimeter' | 'geofence' | 'watchdog'; sourceId: string; zone?: string };
  openedAt: number;
  /** When an undecided incident auto-purges. */
  decisionDeadline: number;
  /** DynamoDB TTL (epoch seconds). Removed on commit. */
  expiresAt?: number;
  modules: ModuleSnapshot[];
  /** Module ids, for idempotent joins. */
  moduleIds: string[];
  eventCount: number;
  likelyDeadBattery?: boolean;
  assignedMonitor?: string;
  kmsKeyId?: string;
  executionArn?: string;
  /** Present only while the workflow waits for a human decision. */
  taskToken?: string;
  committed?: boolean;
  outcome?: PurgeOutcome | 'stolen' | 'recovered' | 'closed';
  stolen?: { reason: string; itemsTaken: ItemTaken[]; actor: string; at: number };
  /** Signal-loss response state (shielding or jamming). Appearance-only, deleted with the incident. */
  signalLoss?: SignalLossState;
  version: number;
}

export interface SignalLossState {
  kind: 'tag_shielded' | 'possible_jamming';
  moduleId: string;
  lastBeaconAt: number;
  position?: { x: number; y: number; floor?: number; accuracyM: number; zone?: string };
  cameraIds: string[];
  window: { start: number; end: number };
  /** pending until the recorded-CCTV review reports back. */
  cause: 'pending' | 'concealment_seen' | 'person_present_unclear' | 'no_one_present' | 'recording_unavailable';
  label?: string;
  overriddenBy?: string;
  timeline: { at: number; text: string }[];
}

export interface IncidentTimers {
  /** Undecided incidents auto-purge after this (doc assumes 24 h). */
  decisionWindowMs: number;
  /** Hard TTL backstop on DynamoDB items and the S3 lifecycle rule (doc: 72 h). */
  hardExpiryMs: number;
  /** De-duplication window so one grab does not open five incidents (doc: 2 min). */
  dedupWindowMs: number;
}

export const DEFAULT_TIMERS: IncidentTimers = {
  decisionWindowMs: 24 * 60 * 60 * 1000,
  hardExpiryMs: 72 * 60 * 60 * 1000,
  dedupWindowMs: 2 * 60 * 1000,
};

export function dedupKey(storeId: string, zone: string | undefined): string {
  return `dedup#${storeId}#${zone ?? '_'}`;
}

/** Seconds the workflow should wait for the next decision before it auto-purges. */
export function secondsUntilDeadline(deadline: number, now: number): number {
  return Math.max(1, Math.ceil((deadline - now) / 1000));
}
