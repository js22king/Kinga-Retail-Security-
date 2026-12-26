import { describe, expect, it } from 'vitest';
import { authorize, canAccessStore, canGrant, hasPermission, visibleStores, type Principal } from '../src/domain/rbac.js';
import { applySettingsPatch, defaultSettings } from '../src/domain/store.js';

const store = (storeId: string, orgId = 'acme') => ({ storeId, orgId });
const who = (roles: Principal['roles'], stores: string[] = [], orgId: string | undefined = 'acme'): Principal => ({ sub: 'u', orgId, roles, stores });

describe('multi-store access', () => {
  it('keeps tenants apart', () => {
    expect(canAccessStore(who(['org_admin']), store('s1', 'other'))).toBe(false);
    expect(canAccessStore(who(['monitor'], ['*']), store('s1', 'other'))).toBe(false);
    expect(canAccessStore(who(['platform_admin'], [], undefined), store('s1', 'other'))).toBe(true);
  });

  it('org-wide roles see every store; scoped roles see their stores', () => {
    expect(canAccessStore(who(['org_admin']), store('s9'))).toBe(true);
    expect(canAccessStore(who(['store_manager'], ['s1']), store('s1'))).toBe(true);
    expect(canAccessStore(who(['store_manager'], ['s1']), store('s2'))).toBe(false);
    expect(canAccessStore(who(['regional_manager'], ['s1', 's2']), store('s2'))).toBe(true);
    expect(canAccessStore(who(['monitor'], ['*']), store('s7'))).toBe(true);
    expect(visibleStores(who(['regional_manager'], ['s1', 's3']), [store('s1'), store('s2'), store('s3')]).map((s) => s.storeId)).toEqual(['s1', 's3']);
  });

  it('grants permissions by role', () => {
    expect(hasPermission(who(['staff']), 'module:assign')).toBe(true);
    expect(hasPermission(who(['staff']), 'inventory:upload')).toBe(false);
    expect(hasPermission(who(['staff']), 'analytics:read')).toBe(false);
    expect(hasPermission(who(['monitor']), 'incident:decide')).toBe(true);
    expect(hasPermission(who(['org_admin']), 'incident:decide')).toBe(false);
    expect(hasPermission(who(['org_admin']), 'audit:read')).toBe(true);
    expect(hasPermission(who(['regional_manager']), 'audit:read')).toBe(false);
    expect(() => authorize(who(['staff'], ['s1']), 'module:assign', store('s2'))).toThrow(/store/);
    expect(() => authorize(who(['staff'], ['s1']), 'store:update', store('s1'))).toThrow(/permission/);
  });

  it('org admins cannot grant platform admin', () => {
    expect(canGrant(who(['org_admin']), ['monitor', 'staff'])).toBe(true);
    expect(canGrant(who(['org_admin']), ['platform_admin'])).toBe(false);
    expect(canGrant(who(['store_manager']), ['staff'])).toBe(false);
    expect(canGrant(who(['platform_admin'], [], undefined), ['platform_admin'])).toBe(true);
    expect(canGrant(who(['org_admin']), ['root'])).toBe(false);
  });
});

describe('store settings', () => {
  it('defaults face mode off where the law requires review', () => {
    expect(defaultSettings('IL').faceMode).toBe('off');
    expect(defaultSettings('TX').faceMode).toBe('off');
    expect(defaultSettings('FL').faceMode).toBe('capture');
    expect('watchlistEnabled' in defaultSettings('FL')).toBe(false);
  });

  it('refuses facial recognition and watchlists in every state', () => {
    for (const region of ['IL', 'FL']) {
      const store = { region, format: 'standard' as const, settings: defaultSettings(region) };
      expect(() => applySettingsPatch(store, { faceMode: 'match' as never })).toThrow(/privacy/);
      expect(() => applySettingsPatch(store, { watchlistEnabled: true } as never)).toThrow(/privacy/);
    }
  });

  it('drops a legacy watchlistEnabled flag on save', () => {
    const fl = { region: 'FL', format: 'standard' as const, settings: { ...defaultSettings('FL'), watchlistEnabled: false } as never };
    expect('watchlistEnabled' in applySettingsPatch(fl, { watchlistEnabled: false } as never)).toBe(false);
  });

  it('validates the rest', () => {
    const fl = { region: 'FL', format: 'standard' as const, settings: defaultSettings('FL') };
    expect(() => applySettingsPatch(fl, { customerAlertsEnabled: true })).toThrow(/large-format/);
    expect(() => applySettingsPatch(fl, { decisionWindowHours: 100 })).toThrow(/72/);
    expect(applySettingsPatch({ ...fl, format: 'large' }, { customerAlertsEnabled: true }).customerAlertsEnabled).toBe(true);
  });
});

import { canUseWatchMode, clearanceOf, hasClearance } from '../src/domain/rbac.js';

describe('clearance levels', () => {
  it('maps roles onto the L1 to L5 ladder, taking the highest', () => {
    expect(clearanceOf(['staff'])).toBe('L1');
    expect(clearanceOf(['staff', 'monitor'])).toBe('L2');
    expect(clearanceOf(['store_manager'])).toBe('L3');
    expect(clearanceOf(['regional_manager'])).toBe('L4');
    expect(clearanceOf(['org_admin'])).toBe('L5');
    expect(clearanceOf(['police'])).toBe('LE');
    expect(clearanceOf(['auditor'])).toBe('AUDITOR');
    expect(clearanceOf([])).toBeUndefined();
  });

  it('keeps law enforcement and auditors off the ladder and out of Watch Mode', () => {
    expect(hasClearance(['police'], 'L1')).toBe(false);
    expect(canUseWatchMode(['auditor'])).toBe(false);
    expect(canUseWatchMode(['staff'])).toBe(false);
    expect(canUseWatchMode(['monitor'])).toBe(true);
  });

  it('gives auditors read-only audit access', () => {
    const auditor: Principal = { sub: 'a', orgId: 'o1', roles: ['auditor'], stores: [] };
    expect(hasPermission(auditor, 'audit:read')).toBe(true);
    expect(hasPermission(auditor, 'incident:read')).toBe(false);
  });
});
