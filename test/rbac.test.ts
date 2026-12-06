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
    expect(defaultSettings('FL').watchlistEnabled).toBe(false);
  });

  it('blocks face matching and the watchlist in Illinois', () => {
    const il = { region: 'IL', format: 'standard' as const, settings: defaultSettings('IL') };
    expect(() => applySettingsPatch(il, { faceMode: 'match' })).toThrow(/IL/);
    expect(() => applySettingsPatch(il, { watchlistEnabled: true })).toThrow(/IL/);
  });

  it('validates the rest', () => {
    const fl = { region: 'FL', format: 'standard' as const, settings: defaultSettings('FL') };
    expect(() => applySettingsPatch(fl, { watchlistEnabled: true })).toThrow(/match/);
    expect(applySettingsPatch(fl, { faceMode: 'match', watchlistEnabled: true }).watchlistEnabled).toBe(true);
    expect(() => applySettingsPatch(fl, { customerAlertsEnabled: true })).toThrow(/large-format/);
    expect(() => applySettingsPatch(fl, { decisionWindowHours: 100 })).toThrow(/72/);
    expect(applySettingsPatch({ ...fl, format: 'large' }, { customerAlertsEnabled: true }).customerAlertsEnabled).toBe(true);
  });
});
