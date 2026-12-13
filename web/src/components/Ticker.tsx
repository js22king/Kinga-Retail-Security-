import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { useData } from '../hooks';
import { useSession } from '../session';
import type { FeedEvent } from '../api/types';
import { timeAgo } from '../format';

const KIND: Record<FeedEvent['kind'], { icon: string; color: string }> = {
  tamper: { icon: '◆', color: 'var(--critical)' },
  left_zone: { icon: '◆', color: 'var(--critical)' },
  perimeter: { icon: '▲', color: 'var(--serious)' },
  heartbeat_lost: { icon: '▲', color: 'var(--serious)' },
  battery_low: { icon: '●', color: 'var(--warning)' },
  gateway: { icon: '●', color: 'var(--text-secondary)' },
  armed: { icon: '○', color: 'var(--accent)' },
  released: { icon: '○', color: 'var(--good)' },
  decision: { icon: '✓', color: 'var(--good)' },
};

/** Non-intrusive live stream of module events. Pauses on hover; static with reduced motion. */
export default function Ticker() {
  const { session } = useSession();
  const { data } = useData(() => api.feed(session.storeIds), [session.role], 7000);
  if (!data?.length) return null;
  const row = (suffix: string) => data.map((e) => {
    const k = KIND[e.kind];
    const body = <><span aria-hidden style={{ color: k.color }}>{k.icon}</span> <span>{e.text}</span> <span className="muted small">· {e.storeName} · {timeAgo(e.ts)}</span></>;
    return e.incidentId
      ? <Link key={e.id + suffix} to={`/incidents/${e.incidentId}`} style={{ color: 'inherit', textDecoration: 'none' }}>{body}</Link>
      : <span key={e.id + suffix}>{body}</span>;
  });
  return (
    <div className="ticker" role="log" aria-live="off" aria-label="Live event feed">
      <span className="ticker-label"><span className="pulse" aria-hidden />Live</span>
      <div className="ticker-track"><div className="ticker-inner">{row('a')}<span aria-hidden style={{ display: 'contents' }}>{row('b')}</span></div></div>
    </div>
  );
}
