// Home, Live, Alerts and incident detail. PATENT PENDING. Kinga Retail Security.
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CAMERAS, PEOPLE, SEVERITY, STATE_TONE, STATUS, ago, atLeast, elapsed, fmtClock, fmtTime, isOpen, lvl, type Alert, type Severity } from './model';
import { adsAllowed, useKinga } from './store';
import { AdSlot, Blank, CamTile, Card, Chip, I, MfaSheet, Note, Sheet, StoreMap, camName, type CamMode } from './ui';

export function Proximity() {
  const k = useKinga();
  if (k.clearance !== 'L1' || k.status !== 'alarm') return null;
  return <Note tone="bad" icon="triangle"><b>An alarm is active near you.</b> Keep your distance and do not approach.</Note>;
}

function deviceChips(status: string): [string, string, 'ok' | 'warn' | 'off'][] {
  if (status === 'degraded') return [['Modules', '248/248', 'ok'], ['Gateways', '5/6', 'warn'], ['Cameras', '18/18', 'ok'], ['Cloud link', 'Cellular', 'warn']];
  if (status === 'offline') return [['Modules', 'No data', 'off'], ['Gateways', 'No data', 'off'], ['Cameras', 'No data', 'off'], ['Cloud link', 'Down', 'off']];
  return [['Modules', '248/248', 'ok'], ['Gateways', '6/6', 'ok'], ['Cameras', '18/18', 'ok'], ['Cloud link', 'OK', 'ok']];
}

export function Home() {
  const k = useKinga();
  const st = STATUS[k.status];
  const L = lvl(k.clearance);
  const aud = k.clearance === 'AUDITOR';
  const inc = k.openIncidents[0];
  const recent = [...k.alerts].sort((a, b) => b.at - a.at).slice(0, 5);
  const resolved = k.alerts.filter((a) => a.sev === 'crit' && !isOpen(a.state)).length;
  return (
    <>
      <Proximity />
      <Card title="System status" to={L >= 1 ? '/live?tab=devices' : undefined}>
        <div className={`sys t-${st.tone}`}>
          <I n={st.icon} s={30} />
          <div><div className="sbig">{st.label}</div><div className="mut">{k.status === 'alarm' && inc ? `${k.openIncidents.length} incident${k.openIncidents.length > 1 ? 's' : ''} open in ${inc.zone}` : st.detail}</div></div>
        </div>
        <div className="chips">{deviceChips(k.status).map(([n, v, t]) => <Chip key={n} tone={t}>{n} {v}</Chip>)}</div>
      </Card>

      {inc ? (
        <Card title="Active alarms" right={<Chip tone="bad">{k.openIncidents.length} open</Chip>} to={aud ? undefined : '/alerts?view=open'} tone="bad">
          <Link to={`/alerts/${inc.id}`} className="krow">
            <div className="thumb">{L >= 2 && inc.camera ? <CamTile label={inc.camera} mode="live" /> : <div className="noacc sm"><I n="pin" /></div>}</div>
            <div><b>{inc.title}</b><div className="mut">{inc.zone} · {fmtTime(inc.at)} · {ago(inc.at, k.now)}</div><Chip tone={STATE_TONE[inc.state]}>{inc.state}</Chip></div>
          </Link>
        </Card>
      ) : (
        <Card title="Active alarms" right={<Chip tone="ok">0 open</Chip>}>
          <p className="mut">Last alarm 11:02 AM in Aisle 6, closed as a false alarm. Its footage was purged.</p>
        </Card>
      )}

      <Card title="Live camera preview" to={L >= 1 ? '/live' : undefined}>
        {L >= 2 ? (
          inc?.camera ? <CamTile label={camName(inc.camera)} mode={k.sim.recordingUnavailable ? 'norec' : 'live'} clock={fmtClock(k.now)} />
            : <CamTile label={k.status === 'offline' ? 'All cameras' : 'Cameras dormant until an alarm'} mode={k.status === 'offline' ? 'offline' : 'dormant'} />
        ) : (
          <>
            <StoreMap incident={!!inc} height={140} />
            <p className="mut ksmall">{k.clearance === 'L1' ? 'L1 sees the map pin for the zone, no video.' : 'No video for this role.'}</p>
          </>
        )}
      </Card>

      <Card title="Recent events" to={L >= 1 ? '/live?tab=log' : undefined}>
        {recent.map((e) => (
          <div key={e.id} className={`ev t-${SEVERITY[e.sev].tone}`}><span className="t">{fmtTime(e.at)}</span><i /><b>{e.title}</b></div>
        ))}
      </Card>

      <Card title="Today at a glance" to={L >= 2 || aud ? '/reports' : undefined}>
        <div className="stats">
          <div className="stat"><b>{k.alerts.filter((a) => a.sev === 'crit').length}</b><span>Alarms</span></div>
          <div className="stat"><b>{resolved}</b><span>Resolved</span></div>
          <div className="stat"><b>1</b><span>Items recovered</span></div>
          <div className="stat"><b>18 s</b><span>Median time to acknowledge</span></div>
        </div>
      </Card>

      {adsAllowed(k) && k.thirdPartyAds && <AdSlot kind="card" />}

      {!aud && (
        <Card title="Shipments" to="/shipments">
          <div className="stats three">
            <div className="stat"><b>{k.shipments.filter((s) => s.state === 'In transit').length}</b><span>Expected</span></div>
            <div className="stat"><b>{k.shipments.filter((s) => s.state === 'Delivered').length}</b><span>Received</span></div>
            <div className="stat t-warn"><b>{k.shipments.filter((s) => s.state === 'Exception').length}</b><span>Exceptions</span></div>
          </div>
        </Card>
      )}

      <Card title="Team on shift" to={L >= 3 || aud ? '/access' : undefined}>
        {k.people.filter((p) => p.onShift).map((u) => (
          <div key={u.name} className="usr"><span className="ava">{u.initials}</span><span>{u.name}</span><Chip tone="steel">{u.level}</Chip></div>
        ))}
      </Card>

      <Card title="Module health" to={L >= 3 ? '/admin/devices' : undefined}>
        <div className="stats">
          <div className="stat t-warn"><b>7</b><span>Low battery</span></div>
          <div className="stat"><b>3</b><span>Due for replacement</span></div>
        </div>
      </Card>

      <Card title="About Kinga" to="/about">
        <p>Our goal is to be the best in the world at helping stores recover stolen goods.</p>
        <p className="mut ksmall">How Kinga protects your store · Patent pending</p>
      </Card>
    </>
  );
}

export function Live() {
  const k = useKinga();
  const [tab, setTab] = useState(() => new URLSearchParams(location.hash.split('?')[1]).get('tab') ?? 'cameras');
  const [paused, setPaused] = useState(false);
  const [wall, setWall] = useState(false);
  const [pins, setPins] = useState<'status' | 'photos'>('status');
  const L = lvl(k.clearance);
  const inc = k.openIncidents[0];
  const incCams = new Set(k.openIncidents.flatMap((i) => (i.camera ? [i.camera, i.camera === 'CAM 07' ? 'CAM 09' : ''] : [])));
  const modeOf = (id: string): CamMode => {
    if (k.status === 'offline') return 'offline';
    if (incCams.has(id)) return k.sim.recordingUnavailable && id === 'CAM 09' ? 'norec' : 'live';
    if (k.scenario === 'degraded' && id === 'CAM 12') return 'camoff';
    return 'dormant';
  };
  const liveCount = CAMERAS.filter((c) => modeOf(c.id) === 'live').length;
  const panels = ['cameras', 'map', 'log', 'devices'];
  const log = [...k.alerts.flatMap((a) => (a.timeline.length ? a.timeline.map((t) => ({ at: t.at, text: t.text, zone: a.zone, tone: SEVERITY[a.sev].tone })) : [{ at: a.at, text: a.title, zone: a.zone, tone: SEVERITY[a.sev].tone }]))].sort((a, b) => b.at - a.at).slice(0, 12);
  const [frozen, setFrozen] = useState(log);
  const shown = paused ? frozen : log;
  return (
    <div className="live">
      <Proximity />
      <div className="ktabs mob-only" role="tablist">
        {[['cameras', 'Cameras'], ['map', 'Map'], ['log', 'Event log'], ['devices', 'Devices']].map(([v, t]) => (
          <button key={v} role="tab" aria-selected={tab === v} className={tab === v ? 'on' : ''} onClick={() => setTab(v!)}>{t}</button>
        ))}
      </div>
      <div className={`live-grid ${wall ? 'wall' : ''}`} data-tab={tab}>
        <Card title="Camera wall" className="p-cameras" right={<><small className="mut">{liveCount} live, {CAMERAS.length - liveCount} dormant</small>{L >= 2 && <button className="kbtn sm" onClick={() => setWall(!wall)}><I n="wall" s={16} />{wall ? 'Exit wall view' : 'Wall view'}</button>}</>}>
          {L >= 2 ? (
            <div className="camw">{CAMERAS.map((c) => <CamTile key={c.id} label={`${c.id} · ${c.name}`} mode={modeOf(c.id)} clock={fmtClock(k.now)} />)}</div>
          ) : <div className="noacc"><I n="lock" />Live · No access</div>}
          <p className="mut ksmall">Cameras stay dormant until an incident involves them. Each stream link lasts 5 minutes and renews on its own. Every stream you open is logged.</p>
        </Card>
        {!wall && (
          <>
            <Card title="Store map" className="p-map" right={<span className="kseg sm"><button className={pins === 'status' ? 'on' : ''} onClick={() => setPins('status')}>Pins</button><button className={pins === 'photos' ? 'on' : ''} onClick={() => setPins('photos')}>Photos</button></span>}>
              <StoreMap incident={!!inc} pins={pins} lost={k.sim.subjectLost} />
              <div className="chips"><Chip tone="ok">● Armed module</Chip>{inc && <Chip tone="bad">● Alarm and trail</Chip>}<Chip tone="steel">■ Camera cone</Chip></div>
            </Card>
            <Card title="Event log" className="p-log" right={<button className="kbtn sm" onClick={() => { setFrozen(log); setPaused(!paused); }}><I n={paused ? 'play' : 'pause'} s={16} />{paused ? 'Resume' : 'Pause'}</button>}>
              <div className="chips"><Chip tone="steel">Type: all</Chip><Chip tone="steel">Zone: all</Chip>{paused && <Chip tone="warn">Paused</Chip>}</div>
              {shown.map((e, i) => <div key={i} className={`ev t-${e.tone}`}><span className="t">{fmtClock(e.at)}</span><i /><b>{e.text} <span className="mut">· {e.zone}</span></b></div>)}
            </Card>
            <Card title="Device status" className="p-devices" right={<small className="mut">254 devices</small>}>
              <div className="lst">
                {([['Hub H1', 'Wired', k.status === 'offline' ? 'off' : 'ok', '—'], ['Gateway G3', 'Dock', k.scenario === 'degraded' ? 'warn' : k.status === 'offline' ? 'off' : 'ok', '−61 dBm · 2% loss'], ['CAM 12', 'Dock', k.scenario === 'degraded' ? 'warn' : 'ok', '—'], ['M-1042', 'Aisle 9', 'warn', '8% · ~2 mo left'], ['M-2210', 'Aisle 14', inc ? 'bad' : 'ok', '82% · ~3 yr left']] as const).map((d) => (
                  <div key={d[0]}><span><b>{d[0]}</b> <span className="mut">{d[1]}</span></span><span className="r"><Chip tone={d[2]}>{{ ok: 'Online', warn: 'Check', off: 'No data', bad: 'Alarm' }[d[2]]}</Chip><br /><span className="mut ksmall">{d[3]}</span></span></div>
                ))}
              </div>
            </Card>
          </>
        )}
      </div>
      <span hidden>{panels.join()}</span>
    </div>
  );
}

function escalation(a: Alert, now: number) {
  if (a.sev !== 'crit' || a.state !== 'New') return null;
  const s = Math.round((now - a.at) / 1000);
  if (s < 60) return `Escalates to the store admin in ${60 - s} s`;
  if (s < 180) return `Escalated to the store admin · on-call L4 in ${180 - s} s`;
  return 'Escalated to the on-call regional manager (L4)';
}

export function AlertCard({ a }: { a: Alert }) {
  const k = useKinga();
  const nav = useNavigate();
  const s = SEVERITY[a.sev];
  const L = lvl(k.clearance);
  const thumb = a.sev === 'crit' && a.camera && L >= 2 && isOpen(a.state) ? <CamTile label={a.camera} mode="live" /> : <div className="noacc sm"><I n="pin" /></div>;
  const esc = escalation(a, k.now);
  return (
    <article className={`al t-${s.tone}`}>
      <div className="st" />
      <div className="bd">
        <Link to={`/alerts/${a.id}`} className="tt"><I n={s.icon} s={18} /><div><h4>{a.title}</h4><div className="mut">{s.label} · {a.type}</div></div></Link>
        <div className="th">{thumb}<div><div className="mut">{a.zone} · {fmtTime(a.at)} · {ago(a.at, k.now)}</div><Chip tone={STATE_TONE[a.state]}>{a.state}</Chip>{esc && <div className="esc"><I n="clock" s={14} />{esc}</div>}</div></div>
        {isOpen(a.state) && (a.sev === 'crit' && L >= 2
          ? <button className="kbtn red w" onClick={() => nav(`/watch/${a.id}`)}><I n="eye" s={18} />Open Watch Mode</button>
          : a.state === 'New' && L >= 1 && <button className="kbtn pri w" onClick={() => k.acknowledge(a.id)}><I n="check" s={18} />Acknowledge</button>)}
      </div>
    </article>
  );
}

export function Alerts() {
  const k = useKinga();
  const [view, setView] = useState<'open' | 'all'>(() => (location.hash.includes('view=all') ? 'all' : 'open'));
  const [sev, setSev] = useState<Severity | null>(null);
  if (k.clearance === 'AUDITOR') return <Blank icon="lock" title="Alerts is hidden for Auditors">Auditors read incidents through the audit log in Access.</Blank>;
  const list = k.alerts.filter((a) => (view === 'open' ? isOpen(a.state) : true) && (!sev || a.sev === sev)).sort((a, b) => Number(isOpen(b.state)) - Number(isOpen(a.state)) || b.at - a.at);
  const open = k.alerts.filter((a) => isOpen(a.state)).length;
  return (
    <>
      <Proximity />
      <div className="krow between"><h2 className="h3">Alerts</h2><span className="kseg"><button className={view === 'open' ? 'on' : ''} onClick={() => setView('open')}>Open {open}</button><button className={view === 'all' ? 'on' : ''} onClick={() => setView('all')}>All</button></span></div>
      <div className="ktabs">
        {(Object.keys(SEVERITY) as Severity[]).map((s) => <button key={s} className={sev === s ? 'on' : ''} onClick={() => setSev(sev === s ? null : s)}>{SEVERITY[s].label}</button>)}
      </div>
      {list.length ? list.map((a) => <AlertCard key={a.id} a={a} />) : <Blank icon="shieldCheck" title="Nothing open">Closed alerts are under All.</Blank>}
      <p className="mut ksmall center">The store stays silent on-site. Alerts arrive only as silent push and in-app banners. Medium alerts of one type are grouped per hour.</p>
    </>
  );
}

export function IncidentDetail() {
  const { id } = useParams();
  const k = useKinga();
  const nav = useNavigate();
  const [sheet, setSheet] = useState<null | 'assign' | 'mfa' | 'share' | 'false' | 'exportMfa'>(null);
  const a = k.alerts.find((x) => x.id === id);
  const L = lvl(k.clearance);
  if (k.clearance === 'AUDITOR') return <Blank icon="lock" title="Incident detail is hidden for Auditors" />;
  if (!a) return <Blank icon="search" title="Alert not found"><Link to="/alerts">Back to Alerts</Link></Blank>;
  const s = SEVERITY[a.sev];
  const open = isOpen(a.state);
  const acts: [string, number, Parameters<typeof I>[0]['n'], () => void, string?][] = [
    ['Acknowledge', 1, 'check', () => k.acknowledge(a.id)],
    ['Assign', 2, 'user', () => setSheet('assign')],
    ['Watch Mode', 2, 'eye', () => nav(`/watch/${a.id}`), 'red'],
    ['AI tracking, all angles', 2, 'camera', () => nav(`/track/${a.id}`)],
    ['False alarm', 2, 'x', () => setSheet('false')],
    ['Mark Stolen', 2, 'lock', () => setSheet('mfa')],
    ['Share with police', 3, 'police', () => setSheet('share')],
    ['Export evidence', 3, 'download', () => setSheet('exportMfa')],
  ];
  const visible = acts.filter(([label, min]) => L >= min && (open || label === 'Export evidence' || label === 'Share with police') && !(label === 'Acknowledge' && a.state !== 'New') && !((label === 'Export evidence' || label === 'Share with police') && a.state !== 'Stolen' && a.sev === 'crit' && !open));
  const exportBundle = () => {
    const blob = new Blob([JSON.stringify({ incident: a.displayId, item: a.title, zone: a.zone, openedAt: new Date(a.at).toISOString(), state: a.state, evidence: a.evidence, timeline: a.timeline.map((t) => ({ ...t, at: new Date(t.at).toISOString() })), notice: 'PATENT PENDING. Kinga Retail Security. Sample export from the demo.' }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const el = document.createElement('a');
    el.href = url; el.download = `${a.displayId.replace(/\s/g, '-')}-evidence.json`; el.click();
    URL.revokeObjectURL(url);
    k.log('Exported evidence (MFA re-check passed)', a.id); k.say('Evidence export downloaded');
  };
  if (a.state === 'False alarm') {
    return (
      <>
        <div className="krow"><button className="hb" onClick={() => nav(-1)} aria-label="Back"><I n="back" /></button><b>{a.displayId}</b></div>
        <article className="al t-off"><div className="st" /><div className="bd"><h4>{a.title} · {a.zone}</h4><div className="mut">{s.label} · {a.type} · {fmtTime(a.at)}</div><Chip tone="off">False alarm</Chip></div></article>
        <Note tone="info" icon="info">Footage, tracks, telemetry and AI findings were purged. Only the minimal audit entry remains.</Note>
        <Card title="Audit entry"><div className="lst">{a.timeline.map((t, i) => <div key={i}><span className="t">{fmtClock(t.at)}</span><span className="r">{t.text}</span></div>)}</div></Card>
      </>
    );
  }
  return (
    <>
      <div className="krow"><button className="hb" onClick={() => nav(-1)} aria-label="Back"><I n="back" /></button><b>{a.displayId}</b><span className="grow" />{open && a.sev === 'crit' && <span className="t big bad">{elapsed(a.at, k.now)}</span>}</div>
      <article className={`al t-${s.tone}`}><div className="st" /><div className="bd">
        <div className="tt"><I n={s.icon} s={18} /><div><h4>{a.title}</h4><div className="mut">{s.label} · {a.type} · {a.zone}</div></div></div>
        <div className="krow between"><Chip tone={STATE_TONE[a.state]}>{a.state}</Chip><span className="mut">Monitor: {a.monitor ?? 'Unassigned'}</span></div>
        {a.cause && <Chip tone="bad" icon="info">AI: {a.cause}</Chip>}
        {a.evidence?.sealed && <Chip tone="hi" icon="lock">Evidence sealed · SHA-256 {a.evidence.hash}…</Chip>}
        {a.caseShared && <Chip tone="steel" icon="police">Shared · case {a.caseShared}</Chip>}
      </div></article>
      {a.group && <Card title="Grouped alerts"><div className="lst">{a.group.map((g) => <div key={g}><b>{g}</b><span className="r"><Chip tone="warn">Under 10%</Chip></span></div>)}</div><p className="mut ksmall">Replace these modules soon. Batteries are single-use, designed for 3+ years of typical use.</p></Card>}
      {a.sev === 'crit' && (
        <Card title="Evidence" right={<small className="mut">stitched across 3 cameras</small>}>
          {L >= 2 ? <CamTile label={`${a.camera ?? 'CAM'} → CAM 09 · ${fmtClock(a.at)} to ${open ? 'now' : fmtClock(a.at + 300000)}`} mode={open ? 'live' : 'dormant'} clock={fmtClock(k.now)} /> : <div className="noacc"><I n="lock" />Live · No access</div>}
          <div className="bar2"><i style={{ width: open ? '72%' : '100%' }} /></div>
          <StoreMap incident height={130} lost={k.sim.subjectLost} />
          {a.telemetry && <div className="chips"><Chip tone="bad">Tamper: {a.telemetry.tamper}</Chip><Chip tone="steel">{a.telemetry.signal}</Chip><Chip tone="steel">Battery {a.telemetry.battery}</Chip></div>}
        </Card>
      )}
      {a.timeline.length > 0 && (
        <Card title="Timeline" right={<small className="mut">from the audit log</small>}>
          {[...a.timeline].reverse().map((e, i) => <div key={i} className={`ev t-${s.tone}`}><span className="t">{fmtClock(e.at)}</span><i /><b>{e.text}</b></div>)}
        </Card>
      )}
      {L >= 2 && a.sev === 'crit' && (
        <Card title="Notes" right={<span className="lk"><I n="lock" s={14} />Encrypted</span>}>
          <textarea className="input" rows={3} defaultValue={a.notes} placeholder="Add a note for this incident" onBlur={(e) => e.target.value !== (a.notes ?? '') && k.addNote(a.id, e.target.value)} aria-label="Incident note" />
        </Card>
      )}
      {visible.length > 0 && (
        <Card title="Actions" right={<small className="mut">for {k.clearance}</small>}>
          <div className="acts">{visible.map(([label, , icon, run, red]) => <button key={label} className={`kbtn ${red ?? ''}`} onClick={run}><I n={icon} s={20} />{label}</button>)}</div>
          {L >= 2 && open && <p className="mut ksmall">Nothing is marked Stolen automatically. Mark Stolen asks for an MFA re-check and builds the police bundle.</p>}
        </Card>
      )}
      {sheet === 'assign' && (
        <Sheet title="Assign a monitor" onClose={() => setSheet(null)}>
          {PEOPLE.filter((p) => atLeast(p.level, 2)).map((p) => <button key={p.name} className="kbtn w left" onClick={() => { k.assign(a.id, p.name); setSheet(null); }}><span className="ava">{p.initials}</span>{p.name}<span className="grow" /><Chip tone="steel">{p.level}</Chip></button>)}
        </Sheet>
      )}
      {sheet === 'false' && (
        <Sheet title="Mark as a false alarm?" onClose={() => setSheet(null)}>
          <p>The video, tracking and AI findings for this incident will be deleted. Only a minimal audit entry stays.</p>
          <button className="kbtn pri w" onClick={() => { k.falseAlarm(a.id); setSheet(null); }}>Mark false alarm and delete footage</button>
        </Sheet>
      )}
      {sheet === 'mfa' && <MfaSheet action="Marking this incident Stolen" onClose={() => setSheet(null)} onDone={() => { k.markStolen(a.id); setSheet(null); }} />}
      {sheet === 'exportMfa' && <MfaSheet action="Exporting evidence" onClose={() => setSheet(null)} onDone={() => { exportBundle(); setSheet(null); }} />}
      {sheet === 'share' && (
        <Sheet title="Share with law enforcement" onClose={() => setSheet(null)}>
          <form className="form" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); k.share(a.id, String(f.get('case')), String(f.get('officer'))); setSheet(null); }}>
            <label>Case number<input className="input" name="case" required placeholder="24-118901" /></label>
            <label>Officer, verified agency email<input className="input" name="officer" type="email" required placeholder="officer@agency.gov" /></label>
            <p className="mut ksmall">They get read access to this one incident for 30 days. Every view is logged. Revoke any time in Access.</p>
            <button className="kbtn pri w">Share incident</button>
          </form>
        </Sheet>
      )}
    </>
  );
}
