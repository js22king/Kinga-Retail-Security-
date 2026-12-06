// Mirrors the backend's role grants (src/domain/rbac.ts) so the UI only shows
// what the signed-in user may do. The backend still enforces every call.
export const GROUPS = ['platform_admin', 'org_admin', 'security_admin', 'monitor', 'regional_manager', 'store_manager', 'staff', 'police'] as const;
export type Group = (typeof GROUPS)[number];

export type Permission =
  | 'org:manage' | 'store:create' | 'store:update' | 'store:read' | 'user:manage' | 'module:register' | 'module:assign'
  | 'module:read' | 'inventory:upload' | 'inventory:read' | 'incident:read' | 'incident:decide' | 'incident:recover'
  | 'watchlist:manage' | 'analytics:read' | 'audit:read' | 'ota:manage' | 'transfer:manage';

const GRANTS: Record<Group, readonly Permission[]> = {
  platform_admin: ['org:manage', 'store:create', 'store:update', 'store:read', 'user:manage', 'module:register', 'module:read', 'inventory:read', 'analytics:read', 'audit:read', 'ota:manage'],
  org_admin: ['store:create', 'store:update', 'store:read', 'user:manage', 'module:register', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'analytics:read', 'audit:read', 'ota:manage', 'transfer:manage'],
  security_admin: ['store:read', 'watchlist:manage', 'incident:read'],
  monitor: ['store:read', 'module:read', 'inventory:read', 'incident:read', 'incident:decide', 'incident:recover'],
  regional_manager: ['store:read', 'transfer:manage', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'incident:recover', 'analytics:read'],
  store_manager: ['store:read', 'transfer:manage', 'module:assign', 'module:read', 'inventory:upload', 'inventory:read', 'incident:read', 'incident:recover', 'analytics:read'],
  staff: ['store:read', 'module:assign', 'module:read', 'inventory:read', 'incident:read', 'incident:recover'],
  police: ['incident:read', 'incident:recover'],
};

export function permissionsOf(groups: readonly string[]): Set<Permission> {
  return new Set(groups.flatMap((g) => GRANTS[g as Group] ?? []));
}

export const GROUP_LABEL: Record<Group, string> = {
  platform_admin: 'Platform admin', org_admin: 'Administrator', security_admin: 'Security admin', monitor: 'Monitor',
  regional_manager: 'Regional manager', store_manager: 'Store manager', staff: 'Staff', police: 'Police liaison',
};
