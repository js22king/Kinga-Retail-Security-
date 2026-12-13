// Security-monitoring widgets for the dashboard: a status indicator strip, a
// camera wall and a live event log. Every status carries an icon and a label as
// well as a colour, so states read at a glance and without colour vision.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, usingMock } from '../api/client';
import { liveStatus } from '../api/realtime';
import { useData } from '../hooks';
import { Loading } from './ui';
import type { AnalyticsOverview, Camera, CameraList, FeedEvent, Gateway, Incident, Severity, SystemHealth } from '../api/types';

export type Level = 'good' | 'info' | 'warning' | 'serious' | 'critical' | 'offline';
const LEVEL_ICON: Record<Level, string> = { good: '✓', info: 'i', warning: '!', serious: '▲', critical: '✕', offline: '–' };
const lv = (l: Level) => ({ '--st': `var(--${l})` }) as CSSProperties;
const ACTIVE = new Set(['open', 'identifying', 'tracking']);

function Cell({ level, label, value, to, title }: { level: Level; label: string; value: ReactNode; to?: string; title?: string }) {
  const body = (
    <>
      <span className="status-icon" aria-hidden>{LEVEL_ICON[level]}</span>
      <span style={{ minWidth: 0 }}>
        <div className="lbl">{label}</div>
        <div className="val">{value}</div>
      </span>
      <span className="sr-only">Status: {level}</span>
    </>
  );
  return to
    ? <Link to={to} className="status-cell" data-level={level} style={lv(level)} title={title}>{body}</Link>
    : <div className="status-cell" data-level={level} style={lv(level)} title={title}>{body}</div>;
}

const pctLevel = (p: number): Level => (p >= 98 ? 'good' : p >= 90 ? 'warning' : p >= 75 ? 'serious' : 'critical');

/** One row of colour-coded system indicators across the top of the dashboard. */
export function StatusStrip({ overview, health, gateways, cameras, incidents }: {
  overview?: AnalyticsOverview | null; health?: SystemHealth | null; gateways?: Gateway[] | null; cameras?: CameraList | null; incidents?: Incident[] | null;
}) {
  const link = useSyncExternalStore(liveStatus.subscribe, liveStatus.get);
  const active = (incidents ?? []).filter((i) => ACTIVE.has(i.state));
  const unacked = active.filter((i) => !i.acknowledged);
  const worst = unacked.some((i) => i.severity === 'critical' || i.severity === 'high') ? 'critical' : unacked.length ? 'serious' : active.length ? 'warning' : 'good';
  const gwDown = (gateways ?? []).filter((g) => g.quality === 'offline').length;
  const camLive = cameras?.cameras.filter((c) => c.status === 'live').length ?? 0;
  const camOff = cameras?.cameras.filter((c) => c.status === 'offline').length ?? 0;
  const bf = health?.buffer;

  return (
    <section className="status-strip" aria-label="System status">
      <Cell
        level={link === 'live' ? 'good' : link === 'reconnecting' ? 'serious' : 'info'}
        label="Alert link"
        value={link === 'live' ? 'Live push' : link === 'reconnecting' ? 'Reconnecting' : usingMock ? 'Demo · polling' : 'Polling 4s'}
        title="Real-time connection to the alert service"
      />
      <Cell
        level={incidents ? worst : 'offline'}
        label="Active alarms"
        value={incidents ? <>{active.length} active · {unacked.length} unacked</> : '…'}
        to="/incidents?filter=unacked"
      />
      <Cell
        level={health ? pctLevel(health.modulesOnlinePct) : 'offline'}
        label="Modules online"
        value={health ? <>{health.modulesOnlinePct}%{overview ? ` · ${overview.modules.offline} offline` : ''}</> : '…'}
        to="/modules"
      />
      <Cell
        level={health ? (gwDown ? 'critical' : pctLevel(health.gatewaysOnlinePct)) : 'offline'}
        label="Gateways"
        value={health ? <>{health.gatewaysOnlinePct}%{gateways ? ` · ${gwDown} down` : ''}</> : '…'}
      />
      <Cell
        level={!cameras ? 'offline' : !cameras.available ? 'offline' : camOff ? 'warning' : camLive ? 'critical' : 'good'}
        label="Cameras"
        value={!cameras ? '…' : !cameras.available ? 'Not connected' : <>{camLive} live · {camOff} offline</>}
        title="Cameras stream only while an incident is open in their zone"
      />
      <Cell
        level={!bf ? 'offline' : bf.storesOk === undefined ? 'info' : bf.storesOk === bf.storesTotal ? 'good' : 'serious'}
        label="Video buffer"
        value={!bf ? '…' : bf.storesOk === undefined ? `${bf.days}-day rolling` : `${bf.storesOk}/${bf.storesTotal} recording`}
      />
    </section>
  );
}

/* ------------------------------ Camera wall ------------------------------ */

function clock(d = new Date()) { return d.toLocaleTimeString([], { hour12: false }); }

function useClock() {
  const [t, setT] = useState(clock());
  useEffect(() => { const i = setInterval(() => setT(clock()), 1000); return () => clearInterval(i); }, []);
  return t;
}

/** Plays a live HLS stream (Kinesis Video Streams HLS URL from the backend). */
function HlsVideo({ url, label }: { url: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    let destroy = () => {};
    if (v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = url; // Safari / iOS play HLS natively
    } else {
      import('hls.js').then(({ default: Hls }) => {
        if (!Hls.isSupported()) { setFailed(true); return; }
        const hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2 });
        hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) setFailed(true); });
        hls.loadSource(url);
        hls.attachMedia(v);
        destroy = () => hls.destroy();
      }).catch(() => setFailed(true));
    }
    return () => destroy();
  }, [url]);
  if (failed) return <div className="cam-dormant">Stream unavailable. Retrying when the session renews.</div>;
  return <video ref={ref} muted autoPlay playsInline aria-label={label} />;
}

/** Demo-only stand-in for a live stream: a moving synthetic scene, clearly marked Simulated. */
function SimulatedFeed({ seed, label }: { seed: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const W = (c.width = 320), H = (c.height = 180);
    let raf = 0, last = 0;
    const draw = (t: number) => {
      raf = requestAnimationFrame(draw);
      if (t - last < 100) return; // ~10 fps, like a CCTV substream
      last = t;
      ctx.fillStyle = '#1b2230'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#262f3f'; ctx.fillRect(0, H * 0.62, W, H * 0.38); // floor
      ctx.fillStyle = '#323c4f';
      for (let i = 0; i < 4; i++) ctx.fillRect(20 + i * 78 + (seed % 3) * 4, 40, 46, 76); // shelving
      const x = ((t / 40 + seed * 60) % (W + 40)) - 20; // a figure walking through
      ctx.fillStyle = '#6b7790';
      ctx.beginPath(); ctx.ellipse(x, H * 0.55, 9, 24, 0, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(x, H * 0.55 - 31, 7, 0, Math.PI * 2); ctx.fill();
      const img = ctx.getImageData(0, 0, W, H); // sensor noise
      for (let p = 0; p < img.data.length; p += 4 * 3) { const n = (Math.random() - 0.5) * 26; img.data[p] += n; img.data[p + 1] += n; img.data[p + 2] += n; }
      ctx.putImageData(img, 0, 0);
      if (reduce) cancelAnimationFrame(raf);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [seed]);
  return <canvas ref={ref} role="img" aria-label={`${label} (simulated demo feed)`} />;
}

/**
 * Every camera-list refetch returns a fresh KVS session URL. Keep playing the current one
 * and switch only when it is within a minute of expiring, so the video doesn't restart.
 */
function useStableStream(cam: Camera): string | undefined {
  const [cur, setCur] = useState<{ url: string; exp?: number } | undefined>();
  const exp = cam.expiresAt ? Date.parse(cam.expiresAt) : undefined;
  useEffect(() => {
    if (!cam.hlsUrl) { setCur(undefined); return; }
    setCur((c) => (!c || (c.exp !== undefined && c.exp - Date.now() < 60_000) ? { url: cam.hlsUrl!, exp } : c));
  }, [cam.hlsUrl, exp]);
  return cur?.url;
}

function CameraTile({ cam, index, focused, onFocus, time }: { cam: Camera; index: number; focused: boolean; onFocus: () => void; time: string }) {
  const live = cam.status === 'live';
  const url = useStableStream(cam);
  return (
    <figure className="cam-tile" style={{ margin: 0 }}>
      <div className="cam" data-live={live} data-status={cam.status}>
        {live ? (url ? <HlsVideo key={url} url={url} label={cam.name} />
            : usingMock ? <SimulatedFeed seed={index} label={cam.name} />
            : <div className="cam-dormant"><span><strong>● Live</strong><br />{cam.hlsUrl ? 'Connecting…' : 'Your role can see alerts but not video.'}</span></div>)
          : cam.status === 'offline' ? <div className="cam-dormant cam-offline"><span><strong>✕ Offline</strong><br />No signal from camera</span></div>
          : <div className="cam-dormant"><span><strong>Standby</strong><br />Recording to edge NVR. Streams when an incident opens here.</span></div>}
        <div className="cam-overlay">
          <div className="top">
            <span className="cam-tag">{cam.id}</span>
            {live ? <span className="cam-tag rec" style={{ flex: 'none' }}>● Live{usingMock ? ' · Sim' : !cam.hlsUrl ? ' · No access' : ''}</span> : <span className="cam-tag">{cam.status === 'offline' ? 'Offline' : 'Standby'}</span>}
          </div>
          <div className="bottom"><span /><span className="cam-tag mono">{time}</span></div>
        </div>
        {live && (url || usingMock) && <button className="cam-hit" onClick={onFocus} aria-label={focused ? `Back to all cameras` : `Enlarge ${cam.name}`} />}
      </div>
      <figcaption className="cam-cap">
        <span className="cam-name">{cam.zone}</span>
        <span className="muted">{cam.storeName}</span>
        {cam.incidentId && <Link to={`/incidents/${cam.incidentId}`} className="cam-inc">{cam.incidentId}</Link>}
      </figcaption>
    </figure>
  );
}

/** Live streams first, then offline cameras, then standby tiles. */
export function CameraWall({ data }: { data: CameraList | null }) {
  const [showAll, setShowAll] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const time = useClock();
  if (!data) return <Loading />;
  if (!data.available) return (
    <div className="empty">
      Camera feeds are not connected yet. Live video appears here once the backend serves the store cameras endpoint.
    </div>
  );
  const rank = { live: 0, offline: 1, dormant: 2 };
  const sorted = [...data.cameras].sort((a, b) => rank[a.status] - rank[b.status]);
  const live = sorted.filter((c) => c.status === 'live');
  const focused = focus ? sorted.find((c) => c.id === focus && c.status === 'live') : undefined;
  const shown = focused ? [focused] : showAll ? sorted : sorted.filter((c) => c.status !== 'dormant').concat(live.length ? [] : sorted.slice(0, 4));
  const standby = sorted.filter((c) => c.status === 'dormant').length;
  return (
    <>
      <div className="row cam-toolbar">
        <span className="small"><strong>{live.length}</strong> streaming · {standby} on standby</span>
        <span className="header-spacer" />
        {focused
          ? <button className="btn btn-sm" onClick={() => setFocus(null)}>Show all</button>
          : <div className="seg" role="group" aria-label="Cameras to show">
              <button className={!showAll ? 'on' : ''} aria-pressed={!showAll} onClick={() => setShowAll(false)}>Active</button>
              <button className={showAll ? 'on' : ''} aria-pressed={showAll} onClick={() => setShowAll(true)}>All {sorted.length}</button>
            </div>}
      </div>
      {live.length === 0 && !showAll && <div className="small muted" style={{ marginBottom: 8 }}>No incident is open, so every camera is on standby.</div>}
      <div className={`cam-grid${focused ? ' focus' : ''}`}>
        {shown.map((c) => (
          <CameraTile key={c.id} cam={c} index={sorted.indexOf(c)} time={time} focused={!!focused} onFocus={() => setFocus(focused ? null : c.id)} />
        ))}
      </div>
      {usingMock && live.length > 0 && <div className="small muted" style={{ marginTop: 8 }}>SIM: demo tiles show a simulated scene, not real camera video.</div>}
    </>
  );
}

/* ------------------------------ Event log ------------------------------ */

const KIND: Record<FeedEvent['kind'], { level: Level; label: string; group: 'alarm' | 'system' | 'activity' }> = {
  tamper: { level: 'critical', label: 'Tamper', group: 'alarm' },
  left_zone: { level: 'critical', label: 'Left zone', group: 'alarm' },
  perimeter: { level: 'serious', label: 'Perimeter', group: 'alarm' },
  heartbeat_lost: { level: 'warning', label: 'Heartbeat', group: 'system' },
  battery_low: { level: 'warning', label: 'Battery', group: 'system' },
  gateway: { level: 'info', label: 'Gateway', group: 'system' },
  decision: { level: 'info', label: 'Decision', group: 'activity' },
  armed: { level: 'good', label: 'Armed', group: 'activity' },
  released: { level: 'offline', label: 'Released', group: 'activity' },
};
const SEV_LEVEL: Record<Severity, Level> = { critical: 'critical', high: 'serious', medium: 'warning', low: 'info' };
const FILTERS = [['all', 'All'], ['alarm', 'Alarms'], ['system', 'System'], ['activity', 'Activity']] as const;

/** Newest-first log of store events, refreshed every few seconds. Pausing freezes the list for reading. */
export function EventLog({ storeIds, incidents, role }: { storeIds: string[]; incidents?: Incident[] | null; role: string }) {
  const feed = useData(() => api.feed(storeIds), [role], 5000);
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>('all');
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<FeedEvent[] | null>(null);
  const seen = useRef<Set<string> | null>(null);
  const events = paused ? frozen : feed.data;

  const fresh = useMemo(() => {
    const ids = new Set<string>();
    if (!events) return ids;
    if (seen.current) events.forEach((e) => { if (!seen.current!.has(e.id)) ids.add(e.id); });
    seen.current = new Set(events.map((e) => e.id));
    return ids;
  }, [events]);

  const sev = new Map((incidents ?? []).map((i) => [i.id, i.severity]));
  const rows = (events ?? []).filter((e) => filter === 'all' || KIND[e.kind]?.group === filter);

  return (
    <>
      <div className="row cam-toolbar">
        <div className="seg" role="group" aria-label="Filter events">
          {FILTERS.map(([k, l]) => <button key={k} className={filter === k ? 'on' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>)}
        </div>
        <span className="header-spacer" />
        <button className="btn btn-sm" aria-pressed={paused} onClick={() => { setFrozen(feed.data); setPaused((p) => !p); }}>
          {paused ? '▶ Resume' : '❚❚ Pause'}
        </button>
      </div>
      {feed.error && <div className="small" style={{ color: 'var(--critical)' }}>Event feed error: {feed.error}</div>}
      {!events ? <Loading /> : rows.length === 0 ? <div className="empty">No events in the last 6 hours.</div> : (
        <div className="log" role="log" aria-live={paused ? 'off' : 'polite'} aria-label="Active event log">
          {rows.map((e) => {
            const k = KIND[e.kind] ?? KIND.gateway;
            const s = e.incidentId && sev.get(e.incidentId);
            const level = s ? SEV_LEVEL[s] : k.level;
            const inner = (
              <>
                <span className="log-time">{new Date(e.ts).toLocaleTimeString([], { hour12: false })}</span>
                <span className="log-sev" style={{ '--sev': `var(--${level})` } as CSSProperties} data-level={level} aria-label={level}>{LEVEL_ICON[level]}</span>
                <span style={{ minWidth: 0 }}>
                  <span className="log-kind">{k.label}</span> {e.text}
                  <div className="small muted">{e.storeName}{e.incidentId ? ` · ${e.incidentId}` : ''}</div>
                </span>
              </>
            );
            const cls = `log-row${fresh.has(e.id) ? ' new' : ''}`;
            return e.incidentId
              ? <Link key={e.id} to={`/incidents/${e.incidentId}`} className={cls}>{inner}</Link>
              : <div key={e.id} className={cls}>{inner}</div>;
          })}
        </div>
      )}
      {paused && <div className="small muted" style={{ marginTop: 6 }}>Paused. New events are held until you resume.</div>}
    </>
  );
}
