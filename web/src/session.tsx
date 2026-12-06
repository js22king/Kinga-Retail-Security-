// Who is signed in. With a real backend, the Cognito ID token's claims decide
// the role and store scope; in mock mode a role switcher in the header lets
// you preview each role's view.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { setSession, usingMock } from './api/client';
import type { Role } from './api/types';

export interface Session { name: string; role: Role; orgId: string; storeIds: string[]; }

const ALL_STORES = ['st-101', 'st-102', 'st-203'];
const DEMO: Record<Role, Session> = {
  administrator: { name: 'Avery Stone', role: 'administrator', orgId: 'org-1', storeIds: ALL_STORES },
  regional_manager: { name: 'Morgan Lee', role: 'regional_manager', orgId: 'org-1', storeIds: ['st-101', 'st-102'] },
  store_operator: { name: 'Jordan Ortiz', role: 'store_operator', orgId: 'org-1', storeIds: ['st-101'] },
};

export const ROLE_LABEL: Record<Role, string> = {
  administrator: 'Administrator',
  regional_manager: 'Regional manager',
  store_operator: 'Store operator',
};

/** Maps backend Cognito groups onto the three dashboard roles. */
export function roleFromGroups(groups: string[]): Role {
  if (groups.some((g) => g === 'org_admin' || g === 'platform_admin')) return 'administrator';
  if (groups.includes('regional_manager')) return 'regional_manager';
  return 'store_operator';
}

function fromToken(token: string): Session | null {
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const stores = String(claims['custom:stores'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return {
      name: claims.name ?? claims.email ?? claims['cognito:username'] ?? 'User',
      role: roleFromGroups(claims['cognito:groups'] ?? []),
      orgId: claims['custom:orgId'] ?? '',
      storeIds: stores,
    };
  } catch {
    return null;
  }
}

interface Ctx { session: Session; setDemoRole: (r: Role) => void; can: (what: Capability) => boolean; }
export type Capability = 'admin' | 'analytics' | 'manageUsers' | 'confirmStolen' | 'tagModules';

const SessionCtx = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const token = localStorage.getItem('kinga-token');
  const real = !usingMock && token ? fromToken(token) : null;
  const [demoRole, setDemoRole] = useState<Role>(() => (localStorage.getItem('kinga-demo-role') as Role) || 'administrator');
  const session = real ?? DEMO[demoRole];

  useEffect(() => {
    setSession({ token: real ? token : null, orgId: session.orgId, role: session.role });
    localStorage.setItem('kinga-demo-role', demoRole);
  }, [session.orgId, session.role, demoRole, real, token]);
  // Set synchronously too, so the very first fetch uses the right role.
  setSession({ token: real ? token : null, orgId: session.orgId, role: session.role });

  const value = useMemo<Ctx>(() => ({
    session,
    setDemoRole,
    can: (what) => {
      const r = session.role;
      switch (what) {
        case 'admin': return r === 'administrator' || r === 'regional_manager';
        case 'manageUsers': return r === 'administrator';
        case 'analytics': return r !== 'store_operator';
        case 'confirmStolen': return r === 'store_operator';
        case 'tagModules': return true;
      }
    },
  }), [session]);
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useSession() {
  const c = useContext(SessionCtx);
  if (!c) throw new Error('useSession outside provider');
  return c;
}
