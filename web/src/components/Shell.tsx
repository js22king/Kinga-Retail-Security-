import { NavLink, Link, Outlet } from 'react-router-dom';
import { useTheme, useData } from '../hooks';
import { DEMO_LABEL, ROLE_LABEL, useSession, type DemoKey } from '../session';
import { api, usingMock } from '../api/client';
import AlertCenter from './AlertCenter';
import { GROUP_LABEL, type Group } from '../rbac';
import { IconCamera, IconDashboard, IconMap, IconModule, IconMoon, IconSettings, IconSun, IconVault } from './icons';

function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const dark = theme === 'dark';
  return (
    <button className="theme-toggle" onClick={toggle} role="switch" aria-checked={dark} aria-label="Dark mode">
      <span className="knob">{dark ? <IconMoon /> : <IconSun />}</span>
      <span>{dark ? 'Dark' : 'Light'}</span>
    </button>
  );
}

function Header() {
  const { session, demoKey, setDemoRole, signOut } = useSession();
  return (
    <header className="app-header">
      <Link to="/" className="brand" aria-label="Kinga Retail Security home">
        <span className="brand-mark">K</span>
        <span className="brand-name">Kinga<small>Retail Security</small></span>
      </Link>
      <span className="header-spacer" />
      <div className="header-meta">
        {!usingMock && (
          <button className="btn btn-sm btn-ghost" onClick={signOut} title={session.email}>Sign out</button>
        )}
        {usingMock ? (
          <label className="row small" style={{ gap: 6 }}>
            <span className="sr-only">Preview as role</span>
            <select value={demoKey} onChange={(e) => setDemoRole(e.target.value as DemoKey)} style={{ minHeight: 36, width: 'auto' }} title="Preview the dashboard as each role (demo data)">
              {(Object.keys(DEMO_LABEL) as DemoKey[]).map((r) => <option key={r} value={r}>{DEMO_LABEL[r]}</option>)}
            </select>
          </label>
        ) : (
          <span className="chip chip-accent" title={session.groups.map((g) => GROUP_LABEL[g as Group] ?? g).join(', ')}>{session.name.split(' ')[0]} · {ROLE_LABEL[session.role]}</span>
        )}
        <ThemeToggle />
      </div>
    </header>
  );
}

function BottomNav() {
  const { session } = useSession();
  const { data: incidents } = useData(() => api.incidents(session.storeIds), [session.role], 15000);
  const unacked = incidents?.filter((i) => !i.acknowledged && ['open', 'identifying', 'tracking'].includes(i.state)).length ?? 0;
  const items = [
    { to: '/', label: 'Dashboard', icon: <IconDashboard />, end: true, badge: unacked },
    { to: '/map', label: 'Store map', icon: <IconMap /> },
    { to: '/cameras', label: 'Cameras', icon: <IconCamera /> },
    { to: '/modules', label: 'Modules', icon: <IconModule /> },
    { to: '/evidence', label: 'Evidence', icon: <IconVault /> },
    { to: '/settings', label: 'Settings', icon: <IconSettings /> },
  ];
  // Light haptic tick on supported phones (Android Chrome); a no-op elsewhere.
  const haptic = () => { try { navigator.vibrate?.(12); } catch { /* unsupported */ } };
  return (
    <nav className="bottom-nav" aria-label="Primary">
      {items.map((i) => (
        <NavLink key={i.to} to={i.to} end={i.end} onClick={haptic}>
          {i.icon}
          <span>{i.label}</span>
          {i.badge ? <span className="nav-badge" aria-label={`${i.badge} unacknowledged`}>{i.badge}</span> : null}
        </NavLink>
      ))}
    </nav>
  );
}

export default function Shell() {
  return (
    <>
      <Header />
      <main className="main">
        {usingMock && (
          <div className="banner" role="note">
            <span className="chip chip-accent">Demo data</span>
            <span className="small">No backend URL is set, so this preview runs on sample data. Set VITE_API_URL to connect the live API.</span>
          </div>
        )}
        <Outlet />
      </main>
      <AlertCenter />
      <BottomNav />
    </>
  );
}
