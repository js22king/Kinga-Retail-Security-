/**
 * Stores and per-store settings. Settings that carry legal weight (face capture, plate reads) are set per store by the retailer's central admin, with safe defaults
 * derived from the store's state.
 */

/**
 * Privacy stance (Josh King, 2026-12-12): no facial recognition and no watchlists. Faces can appear
 * in incident footage ("capture"), but nothing is ever matched against a face template or a list.
 */
export type FaceMode = 'off' | 'capture';

export interface Organization {
  orgId: string;
  name: string;
  createdAt: number;
  status: 'active' | 'suspended';
}

export interface StoreSettings {
  /** off: appearance re-ID only; capture: face crops kept as images in a Stolen evidence bundle, never matched. */
  faceMode: FaceMode;
  plateReadsEnabled: boolean;
  /** Undecided incidents auto-purge after this many hours. */
  decisionWindowHours: number;
  /** Object Lock retention for committed evidence. */
  evidenceRetentionDays: number;
  /** Customer safety notices (large-format stores only, always human-approved). */
  customerAlertsEnabled: boolean;
  /** Monitor must acknowledge within this many seconds before escalation. */
  ackTimeoutSeconds: number;
  /**
   * Days the on-site rolling video buffer keeps general footage before it is overwritten
   * (non-indexed, never uploaded unless an incident needs it). Default 7. Only a monitor-confirmed
   * Stolen preserves footage permanently (Josh King, 2026-12-06); every other incident purges.
   */
  videoBufferDays: number;
  /** CAD handoff: format sent to the agency, and an HTTPS endpoint if the agency accepts pushes. */
  cadFormat: 'eido' | 'text';
  cadEndpointUrl?: string;
  /** Secrets Manager ARN holding the HMAC key the agency uses to verify pushes. */
  cadSecretArn?: string;
  cadAgencyName?: string;
}

export interface StoreRecord {
  storeId: string;
  orgId: string;
  name: string;
  /** Two-letter US state or ISO region; drives legal defaults. */
  region: string;
  timezone: string;
  format: 'standard' | 'large';
  address?: string;
  /** Store coordinates for CAD and maps. */
  lat?: number;
  lon?: number;
  /** Floor plan for the interactive store map (metres). */
  floorPlan?: import('./location.js').FloorPlan;
  status: 'active' | 'inactive';
  settings: StoreSettings;
  createdAt: number;
  updatedAt: number;
}

/** States where face templates need a written release a shopper cannot give (see Compliance in the doc). */
const FACE_TEMPLATES_BLOCKED = new Set(['IL']);
/** Places with notice/consent rules or local bans: default to off until counsel signs off. */
const FACE_REVIEW_REQUIRED = new Set(['TX', 'WA', 'CO', 'NY', 'OR', 'CA']);

export function defaultSettings(region: string): StoreSettings {
  const r = region.toUpperCase();
  return {
    faceMode: FACE_TEMPLATES_BLOCKED.has(r) || FACE_REVIEW_REQUIRED.has(r) ? 'off' : 'capture',
    plateReadsEnabled: false,
    decisionWindowHours: 24,
    evidenceRetentionDays: 365,
    customerAlertsEnabled: false,
    ackTimeoutSeconds: 60,
    cadFormat: 'eido',
    videoBufferDays: 7,
  };
}

export class SettingsError extends Error {
  readonly status = 400 as const;
}

/** Validates a settings patch against the store's legal constraints. */
export function applySettingsPatch(store: Pick<StoreRecord, 'region' | 'format' | 'settings'>, patch: Partial<StoreSettings>): StoreSettings {
  const legacy = patch as Partial<StoreSettings> & { watchlistEnabled?: unknown };
  if (legacy.watchlistEnabled === true) throw new SettingsError('watchlists are not part of Kinga (privacy stance)');
  const next = { ...store.settings, ...patch } as StoreSettings & { watchlistEnabled?: unknown };
  delete next.watchlistEnabled;
  if ((next.faceMode as string) === 'match') throw new SettingsError('facial recognition is not part of Kinga (privacy stance)');
  if (!['off', 'capture'].includes(next.faceMode)) throw new SettingsError('faceMode must be off or capture');
  if (next.customerAlertsEnabled && store.format !== 'large') {
    throw new SettingsError('customer alerts are only for large-format stores');
  }
  if (!Number.isInteger(next.decisionWindowHours) || next.decisionWindowHours < 1 || next.decisionWindowHours > 72) {
    throw new SettingsError('decisionWindowHours must be 1 to 72 (staging hard-expires at 72 h)');
  }
  if (!Number.isInteger(next.evidenceRetentionDays) || next.evidenceRetentionDays < 30 || next.evidenceRetentionDays > 3650) {
    throw new SettingsError('evidenceRetentionDays must be 30 to 3650');
  }
  if (!Number.isInteger(next.ackTimeoutSeconds) || next.ackTimeoutSeconds < 15 || next.ackTimeoutSeconds > 600) {
    throw new SettingsError('ackTimeoutSeconds must be 15 to 600');
  }
  if (!Number.isInteger(next.videoBufferDays) || next.videoBufferDays < 1 || next.videoBufferDays > 30) {
    throw new SettingsError('videoBufferDays must be 1 to 30');
  }
  if (next.cadFormat !== 'eido' && next.cadFormat !== 'text') throw new SettingsError('cadFormat must be eido or text');
  if (next.cadEndpointUrl !== undefined && next.cadEndpointUrl !== '') {
    let url: URL;
    try {
      url = new URL(next.cadEndpointUrl);
    } catch {
      throw new SettingsError('cadEndpointUrl must be a URL');
    }
    if (url.protocol !== 'https:') throw new SettingsError('cadEndpointUrl must use https');
    if (!next.cadSecretArn?.startsWith('arn:aws:secretsmanager:')) throw new SettingsError('cadEndpointUrl needs cadSecretArn (a Secrets Manager ARN)');
  }
  for (const k of ['plateReadsEnabled', 'customerAlertsEnabled'] as const) {
    if (typeof next[k] !== 'boolean') throw new SettingsError(`${k} must be true or false`);
  }
  return next;
}

export const STORE_ID = /^[A-Za-z0-9_-]{1,64}$/;
