import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { InventoryItem, Module } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Battery, Card, ErrorBanner, Loading, Signal, StatusChip } from '../components/ui';
import InventoryPanel from '../components/InventoryPanel';
import ItemPicker from '../components/ItemPicker';
import Scanner from '../components/Scanner';
import StorePicker from '../components/StorePicker';
import { IconX } from '../components/icons';
import { timeAgo } from '../format';

const TABS = { fleet: 'Inventory matrix', tag: 'Pair', release: 'Release', inventory: 'Inventory list' } as const;
type Tab = keyof typeof TABS;
const STATUS: Record<Module['status'], { label: string; color: string }> = {
  armed: { label: 'Armed', color: 'var(--accent)' },
  tracking: { label: 'In incident', color: 'var(--critical)' },
  available: { label: 'Available', color: 'var(--good)' },
  inactive: { label: 'Offline', color: 'var(--text-muted)' },
};

function Flash({ msg }: { msg: { ok: boolean; text: string } | null }) {
  return msg ? <div className={`banner ${msg.ok ? 'ok' : 'error'}`} role="status">{msg.text}</div> : null;
}

/** Resolves a scanned module code (QR may hold a URL or JSON) to a module ID. */
function moduleIdFrom(raw: string) {
  try { const j = JSON.parse(raw); if (j.moduleId) return String(j.moduleId); } catch { /* not JSON */ }
  const m = raw.match(/MOD-[A-Z0-9-]+/i);
  return (m ? m[0] : raw).toUpperCase();
}

function TagOne({ storeId, onDone }: { storeId: string; onDone: () => void }) {
  const [mod, setMod] = useState<Module | null>(null);
  const [item, setItem] = useState<InventoryItem | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid">
      <Card className="span-6" title="1. Identify the module" sub="Scan its QR code, tap it with NFC, or type the ID">
        {mod ? (
          <div className="list-item" style={{ borderColor: 'var(--border-strong)' }}>
            <div style={{ flex: 1 }}><strong className="mono">{mod.id}</strong><div className="small muted">{mod.tier === 'premium' ? 'Premium · GPS' : 'Standard · BLE'} · {mod.zone}</div></div>
            <Battery pct={mod.batteryPct} compact />
            <button className="btn btn-sm btn-ghost" onClick={() => setMod(null)}>Change</button>
          </div>
        ) : (
          <Scanner label="Module ID" placeholder="e.g. MOD-1005" formats={['qr_code']} autoFocus onScan={async (raw) => {
            const m = await api.module(storeId, moduleIdFrom(raw));
            if (!m) return setMsg({ ok: false, text: `Module ${moduleIdFrom(raw)} is not registered at this store.` });
            if (m.assignment) return setMsg({ ok: false, text: `${m.id} is already linked to ${m.assignment.description}. Release it first.` });
            setMsg(null); setMod(m);
          }} />
        )}
        {mod?.batteryPct !== undefined && mod.batteryPct <= 20 && <p className="small" style={{ color: 'var(--serious)' }}>▲ Battery is low ({mod.batteryPct}%). Consider a different module.</p>}
      </Card>
      <Card className="span-6" title="2. Pick the item" sub="Optional. An armed module with no item still alerts.">
        <ItemPicker storeId={storeId} value={item} onChange={setItem} />
      </Card>
      <div className="span-12">
        <Flash msg={msg} />
        <div className="row">
          <button className="btn btn-primary" disabled={!mod || busy} onClick={async () => {
            setBusy(true);
            try {
              await api.assign(storeId, mod!.id, item?.sku ?? null);
              setMsg({ ok: true, text: `${mod!.id} armed${item ? ` and linked to ${item.description}` : ' with no item'}.` });
              setMod(null); setItem(null); onDone();
            } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
          }}>Save and arm</button>
        </div>
      </div>
    </div>
  );
}

function Pallet({ storeId, onDone }: { storeId: string; onDone: () => void }) {
  const [item, setItem] = useState<InventoryItem | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid">
      <Card className="span-5" title="1. Pick the item once" sub="Every module on this pallet gets the same item">
        <ItemPicker storeId={storeId} value={item} onChange={setItem} />
      </Card>
      <Card className="span-7" title={`2. Scan each module${ids.length ? ` · ${ids.length} module${ids.length > 1 ? 's' : ''}${item ? `: ${item.description}` : ''}` : ''}`} sub="Nothing is linked until you tap Save. Leaving discards the session.">
        <Scanner label="Module ID" placeholder="Scan or type a module ID, then Enter" formats={['qr_code']} onScan={async (raw) => {
          const id = moduleIdFrom(raw);
          if (ids.includes(id)) return setMsg({ ok: false, text: `${id} is already in this pallet.` });
          if (ids.length >= 50) return setMsg({ ok: false, text: 'A pallet session holds up to 50 modules. Save this one and start another.' });
          const m = await api.module(storeId, id);
          if (!m) return setMsg({ ok: false, text: `${id} is not registered at this store.` });
          if (m.assignment) return setMsg({ ok: false, text: `${id} is linked to ${m.assignment.description}. Release it first.` });
          setMsg(null); setIds((x) => [id, ...x]);
        }} />
        <div className="list" style={{ marginTop: 12, maxHeight: 300, overflow: 'auto' }}>
          {ids.map((id) => (
            <div key={id} className="list-item">
              <strong className="mono" style={{ flex: 1 }}>{id}</strong>
              <button className="btn btn-sm btn-ghost icon-btn" aria-label={`Remove ${id}`} onClick={() => setIds((x) => x.filter((y) => y !== id))}><IconX width={16} /></button>
            </div>
          ))}
          {ids.length === 0 && <div className="empty small">Scanned modules appear here.</div>}
        </div>
      </Card>
      <div className="span-12">
        <Flash msg={msg} />
        <div className="row">
          <button className="btn btn-primary" disabled={!item || ids.length === 0 || busy} onClick={async () => {
            setBusy(true);
            try {
              const r = await api.pallet(storeId, item!.sku, ids);
              setMsg({ ok: true, text: r.label ?? `${r.count} modules armed: ${item!.description}.` });
              setIds([]); setItem(null); onDone();
            } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
          }}>Save pallet ({ids.length})</button>
          {ids.length > 0 && <button className="btn btn-ghost" onClick={() => setIds([])}>Discard</button>}
        </div>
      </div>
    </div>
  );
}

function Release({ storeId, onDone }: { storeId: string; onDone: () => void }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <Card title="Release to reuse" sub="Scan the module at checkout or when the item comes off the floor. This disarms it so removal does not raise a tamper alert, and makes it available for a new item.">
      <div style={{ maxWidth: 560 }}>
        <Scanner label="Module ID" placeholder="Scan or type a module ID" formats={['qr_code']} autoFocus onScan={async (raw) => {
          const id = moduleIdFrom(raw);
          try {
            const m = await api.module(storeId, id);
            if (!m) throw new Error(`${id} is not registered at this store.`);
            await api.release(storeId, id);
            setMsg({ ok: true, text: `${id} released${m.assignment ? ` from ${m.assignment.description}` : ''}. It is available for reuse.` });
            onDone();
          } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
        }} />
      </div>
      <div style={{ marginTop: 12 }}><Flash msg={msg} /></div>
    </Card>
  );
}

export default function Modules() {
  const { session, can } = useSession();
  const [params, setParams] = useSearchParams();
  const tabs = (Object.keys(TABS) as Tab[]).filter((t) => (t === 'tag' || t === 'release' ? can('tagModules') : true));
  const tab = tabs.includes(params.get('tab') as Tab) ? (params.get('tab') as Tab) : 'fleet';
  const pallet = params.get('pallet') === '1';
  const [storeId, setStoreId] = useState(session.storeIds[0] ?? '');
  const [q, setQ] = useState('');
  const { data, error, refresh } = useData(() => api.modules(session.storeIds), [session.role, session.storeIds.join()], 30000);

  const fleet = useMemo(() => (data ?? [])
    .filter((m) => !q || `${m.id} ${m.zone} ${m.assignment?.description ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => a.batteryPct - b.batteryPct), [data, q]);

  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">Hardware</div><h1>Modules</h1><p>Tag items, tag a whole pallet, release modules for reuse, and watch battery life.</p></div>
        {tab !== 'fleet' && <StorePicker value={storeId} onChange={setStoreId} />}
      </div>
      <div className="tabs" role="tablist" style={{ marginBottom: 16 }}>
        {tabs.map((t) => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setParams({ tab: t })}>{TABS[t]}</button>)}
      </div>
      <ErrorBanner error={error} />
      {tab === 'tag' && (
        <>
          <Card>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div>
                <strong>Pallet mode</strong>
                <div className="small muted">{pallet ? 'Group many modules under one item for transit or bulk storage. Pick the item once, then scan each module.' : 'Off: pair one module to one item.'}</div>
              </div>
              <button className="switch" role="switch" aria-checked={pallet} aria-label="Pallet mode" onClick={() => { try { navigator.vibrate?.(12); } catch { /* */ } setParams({ tab: 'tag', ...(pallet ? {} : { pallet: '1' }) }); }} />
            </div>
          </Card>
          <div style={{ height: 16 }} />
          {pallet ? <Pallet storeId={storeId} onDone={refresh} /> : <TagOne storeId={storeId} onDone={refresh} />}
        </>
      )}
      {tab === 'inventory' && <InventoryPanel storeId={storeId} />}
      {tab === 'release' && <Release storeId={storeId} onDone={refresh} />}
      {tab === 'fleet' && (
        <Card title="Inventory matrix" sub="All deployed hardware, lowest battery first. Alerts at 20% (plan a swap) and 10% (replace now)." action={<input style={{ maxWidth: 240 }} placeholder="Search modules" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search modules" />}>
          {!data ? <Loading /> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Module</th><th>Tier</th><th>Status</th><th>Assigned merchandise</th><th>Zone</th><th>Signal</th><th>Battery</th><th className="num">Voltage</th><th className="num">Heartbeat</th><th /></tr></thead>
                <tbody>
                  {fleet.map((m) => (
                    <tr key={m.id}>
                      <td className="mono"><strong>{m.id}</strong></td>
                      <td>{m.tier === 'premium' ? <span className="chip chip-accent">Premium</span> : <span className="chip">Standard</span>}</td>
                      <td><StatusChip {...STATUS[m.status]} /></td>
                      <td>{m.assignment ? <>{m.assignment.description}<div className="small muted mono">{m.assignment.sku}</div></> : <span className="muted">—</span>}</td>
                      <td className="muted">{m.zone}</td>
                      <td>{m.signalDbm !== undefined ? <Signal dbm={m.signalDbm} /> : <span className="muted">—</span>}</td>
                      <td style={{ minWidth: 220 }}><Battery pct={m.batteryPct} months={m.lifeLeftMonths} /></td>
                      <td className="num">{m.batteryVoltage !== undefined ? `${m.batteryVoltage.toFixed(2)} V` : '—'}</td>
                      <td className="num muted">{timeAgo(m.lastHeartbeat)}</td>
                      <td>{m.assignment && m.status !== 'tracking' && can('tagModules') && (
                        <button className="btn btn-sm" onClick={async () => { await api.release(m.storeId, m.id); refresh(); }}>Release</button>
                      )}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </>
  );
}
