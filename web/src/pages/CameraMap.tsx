import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { spatialApi, type AutoSetupView, type CameraMapView, type CameraPick, type MapCamera, type OnDuty, type Shift } from '../api/spatial';
import { beamPolygon, coverageReport, normDeg, type CameraPlacement, type MapZone, type ZoneKind } from '../domain';
import { useSession } from '../session';
import { Card, ErrorBanner, Loading, StatusChip } from '../components/ui';
import StorePicker from '../components/StorePicker';

export const ZONE_COLOR: Record<ZoneKind, string> = {
  sales: 'var(--surface-1)', stockroom: 'color-mix(in srgb, var(--text-muted) 18%, var(--surface-1))', entrance: 'color-mix(in srgb, var(--good) 18%, var(--surface-1))',
  exit: 'color-mix(in srgb, var(--critical) 18%, var(--surface-1))', parking: 'color-mix(in srgb, var(--text-muted) 10%, var(--surface-2))',
  restricted: 'color-mix(in srgb, var(--critical) 12%, var(--surface-1))', geofence: 'color-mix(in srgb, var(--accent) 14%, var(--surface-1))', other: 'var(--surface-1)',
};
const SOURCE_LABEL = { store: 'Store camera', owner: 'Property owner', third_party: 'Third party' } as const;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pts = (p: { x: number; y: number }[]) => p.map((q) => `${q.x},${q.y}`).join(' ');

/** Plan bounds including outdoor zones and cameras (the lot can sit outside the building). */
export function bounds(view: { widthM: number; heightM: number; zones: MapZone[]; cameras: { placement?: CameraPlacement | null }[] }) {
  const xs = [0, view.widthM, ...view.zones.flatMap((z) => z.polygon.map((p) => p.x)), ...view.cameras.flatMap((c) => (c.placement ? [c.placement.x] : []))];
  const ys = [0, view.heightM, ...view.zones.flatMap((z) => z.polygon.map((p) => p.y)), ...view.cameras.flatMap((c) => (c.placement ? [c.placement.y] : []))];
  const pad = 2;
  return { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + pad * 2, h: Math.max(...ys) - Math.min(...ys) + pad * 2 };
}

export default function CameraMap() {
  const { session, can } = useSession();
  const editable = can('editStores');
  const [storeId, setStoreId] = useState(session.storeIds[0] ?? '');
  const [view, setView] = useState<CameraMapView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [auto, setAuto] = useState<AutoSetupView | null>(null);
  const [testZone, setTestZone] = useState('');
  const [picks, setPicks] = useState<CameraPick[]>([]);
  const [busy, setBusy] = useState(false);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: string; mode: 'move' | 'aim' } | null>(null);

  const load = () => spatialApi.cameraMap(storeId).then((v) => { setView(v); setDirty(new Set()); setAuto(null); }).catch((e) => setError(String(e.message ?? e)));
  useEffect(() => { setView(null); setSelected(null); setPicks([]); load(); }, [storeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const cams = useMemo(() => {
    if (!view) return [];
    if (!auto) return view.cameras;
    return view.cameras.map((c) => { const s = auto.suggestions.find((x) => x.cameraId === c.cameraId); return s ? { ...c, placement: s.placement } : c; });
  }, [view, auto]);
  // Live coverage while editing, from the same code the backend runs.
  const coverage = useMemo(() => (view ? coverageReport(cams, { zones: view.zones, walls: view.walls }) : []), [view, cams]);
  const box = view ? bounds(view) : { x: 0, y: 0, w: 50, h: 30 };
  const cam = cams.find((c) => c.cameraId === selected) ?? null;

  function update(id: string, patch: Partial<CameraPlacement>) {
    setView((v) => v && { ...v, cameras: v.cameras.map((c) => (c.cameraId === id && c.placement ? { ...c, placement: { ...c.placement, ...patch, setBy: 'manual' } } : c)) });
    setDirty((d) => new Set(d).add(id));
  }
  function toPlan(e: { clientX: number; clientY: number }) {
    const r = svg.current!.getBoundingClientRect();
    return { x: box.x + ((e.clientX - r.left) / r.width) * box.w, y: box.y + ((e.clientY - r.top) / r.height) * box.h };
  }
  function onMove(e: RPointerEvent) {
    const d = drag.current;
    if (!d || !view) return;
    const p = toPlan(e);
    const c = view.cameras.find((x) => x.cameraId === d.id)?.placement;
    if (!c) return;
    if (d.mode === 'move') update(d.id, { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 });
    else update(d.id, { headingDeg: Math.round(normDeg((Math.atan2(p.x - c.x, -(p.y - c.y)) * 180) / Math.PI)) });
  }
  function placeHere(e: RPointerEvent) {
    if (!editable || !cam || cam.placement || drag.current) return;
    const p = toPlan(e);
    setView((v) => v && { ...v, cameras: v.cameras.map((c) => (c.cameraId === cam.cameraId ? { ...c, placement: { x: Math.round(p.x), y: Math.round(p.y), headingDeg: 90, fovDeg: 90, rangeM: 15, setBy: 'manual' } } : c)) });
    setDirty((d) => new Set(d).add(cam.cameraId));
  }

  async function save() {
    if (!view) return;
    setBusy(true); setError(null);
    try {
      for (const id of dirty) { const c = view.cameras.find((x) => x.cameraId === id)!; await spatialApi.placeCamera(storeId, id, c.placement ?? null, { source: c.source, shareConsent: c.shareConsent }); }
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  async function runAuto(apply: boolean) {
    setBusy(true); setError(null);
    try {
      if (apply && dirty.size) await save();
      const r = await spatialApi.autoSetup(storeId, apply);
      if (apply) await load(); else setAuto(r);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }
  async function test(zone: string) {
    setTestZone(zone);
    setPicks(zone ? await spatialApi.resolve(storeId, zone).catch(() => []) : []);
  }

  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">Spatial camera map</div><h1>Camera map</h1><p>Place each CCTV camera, aim its beam, and see what the AI can follow when an alarm goes off.</p></div>
        <StorePicker value={storeId} onChange={setStoreId} />
      </div>
      <ErrorBanner error={error} />
      {!view ? <Loading /> : (
        <div className="grid">
          <Card className="span-8" title="Store layout and coverage" sub={`${cams.filter((c) => c.placement).length}/${cams.length} cameras placed · drag a camera to move it, drag the handle at the end of its beam to aim it`}
            action={editable && <div className="row" style={{ gap: 6 }}>
              <button className="btn btn-sm" disabled={busy} onClick={() => runAuto(false)}>Auto setup</button>
              <button className="btn btn-sm btn-primary" disabled={busy || !dirty.size} onClick={save}>{dirty.size ? `Save ${dirty.size} change${dirty.size > 1 ? 's' : ''}` : 'Saved'}</button>
            </div>}>
            {auto && (
              <div className="banner">
                <span style={{ flex: 1 }}>Auto setup preview: {auto.suggestions.length} camera{auto.suggestions.length === 1 ? '' : 's'} re-aimed (dashed). Cameras you set by hand stay as they are.{auto.gaps.length ? ` Still thin: ${auto.gaps.map((g) => `${g.name} ${g.coveredPct}%`).join(', ')}; a camera at the marked spot would help.` : ' Every zone is at least 60% covered.'}</span>
                <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => runAuto(true)}>Apply</button>
                <button className="btn btn-sm btn-ghost" onClick={() => setAuto(null)}>Discard</button>
              </div>
            )}
            <svg ref={svg} className="floor cam-map" viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} role="img" aria-label="Camera map"
              onPointerMove={onMove} onPointerUp={() => (drag.current = null)} onPointerLeave={() => (drag.current = null)} onPointerDown={placeHere}>
              <rect x={0} y={0} width={view.widthM} height={view.heightM} className="building" />
              {view.zones.map((z) => (
                <g key={z.zoneId} className={`zone-poly ${picks.length && (z.zoneId === testZone) ? 'testing' : ''}`}>
                  <polygon points={pts(z.polygon)} fill={ZONE_COLOR[z.kind]} />
                  {z.warnDistanceM !== undefined && <polygon points={pts(z.polygon)} className="fence" style={{ strokeWidth: z.warnDistanceM * 2 }} />}
                  <text x={Math.min(...z.polygon.map((p) => p.x)) + 0.6} y={Math.min(...z.polygon.map((p) => p.y)) + 1.6}>{z.name}</text>
                </g>
              ))}
              {view.walls.map((w, i) => <line key={i} x1={w.a.x} y1={w.a.y} x2={w.b.x} y2={w.b.y} className="wall" />)}
              {cams.filter((c) => c.placement).map((c) => {
                const p = c.placement!;
                const on = c.cameraId === selected;
                const picked = picks.findIndex((x) => x.cameraId === c.cameraId);
                const tip = { x: p.x + Math.sin((p.headingDeg * Math.PI) / 180) * p.rangeM, y: p.y - Math.cos((p.headingDeg * Math.PI) / 180) * p.rangeM };
                const previewed = auto?.suggestions.some((s) => s.cameraId === c.cameraId);
                return (
                  <g key={c.cameraId} className={`cam ${on ? 'on' : ''} ${picked >= 0 ? 'picked' : ''} ${c.source !== 'store' ? 'external' : ''}`}>
                    <radialGradient id={`beam-${c.cameraId}`} cx={p.x} cy={p.y} r={p.rangeM} gradientUnits="userSpaceOnUse">
                      <stop offset="0" stopColor="var(--accent)" stopOpacity={on ? 0.55 : 0.4} /><stop offset="1" stopColor="var(--accent)" stopOpacity="0.04" />
                    </radialGradient>
                    <polygon points={pts(beamPolygon(p))} fill={`url(#beam-${c.cameraId})`} className={`beam ${previewed ? 'preview' : ''}`} />
                    {on && editable && p.fovDeg < 360 && <circle cx={tip.x} cy={tip.y} r={0.9} className="aim" onPointerDown={(e) => { e.stopPropagation(); drag.current = { id: c.cameraId, mode: 'aim' }; }} />}
                    <circle cx={p.x} cy={p.y} r={on ? 1.1 : 0.85} className="node" onPointerDown={(e) => { e.stopPropagation(); setSelected(c.cameraId); if (editable) drag.current = { id: c.cameraId, mode: 'move' }; }} />
                    <text x={p.x} y={p.y + 2.4} textAnchor="middle" className="cam-label">{c.cameraId}{picked >= 0 ? ` #${picked + 1}` : ''}</text>
                  </g>
                );
              })}
              {auto?.gaps.map((g) => <circle key={g.zoneId} cx={g.suggestedPoint.x} cy={g.suggestedPoint.y} r={1.2} className="gap-mark"><title>Add a camera near here for {g.name}</title></circle>)}
            </svg>
            <div className="legend">
              <span><i style={{ background: 'var(--accent)', opacity: 0.5 }} />Camera beam (field of view)</span>
              <span><i style={{ background: ZONE_COLOR.entrance }} />Entrance</span>
              <span><i style={{ background: ZONE_COLOR.exit }} />Exit / restricted (geofenced)</span>
              <span><i style={{ background: ZONE_COLOR.parking }} />Parking lot</span>
              <span><i style={{ border: '2px dashed var(--info)', background: 'transparent' }} />Owner or third-party camera</span>
            </div>
          </Card>

          <div className="span-4 stack" style={{ gap: 16 }}>
            <Card title={cam ? cam.name : 'Cameras'} sub={cam ? `${cam.cameraId} · ${SOURCE_LABEL[cam.source ?? 'store']}${cam.owner ? ` · ${cam.owner}` : ''}` : 'Select a camera to adjust its beam'}>
              {cam ? <CameraControls cam={cam} editable={editable && !auto} onChange={(patch) => update(cam.cameraId, patch)}
                onMeta={(meta) => { setView((v) => v && { ...v, cameras: v.cameras.map((c) => (c.cameraId === cam.cameraId ? { ...c, ...meta } : c)) }); setDirty((d) => new Set(d).add(cam.cameraId)); }}
                onBack={() => setSelected(null)} />
                : (
                  <div className="list">
                    {cams.map((c) => (
                      <button key={c.cameraId} className="list-item" style={{ font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' }} onClick={() => setSelected(c.cameraId)}>
                        <span style={{ flex: 1 }}><strong>{c.name}</strong><div className="small muted"><span className="mono">{c.cameraId}</span> · {c.placement ? `${c.placement.fovDeg}° · ${c.placement.rangeM} m${c.placement.setBy === 'auto' ? ' · auto' : ''}` : 'not placed yet'}</div></span>
                        {c.source !== 'store' && <StatusChip color={c.source === 'third_party' && !c.shareConsent ? 'var(--text-muted)' : 'var(--accent)'} label={c.source === 'owner' ? 'Owner' : c.shareConsent ? 'Shared' : 'No consent'} />}
                      </button>
                    ))}
                  </div>
                )}
            </Card>

            <Card title="Test an alarm" sub="Which cameras open when a module in this zone is tampered with">
              <select value={testZone} onChange={(e) => test(e.target.value)} aria-label="Zone to test">
                <option value="">Choose a zone…</option>
                {view.zones.filter((z) => z.kind !== 'parking').map((z) => <option key={z.zoneId} value={z.zoneId}>{z.name}</option>)}
              </select>
              {testZone && (picks.length
                ? <ol className="small" style={{ margin: '10px 0 0', paddingLeft: 18 }}>{picks.map((p) => <li key={p.cameraId}><span className="mono">{p.cameraId}</span> · {p.why.replace('_', ' ')} · {Math.round(p.score * 100)}%</li>)}</ol>
                : <div className="empty small">No camera sees this zone yet.</div>)}
            </Card>

            <Card title="Coverage by zone" sub="Seen by at least one camera / by two or more">
              <div className="list">
                {coverage.map((r) => (
                  <div key={r.zoneId} className="list-item" style={{ display: 'block' }}>
                    <div className="row" style={{ justifyContent: 'space-between' }}><strong>{r.name}</strong><span className="small mono">{r.coveredPct}% · {r.overlapPct}%</span></div>
                    <div className="seg-bar" style={{ height: 6, marginTop: 6 }}>
                      <div style={{ width: `${r.overlapPct}%`, background: 'var(--good)' }} />
                      <div style={{ width: `${r.coveredPct - r.overlapPct}%`, background: 'var(--accent)' }} />
                      <div style={{ flex: 1, background: 'var(--surface-3)' }} />
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          </div>

          <AlertRoster storeId={storeId} editable={editable || session.role === 'store_operator'} />
        </div>
      )}
    </>
  );
}

function CameraControls({ cam, editable, onChange, onMeta, onBack }: { cam: MapCamera; editable: boolean; onChange: (p: Partial<CameraPlacement>) => void; onMeta: (m: Partial<MapCamera>) => void; onBack: () => void }) {
  const p = cam.placement;
  const slider = (label: string, key: 'headingDeg' | 'fovDeg' | 'rangeM', min: number, max: number, unit: string) => (
    <label className="stack" style={{ gap: 4 }}>
      <span className="row small" style={{ justifyContent: 'space-between' }}><span>{label}</span><span className="mono">{p![key]}{unit}</span></span>
      <input type="range" min={min} max={max} step={1} value={p![key]} disabled={!editable} onChange={(e) => onChange({ [key]: Number(e.target.value) })} />
    </label>
  );
  return (
    <div className="stack" style={{ gap: 12 }}>
      {!p ? <div className="banner" style={{ margin: 0 }}>Click on the map to place this camera.</div> : (
        <>
          {slider('Direction', 'headingDeg', 0, 359, '°')}
          {slider('Field of view', 'fovDeg', 10, 360, '°')}
          {slider('Range', 'rangeM', 1, 60, ' m')}
          <div className="small muted">Position {p.x}, {p.y} m · {p.setBy === 'auto' ? 'aimed by auto setup' : 'set by hand (auto setup leaves it alone)'}</div>
          <div className="small muted">Covers: {cam.coveredZones.join(', ') || 'no zone yet'}{cam.neighbours.length ? ` · hands off to ${cam.neighbours.map((n) => n.cameraId).join(', ')}` : ''}</div>
        </>
      )}
      <label className="stack" style={{ gap: 4 }}>
        <span className="small">Feed owner</span>
        <select value={cam.source ?? 'store'} disabled={!editable} onChange={(e) => onMeta({ source: e.target.value as MapCamera['source'] })}>
          <option value="store">Store camera</option>
          <option value="owner">Property owner (landlord, mall)</option>
          <option value="third_party">Third party (neighbouring business)</option>
        </select>
      </label>
      {cam.source === 'third_party' && (
        <label className="row small" style={{ justifyContent: 'space-between' }}>
          <span>Sharing agreement on file (used for backtracking only)</span>
          <button type="button" className="switch" role="switch" aria-checked={Boolean(cam.shareConsent)} disabled={!editable} onClick={() => onMeta({ shareConsent: !cam.shareConsent })} />
        </label>
      )}
      <div className="row" style={{ gap: 6 }}>
        <button className="btn btn-sm btn-ghost" onClick={onBack}>All cameras</button>
        {p && editable && <button className="btn btn-sm btn-ghost" onClick={() => onMeta({ placement: undefined })}>Remove from map</button>}
      </div>
    </div>
  );
}

function AlertRoster({ storeId, editable }: { storeId: string; editable: boolean }) {
  const [shifts, setShifts] = useState<Shift[] | null>(null);
  const [onDuty, setOnDuty] = useState<OnDuty[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    setShifts(null);
    spatialApi.shifts(storeId).then(setShifts).catch((e) => setErr(String(e.message ?? e)));
    spatialApi.onDuty(storeId).then(setOnDuty).catch(() => setOnDuty([]));
  }, [storeId]);
  const edit = (i: number, patch: Partial<Shift>) => { setShifts((s) => s!.map((x, k) => (k === i ? { ...x, ...patch } : x))); setSaved(false); };
  async function save() {
    try { await spatialApi.saveShifts(storeId, shifts!); setSaved(true); setOnDuty(await spatialApi.onDuty(storeId)); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }
  const TIER = ['Immediately', 'If nobody acknowledges', 'Last resort'];
  return (
    <>
      <Card className="span-7" title="Alert roster" sub="Who is on shift for this store (store's local time). On-shift monitors and managers get the alarm at once; floor staff only get a silent keep-your-distance notice."
        action={editable && <div className="row" style={{ gap: 6 }}>
          <button className="btn btn-sm" onClick={() => { setShifts((s) => [...(s ?? []), { shiftId: `shift-${Date.now()}`, sub: '', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }]); setSaved(false); }}>Add shift</button>
          <button className="btn btn-sm btn-primary" disabled={saved} onClick={save}>{saved ? 'Saved' : 'Save roster'}</button>
        </div>}>
        <ErrorBanner error={err} />
        {!shifts ? <Loading /> : (
          <div className="list">
            {shifts.length === 0 && <div className="empty small">No shifts yet: alarms go to whoever has the console open, then managers and admins.</div>}
            {shifts.map((s, i) => (
              <div key={s.shiftId} className="list-item" style={{ flexWrap: 'wrap', gap: 8 }}>
                <input style={{ flex: '1 1 180px' }} value={s.displayName ?? s.sub} placeholder="Person" disabled={!editable} aria-label="Person"
                  onChange={(e) => edit(i, { displayName: e.target.value, sub: s.sub || e.target.value })} />
                <span className="row" style={{ gap: 2 }}>
                  {DAYS.map((d, k) => (
                    <button key={d} type="button" className={`btn btn-sm ${s.days.includes(k) ? 'btn-primary' : 'btn-ghost'}`} style={{ minWidth: 34, padding: '0 4px' }} disabled={!editable}
                      onClick={() => edit(i, { days: s.days.includes(k) ? s.days.filter((x) => x !== k) : [...s.days, k].sort() })}>{d[0]}</button>
                  ))}
                </span>
                <input type="time" value={s.start} disabled={!editable} onChange={(e) => edit(i, { start: e.target.value })} aria-label="Start" />
                <input type="time" value={s.end} disabled={!editable} onChange={(e) => edit(i, { end: e.target.value })} aria-label="End" />
                {editable && <button className="btn btn-sm btn-ghost" onClick={() => { setShifts((x) => x!.filter((_, k) => k !== i)); setSaved(false); }}>Remove</button>}
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card className="span-5" title="If an alarm went off now" sub="Silent on site. Notifications only.">
        <div className="list">
          {[0, 1, 2].map((tier) => {
            const rows = onDuty.filter((r) => r.tier === tier);
            if (!rows.length) return null;
            return (
              <div key={tier}>
                <div className="stat-label" style={{ margin: '4px 0' }}>{TIER[tier]}{tier ? ` · after ${rows[0]!.notifyAfterS} s` : ''}</div>
                {rows.map((r) => (
                  <div key={r.sub} className="list-item">
                    <span style={{ flex: 1 }}>{r.displayName ?? r.sub}</span>
                    <span className="small muted">{r.delivery.map((d) => (d === 'console_popup' ? 'pop-up' : d === 'keep_distance' ? 'keep-distance notice' : 'push')).join(' + ')}</span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </Card>
    </>
  );
}
