import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type { FloorPlan } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Card, ErrorBanner, Loading, StatusChip } from '../components/ui';
import StorePicker from '../components/StorePicker';

type PlanModule = FloorPlan['modules'][number];
const STATUS_COLOR: Record<PlanModule['status'], string> = {
  armed: 'var(--accent)', tracking: 'var(--critical)', available: 'var(--good)', inactive: 'var(--text-muted)',
};
const STATUS_LABEL: Record<PlanModule['status'], string> = { armed: 'Armed', tracking: 'In incident', available: 'Available', inactive: 'Offline' };

/** Walking route from the entrance along the main aisle to the item. */
function routeTo(plan: FloorPlan, m: PlanModule) {
  const aisleY = plan.zones.length ? 330 : Math.round(plan.height * 0.55);
  const e = plan.entrance;
  return [[e.x, e.y], [e.x + 30, e.y], [e.x + 30, aisleY], [m.x, aisleY], [m.x, m.y]].map((p) => p.join(',')).join(' ');
}

export default function StoreMap() {
  const { session } = useSession();
  const [storeId, setStoreId] = useState(session.storeIds[0] ?? '');
  const { data: plan, error } = useData(() => api.floorPlan(storeId), [storeId], 10000);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<PlanModule | null>(null);
  const [layers, setLayers] = useState({ gateways: true, modules: true, perimeter: true });

  const [found, setFound] = useState<{ moduleId: string; description?: string; sku?: string }[]>([]);
  useEffect(() => {
    if (!q.trim()) { setFound([]); return; }
    const t = setTimeout(() => api.locate(storeId, q.trim()).then(setFound).catch(() => setFound([])), 200);
    return () => clearTimeout(t);
  }, [q, storeId]);
  // Join finder results to positions on the plan (a module with no fix is listed but not drawn).
  const matches = useMemo(() => found.slice(0, 8).map((f) => {
    const m = plan?.modules.find((x) => x.moduleId === f.moduleId);
    return { ...(m ?? { x: 0, y: 0, accuracy: 0, status: 'inactive' as const, zone: 'Position unknown' }), ...f, description: f.description ?? m?.description, placed: !!m };
  }), [found, plan]);
  const target = plan?.modules.find((m) => m.moduleId === selected) ?? null;

  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">Interactive store map</div><h1>Store map</h1><p>Live module positions from beacon triangulation, gateway coverage and the perimeter.</p></div>
        <StorePicker value={storeId} onChange={(id) => { setStoreId(id); setSelected(null); }} />
      </div>
      <ErrorBanner error={error} />
      <div className="grid">
        <Card className="span-4" title="Asset finder" sub="Search by SKU, item or module ID">
          <input placeholder="e.g. OLED or TV-OLED-65" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find an item" />
          <div className="list" style={{ marginTop: 10 }}>
            {q && matches.length === 0 && <div className="empty small">No tagged item matches.</div>}
            {matches.map((m) => (
              <button key={m.moduleId} className="list-item" disabled={!m.placed} style={{ cursor: m.placed ? 'pointer' : 'default', font: 'inherit', color: 'inherit', textAlign: 'left', borderColor: selected === m.moduleId ? 'var(--accent)' : undefined }} onClick={() => setSelected(m.moduleId)}>
                <span style={{ flex: 1 }}><strong>{m.description ?? 'Unassigned module'}</strong><div className="small muted"><span className="mono">{m.moduleId}</span> · {m.zone}</div></span>
                <StatusChip color={STATUS_COLOR[m.status]} label={STATUS_LABEL[m.status]} />
              </button>
            ))}
          </div>
          {target && (
            <div className="banner" style={{ marginTop: 12, marginBottom: 0 }}>
              <span>Route shown from the main entrance to <strong>{target.description ?? target.moduleId}</strong> in {target.zone}, accurate to about {target.accuracy} m.</span>
            </div>
          )}
          <div className="stack" style={{ gap: 8, marginTop: 16 }}>
            <span className="stat-label">Layers</span>
            {(Object.keys(layers) as (keyof typeof layers)[]).map((k) => (
              <label key={k} className="row small" style={{ justifyContent: 'space-between' }}>
                <span style={{ textTransform: 'capitalize' }}>{k}</span>
                <button type="button" className="switch" role="switch" aria-checked={layers[k]} aria-label={`Show ${k}`} onClick={() => setLayers({ ...layers, [k]: !layers[k] })} />
              </label>
            ))}
          </div>
        </Card>

        <Card className="span-8" title="Floor plan" sub={plan ? `${plan.modules.length} modules · ${plan.gateways.filter((g) => g.online).length}/${plan.gateways.length} gateways online` : undefined}>
          {!plan ? <Loading /> : (
            <div style={{ position: 'relative' }}>
              <svg className="floor" viewBox={`0 0 ${plan.width} ${plan.height}`} role="img" aria-label="Store floor plan">
                {plan.zones.map((z) => (
                  <g key={z.id} className="zone"><rect x={z.x} y={z.y} width={z.w} height={z.h} rx={10} /><text x={z.x + 14} y={z.y + 24}>{z.name}</text></g>
                ))}
                {layers.perimeter && <polygon className="perimeter" points={plan.perimeter.map((p) => p.join(',')).join(' ')} />}
                {plan.exits.map((e) => (
                  <g key={e.id}><rect x={e.x - 8} y={e.y - 28} width={16} height={56} rx={4} fill="var(--accent)" /><text x={e.x + (e.x < 500 ? 16 : -16)} y={e.y + 46} textAnchor={e.x < 500 ? 'start' : 'end'} style={{ fill: 'var(--accent-text)', fontSize: 12 }}>{e.name}</text></g>
                ))}
                {layers.gateways && plan.gateways.map((g) => (
                  <g key={g.id}>
                    {g.online && <circle className="gw-range" cx={g.x} cy={g.y} r={g.rangeM} />}
                    <rect x={g.x - 9} y={g.y - 9} width={18} height={18} rx={4} transform={`rotate(45 ${g.x} ${g.y})`} fill={g.online ? 'var(--surface-3)' : 'var(--critical)'} stroke="var(--accent)" strokeWidth={2} />
                    <text x={g.x} y={g.y + 26} textAnchor="middle" style={{ fill: 'var(--text-secondary)', fontSize: 11 }}>{g.id}{g.online ? '' : ' · offline'}</text>
                  </g>
                ))}
                {target && <polyline className="route" points={routeTo(plan, target)} />}
                {layers.modules && plan.modules.map((m) => {
                  const on = m.moduleId === selected;
                  return (
                    <g key={m.moduleId} onMouseEnter={() => setHover(m)} onMouseLeave={() => setHover(null)} onClick={() => setSelected(m.moduleId)} style={{ cursor: 'pointer' }}>
                      {on && <circle cx={m.x} cy={m.y} r={m.accuracy} fill="var(--accent)" opacity={0.18} />}
                      <circle cx={m.x} cy={m.y} r={14} fill="transparent" />
                      <circle cx={m.x} cy={m.y} r={on ? 9 : 6} fill={STATUS_COLOR[m.status]} stroke="var(--surface-1)" strokeWidth={2} />
                    </g>
                  );
                })}
              </svg>
              {hover && (
                <div className="tooltip" style={{ left: `${(hover.x / plan.width) * 100}%`, top: `${(hover.y / plan.height) * 100}%` }}>
                  <strong className="mono">{hover.moduleId}</strong> · {STATUS_LABEL[hover.status]}
                  <div className="small muted">{hover.description ?? 'No item'} · ±{hover.accuracy} m</div>
                </div>
              )}
              <div className="legend">
                {(Object.keys(STATUS_COLOR) as PlanModule['status'][]).map((k) => <span key={k}><i style={{ background: STATUS_COLOR[k], borderRadius: '50%' }} />{STATUS_LABEL[k]}</span>)}
                <span><i style={{ background: 'var(--surface-3)', border: '2px solid var(--accent)', transform: 'rotate(45deg)' }} />Gateway</span>
                <span><i style={{ border: '2px dashed var(--accent)', background: 'transparent' }} />Perimeter</span>
              </div>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
