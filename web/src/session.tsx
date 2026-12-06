// Who is signed in, and what they may do. With a backend, the session comes
// from Cognito plus GET /me (roles = Cognito groups, store scope, org). In demo
// mode a header switch previews each role. Permissions mirror the backend's
// grants in ./rbac; the backend still enforces every request.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, setSession, usingMock } from './api/client';
import type { Role } from './api/types';
import { authConfigured, claimsOf, idToken, signOut as cognitoSignOut } from './auth';
import { permissionsOf, type Permission } from './rbac';
import SignIn from './pages/SignIn';

export interface Session { name: string; email?: string; role: Role; groups: string[]; orgId: string; storeIds: string[] }

const ALL_STORES = ['st-101', 'st-102', 'st-203'];
export type DemoKey = Role | 'staff';
export const DEMO_LABEL: Record<DemoKey, string> = {
  administrator: 'Administrator', regional_manager: 'Regional manager', store_operator: 'Store operator', staff: 'Floor staff',
};
const DEMO: Record<DemoKey, Session> = {
  administrator: { name: 'Avery Stone', role: 'administrator', groups: ['org_admin'], orgId: 'org-1', storeIds: ALL_STORES },
  regional_manager: { name: 'Morgan Lee', role: 'regional_manager', groups: ['regional_manager'], orgId: 'org-1', storeIds: ['st-101', 'st-102'] },
  store_operator: { name: 'Jordan Ortiz', role: 'store_operator', groups: ['store_manager', 'staff', 'monitor'], orgId: 'org-1', storeIds: ['st-101'] },
  staff: { name: 'Sam Patel', role: 'store_operator', groups: ['staff'], orgId: 'org-1', storeIds: ['st-101'] },
};

export const ROLE_LABEL: Record<Role, string> = {
  administrator: 'Administrator',
  regional_manager: 'Regional manager',
  store_operator: 'Store operator',
};

/** Maps backend Cognito groups onto the three dashboard views. */
export function roleFromGroups(groups: string[]): Role {
  if (groups.some((g) => g === 'org_admin' || g === 'platform_admin')) return 'administrator';
  if (groups.includes('regional_manager')) return 'regional_manager';
  return 'store_operator';
}

export type Capability =
  | 'admin' | 'analytics' | 'manageUsers' | 'confirmStolen' | 'tagModules' | 'uploadInventory'
  | 'decideIncidents' | 'editStores' | 'viewEvidence';

const NEEDS: Record<Capability, Permission[]> = {
  admin: ['store:update', 'analytics:read'], // any of
  analytics: ['analytics:read'],
  manageUsers: ['user:manage'],
  editStores: ['store:update'],
  confirmStolen: ['incident:decide'],
  decideIncidents: ['incident:decide'],
  tagModules: ['module:assign'],
  uploadInventory: ['inventory:upload'],
  viewEvidence: ['incident:read'],
};

interface Ctx { session: Session; demoKey: DemoKey; setDemoRole: (r: DemoKey) => void; can: (what: Capability) => boolean; signOut: () => void }
const SessionCtx = createContext<Ctx | null>(null);

async function loadRealSession(): Promise<Session | null> {
  const token = await idToken();
  if (!token) return null;
  const claims = claimsOf(token);
  const me = await api.me();
  setSession({ orgId: me.orgId ?? undefined });
  let storeIds = me.stores;
  const orgWide = me.roles.some((r) => r === 'org_admin' || r === 'security_admin');
  if (orgWide || storeIds.includes('*')) storeIds = (await api.stores()).map((s) => s.id);
  else await api.stores().catch(() => []); // warms store names
  return {
    name: String(claims.name ?? claims.email ?? 'User'),
    email: claims.email as string | undefined,
    role: roleFromGroups(me.roles),
    groups: me.roles,
    orgId: me.orgId ?? '',
    storeIds,
  };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [demoRole, setDemoRole] = useState<DemoKey>(() => { const k = localStorage.getItem('kinga-demo-role') as DemoKey; return k in DEMO ? k : 'administrator'; });
  const [real, setReal] = useState<Session | null>(null);
  const [state, setState] = useState<'loading' | 'signedOut' | 'ready'>(usingMock ? 'ready' : 'loading');
  const [error, setError] = useState<string | null>(null);

  const signOut = useCallback(() => { cognitoSignOut(); setReal(null); setState('signedOut'); }, []);
  const refresh = useCallback(async () => {
    try {
      const s = await loadRealSession();
      setReal(s); setState(s ? 'ready' : 'signedOut'); setError(null);
    } catch (e) {
      setError((e as Error).message); setState('signedOut');
    }
  }, []);

  useEffect(() => {
    setSession({ onUnauthorized: () => { if (!usingMock) signOut(); } });
    if (!usingMock) refresh();
  }, [refresh, signOut]);

  const session = usingMock ? DEMO[demoRole] : real;
  if (session) setSession({ orgId: session.orgId, role: session.role });
  useEffect(() => { if (usingMock) localStorage.setItem('kinga-demo-role', demoRole); }, [demoRole]);

  const value = useMemo<Ctx | null>(() => {
    if (!session) return null;
    const perms = permissionsOf(session.groups);
    return {
      session,
      demoKey: demoRole,
      setDemoRole,
      signOut,
      can: (what) => NEEDS[what].some((p) => perms.has(p)),
    };
  }, [session, signOut, demoRole]);

  if (!usingMock && !authConfigured) {
    return <div className="main"><div className="banner error">Sign-in is not configured. Set VITE_USER_POOL_ID and VITE_USER_POOL_CLIENT_ID from the stack outputs.</div></div>;
  }
  if (state === 'loading') return <div className="empty" style={{ paddingTop: '30vh' }}>Loading…</div>;
  if (state === 'signedOut' || !value) return <SignIn onSignedIn={refresh} error={error} />;
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useSession() {
  const c = useContext(SessionCtx);
  if (!c) throw new Error('useSession outside provider');
  return c;
}
