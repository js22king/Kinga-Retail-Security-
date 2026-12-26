import { describe, expect, it } from 'vitest';
import { SESSION_RULES, checkSessionAge, needsRecheck, recheckSatisfied } from '../src/domain/session-policy.js';

describe('per-clearance session policy', () => {
  const now = 1_800_000_000;
  it('requires passkeys for L4 and L5 only', () => {
    expect(SESSION_RULES.L5.passkeyRequired).toBe(true);
    expect(SESSION_RULES.L4.passkeyRequired).toBe(true);
    expect(SESSION_RULES.L3.passkeyRequired).toBe(false);
    for (const r of Object.values(SESSION_RULES)) expect(r.factors).not.toContain('sms');
  });
  it('expires an L5 session after 8 hours and an L2 shift after 12', () => {
    expect(checkSessionAge('L5', now - 8 * 3600 + 1, now).ok).toBe(true);
    expect(checkSessionAge('L5', now - 8 * 3600 - 1, now)).toEqual({ ok: false, reason: 'session_expired' });
    expect(checkSessionAge('L2', now - 11 * 3600, now).ok).toBe(true);
    expect(checkSessionAge('LE', now - 5 * 3600, now).ok).toBe(false);
  });
  it('rejects a token with no sign-in time when a clearance applies', () => {
    expect(checkSessionAge('L3', undefined, now).ok).toBe(false);
    expect(checkSessionAge(undefined, undefined, now).ok).toBe(true);
  });
  it('asks for a re-check by level', () => {
    expect(needsRecheck('L3', 'change_alert_routing')).toBe(true);
    expect(needsRecheck('L2', 'mark_stolen')).toBe(true);
    expect(needsRecheck('L2', 'change_alert_routing')).toBe(false);
    expect(needsRecheck('L1', 'mark_stolen')).toBe(false);
    expect(needsRecheck('AUDITOR', 'export_evidence')).toBe(true);
  });
  it('accepts an MFA within the last 5 minutes', () => {
    expect(recheckSatisfied(now - 60, now)).toBe(true);
    expect(recheckSatisfied(now - 600, now)).toBe(false);
    expect(recheckSatisfied(undefined, now)).toBe(false);
  });
});
