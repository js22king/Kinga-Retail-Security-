// Shared UI pieces for the Kinga app: icons, chips, cards, camera tiles, the store map, sheets.
import { useEffect, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CAMERAS, type IconName, type Tone } from './model';

const P: Record<IconName, ReactNode> = {
  house: <path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z" />,
  camera: <><rect x="2" y="6" width="14" height="12" rx="2" /><path d="m16 10 6-3v10l-6-3" /></>,
  bell: <><path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 21h4" /></>,
  truck: <><path d="M1 6h13v10H1zM14 9h4l3 3v4h-7" /><circle cx="5" cy="18" r="2" /><circle cx="17" cy="18" r="2" /></>,
  key: <><path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z" /><circle cx="12" cy="10" r="2" /><path d="M12 12v5M12 15h2" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z" />,
  eye: <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>,
  shieldCheck: <><path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z" /><path d="m9 12 2 2 4-4" /></>,
  shield: <path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z" />,
  triangle: <><path d="M12 3 2 21h20z" /><path d="M12 10v5M12 18v.5" /></>,
  pulse: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  cloudOff: <path d="m3 3 18 18M17.5 17.5H7a5 5 0 0 1-1-9.9M10 5.5A6 6 0 0 1 18 10a4 4 0 0 1 2.5 6.5" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></>,
  link: <path d="m9 15-2 2a3 3 0 0 1-4-4l2-2M15 9l2-2a3 3 0 0 1 4 4l-2 2M8 3v3M3 8h3M16 21v-3M21 16h-3" />,
  pin: <><path d="M12 22s7-7 7-12a7 7 0 0 0-14 0c0 5 7 12 7 12z" /><circle cx="12" cy="10" r="2.5" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  scan: <path d="M3 7V3h4M17 3h4v4M21 17v4h-4M7 21H3v-4M7 12h10" />,
  chev: <path d="m9 6 6 6-6 6" />,
  down: <path d="m6 9 6 6 6-6" />,
  back: <path d="m15 6-6 6 6 6" />,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  pause: <path d="M9 5v14M15 5v14" />,
  play: <path d="m7 4 13 8-13 8z" />,
  upload: <path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />,
  download: <path d="M12 4v12M7 11l5 5 5-5M4 20h16" />,
  grid: <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />,
  police: <><path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z" /><path d="m12 8 1.2 2.5 2.8.4-2 2 .5 2.8-2.5-1.3-2.5 1.3.5-2.8-2-2 2.8-.4z" /></>,
  check: <path d="m5 12 5 5 9-10" />,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  chart: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></>,
  logout: <path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  plus: <path d="M12 5v14M5 12h14" />,
  fingerprint: <path d="M12 11v3a7 7 0 0 1-2 5M8.5 8.5A5 5 0 0 1 17 12v2M5 10a7 7 0 0 1 13-3.5M15.5 16a10 10 0 0 1-1.5 4M12 7a5 5 0 0 0-5 5v1" />,
  wall: <path d="M3 4h18v16H3zM3 12h18M12 4v16" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  battery: <><rect x="2" y="7" width="18" height="10" rx="2" /><path d="M22 11v2" /></>,
  map: <path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2ZM9 4v14M15 6v14" />,
  box: <path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5zM3 7.5 12 12l9-4.5M12 12v9" />,
  doc: <path d="M6 2h9l5 5v15H6zM14 2v6h6M9 13h8M9 17h8" />,
};
export function I({ n, s = 20, className }: { n: IconName; s?: number; className?: string }) {
  return <svg className={`ic ${className ?? ''}`} width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">{P[n]}</svg>;
}

export function Chip({ tone = 'info', icon, children, pulse, big }: { tone?: Tone; icon?: IconName; children: ReactNode; pulse?: boolean; big?: boolean }) {
  return <span className={`kchip t-${tone}${pulse ? ' kpulse' : ''}${big ? ' big' : ''}`}>{icon && <I n={icon} s={big ? 15 : 13} />}{children}</span>;
}

export function Card({ title, to, right, children, tone, className }: { title?: ReactNode; to?: string; right?: ReactNode; children: ReactNode; tone?: Tone; className?: string }) {
  const head = title !== undefined && (
    <div className="ct">
      <span>{title}</span>
      <span className="ct-r">{right}{to && <I n="chev" s={18} />}</span>
    </div>
  );
  return (
    <section className={`kcard${tone ? ` edge t-${tone}` : ''} ${className ?? ''}`}>
      {to ? <Link to={to} className="ct-link">{head}</Link> : head}
      {children}
    </section>
  );
}

export function Note({ tone, icon, children }: { tone: Tone; icon: IconName; children: ReactNode }) {
  return <div className={`note t-${tone}`} role={tone === 'bad' ? 'alert' : undefined}><I n={icon} s={18} /><div>{children}</div></div>;
}

/** Simulated camera scene for the demo (marked SIM). Real tiles play the HLS link. */
export function Scene({ subject }: { subject: boolean }) {
  return (
    <svg className="scene" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <path d="M0 70 L160 62 L160 100 L0 100Z" fill="#1b232c" />
      <path d="M8 18h40v52H8zM112 14h42v50h-42z" fill="#2a3542" />
      {[24, 34, 44, 54, 64].map((y) => <path key={y} d={`M8 ${y}h40M112 ${y - 4}h42`} stroke="#3d4b5a" strokeWidth="2" />)}
      <path d="M60 20h40v46H60z" fill="#253039" />
      {[30, 40, 50, 60].map((y) => <path key={y} d={`M60 ${y}h40`} stroke="#36434f" strokeWidth="2" />)}
      {subject && (
        <g className="subject">
          <circle cx="88" cy="40" r="6" fill="#9aa6b2" /><rect x="80" y="47" width="16" height="30" rx="6" fill="#5c6875" /><rect x="94" y="50" width="8" height="15" rx="2" fill="#7d8894" />
          <rect x="74" y="31" width="34" height="50" fill="none" stroke="#7fb2ff" strokeWidth="1.5" strokeDasharray="4 3" />
        </g>
      )}
    </svg>
  );
}

export type CamMode = 'live' | 'dormant' | 'offline' | 'camoff' | 'norec' | 'noaccess';
export function CamTile({ label, mode, clock, sim = true, badge }: { label: string; mode: CamMode; clock?: string; sim?: boolean; badge?: ReactNode }) {
  const over: Partial<Record<CamMode, [IconName, string]>> = {
    dormant: ['moon', 'Dormant'], offline: ['cloudOff', 'No link'], camoff: ['triangle', 'Camera offline'], norec: ['triangle', 'Recording unavailable'], noaccess: ['lock', 'Live · No access'],
  };
  return (
    <div className={`kcam ${mode !== 'live' ? 'dorm' : ''}`}>
      <Scene subject={mode === 'live'} />
      {mode === 'live' && <div className="kcam-tag"><span className="livechip"><i />Live{sim ? ' · SIM' : ''}</span>{badge}</div>}
      {over[mode] && <div className="cam-ov"><I n={over[mode]![0]} s={18} /><span>{over[mode]![1]}</span></div>}
      <div className="cam-lb">{label}</div>
      {clock && mode === 'live' && <div className="cam-clock">{clock}</div>}
    </div>
  );
}

/** Store floor plan: aisles, camera cones, geofence line, exits, module pins and the incident trail. */
export function StoreMap({ incident, height = 200, pins = 'status', lost }: { incident?: boolean; height?: number; pins?: 'status' | 'photos'; lost?: boolean }) {
  const aisles = [0, 1, 2, 3, 4, 5];
  const modPins: [number, number][] = [[56, 60], [100, 110], [144, 50], [190, 90], [200, 124], [56, 120], [100, 58]];
  return (
    <svg className="kmap" viewBox="0 0 320 214" style={{ height }} role="img" aria-label="Store floor plan with cameras, geofence and module pins">
      <rect x="4" y="4" width="312" height="206" rx="6" fill="none" stroke="var(--mut)" strokeWidth="2" />
      {aisles.map((i) => (
        <g key={i}>
          <rect x={34 + i * 44} y="34" width="22" height="104" rx="2" fill="var(--line)" />
          <text x={45 + i * 44} y="28" fontSize="12" textAnchor="middle" fill="var(--mut)">{9 + i}</text>
        </g>
      ))}
      {[[18, 18, 'M18 18 L70 30 L52 60Z'], [302, 18, 'M302 18 L250 30 L268 62Z'], [160, 150, 'M160 150 L120 196 L200 196Z'], [300, 196, 'M300 196 L246 170 L262 150Z']].map((c) => (
        <g key={String(c[2])}><path d={String(c[2])} fill="var(--steel)" opacity=".18" /><rect x={Number(c[0]) - 5} y={Number(c[1]) - 4} width="10" height="8" rx="2" fill="var(--steel)" /></g>
      ))}
      <path d="M10 182H310" stroke="var(--bad)" strokeWidth="2" strokeDasharray="6 4" opacity=".7" />
      <text x="12" y="176" fontSize="12" fill="var(--bad)">Geofence</text>
      <path d="M40 210h50M230 210h50" stroke="var(--ok)" strokeWidth="5" />
      <text x="65" y="200" fontSize="12" textAnchor="middle" fill="var(--mut)">Exit 1</text>
      <text x="228" y="200" fontSize="12" textAnchor="middle" fill="var(--mut)">Exit 2</text>
      {modPins.map(([x, y]) => pins === 'photos'
        ? <rect key={`${x}${y}`} x={x - 7} y={y - 7} width="14" height="14" rx="3" fill="var(--sunk)" stroke="var(--ok)" strokeWidth="2" />
        : <circle key={`${x}${y}`} cx={x} cy={y} r="5" fill="var(--ok)" stroke="var(--card)" strokeWidth="2" />)}
      {incident ? (
        <g>
          <circle cx="266" cy="76" r="14" fill="var(--bad)" opacity=".18" />
          <path d={lost ? 'M266 76 C 262 110, 280 140, 262 172' : 'M266 76 C 262 110, 280 140, 262 172 S 256 196 256 204'} fill="none" stroke="var(--bad)" strokeWidth="2.5" strokeDasharray="1 6" strokeLinecap="round" />
          <circle cx="266" cy="76" r="6" fill="var(--bad)" stroke="var(--card)" strokeWidth="2" />
          <circle cx={lost ? 262 : 257} cy={lost ? 172 : 198} r="5" fill="none" stroke="var(--bad)" strokeWidth="2.5" />
        </g>
      ) : <circle cx="276" cy="100" r="5" fill="var(--ok)" stroke="var(--card)" strokeWidth="2" />}
    </svg>
  );
}

export const camName = (id: string) => { const c = CAMERAS.find((x) => x.id === id); return c ? `${c.id} · ${c.name}` : id; };

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="sheet-wrap" role="dialog" aria-modal="true" aria-label={title}>
      <div className="dim" onClick={onClose} />
      <div className="sheet">
        <div className="sheet-h"><h3>{title}</h3><button className="hb" onClick={onClose} aria-label="Close"><I n="x" /></button></div>
        {children}
      </div>
    </div>
  );
}

/** MFA re-check before a sensitive action. Demo accepts any 6 digits or the passkey button. */
export function MfaSheet({ action, onDone, onClose }: { action: string; onDone: () => void; onClose: () => void }) {
  return (
    <Sheet title="Confirm it's you" onClose={onClose}>
      <p className="mut">{action} needs a fresh MFA check. It is written to the audit log.</p>
      <button className="kbtn pri w" onClick={onDone}><I n="fingerprint" />Use passkey</button>
      <form className="mfa-row" onSubmit={(e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get('code'); if (/^\d{6}$/.test(String(v))) onDone(); }}>
        <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} placeholder="6-digit code" aria-label="Authenticator code" required />
        <button className="kbtn">Verify</button>
      </form>
      <p className="mut ksmall">SMS codes are not offered. Five failed tries lock the account for 15 minutes.</p>
    </Sheet>
  );
}

export function Blank({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return <div className="blank"><I n={icon} s={40} /><b>{title}</b>{children && <span>{children}</span>}</div>;
}

export function AdSlot({ kind, house }: { kind: 'card' | 'row' | 'banner'; house?: boolean }) {
  const copy = house ? ['Kinga', 'Premium modules with eSIM tracking. Replacement adhesive pads in stock.'] : ['Sponsored', 'Anti-slip shelf liners for power-tool aisles'];
  if (kind === 'row') return <div className="shp adrow"><span className="ad-img sm"><I n="grid" /></span><div><span className="sp">{copy[0]}</span> <span>Pallet wrap for tagged freight</span></div></div>;
  return (
    <aside className={`ad ${kind}`} aria-label={house ? 'Kinga product ad' : 'Sponsored'}>
      <span className="ad-img">{house ? <I n="box" s={28} /> : 'Image'}</span>
      <div><span className="sp">{copy[0]}</span><p className="ad-t">{copy[1]}</p><p className="mut ksmall">{house ? 'Kinga house ad' : 'Contextual ad, no tracking'}</p></div>
    </aside>
  );
}
