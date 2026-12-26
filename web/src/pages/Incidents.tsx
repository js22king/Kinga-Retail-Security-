import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { Incident } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Card, ErrorBanner, Loading, SeverityChip, StatusChip } from '../components/ui';
import { STATE_LABEL, TRIGGER_LABEL, timeAgo } from '../format';

const ACTIVE = ['open', 'identifying', 'tracking'];
const FILTERS = { active: 'Active', unacked: 'Unacknowledged', police: 'With police', closed: 'Closed', all: 'All' } as const;
type Filter = keyof typeof FILTERS;

function match(i: Incident, f: Filter) {
  if (f === 'active') return ACTIVE.includes(i.state);
  if (f === 'unacked') return ACTIVE.includes(i.state) && !i.acknowledged;
  if (f === 'police') return i.state === 'stolen' || i.state === 'handed_off';
  if (f === 'closed') return !ACTIVE.includes(i.state) && i.state !== 'stolen' && i.state !== 'handed_off';
  return true;
}
const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export default function Incidents() {
  const { session } = useSession();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const filter = (params.get('filter') as Filter) || 'active';
  const [q, setQ] = useState('');
  const { data, error } = useData(() => api.incidents(session.storeIds), [session.role, session.storeIds.join()], 8000);

  const list = useMemo(() => (data ?? [])
    .filter((i) => match(i, filter))
    .filter((i) => !q || `${i.id} ${i.storeName} ${i.zone} ${i.item?.description ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || b.openedAt.localeCompare(a.openedAt)),
  [data, filter, q]);

  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">Silent alarms</div><h1>Incidents</h1><p>Unacknowledged and most severe first. Nothing sounds on site.</p></div>
      </div>
      <ErrorBanner error={error} />
      <div className="row" style={{ marginBottom: 14 }}>
        <div className="tabs" role="tablist" aria-label="Filter incidents">
          {(Object.keys(FILTERS) as Filter[]).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} onClick={() => setParams({ filter: f })}>
              {FILTERS[f]} {data && <span className="muted">({data.filter((i) => match(i, f)).length})</span>}
            </button>
          ))}
        </div>
        <label className="grow"><span className="sr-only">Search incidents</span><input placeholder="Search ID, store, zone or item" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      <Card>
        {!data ? <Loading /> : list.length === 0 ? <div className="empty">No incidents in this view.</div> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Incident</th><th>Severity</th><th>Trigger</th><th>Location</th><th>Item</th><th>State</th><th className="num">Opened</th></tr></thead>
              <tbody>
                {list.map((i) => (
                  <tr key={i.id} className="clickable" onClick={() => nav(`/incidents/${i.id}`)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && nav(`/incidents/${i.id}`)}>
                    <td><span className="row" style={{ gap: 8 }}>{!i.acknowledged && <span className="pulse" aria-label="Unacknowledged" />}<strong className="mono">{i.id}</strong>{i.tier === 'premium' && <span className="chip chip-accent">GPS</span>}</span></td>
                    <td><SeverityChip s={i.severity} /></td>
                    <td>{TRIGGER_LABEL[i.trigger as keyof typeof TRIGGER_LABEL] ?? i.trigger}</td>
                    <td>{i.storeName}<div className="small muted">{i.zone}{i.displayId ? ` · ${i.displayId}` : ''}</div></td>
                    <td>{i.item?.description ?? <span className="muted">Module {i.moduleId}</span>}</td>
                    <td><StatusChip color={ACTIVE.includes(i.state) ? 'var(--accent)' : 'var(--text-muted)'} label={STATE_LABEL[i.state]} /></td>
                    <td className="num muted">{timeAgo(i.openedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
