// AI tracking for one incident: subject path, camera handoff and independent multi-angle viewing.
// Reached from alarm pop-ups ("Watch live"), Watch Mode and the incident page.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api/client';
import type { Incident } from '../api/types';
import { useSession } from '../session';
import TrackingPanel from '../components/TrackingPanel';

const ACTIVE = ['open', 'identifying', 'tracking', 'stolen'];

export default function TrackPage() {
  const { id = '' } = useParams();
  const { session } = useSession();
  const [inc, setInc] = useState<Incident | null | undefined>(undefined);
  // Fallback for incidents only the sample app knows about (demo mode): first store, opened 5 minutes ago.
  const [fallbackAt] = useState(() => new Date(Date.now() - 5 * 60_000).toISOString());

  useEffect(() => {
    let stop = false;
    api.incident(id).then((i) => { if (!stop) setInc(i); }).catch(() => { if (!stop) setInc(null); });
    return () => { stop = true; };
  }, [id]);

  if (inc === undefined) return <div className="kpage"><p className="mut">Loading tracking…</p></div>;
  const storeId = inc?.storeId ?? session.storeIds[0] ?? 'st-101';
  const openedAt = inc?.openedAt ?? fallbackAt;
  const active = inc ? ACTIVE.includes(inc.state) : true;

  return (
    <div className="kpage">
      <div className="track-head">
        <Link to={`/alerts/${encodeURIComponent(id)}`} className="kbtn">Back to incident</Link>
        <h1>AI tracking</h1>
        {inc && <span className="mut">{inc.zone} · {inc.storeName}</span>}
      </div>
      <TrackingPanel incidentId={id} storeId={storeId} openedAt={openedAt} active={active} />
    </div>
  );
}
