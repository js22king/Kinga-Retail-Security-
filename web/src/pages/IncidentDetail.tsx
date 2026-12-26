import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api/client';
import type { IncidentAction, ItemTaken } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Card, ErrorBanner, Loading, SeverityChip, StatusChip } from '../components/ui';
import LiveMap from '../components/LiveMap';
import TrackingPanel from '../components/TrackingPanel';
import { STATE_LABEL, TRIGGER_LABEL, money, timeAgo } from '../format';

const ACTION_LABEL: Record<IncidentAction, string> = {
  confirm_subject: 'Confirm subject', false_alarm: 'False alarm', no_theft: 'No theft', stolen: 'Stolen', recovered: 'Mark recovered', close: 'Close case',
};

export default function IncidentDetail() {
  const { id = '' } = useParams();
  const { can } = useSession();
  const loc = useLocation();
  const { data: inc, error, refresh, setData } = useData(() => api.incident(id), [id], 5000);
  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [items, setItems] = useState<ItemTaken[]>([]);
  const [ack, setAck] = useState(false);

  useEffect(() => { if (loc.hash === '#tracking') document.getElementById('tracking')?.scrollIntoView({ behavior: 'smooth' }); if (loc.hash === '#map') document.getElementById('map')?.scrollIntoView({ behavior: 'smooth' }); }, [loc.hash, inc?.track]);

  async function act(action: IncidentAction, body?: { reason?: string; itemsTaken?: ItemTaken[] }) {
    setBusy(true); setActionErr(null);
    try { const r = await api.incidentAction(id, action, body); if (r) setData(r); else refresh(); }
    catch (e) { setActionErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  function openStolen() {
    setReason('');
    setAck(false);
    setItems(inc?.prefillItemsTaken?.length ? inc.prefillItemsTaken : inc?.item ? [{ sku: inc.item.sku, description: inc.item.description, quantity: 1, unitPrice: inc.item.unitPrice }] : [{ description: '', quantity: 1 }]);
    dialog.current?.showModal();
  }

  if (!inc) return error ? <ErrorBanner error={error} /> : <Loading />;
  const allowed = inc.allowedActions ?? [];
  // Stolen is operator-only: hide it unless the backend allows it AND this is a store operator.
  const canStolen = allowed.includes('stolen') && can('confirmStolen');
  const others = allowed.filter((a) => a !== 'stolen');
  const total = items.reduce((s, i) => s + (i.unitPrice ?? 0) * i.quantity, 0);

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow"><Link to="/incidents">Incidents</Link> / {inc.id}</div>
          <h1>{inc.item?.description ?? `Module ${inc.moduleId}`}</h1>
          <p>{inc.storeName} · {inc.zone}{inc.displayId ? ` · Display ${inc.displayId}` : ''} · opened {timeAgo(inc.openedAt)}</p>
        </div>
        <div className="row"><SeverityChip s={inc.severity} /><StatusChip color="var(--accent)" label={STATE_LABEL[inc.state]} /></div>
      </div>
      <ErrorBanner error={actionErr} />

      <div className="grid">
        <div id="tracking" className="span-12" style={{ height: 0 }} aria-hidden />
        <TrackingPanel incidentId={inc.id} storeId={inc.storeId} openedAt={inc.openedAt} active={['open', 'identifying', 'tracking', 'stolen'].includes(inc.state)} />
        <Card className="span-4" title="Decision" sub={inc.decisionDeadline ? `Auto-purges ${new Date(inc.decisionDeadline).toLocaleString()} if undecided` : 'Data stays temporary until someone commits it'}>
          {!inc.acknowledged && can('decideIncidents') && ['open', 'identifying', 'tracking'].includes(inc.state) && (
            <button className="btn btn-primary" style={{ width: '100%', marginBottom: 10 }} disabled={busy} onClick={async () => {
              setBusy(true); setActionErr(null);
              try { const r = await api.acknowledge(id); if (r) setData(r); } catch (e) { setActionErr((e as Error).message); } finally { setBusy(false); }
            }}>Acknowledge</button>
          )}
          {allowed.length === 0 ? <div className="muted">No actions available for your role in this state.</div> : (
            <div className="stack" style={{ gap: 10 }}>
              {others.map((a) => (
                <button key={a} className={`btn ${a === 'confirm_subject' || a === 'recovered' ? 'btn-primary' : ''}`} disabled={busy} onClick={() => act(a)}>{ACTION_LABEL[a]}</button>
              ))}
              {canStolen && (
                <button className="btn btn-danger" disabled={busy} onClick={openStolen}>Stolen…</button>
              )}
              {allowed.includes('stolen') && !can('confirmStolen') && (
                <p className="small muted">Only a store operator on monitor duty can confirm Stolen.</p>
              )}
            </div>
          )}
        </Card>

        <Card className="span-8" title="Details">
          <table className="table">
            <tbody>
              <tr><td className="muted">Trigger</td><td>{TRIGGER_LABEL[inc.trigger as keyof typeof TRIGGER_LABEL] ?? inc.trigger}{inc.likelyDeadBattery && <span className="chip" style={{ marginLeft: 8 }}>Likely dead battery</span>}</td></tr>
              <tr><td className="muted">Module</td><td className="mono">{inc.moduleId} <span className={`chip ${inc.tier === 'premium' ? 'chip-accent' : ''}`}>{inc.tier === 'premium' ? 'Premium · GPS' : 'Standard · BLE'}</span></td></tr>
              {inc.item && <tr><td className="muted">Item</td><td>{inc.item.description} <span className="muted mono">{inc.item.sku}</span>{inc.item.unitPrice ? ` · ${money(inc.item.unitPrice)}` : ''}</td></tr>}
              {inc.policeCaseNumber && <tr><td className="muted">Police case</td><td>{inc.agency} · {inc.policeCaseNumber}</td></tr>}
              {inc.liveShareUrl && <tr><td className="muted">Police live link</td><td><a href={inc.liveShareUrl} target="_blank" rel="noreferrer">{inc.liveShareUrl}</a> <span className="small muted">(view only, time-limited)</span></td></tr>}
            </tbody>
          </table>
        </Card>

        {inc.tier === 'premium' && (
          <div className="span-12" id="map">
            <Card title={<span className="row" style={{ gap: 8 }}>{inc.state === 'tracking' || inc.state === 'stolen' || inc.state === 'handed_off' ? <span className="pulse" aria-hidden /> : null}Live GPS tracking</span>} sub="Premium module · 1 Hz breadcrumbs once it leaves BLE range · shared only with law enforcement">
              {inc.track?.length ? <LiveMap track={inc.track} /> : <div className="empty">No GPS fixes yet. The modem wakes when the module leaves range or is tampered with.</div>}
            </Card>
          </div>
        )}
      </div>

      <dialog ref={dialog} aria-labelledby="stolen-title" onClose={() => setBusy(false)}>
        <form method="dialog" className="stack" onSubmit={(e) => {
          e.preventDefault();
          dialog.current?.close();
          act('stolen', { reason, itemsTaken: items.filter((i) => i.description.trim()) });
        }}>
          <div>
            <div className="eyebrow">Commit evidence</div>
            <h2 id="stolen-title">Confirm Stolen</h2>
            <p className="small muted">This seals a signed evidence bundle for law enforcement and cannot be undone.</p>
          </div>
          <label className="field">Reason<textarea required rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What you saw, e.g. subject removed TV past exit without paying" /></label>
          <div className="stack" style={{ gap: 8 }}>
            <span className="small muted">Items taken</span>
            {items.map((it, k) => (
              <div className="row" key={k}>
                <input className="grow" required aria-label="Description" value={it.description} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, description: e.target.value } : x)))} placeholder="Description" />
                <input style={{ width: 70 }} type="number" min={1} aria-label="Quantity" value={it.quantity} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, quantity: Number(e.target.value) } : x)))} />
                <input style={{ width: 100 }} type="number" min={0} step="0.01" aria-label="Unit price" value={it.unitPrice ?? ''} onChange={(e) => setItems(items.map((x, j) => (j === k ? { ...x, unitPrice: e.target.value ? Number(e.target.value) : undefined } : x)))} placeholder="Price" />
              </div>
            ))}
            <div className="row"><button type="button" className="btn btn-sm btn-ghost" onClick={() => setItems([...items, { description: '', quantity: 1 }])}>Add item</button><span className="small muted" style={{ marginLeft: 'auto' }}>Total {money(total)}</span></div>
          </div>
          <label className="row small"><input type="checkbox" style={{ width: 18, minHeight: 18 }} checked={ack} onChange={(e) => setAck(e.target.checked)} required />I confirm this is a verified theft.</label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" onClick={() => dialog.current?.close()}>Cancel</button>
            <button type="submit" className="btn btn-danger" disabled={!ack || !reason.trim()}>Confirm Stolen</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
