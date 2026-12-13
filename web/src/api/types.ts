// Shapes the UI expects from the backend. Kept in one place so they can be
// aligned with the backend contract (or generated from its OpenAPI file) later.

export type Role = 'administrator' | 'regional_manager' | 'store_operator';
export type Tier = 'standard' | 'premium';
export type Severity = 'low' | 'medium' | 'high' | 'critical';

export type IncidentState =
  | 'open' // alert raised, awaiting monitor
  | 'identifying'
  | 'tracking'
  | 'stolen' // committed, evidence sealed
  | 'handed_off' // with law enforcement
  | 'recovered'
  | 'false_alarm'
  | 'no_theft'
  | 'expired'
  | 'closed';

export type IncidentAction = 'confirm_subject' | 'false_alarm' | 'no_theft' | 'stolen' | 'recovered' | 'close';

export interface ItemTaken { sku?: string; description: string; quantity: number; unitPrice?: number }

export interface GeoFix {
  lat: number;
  lng: number;
  ts: string;
  speedKph?: number;
  accuracyM?: number;
}

export interface Incident {
  id: string;
  storeId: string;
  storeName: string;
  zone: string;
  displayId?: string;
  moduleId: string;
  tier: Tier;
  trigger: 'tamper' | 'left_zone' | 'perimeter' | 'missed_heartbeat' | string;
  severity: Severity;
  state: IncidentState;
  acknowledged: boolean;
  openedAt: string;
  item?: { sku: string; description: string; unitPrice?: number };
  /** Premium modules only: live GPS breadcrumb path. */
  track?: GeoFix[];
  decisionDeadline?: string;
  likelyDeadBattery?: boolean;
  /** Pre-filled "items taken" for the Stolen form. */
  prefillItemsTaken?: ItemTaken[];
  /** Time-limited, view-only link shared with police. */
  liveShareUrl?: string;
  policeCaseNumber?: string;
  agency?: string;
  /** Actions the signed-in caller may take; the backend computes this per role. */
  allowedActions?: IncidentAction[];
}

export interface Module {
  id: string;
  tier: Tier;
  storeId: string;
  zone: string;
  status: 'armed' | 'available' | 'inactive' | 'tracking';
  batteryPct: number;
  batteryVoltage?: number;
  /** Estimated months of life left, from the nightly discharge model. */
  lifeLeftMonths: number;
  lastHeartbeat: string;
  gatewayId?: string;
  /** Gateway RSSI in dBm. */
  signalDbm?: number;
  assignment?: { sku: string; description: string; assignedBy: string; startedAt: string };
}

export interface InventoryItem {
  sku: string;
  description: string;
  upc?: string;
  unitPrice?: number;
  category?: string;
  active: boolean;
}

export interface UploadPreview {
  uploadId: string;
  newRows: number;
  changedRows: number;
  rejectedRows: { row: number; reason: string }[];
  inactivated: number;
}

export interface Org { id: string; name: string; plan: 'standard' | 'premium' }
export interface Store { id: string; orgId: string; name: string; region: string; address: string; modules: number }
export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  /** Raw backend groups, e.g. org_admin, monitor. */
  groups?: string[];
  storeIds: string[];
  region?: string;
  active: boolean;
  lastLogin?: string;
  mfa?: boolean;
}
/** Per-store settings (PATCH /stores/{storeId}). */
export interface StoreSettings {
  faceMode: 'off' | 'capture' | 'match';
  watchlistEnabled: boolean;
  plateReadsEnabled: boolean;
  decisionWindowHours: number;
  evidenceRetentionDays: number;
  customerAlertsEnabled: boolean;
  ackTimeoutSeconds: number;
}

export interface AnalyticsOverview {
  activeTamperAlerts: number;
  unacknowledged: number;
  bySeverity: Record<Severity, number>;
  temporaryIncidents: number;
  verifiedTheft: number;
  modules: { total: number; active: number; inactive: number; offline: number; inIncident: number; byTier: Record<Tier, number> };
  falseAlarms: {
    /** 0..1: share of decided incidents that were false alarm or no theft. */
    rate: number;
    falseAlarms: number;
    noTheft: number;
    timedOut: number;
    verifiedTheft: number;
    /** Optional daily series, when the backend provides one. */
    trend?: { day: string; raised: number; suppressed: number }[];
  };
  lowBattery: { moduleId: string; storeId: string; batteryPct: number; lifeLeftMonths?: number; displayId?: string }[];
  updatedAt: string;
}

export type CadStatus = 'pending_integration' | 'sent' | 'acknowledged';
export interface Handoff {
  incidentId: string;
  storeId: string;
  storeName: string;
  committedAt?: string;
  cadStatus: CadStatus;
  liveTracking: boolean;
  items: string;
}

export interface RecoveredAsset {
  incidentId: string;
  storeName: string;
  item: string;
  value: number;
  recoveredAt?: string;
}

export type SignalQuality = 'excellent' | 'good' | 'fair' | 'poor' | 'offline';
export interface Gateway {
  id: string;
  storeName: string;
  zone?: string;
  quality: SignalQuality;
  uplink?: 'wifi' | 'cellular';
  packetLossPct?: number;
  modulesSeen?: number;
  isolated?: boolean;
}

export interface UserAudit {
  counts: Record<Role, number>;
  disabled: number;
  users: User[];
  flags: { userId: string; issue: string }[];
}

/* ---- Live feed, store map, evidence locker, system health ---- */

export interface FeedEvent {
  id: string;
  ts: string;
  storeName: string;
  kind: 'tamper' | 'left_zone' | 'perimeter' | 'heartbeat_lost' | 'released' | 'armed' | 'battery_low' | 'gateway' | 'decision';
  text: string;
  moduleId?: string;
  incidentId?: string;
}

/** Floor plan in plan units (0..1000 × 0..600). */
export interface FloorPlan {
  storeId: string;
  width: number;
  height: number;
  zones: { id: string; name: string; x: number; y: number; w: number; h: number }[];
  /** Perimeter boundary polygon and the exits on it. */
  perimeter: [number, number][];
  exits: { id: string; name: string; x: number; y: number }[];
  entrance: { x: number; y: number };
  gateways: { id: string; x: number; y: number; online: boolean; rangeM: number }[];
  /** Positions estimated by beacon (gateway RSSI) triangulation. */
  modules: { moduleId: string; x: number; y: number; accuracy: number; status: Module['status']; sku?: string; description?: string; zone: string }[];
}

export interface CustodyEntry { ts: string; actor: string; action: string; to?: string }
export interface EvidenceCase {
  incidentId: string;
  storeName: string;
  zone?: string;
  moduleId?: string;
  committedAt: string;
  committedBy?: string;
  items: string;
  value: number;
  clips?: number;
  stills?: number;
  manifestSha256?: string;
  retentionUntil?: string;
  legalHold?: boolean;
  cadStatus: CadStatus;
  /** Present in the mock; with the backend, loaded on demand from /custody. */
  transfers?: CustodyEntry[];
}
export interface Custody { verified: boolean; entries: CustodyEntry[] }

export interface SystemHealth {
  /** 0..100 weighted score across modules, gateways and pipeline. */
  score: number;
  modulesOnlinePct: number;
  gatewaysOnlinePct: number;
  /** 7-day rolling video buffer on each store's edge box. */
  buffer: { days: number; storesOk?: number; storesTotal: number; oldestSegmentHours?: number; usedPct?: number };
}

export interface NotificationPrefs {
  push: boolean;
  sms: boolean;
  email: boolean;
  minSeverity: Severity;
  quietHours: boolean;
  batteryAlerts: boolean;
  dailyDigest: boolean;
}

/**
 * Store camera (provisional: GET /stores/{storeId}/cameras is not in docs/api.md yet).
 * Cameras stay dormant (recording to the edge NVR only) until an incident opens in
 * their zone; then the edge box streams them and the API returns an HLS URL.
 */
export interface Camera {
  id: string;
  name: string;
  storeId: string;
  storeName: string;
  zone: string;
  status: 'dormant' | 'live' | 'offline';
  incidentId?: string;
  hlsUrl?: string;
  /** When the HLS session URL expires (KVS LIVE sessions last ~5 minutes). */
  expiresAt?: string;
}
export interface CameraList { cameras: Camera[]; available: boolean }
