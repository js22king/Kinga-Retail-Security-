/**
 * Multi-store, role-based access.
 *
 *   Platform (Kinga) ─▶ Organization (retailer) ─▶ Store ─▶ modules, gateways, inventory, incidents
 *
 * Every user belongs to exactly one organization (custom:orgId) except platform admins. Roles come
 * from Cognito groups. Org-wide roles see every store in their organization; store-scoped roles see
 * only the stores listed in custom:stores ("*" = every store in the org, e.g. a central monitoring
 * center).
 */

export const ROLES = [
  'platform_admin', // Kinga operations: onboard retailers. Not grantable by org admins.
  'org_admin', // Retailer's central admin: stores, users, settings, inventory for every store.
  'security_admin', // Watchlist management (two-person rule enforced in that service).
  'monitor', // Incident monitor: confirm subject, false alarm, no theft, Stolen.
  'regional_manager', // Oversees a set of stores (custom:stores): analytics, incidents, inventory, modules.
  'store_manager', // Store-level admin: inventory, modules, staff, incident summaries.
  'staff', // Floor staff: tag/release modules, receive silent alerts, mark recovered.
  'police', // Law-enforcement liaison: read shared incidents, mark recovered.
] as const;

export type Role = (typeof ROLES)[number];

export const ORG_WIDE_ROLES: ReadonlySet<Role> = new Set(['org_admin', 'security_admin']);

export type Permission =
  | 'org:manage'
  | 'store:create'
  | 'store:update'
  | 'store:read'
  | 'user:manage'
  | 'module:register'
  | 'module:assign'
  | 'module:read'
  | 'inventory:upload'
  | 'inventory:read'
  | 'incident:read'
  | 'incident:decide'
  | 'incident:recover'
  | 'watchlist:manage'
  | 'analytics:read'
  | 'audit:read'
  | 'ota:manage'
  | 'transfer:manage';

const GRANTS: Record<Role, readonly Permission[]> = {
  platform_admin: ['org:manage', 'store:create', 'store:update', 'store:read', 'user:manage', 'module:register', 'module:read', 'inventory:read', 'analytics:read', 'audit:read', 'ota:manage'],
  org_admin: ['store:create', 'store:update', 'store:read', 'user:manage', 'module:register', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'analytics:read', 'audit:read', 'ota:manage', 'transfer:manage'],
  security_admin: ['store:read', 'watchlist:manage', 'incident:read'],
  monitor: ['store:read', 'module:read', 'inventory:read', 'incident:read', 'incident:decide', 'incident:recover'],
  regional_manager: ['store:read', 'transfer:manage', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'incident:recover', 'analytics:read'],
  store_manager: ['store:read', 'transfer:manage', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'incident:recover', 'analytics:read'],
  staff: ['store:read', 'module:assign', 'module:read', 'inventory:read', 'incident:read', 'incident:recover'],
  police: ['incident:read', 'incident:recover'],
};

export interface Principal {
  sub: string;
  /** Undefined only for platform admins. */
  orgId?: string;
  roles: Role[];
  /** Store ids, or "*" for every store in the org. */
  stores: string[];
}

export function isRole(r: string): r is Role {
  return (ROLES as readonly string[]).includes(r);
}

export function permissionsOf(roles: readonly Role[]): Set<Permission> {
  return new Set(roles.flatMap((r) => GRANTS[r]));
}

export function hasPermission(p: Principal, perm: Permission): boolean {
  return p.roles.some((r) => GRANTS[r].includes(perm));
}

/** True if the principal may act on the given store at all (tenant + store scope). */
export function canAccessStore(p: Principal, store: { storeId: string; orgId: string }): boolean {
  if (p.roles.includes('platform_admin')) return true;
  if (!p.orgId || p.orgId !== store.orgId) return false;
  if (p.roles.some((r) => ORG_WIDE_ROLES.has(r))) return true;
  return p.stores.includes('*') || p.stores.includes(store.storeId);
}

/** Stores in the org the principal may see, from the org's full store list. */
export function visibleStores<T extends { storeId: string; orgId: string }>(p: Principal, stores: readonly T[]): T[] {
  return stores.filter((s) => canAccessStore(p, s));
}

export function canAccessOrg(p: Principal, orgId: string): boolean {
  return p.roles.includes('platform_admin') || p.orgId === orgId;
}

/** Roles an admin may grant: org admins can grant anything except platform_admin. */
export function canGrant(granter: Principal, roles: readonly string[]): boolean {
  if (granter.roles.includes('platform_admin')) return roles.every(isRole);
  if (!granter.roles.includes('org_admin')) return false;
  return roles.every((r) => isRole(r) && r !== 'platform_admin');
}

export class AccessError extends Error {
  readonly status = 403 as const;
}

export function authorize(p: Principal, perm: Permission, store?: { storeId: string; orgId: string }) {
  if (!hasPermission(p, perm)) throw new AccessError(`missing permission ${perm}`);
  if (store && !canAccessStore(p, store)) throw new AccessError('not permitted for this store');
}
