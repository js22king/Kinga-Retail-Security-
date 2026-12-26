// Shipments, Access, Watch Mode, Admin console, Reports, Settings, Security, About, Terms gate and
// the law-enforcement Case view. PATENT PENDING. Kinga Retail Security.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ADMIN_AREAS, CLEARANCE_LABEL, DISCLAIMER, DISCLAIMER_VERSION, SEVERITY, TOS_CLAUSES, elapsed, fmtClock, isOpen, lvl, type Clearance } from './model';
import { adsAllowed, useKinga } from './store';
import { AdSlot, Blank, CamTile, Card, Chip, I, MfaSheet, Note, Sheet, StoreMap } from './ui';
import { Proximity } from './screens-main';
import { usingMock } from '../api/client';
import { pushApi, pushSupport, type PushDeviceView } from '../api/push';

export function Shipments() {
  const k = useKinga();
  const [q, setQ] = useState('');
  const [scan, setScan] = useState(false);
  if (k.clearance === 'AUDITOR' || k.clearance === 'LE') return <Blank icon="lock" title="Shipments is hidden for this role" />;
  const L = lvl(k.clearance);
  const list = k.shipments.filter((s) => (L === 1 ? s.mine : true) && (!q || `${s.id} ${s.from} ${s.to}`.toLowerCase().includes(q.toLowerCase())));
  const ex = list.find((s) => s.state === 'Exception');
  const tone = { 'In transit': 'steel', Delivered: 'ok', Exception: 'warn' } as const;
  return (
    <>
      <Proximity />
      <div className="krow between"><h2 className="h3">Shipments</h2>{L === 1 && <Chip tone="steel">My deliveries</Chip>}</div>
      <div className="stats three">
        <div className="stat"><b>{list.filter((s) => s.state === 'In transit').length}</b><span>In transit</span></div>
        <div className="stat"><b>{list.filter((s) => s.state === 'Delivered').length}</b><span>Delivered</span></div>
        <div className="stat t-warn"><b>{list.filter((s) => s.state === 'Exception').length}</b><span>Exception</span></div>
      </div>
      <div className="acts">
        <button className="kbtn pri" onClick={() => setScan(true)}><I n="scan" s={20} />Scan to receive</button>
        {L >= 3 ? <Link className="kbtn" to="/admin/devices"><I n="upload" s={20} />Upload inventory</Link> : <span />}
        <Link className="kbtn" to="/admin/devices"><I n="grid" s={20} />Pallet mode</Link>
      </div>
      <label className="search"><I n="search" s={18} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search item, module or SKU" aria-label="Search shipments" /></label>
      {ex && <Note tone="warn" icon="triangle"><b>{ex.id} exception:</b> {ex.note}</Note>}
      {list.map((s, i) => (
        <div key={s.id} style={{ display: 'contents' }}>
          <div className="shp"><b>{s.id}</b><Chip tone={tone[s.state]}>{s.state}</Chip><span className="mut">{s.from} → {s.to} · {s.modules} modules</span><span className="mut">{s.eta}</span></div>
          {i === 9 && adsAllowed(k) && k.thirdPartyAds && <AdSlot kind="row" />}
        </div>
      ))}
      <p className="mut ksmall">Transit mode keeps modules armed. A module that leaves the planned route or goes silent raises Transfer Misrouted or Transfer Overdue.</p>
      {scan && (
        <Sheet title="Scan to receive" onClose={() => setScan(false)}>
          <p className="mut">Point the camera at a pallet label or module QR. Missing modules are flagged as exceptions.</p>
          <form className="mfa-row" onSubmit={(e) => { e.preventDefault(); k.log('Received pallet', String(new FormData(e.currentTarget).get('code'))); k.say('Pallet checked in: 24 of 24 modules'); setScan(false); }}>
            <input name="code" className="input" placeholder="Or type a pallet or module ID" required aria-label="Pallet or module ID" />
            <button className="kbtn pri">Check in</button>
          </form>
        </Sheet>
      )}
    </>
  );
}

export function Access() {
  const k = useKinga();
  const [tab, setTab] = useState('users');
  const [edit, setEdit] = useState<string | null>(null);
  const [pending, setPending] = useState<null | (() => void)>(null);
  const [inviting, setInviting] = useState(false);
  const aud = k.clearance === 'AUDITOR';
  const L = lvl(k.clearance);
  if (!(L >= 3 || aud)) return <Blank icon="key" title="Access is hidden for this role">It is for L3+ admins and Auditors. Hidden tabs are a convenience; the server enforces every permission.</Blank>;
  const grantable = (['L1', 'L2', 'L3', 'L4'] as Clearance[]).filter((c) => lvl(c) < L);
  const reviewDue = true;
  return (
    <>
      <div className="krow between"><h2 className="h3">Access</h2>{aud ? <Chip tone="steel">Read-only</Chip> : <button className="kbtn pri sm" onClick={() => setInviting(true)}><I n="plus" s={16} />Invite</button>}</div>
      <div className="ktabs">{[['users', 'Users'], ['roles', 'Roles'], ['grants', 'Case grants'], ['audit', 'Audit log'], ['reviews', 'Reviews']].map(([v, t]) => <button key={v} className={tab === v ? 'on' : ''} onClick={() => setTab(v!)}>{t}{v === 'reviews' && reviewDue && <i className="dot-inline" />}</button>)}</div>
      {tab === 'users' && (
        <Card title="Users" right={<small className="mut">Store 0412 · {k.people.length}</small>}>
          {k.people.map((u) => (
            <div key={u.name} className="usr">
              <span className="ava">{u.initials}</span>
              <span><b>{u.name}</b><br /><span className="mut ksmall">MFA {u.mfa} · {u.last} · {u.stores}</span></span>
              {!aud && lvl(u.level) < L ? <button className="chipbtn" onClick={() => setEdit(u.name)}><Chip tone={u.mfa === 'Not set' ? 'warn' : 'steel'}>{u.level}</Chip></button> : <Chip tone={u.mfa === 'Not set' ? 'warn' : 'steel'}>{u.level}</Chip>}
            </div>
          ))}
          <p className="mut ksmall">You can grant levels below your own. MFA resets need a second admin.</p>
        </Card>
      )}
      {tab === 'roles' && (
        <Card title="What each level can do">
          <div className="scroll"><table className="tbl"><thead><tr><th>Permission</th><th>L5</th><th>L4</th><th>L3</th><th>L2</th><th>L1</th><th>LE</th><th>Aud.</th></tr></thead><tbody>
            {[['Live video, Watch Mode', 'Yes', 'Yes', 'Yes', 'Yes', 'Map only', 'Shared', 'No'], ['Acknowledge', 'Yes', 'Yes', 'Yes', 'Yes', 'Yes', 'No', 'No'], ['Stolen or false alarm', 'Yes', 'Yes', 'Yes', 'Yes', 'No', 'No', 'No'], ['Export or share', 'Yes', 'Yes', 'Yes', 'No', 'No', 'Bundle', 'No'], ['Manage users', 'Yes', 'To L3', 'To L2', 'No', 'No', 'No', 'No'], ['Retention, security', '2-person', 'No', 'No', 'No', 'No', 'No', 'No'], ['Audit log', 'All', 'Region', 'Store', 'No', 'No', 'Own', 'All']].map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{c}</td>)}</tr>)}
          </tbody></table></div>
        </Card>
      )}
      {tab === 'grants' && (
        <Card title="Case grants" right={<small className="mut">law enforcement</small>}>
          {k.grants.length ? <div className="lst">{k.grants.map((g) => <div key={g.caseNo}><span><b>Case {g.caseNo}</b><br /><span className="mut ksmall">{g.officer} · {g.incident} · expires {g.expires}</span></span>{!aud && <button className="kbtn sm danger" onClick={() => k.revokeGrant(g.caseNo)}>Revoke</button>}</div>)}</div> : <p className="mut">No active case grants.</p>}
        </Card>
      )}
      {tab === 'audit' && (
        <Card title="Audit log" right={<button className="kbtn sm" onClick={() => setPending(() => () => { const csv = ['time,actor,level,action,target,allowed', ...k.audit.map((e) => [new Date(e.at).toISOString(), e.actor, e.level, e.action, e.target, e.allowed].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(','))].join('\n'); const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); const a = document.createElement('a'); a.href = url; a.download = 'kinga-audit.csv'; a.click(); k.log('Exported audit log', 'CSV'); })}><I n="download" s={16} />Export</button>}>
          {k.audit.slice(0, 30).map((e, i) => <div key={i} className={`ev t-${e.allowed ? 'steel' : 'bad'}`}><span className="t">{fmtClock(e.at)}</span><i /><b>{e.actor} ({e.level}) {e.action.toLowerCase()}: {e.target}{!e.allowed && <Chip tone="bad">Denied</Chip>}</b></div>)}
          <p className="mut ksmall">Immutable: hash-chained, checked hourly, stored with Object Lock for 7 years. Filter by person, store, action and date; export as CSV or signed PDF.</p>
        </Card>
      )}
      {tab === 'reviews' && (
        <>
          <Note tone="bad" icon="key"><b>Quarterly access review due Dec 20.</b> Confirm each user still needs their level.</Note>
          <Card title="Access review">{k.people.map((u) => <label key={u.name} className="check"><input type="checkbox" disabled={aud} onChange={(e) => e.target.checked && k.log('Confirmed in access review', u.name)} />{u.name} · {u.level}</label>)}</Card>
        </>
      )}
      {edit && (
        <Sheet title={`Change ${edit}'s level`} onClose={() => setEdit(null)}>
          {grantable.map((c) => <button key={c} className="kbtn w left" onClick={() => { const who = edit; setEdit(null); setPending(() => () => k.setLevel(who, c)); }}>{CLEARANCE_LABEL[c]}</button>)}
        </Sheet>
      )}
      {inviting && (
        <Sheet title="Invite a user" onClose={() => setInviting(false)}>
          <form className="form" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); const name = String(f.get('name')); const level = f.get('level') as Clearance; setInviting(false); setPending(() => () => k.invite(name, level)); }}>
            <label>Name<input className="input" name="name" required /></label>
            <label>Email or username<input className="input" name="email" required /></label>
            <label>Level<select className="input" name="level">{grantable.map((c) => <option key={c} value={c}>{CLEARANCE_LABEL[c]}</option>)}</select></label>
            <button className="kbtn pri w">Send invite</button>
          </form>
        </Sheet>
      )}
      {pending && <MfaSheet action="This change" onClose={() => setPending(null)} onDone={() => { pending(); setPending(null); }} />}
    </>
  );
}

export function WatchMode() {
  const { id } = useParams();
  const k = useKinga();
  const nav = useNavigate();
  const [sheet, setSheet] = useState<null | 'stolen' | 'false' | 'share'>(null);
  const [expanded, setExpanded] = useState(false);
  const a = k.alerts.find((x) => x.id === id);
  useEffect(() => { if (a && lvl(k.clearance) >= 2) k.log('Entered Watch Mode', a.id); return () => { if (a) k.log('Exited Watch Mode', a.id); }; /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [a?.id]);
  if (lvl(k.clearance) < 2) {
    return <div className="wm-page"><Blank icon="eye" title={k.clearance === 'L1' ? 'L1 associates never see Watch Mode' : 'Watch Mode is not available to this role'}>{k.clearance === 'L1' && 'You get the proximity notice instead: keep your distance and do not approach.'}<Link to="/" className="kbtn">Back to Home</Link></Blank></div>;
  }
  if (!a || !isOpen(a.state)) {
    return <div className="wm-page"><Blank icon="eye" title="Watch Mode closed">Watch Mode is only available while an incident is Open or Tracking, and it closes itself when the incident ends.<Link to="/alerts" className="kbtn">Back to Alerts</Link></Blank></div>;
  }
  const other = k.openIncidents.find((x) => x.id !== a.id);
  const tl = [...a.timeline].reverse();
  const cam = k.sim.recordingUnavailable ? 'norec' : 'live';
  const handoff = a.timeline.some((t) => t.text.includes('Exit 2')) ? 'CAM 09 · Exit 2 · AI handoff' : `${a.camera ?? 'CAM'} · ${a.zone}`;
  const next = a.timeline.some((t) => t.text.includes('lot')) ? 'Next: CAM 14 · Lot' : 'Next: CAM 09 · Exit 2';
  return (
    <div className="wm">
      {!k.disclaimerAccepted && (
        <div className="sheet-wrap"><div className="dim" /><div className="sheet">
          <h3>Before you watch</h3>
          <p>Watch Mode shows live video and location for one alarm event. Use it only to observe and report.</p>
          <ul>{DISCLAIMER.map((d) => <li key={d}>{d}</li>)}</ul>
          <button className="kbtn pri w" onClick={k.acceptDisclaimer}>I understand</button>
          <button className="kbtn w" onClick={() => nav(-1)}>Not now</button>
          <p className="mut ksmall center">Shown once per shift · disclaimer {DISCLAIMER_VERSION}</p>
        </div></div>
      )}
      {other && <button className="wm-banner" onClick={() => nav(`/watch/${other.id}`)}><I n="pulse" s={16} />New Critical: {other.title}, {other.zone}. Tap to switch.</button>}
      <div className="wt">
        <Chip tone="bad" icon="pulse" pulse>{a.displayId}</Chip>
        <b className="grow">{a.title} · {a.zone}</b>
        <span className="tm">{elapsed(a.at, k.now)}</span>
      </div>
      <div className="main-cam">
        <CamTile label={handoff} mode={cam} clock={fmtClock(k.now)} badge={<span className="livechip auto">AUTO-TRACKING</span>} />
        <div className="inset"><CamTile label={next} mode="dormant" /></div>
      </div>
      {k.sim.subjectLost && <div className="wm-lost"><I n="triangle" s={16} />Subject lost. Last seen at Exit 2, {fmtClock(a.at + 60000)}. Exterior cameras are searching.</div>}
      <button className={`tl ${expanded ? 'open' : ''}`} onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        {(expanded ? tl : tl.slice(0, 3)).map((t, i) => <div key={i}><span className="t">{fmtClock(t.at)}</span><span>{t.text}</span></div>)}
        <span className="tl-more">{expanded ? 'Show less' : `Full timeline (${tl.length})`}<I n={expanded ? 'chev' : 'down'} s={12} /></span>
      </button>
      <div className="strip"><StoreMap incident height={92} lost={k.sim.subjectLost} /></div>
      <div className="wb">
        <button className="kbtn red" onClick={() => setSheet('stolen')}><I n="lock" s={18} />Stolen</button>
        <button className="kbtn" onClick={() => setSheet('false')}>False alarm</button>
        <button className="kbtn" onClick={() => nav(`/track/${a.id}`)}><I n="camera" s={18} />All angles</button>
        {lvl(k.clearance) >= 3 && <button className="kbtn" onClick={() => nav(`/alerts/${a.id}`)}><I n="police" s={18} />Share with police</button>}
        <button className="kbtn" style={lvl(k.clearance) >= 3 ? undefined : { gridColumn: 'span 2' }} onClick={() => nav(`/alerts/${a.id}`)}><I n="x" s={18} />Exit</button>
      </div>
      {sheet === 'stolen' && <MfaSheet action="Marking this incident Stolen" onClose={() => setSheet(null)} onDone={() => { k.markStolen(a.id); setSheet(null); nav(`/alerts/${a.id}`); }} />}
      {sheet === 'false' && (
        <Sheet title="Mark as a false alarm?" onClose={() => setSheet(null)}>
          <p>The video and tracking for this incident will be deleted.</p>
          <button className="kbtn pri w" onClick={() => { k.falseAlarm(a.id); setSheet(null); nav(`/alerts/${a.id}`); }}>Mark false alarm</button>
        </Sheet>
      )}
    </div>
  );
}

export function Admin() {
  const k = useKinga();
  const L = lvl(k.clearance);
  const [open, setOpen] = useState<string | null>(null);
  if (L < 3) return <Blank icon="lock" title="The Admin console opens for L3 and above">It is in the avatar menu for store managers, regional managers and owners.</Blank>;
  const areas = ADMIN_AREAS.filter((a) => L >= a.min);
  return (
    <>
      <div className="krow"><Link to="/" className="hb" aria-label="Back"><I n="back" /></Link><h2 className="h3">Admin console</h2></div>
      <div className="lk">Avatar menu › Admin console · {CLEARANCE_LABEL[k.clearance]}</div>
      <Note tone="steel" icon="lock">Every change asks for an MFA re-check and is written to the audit log. Areas above your level are hidden.</Note>
      <section className="kcard adm">
        {areas.map((a) => {
          const body = <><span><b>{a.title}</b><span className="d">{a.desc}</span></span><Chip tone="steel">L{a.min}{a.extra ? ` ${a.extra}` : ''}</Chip><I n="chev" s={16} /></>;
          return a.to ? <Link key={a.key} to={a.to}>{body}</Link> : <button key={a.key} onClick={() => setOpen(open === a.key ? null : a.key)} aria-expanded={open === a.key}>{body}</button>;
        })}
      </section>
      {open === 'ads' && (
        <Card title="Ads">
          <label className="toggle"><input type="checkbox" checked={k.thirdPartyAds} onChange={(e) => k.setThirdPartyAds(e.target.checked)} />Third-party ads for the whole organization</label>
          <p className="mut ksmall">Ads sit only on calm screens (Home, Reports, Shipments, About, Settings), one at a time, and hide while any incident is open. Contextual only: no footage, incident data, identity or location goes to an advertiser. Kinga house ads stay unless your plan removes them.</p>
        </Card>
      )}
      {(open === 'routing' || !open) && (
        <Card title="Alert routing · preview">
          {(['crit', 'high', 'med', 'info'] as const).map((s) => <div key={s} className="rule"><Chip tone={SEVERITY[s].tone} icon={SEVERITY[s].icon}>{SEVERITY[s].label}</Chip><span className="mut">{SEVERITY[s].delivery}. {SEVERITY[s].mutable}.</span></div>)}
          <div className="rule"><span>Escalate if no L2+ acknowledges</span><span className="t">60 s → store admin · 3 min → L4</span></div>
          <div className="rule"><span>On-site sound</span><span className="mut">None, ever. No sirens, strobes or app sounds in the store.</span></div>
        </Card>
      )}
      {open === 'retention' && <Card title="Privacy and retention"><div className="lst"><div><span>Stolen evidence bundles</span><span className="r">7 years (Object Lock)</span></div><div><span>Temporary incident footage</span><span className="r">Until decided, max 24 h</span></div><div><span>False alarm</span><span className="r">Purged at once</span></div><div><span>Facial recognition, watchlists</span><span className="r">Off. Cannot be turned on.</span></div></div><p className="mut ksmall">Changes need a second approver.</p></Card>}
      {open === 'security' && <Card title="Security policy"><div className="lst"><div><span>L4, L5 sign-in</span><span className="r">Passkey required, TOTP backup · 8 h, 15 min idle</span></div><div><span>L3</span><span className="r">Passkey or TOTP · 12 h, 30 min idle</span></div><div><span>L1, L2</span><span className="r">Passkey or TOTP · 12 h shift</span></div><div><span>Law enforcement</span><span className="r">4 h, re-check per case</span></div><div><span>SMS codes</span><span className="r">Not offered</span></div><div><span>Transport</span><span className="r">TLS 1.3 only, HSTS 2 years</span></div></div></Card>}
      {open === 'legal' && <Card title="Legal"><div className="lst"><div><span>Terms of Service</span><span className="r">v1 · lawyer review before launch</span></div><div><span>Watch Mode disclaimer</span><span className="r">{DISCLAIMER_VERSION}</span></div></div><Link to="/terms" className="kbtn">Preview onboarding gate</Link></Card>}
      {open === 'integrations' && <Card title="Integrations"><div className="lst"><div><span>Store NVR/VMS</span><span className="r"><Chip tone="ok">Connected · mTLS</Chip></span></div><div><span>CAD export</span><span className="r">NENA EIDO and text</span></div><div><span>Edge video box</span><span className="r"><Chip tone="off">Not installed</Chip></span></div></div></Card>}
      {['org', 'delegation'].includes(open ?? '') && <Card title={ADMIN_AREAS.find((x) => x.key === open)!.title}><p className="mut">{ADMIN_AREAS.find((x) => x.key === open)!.desc}.</p><div className="lst"><div><span>Organization</span><span className="r">Kinga demo retail</span></div><div><span>Stores</span><span className="r">0412, 0377, 0519</span></div><div><span>Delegated to</span><span className="r">Rae Moss (GM), until Mar 31</span></div></div></Card>}
      <Card title="Devices · firmware 3.2.2 rollout" right={<small className="mut">25%</small>} to="/admin/devices"><div className="bar2"><i style={{ width: '25%' }} /></div><p className="mut ksmall">62 of 248 modules updated. Next stage 50% at 6:00 PM.</p></Card>
    </>
  );
}

export function Reports() {
  const k = useKinga();
  if (!(lvl(k.clearance) >= 2 || k.clearance === 'AUDITOR')) return <Blank icon="chart" title="Reports open for L2 and above" />;
  const bars = [4, 2, 5, 3, 6, 2, 3];
  return (
    <>
      <h2 className="h3">Reports</h2>
      <div className="stats">
        <div className="stat"><b>25</b><span>Alarms, 7 days</span></div><div className="stat"><b>6</b><span>Stolen</span></div>
        <div className="stat"><b>$4,180</b><span>Recovered value</span></div><div className="stat"><b>18 s</b><span>Median time to acknowledge</span></div>
        <div className="stat"><b>64%</b><span>False-alarm rate</span></div><div className="stat"><b>99.6%</b><span>Module uptime</span></div>
      </div>
      <Card title="Alarms per day">
        <svg viewBox="0 0 280 120" className="kchart" role="img" aria-label="Alarms per day for the last 7 days">
          {bars.map((v, i) => <g key={i}><rect x={10 + i * 38} y={100 - v * 14} width="26" height={v * 14} rx="3" fill="var(--steel)" /><text x={23 + i * 38} y={95 - v * 14} textAnchor="middle" fontSize="11" fill="var(--ink)">{v}</text><text x={23 + i * 38} y="115" textAnchor="middle" fontSize="11" fill="var(--mut)">{['M', 'T', 'W', 'T', 'F', 'S', 'S'][i]}</text></g>)}
        </svg>
      </Card>
      <Card title="Repeat incidents by item and zone"><div className="lst"><div><span>Power tools · Aisle 14</span><span className="r">5</span></div><div><span>Headphones · Aisle 9</span><span className="r">3</span></div><div><span>Vacuums · Aisle 6</span><span className="r">2</span></div></div><p className="mut ksmall">Counted per item and zone, never per person.</p></Card>
      {adsAllowed(k) && k.thirdPartyAds && <AdSlot kind="banner" />}
    </>
  );
}

export function Settings() {
  const k = useKinga();
  const [vib, setVib] = useState(false);
  return (
    <>
      <h2 className="h3">Settings</h2>
      <Card title="Notifications">
        <label className="toggle"><input type="checkbox" checked readOnly disabled />Critical alerts (cannot be muted while on duty)</label>
        <label className="toggle"><input type="checkbox" defaultChecked />High alerts</label>
        <label className="toggle"><input type="checkbox" defaultChecked />Medium alerts, grouped</label>
        <label className="toggle"><input type="checkbox" checked={vib} onChange={(e) => setVib(e.target.checked)} />Vibrate this phone on alerts</label>
        <p className="mut ksmall">The app never plays sounds. The store is always silent on-site.</p>
      </Card>
      <PhoneAlerts />
      <Card title="Account"><div className="lst"><div><span>Signed in as</span><span className="r">{k.user.name} · {CLEARANCE_LABEL[k.clearance]}</span></div></div><Link to="/security" className="kbtn">Security: MFA and sessions</Link></Card>
      {adsAllowed(k) && <AdSlot kind="banner" house />}
    </>
  );
}

/** Registers this phone or browser for silent alarm banners (Web Push). */
function PhoneAlerts() {
  const [devices, setDevices] = useState<PushDeviceView[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const support = pushSupport();
  useEffect(() => { pushApi.devices().then(setDevices).catch(() => setMsg('Could not load your devices.')); }, []);
  const enable = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await pushApi.enableHere();
      if (r.error) setMsg(r.error);
      else { setDevices(await pushApi.devices()); setMsg('This device will get alarm alerts.'); }
    } catch (e) { setMsg(`Could not turn on alerts: ${(e as Error).message}`); }
    setBusy(false);
  };
  return (
    <Card title="Phone alerts">
      <p>When an alarm goes off, you get a banner with the zone and camera. Tap it to watch the AI follow the person. No sound, ever.</p>
      {support === 'needs_install' && <Note tone="info" icon="info">On iPhone, add Kinga to your Home Screen first (Share, then Add to Home Screen), then open it from there.</Note>}
      {support === 'unsupported' && <Note tone="info" icon="info">This browser cannot get push alerts. Use Chrome, Edge, Firefox or Safari on the phone you carry on shift.</Note>}
      {support === 'denied' && <Note tone="warn" icon="triangle">Notifications are blocked for Kinga. Allow them in your browser or phone settings.</Note>}
      <button className="kbtn pri" disabled={busy || support !== 'ok'} onClick={enable}><I n="bell" />{busy ? 'Turning on…' : 'Get alerts on this device'}</button>
      {devices.length > 0 && (
        <div className="lst">
          {devices.map((d) => (
            <div key={d.deviceId}>
              <span>{d.label ?? d.platform}{d.lastError && <span className="mut ksmall"> · {d.lastError}</span>}</span>
              <span className="r">
                <button className="kbtn sm" onClick={async () => setMsg(await pushApi.test(d.deviceId))}>Test</button>
                <button className="kbtn sm" onClick={async () => { await pushApi.remove(d.deviceId); setDevices(await pushApi.devices()); }}>Remove</button>
              </span>
            </div>
          ))}
        </div>
      )}
      {msg && <p className="mut ksmall" role="status">{msg}</p>}
    </Card>
  );
}

async function enrolPasskey(): Promise<string> {
  if (!('credentials' in navigator) || !window.PublicKeyCredential) return 'This browser does not support passkeys.';
  if (usingMock) {
    const ok = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.().catch(() => false);
    return ok ? 'Demo: this device can hold a passkey. With the backend connected, it is registered with Cognito.' : 'Demo: no built-in authenticator found. Use a security key or phone.';
  }
  const { registerPasskey } = await import('./passkeys');
  return registerPasskey();
}

export function Security() {
  const k = useKinga();
  const [msg, setMsg] = useState<string | null>(null);
  const rules: Record<Clearance, string> = { L5: 'Passkey required, TOTP backup · 8 h, 15 min idle · re-check every sensitive action', L4: 'Passkey required, TOTP backup · 8 h, 15 min idle · re-check every sensitive action', L3: 'Passkey or TOTP · 12 h, 30 min idle · re-check every sensitive action', L2: 'Passkey or TOTP · 12 h shift · re-check for Stolen and exports', L1: 'TOTP or passkey · 12 h · no re-check', LE: 'Passkey or TOTP · 4 h · re-check per case', AUDITOR: 'Passkey or TOTP · 8 h · re-check for exports' };
  const need = lvl(k.clearance) >= 4;
  return (
    <>
      <h2 className="h3">Security</h2>
      {need && <Note tone="warn" icon="fingerprint"><b>Your level needs a passkey.</b> Add one to keep signing in.</Note>}
      <Card title="Your sign-in rules"><p>{rules[k.clearance]}</p><p className="mut ksmall">SMS codes are not offered. Five failed tries lock the account for 15 minutes. Ten recovery codes are issued at enrolment.</p></Card>
      <Card title="Passkeys"><button className="kbtn pri" onClick={async () => setMsg(await enrolPasskey())}><I n="fingerprint" />Add a passkey</button>{msg && <p className="mut ksmall">{msg}</p>}</Card>
      <Card title="Sessions"><div className="lst"><div><span>This device</span><span className="r">Active now</span></div><div><span>iPhone 16 · Kinga app</span><span className="r">2 h ago</span></div></div><button className="kbtn" onClick={() => k.say('Other sessions signed out')}>Sign out other sessions</button></Card>
    </>
  );
}

export function About() {
  const k = useKinga();
  return (
    <>
      <h2 className="h3">About Kinga</h2>
      <Card><p><b>Our goal is to be the best in the world at helping stores recover stolen goods.</b></p><p className="mut">Kinga gives a strong chance of recovery and identification. It is designed to help stores recover more, not to promise that every theft is stopped.</p></Card>
      <Card title="How Kinga protects your store">
        <ol className="steps">
          <li>Tags on displays stay armed 24/7 and report every few seconds.</li>
          <li>Tampering, a geofence line crossed or a tag that goes silent (shielding or jamming) opens a Critical incident in seconds.</li>
          <li>Only then do the cameras in that zone wake. The AI follows the item across cameras, by appearance and movement, within that one incident.</li>
          <li>A remote monitor watches and decides. Staff never approach. The store stays silent.</li>
          <li>A false alarm deletes the footage. Stolen seals an evidence bundle for police.</li>
        </ol>
      </Card>
      <Card title="Privacy"><p>No facial recognition, no watchlists, no flagging anyone for past records.</p></Card>
      <Card title="Security"><p>TLS 1.3 on every link, AES-256 at rest, MFA for everyone, an audit log nobody can edit. Designed to meet SOC 2 and ISO 27001 controls, using FIPS 140-3 validated encryption modules.</p></Card>
      <Card title="Modules"><p>Standard modules use Bluetooth through booster gateways. Premium modules add an eSIM and GPS that wake on exit or tamper. Single-use battery designed for 3+ years of typical use. Pricing by quote.</p></Card>
      <p className="mut ksmall center">Patent pending · Confidential · <Link to="/terms">Terms of Service</Link></p>
      {adsAllowed(k) && <AdSlot kind="banner" house />}
    </>
  );
}

export function Terms({ gate, onAccept }: { gate?: boolean; onAccept?: () => void }) {
  const [ticks, setTicks] = useState<boolean[]>(TOS_CLAUSES.map(() => false));
  const [scrolled, setScrolled] = useState(false);
  const nav = useNavigate();
  const all = ticks.every(Boolean) && scrolled;
  return (
    <>
      <h2 className="h3">Terms of Service and Liability Disclaimer</h2>
      <p className="mut">Scroll to the end and tick each clause. The accepted version and time are stored. Draft text, for a lawyer's review before launch.</p>
      <div className="tos" onScroll={(e) => { const t = e.currentTarget; if (t.scrollTop + t.clientHeight >= t.scrollHeight - 4) setScrolled(true); }} tabIndex={0}>
        {TOS_CLAUSES.map((c, i) => <label key={i} className="check"><input type="checkbox" checked={ticks[i]} onChange={(e) => setTicks(ticks.map((v, j) => (j === i ? e.target.checked : v)))} />{c}</label>)}
        <p className="mut ksmall">End of terms · v1</p>
      </div>
      <button className="kbtn pri w" disabled={!all} onClick={() => (onAccept ? onAccept() : nav('/'))}>{gate ? 'Create account' : 'Done'}</button>
      {!scrolled && <p className="mut ksmall center">Scroll to the end to continue.</p>}
    </>
  );
}

export function CaseView() {
  const k = useKinga();
  const g = k.grants[0];
  return (
    <>
      <div className="krow between"><h2 className="h3">Case {g?.caseNo ?? '—'}</h2><Chip tone="steel">Expires {g?.expires ?? '—'}</Chip></div>
      <Note tone="info" icon="police">You can see only the incident shared with you for this case. Every view is logged.</Note>
      <Card title="Sealed evidence bundle"><CamTile label="Stitched clip · CAM 07 → CAM 09 → CAM 14" mode="dormant" /><div className="lst"><div><span>Incident</span><span className="r">{g?.incident}</span></div><div><span>Manifest SHA-256</span><span className="r t">9f2c…e41a</span></div><div><span>Files</span><span className="r">3 clips, 1 map trail, telemetry</span></div></div></Card>
      <div className="acts two"><button className="kbtn pri" onClick={() => { k.log('Downloaded shared bundle', g?.caseNo ?? ''); k.say('Bundle download started'); }}><I n="download" />Download bundle</button><button className="kbtn" onClick={() => { k.log('Downloaded CAD export', g?.caseNo ?? ''); k.say('CAD export downloaded'); }}><I n="doc" />CAD export</button></div>
      <Card title="Chain of custody">{[['Dec 11, 2:47 PM', 'Sealed by Dana Ortiz (L2) after MFA'], ['Dec 11, 3:10 PM', 'Shared by Rae Moss (L3) with Ofc. R. Diaz'], ['Today', 'Viewed by you']].map((r) => <div key={r[0]} className="ev t-steel"><span className="t">{r[0]}</span><i /><b>{r[1]}</b></div>)}</Card>
    </>
  );
}
