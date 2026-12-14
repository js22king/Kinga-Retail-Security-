/**
 * Core domain types shared by every Lambda. Names follow the architecture doc
 * ("Silent Retail Alarm: System Architecture").
 */

export type Tier = 'standard' | 'premium';

/** What a module or perimeter sensor reports on the alert topic. */
export type AlertEventType =
  | 'tamper_cable_cut'
  | 'tamper_sensor_removed'
  | 'tamper_case_opened'
  | 'tamper_power_loss'
  | 'left_zone'
  | 'heartbeat_lost'
  | 'perimeter_breach'
  | 'geofence_exit'
  | 'gateway_offline'
  | 'tag_shielded'
  | 'possible_jamming';

export const MODULE_ALERT_TYPES: ReadonlySet<AlertEventType> = new Set([
  'tamper_cable_cut',
  'tamper_sensor_removed',
  'tamper_case_opened',
  'tamper_power_loss',
  'left_zone',
]);

/** Signed payload a module publishes on stores/{storeId}/modules/{moduleId}/alert. */
export interface ModuleAlertPayload {
  moduleId: string;
  storeId: string;
  displayId?: string;
  zone: string;
  eventType: AlertEventType;
  /** Device clock, epoch milliseconds. */
  deviceTs: number;
  /** Monotonic per-module counter, shared by alerts, heartbeats and location messages. */
  seq: number;
  battery?: BatteryReading;
  /** Base64 Ed25519 signature over the canonical payload (see signature.ts). */
  signature: string;
}

export interface BatteryReading {
  pct: number;
  voltage?: number;
}

/** Signed payload on stores/{storeId}/modules/{moduleId}/heartbeat. */
export interface HeartbeatPayload {
  moduleId: string;
  storeId: string;
  deviceTs: number;
  seq: number;
  battery: BatteryReading;
  signature: string;
}

/** One GNSS fix. Premium modules batch 1 Hz fixes into one message every few seconds. */
export interface GnssFix {
  lat: number;
  lon: number;
  accuracyM?: number;
  speedMps?: number;
  ts: number;
}

/** Signed payload on stores/{storeId}/modules/{moduleId}/location. */
export interface LocationPayload {
  moduleId: string;
  storeId: string;
  deviceTs: number;
  seq: number;
  fixes: GnssFix[];
  battery?: BatteryReading;
  signature: string;
}

/** Perimeter contact or beam alert published by a store gateway (authenticated by the gateway's X.509 cert). */
export interface PerimeterAlertPayload {
  gatewayId: string;
  storeId: string;
  zone: string;
  sensorId: string;
  deviceTs: number;
}

/** Devices table record. */
export interface DeviceRecord {
  moduleId: string;
  storeId: string;
  tier: Tier;
  /** Base64 DER (SPKI) Ed25519 public key provisioned at manufacture. */
  publicKey: string;
  displayId?: string;
  zone?: string;
  cameraIds?: string[];
  armed: boolean;
  /** Sparse GSI partition key, present only while armed (used by the heartbeat watchdog). */
  armedShard?: string;
  currentAssignmentId?: string;
  openIncidentId?: string;
  /** Set while the module is shipping between stores (see domain/transfer.ts). */
  transferId?: string;
  /** Set when a monitor ends tracking; late GNSS fixes after this are ignored and the stop is re-sent. */
  stopTrackingAt?: number;
  lastHeartbeatAt?: number;
  lastHeartbeatSeq?: number;
  heartbeatLostAt?: number;
  batteryPct?: number;
  batteryVoltage?: number;
  batteryAlertLevel?: number;
  estimatedLifeDays?: number;
  trackingReserveOk?: boolean;
  /** Seconds of 1 Hz GNSS tracking used since the last battery estimate. */
  trackingSecondsSinceEstimate?: number;
  /** Rated life in days for a fresh battery; falls back to the tier default. */
  ratedLifeDays?: number;
  installedAt?: number;
}

/** Inventory table record, keyed storeId + sku. */
export interface InventoryItem {
  storeId: string;
  sku: string;
  description: string;
  upc?: string;
  unitPrice?: number;
  category?: string;
  extra?: Record<string, string>;
  active: boolean;
  updatedAt: number;
  /** Lowercased "sku description" for drop-down search. */
  searchText: string;
  /** storeId#upc for barcode lookup; only set when upc is present. */
  storeUpc?: string;
}

/** Assignments table record. Links are temporary and never stored on the module itself. */
export interface Assignment {
  assignmentId: string;
  moduleId: string;
  storeId: string;
  sku: string;
  assignedBy: string;
  startedAt: number;
  endedAt?: number;
  releasedBy?: string;
  palletSessionId?: string;
  /** storeId#sku, for the asset finder. */
  storeSku?: string;
}

/** Frozen copy of the merchandise a module protected when the incident opened. */
export interface MerchandiseSnapshot {
  assignmentId: string;
  sku: string;
  description: string;
  upc?: string;
  unitPrice?: number;
  category?: string;
}

export interface ModuleSnapshot {
  moduleId: string;
  tier: Tier;
  displayId?: string;
  zone?: string;
  cameraIds?: string[];
  merchandise?: MerchandiseSnapshot;
}
