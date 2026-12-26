// App shell: sticky header, five-tab bottom bar (left rail above 1280 px), avatar menu, demo bar.
// Wireframe gap fixes: no header bell (the Alerts tab owns the bell), theme toggle moves into the
// avatar menu on phones under 400 px, store number only on small phones, pulse icon for Alarm.
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { CLEARANCE_LABEL, STATUS, STORES, isOpen, lvl, type Clearance, type Scenario } from './model';
import { useKinga } from './store';
import { useSession } from '../session';
import { Chip, I } from './ui';

function useTheme() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'dark');
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('kinga-theme', theme); }, [theme]);
  return [theme, () => setTheme(theme === 'dark' ? 'light' : 'dark')] as const;
}

export default function Shell() {
  const k = useKinga();
  const { signOut, setDemoRole } = useSession();
  const [theme, toggle] = useTheme();
  const [menu, setMenu] = useState(false);
  const [store, setStore] = useState(STORES[0]!.id);
  const [storeOpen, setStoreOpen] = useState(false);
  const loc = useLocation();
  const nav = useNavigate();
  const L = lvl(k.clearance);
  const st = STATUS[k.status];
  const inc = k.openIncidents[0];
  const watch = loc.pathname.startsWith('/watch');

  // Keep the older pages (devices, store map editor, evidence locker) on a matching permission set.
  useEffect(() => { if (k.demo) setDemoRole(L >= 4 ? 'administrator' : L === 3 ? 'store_operator' : 'staff'); }, [L, k.demo, setDemoRole]);
  useEffect(() => { setMenu(false); setStoreOpen(false); }, [loc.pathname]);
  // Law enforcement gets the one-screen Case view instead of the bar.
  useEffect(() => { if (k.clearance === 'LE' && !['/case', '/security', '/about', '/terms'].includes(loc.pathname)) nav('/case', { replace: true }); }, [k.clearance, loc.pathname, nav]);
  useEffect(() => { document.title = k.status === 'alarm' ? `(${k.openIncidents.length}) Alarm · Kinga` : 'Kinga Retail Security'; }, [k.status, k.openIncidents.length]);

  const openAlerts = k.alerts.filter((a) => isOpen(a.state)).length;
  const exceptions = k.shipments.filter((s) => s.state === 'Exception').length;
  const tabs = [
    { to: '/', label: 'Home', icon: 'house' as const, show: k.clearance !== 'LE', badge: null },
    { to: '/live', label: 'Live', icon: 'camera' as const, show: L >= 1, badge: inc ? <i className="dot" /> : null },
    { to: '/alerts', label: 'Alerts', icon: 'bell' as const, show: L >= 1, badge: openAlerts ? <i className="bdg">{openAlerts}</i> : null },
    { to: '/shipments', label: 'Shipments', icon: 'truck' as const, show: L >= 1, badge: exceptions ? <i className="bdg">{exceptions}</i> : null },
    { to: '/access', label: 'Access', icon: 'key' as const, show: L >= 3 || k.clearance === 'AUDITOR', badge: <i className="dot" /> },
  ].filter((t) => t.show);

  if (watch) return <div className="app watch-mode"><Outlet />{k.toast && <div className="ktoast" role="status">{k.toast}</div>}</div>;

  return (
    <div className="app">
      {k.demo && <DemoBar />}
      <header className="hd">
        <div className="hl">
          <Link to="/" className="logo" aria-label="Kinga home">K</Link>
          <button className="store" onClick={() => setStoreOpen(!storeOpen)} aria-expanded={storeOpen} aria-label="Switch store">
            <span className="store-long">{STORES.find((s) => s.id === store)!.name}</span><span className="store-short">{store}</span><I n="down" s={14} />
          </button>
          {storeOpen && <div className="pop store-pop">{STORES.map((s) => <button key={s.id} onClick={() => { setStore(s.id); setStoreOpen(false); }} className={s.id === store ? 'on' : ''}>{s.name}</button>)}</div>}
        </div>
        <Link to={k.status === 'alarm' && L >= 1 ? '/alerts' : '/'} className="hc"><Chip tone={st.tone} icon={st.icon} pulse={k.status === 'alarm'} big>{st.label}</Chip></Link>
        <div className="hr">
          <button className="hb theme-wide" onClick={toggle} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}><I n={theme === 'dark' ? 'sun' : 'moon'} /></button>
          {inc && L >= 2 && <button className="hb watch" onClick={() => nav(`/watch/${inc.id}`)} aria-label="Open Watch Mode"><I n="eye" /></button>}
          <button className="hb av" onClick={() => setMenu(!menu)} aria-expanded={menu} aria-label="Account menu">{k.user.initials}</button>
        </div>
        {menu && (
          <div className="pop menu">
            <div className="menu-h"><b>{k.user.name}</b><span className="mut ksmall">{CLEARANCE_LABEL[k.clearance]}</span></div>
            {(L >= 2 || k.clearance === 'AUDITOR') && <Link to="/reports"><I n="chart" />Reports</Link>}
            {L >= 3 && <Link to="/admin"><I n="gear" />Admin console</Link>}
            <Link to="/settings"><I n="user" />Settings</Link>
            <Link to="/security"><I n="fingerprint" />Security (MFA, sessions)</Link>
            <Link to="/about"><I n="info" />About Kinga</Link>
            <button onClick={toggle}><I n={theme === 'dark' ? 'sun' : 'moon'} />{theme === 'dark' ? 'Light mode' : 'Dark mode'}</button>
            <button onClick={signOut}><I n="logout" />Sign out</button>
          </div>
        )}
      </header>
      {inc && L >= 2 && !loc.pathname.startsWith('/alerts/') && (
        <Link to={`/alerts/${inc.id}`} className="kbanner"><I n="pulse" s={16} /><b>Critical:</b> {inc.title}, {inc.zone}. {inc.state === 'New' ? 'Not yet acknowledged.' : inc.state}</Link>
      )}
      <main className="kmain" id="main"><Outlet /></main>
      {k.clearance !== 'LE' && (
        <nav className="bar" aria-label="Main">
          {tabs.map((t) => (
            <NavLink key={t.to} to={t.to} end={t.to === '/'} className={({ isActive }) => (isActive || (t.to === '/alerts' && loc.pathname.startsWith('/alerts')) ? 'on' : '')}>
              <span className="bi"><I n={t.icon} s={24} />{t.badge}</span>{t.label}
            </NavLink>
          ))}
        </nav>
      )}
      {k.toast && <div className="ktoast" role="status">{k.toast}</div>}
    </div>
  );
}

function DemoBar() {
  const k = useKinga();
  const [open, setOpen] = useState(false);
  const scen: [Scenario, string][] = [['armed', 'Armed'], ['degraded', 'Degraded'], ['alarm', 'Alarm'], ['offline', 'Offline']];
  const roles: Clearance[] = ['L1', 'L2', 'L3', 'L4', 'L5', 'AUDITOR', 'LE'];
  return (
    <div className={`demo ${open ? 'open' : ''}`}>
      <button className="demo-t" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="demo-k">Demo</span><span>Sample data · {STATUS[k.scenario].label} · {k.clearance}</span><I n={open ? 'chev' : 'down'} s={14} />
      </button>
      {open && (
        <div className="demo-b">
          <div><label>Store state</label><div className="kseg">{scen.map(([v, t]) => <button key={v} className={k.scenario === v ? 'on' : ''} onClick={() => k.setScenario(v)}>{t}</button>)}</div></div>
          <div><label>Signed in as</label><div className="kseg">{roles.map((r) => <button key={r} className={k.clearance === r ? 'on' : ''} onClick={() => k.setClearance(r)}>{CLEARANCE_LABEL[r]}</button>)}</div></div>
          <div><label>Watch Mode cases</label><div className="kseg">
            <button className={k.sim.subjectLost ? 'on' : ''} onClick={() => k.setSim({ ...k.sim, subjectLost: !k.sim.subjectLost })}>Subject lost</button>
            <button className={k.sim.recordingUnavailable ? 'on' : ''} onClick={() => k.setSim({ ...k.sim, recordingUnavailable: !k.sim.recordingUnavailable })}>Recording unavailable</button>
            <button onClick={k.addSecondIncident}>Second incident</button>
            <Link to="/terms" className="segl">Onboarding gate</Link>
          </div></div>
          <p className="mut ksmall">No backend is connected, so this preview runs on sample data. Everything you click is simulated and written to the sample audit log.</p>
        </div>
      )}
    </div>
  );
}
