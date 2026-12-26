/**
 * Per-clearance sign-in and session rules from the final app and security spec (MFA table,
 * approved 13 December 2026). PATENT PENDING. Kinga Retail Security.
 *
 * Cognito issues one refresh-token lifetime per app client, so the per-level limits are enforced
 * here, on every API call, from the token's `auth_time` (when the person last signed in). The
 * idle limit is enforced in the web app, which signs out after the idle window.
 */
import type { Clearance } from './rbac.js';

export type MfaFactor = 'passkey' | 'totp';

export interface SessionRule {
  /** Factors this level may sign in with, strongest first. SMS is never offered. */
  factors: readonly MfaFactor[];
  /** A passkey (FIDO2/WebAuthn) must be enrolled before the app opens. */
  passkeyRequired: boolean;
  /** Hard limit from sign-in, minutes. */
  maxSessionMin: number;
  /** Idle sign-out, minutes. Undefined: no idle limit beyond the hard limit. */
  idleMin?: number;
  /** When a fresh MFA check is needed. */
  recheck: 'every_sensitive_action' | 'stolen_and_export' | 'case_open' | 'exports' | 'none';
}

const H = 60;

export const SESSION_RULES: Record<Clearance, SessionRule> = {
  L5: { factors: ['passkey', 'totp'], passkeyRequired: true, maxSessionMin: 8 * H, idleMin: 15, recheck: 'every_sensitive_action' },
  L4: { factors: ['passkey', 'totp'], passkeyRequired: true, maxSessionMin: 8 * H, idleMin: 15, recheck: 'every_sensitive_action' },
  L3: { factors: ['passkey', 'totp'], passkeyRequired: false, maxSessionMin: 12 * H, idleMin: 30, recheck: 'every_sensitive_action' },
  L2: { factors: ['passkey', 'totp'], passkeyRequired: false, maxSessionMin: 12 * H, recheck: 'stolen_and_export' },
  L1: { factors: ['totp', 'passkey'], passkeyRequired: false, maxSessionMin: 12 * H, recheck: 'none' },
  LE: { factors: ['passkey', 'totp'], passkeyRequired: false, maxSessionMin: 4 * H, recheck: 'case_open' },
  AUDITOR: { factors: ['passkey', 'totp'], passkeyRequired: false, maxSessionMin: 8 * H, recheck: 'exports' },
};

/** Actions that need a fresh MFA check for levels whose rule is `every_sensitive_action`. */
export const SENSITIVE_ACTIONS = [
  'mark_stolen',
  'export_evidence',
  'share_evidence',
  'change_clearance',
  'change_retention',
  'pair_device',
  'revoke_device',
  'change_alert_routing',
] as const;
export type SensitiveAction = (typeof SENSITIVE_ACTIONS)[number];

/** Five failed attempts lock the account for 15 minutes. */
export const LOCKOUT = { attempts: 5, minutes: 15 } as const;
/** Ten recovery codes are issued at enrolment. */
export const RECOVERY_CODES = 10;

/** How recent the last MFA must be, in seconds, to count as a re-check. */
export const RECHECK_WINDOW_S = 5 * 60;

export function needsRecheck(clearance: Clearance, action: SensitiveAction): boolean {
  const rule = SESSION_RULES[clearance].recheck;
  switch (rule) {
    case 'every_sensitive_action':
      return true;
    case 'stolen_and_export':
      return action === 'mark_stolen' || action === 'export_evidence' || action === 'share_evidence';
    case 'exports':
      return action === 'export_evidence';
    case 'case_open':
      return true;
    case 'none':
      return false;
  }
}

export type SessionVerdict = { ok: true } | { ok: false; reason: 'session_expired' | 'missing_auth_time' };

/** Checks the hard session limit for the caller's clearance. Times are epoch seconds. */
export function checkSessionAge(clearance: Clearance | undefined, authTimeS: number | undefined, nowS: number): SessionVerdict {
  if (!clearance) return { ok: true };
  if (authTimeS === undefined || !Number.isFinite(authTimeS)) return { ok: false, reason: 'missing_auth_time' };
  return nowS - authTimeS <= SESSION_RULES[clearance].maxSessionMin * 60 ? { ok: true } : { ok: false, reason: 'session_expired' };
}

/** True when a re-check is satisfied: the caller completed MFA within the window. */
export function recheckSatisfied(lastMfaAtS: number | undefined, nowS: number): boolean {
  return lastMfaAtS !== undefined && nowS - lastMfaAtS <= RECHECK_WINDOW_S && lastMfaAtS <= nowS + 30;
}
