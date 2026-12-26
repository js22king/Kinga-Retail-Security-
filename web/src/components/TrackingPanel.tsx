import { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { spatialApi, type OtherViewer, type TrackView, type ViewerState, type ViewerTile } from '../api/spatial';
import { beamPolygon, geofenceCheck, type Layout, type TrackPoint, type ViewMode } from '../domain';
import { bounds, ZONE_COLOR } from '../pages/CameraMap';
import { Card, ErrorBanner, Loading } from './ui';

const pts = (p: { x: number; y: number }[]) => p.map((q) => `${q.x},${q.y}`).join(' ');
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const MODE_LABEL: Record<ViewMode, string> = { follow: 'Follow AI', pinned: 'Pinned', grid: 'All angles' };
const ROLE_LABEL: Record<ViewerTile['role'], string> = { main: 'Main', ai_pick: 'AI pick', neighbour: 'Next camera', history: 'Seen earlier' };

/**
 * Live AI tracking for one incident: the subject's path on the camera map (dashed = traced back
 * through recorded video, solid = live), the entry point and vehicle, geofence warnings, and this
 * viewer's own multi-angle tiles. Your mode, layout and replay position are yours alone; other
 * people watching see their own.
 */
export default function TrackingPanel({ incidentId, storeId, openedAt, active }: { incidentId: string; storeId: string; openedAt: string; active: boolean }) {
  const ctx = useMemo(() => ({ storeId, openedAt }), [storeId, openedAt]);
  const [view, setView] = useState<TrackView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [tiles, setTiles] = useState<ViewerTile[]>([]);
  const [others, setOthers] = useState<OtherViewer[]>([]);
  const lastPrimary = useRef<string | undefined>(undefined);

  // Shared track: poll (the WebSocket "Track Updated" event triggers the same refetch in AlertCenter).
  useEffect(() => {
    let stop = false;
    const tick = () => spatialApi.track(incidentId, ctx).then((v) => { if (!stop) { setView(v); setErr(null); } }).catch((e) => !stop && setErr(String(e.message ?? e)));
    tick();
    const t = setInterval(tick, 3000);
    return () => { stop = true; clearInterval(t); };
  }, [incidentId, ctx]);

  // Join as a viewer; heartbeat every 60 s; leave on unmount.
  useEffect(() => {
    if (!active) return;
    let id: string | undefined;
    spatialApi.joinViewer(incidentId, { mode: 'follow', layout: 4 }, ctx).then((r) => { id = r.viewer.viewerId; setViewer(r.viewer); setTiles(r.tiles); }).catch((e) => setErr(String(e.message ?? e)));
    const hb = setInterval(() => id && spatialApi.updateViewer(incidentId, id, {}, ctx).then((r) => setTiles(r.tiles)).catch(() => undefined), 60_000);
    const who = setInterval(() => spatialApi.viewers(incidentId).then(setOthers).catch(() => undefined), 10_000);
    spatialApi.viewers(incidentId).then(setOthers).catch(() => undefined);
    return () => { clearInterval(hb); clearInterval(who); if (id) spatialApi.leaveViewer(incidentId, id); };
  }, [incidentId, ctx, active]);

  // In Follow mode, re-resolve tiles when the AI hands off to another camera.
  useEffect(() => {
    const p = view?.track?.primaryCameraId;
    if (!viewer || !p || p === lastPrimary.current) return;
    lastPrimary.current = p;
    if (viewer.mode !== 'pinned' && !viewer.replayFrom) spatialApi.updateViewer(incidentId, viewer.viewerId, {}, ctx).then((r) => setTiles(r.tiles)).catch(() => undefined);
  }, [view?.track?.primaryCameraId, viewer, incidentId, ctx]);

  async function change(patch: Omit<Partial<ViewerState>, "replayFrom"> & { replayFrom?: number | null }) {
    if (!viewer) return;
    try { const r = await spatialApi.updateViewer(incidentId, viewer.viewerId, patch, ctx); setViewer(r.viewer); setTiles(r.tiles); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }

  if (!view) return <Card className="span-12" title="AI tracking">{err ? <ErrorBanner error={err} /> : <Loading />}</Card>;
  const t = view.track;
  if (!t) return <Card className="span-12" title="AI tracking" sub="Waiting for the edge box to lock on to the subject…"><div className="empty small">No camera has the subject yet.</div></Card>;
  const path: TrackPoint[] = [...t.backward, ...t.forward];
  const last = t.forward[t.forward.length - 1];
  const fences = last?.position ? geofenceCheck(last.position, view.zones) : [];
  const box = bounds({ ...view, cameras: view.cameras });
  const replayPoints = path.filter((p) => p.position);
  const camName = (id?: string) => view.cameras.find((c) => c.cameraId === id)?.name ?? id ?? '—';
  const primary = view.cameras.find((c) => c.cameraId === t.primaryCameraId);

  return (
    <>
      {fences.length > 0 && (
        <div className={`banner ${fences[0]!.status === 'inside' ? 'error' : ''} span-12`} role="alert" style={{ gridColumn: 'span 12', marginBottom: 0 }}>
          <strong>{fences[0]!.status === 'inside' ? `Geofence breach: subject is in ${fences[0]!.name}` : `Subject is ${fences[0]!.distanceM} m from ${fences[0]!.name}`}</strong>
          <span className="muted">· seen on {camName(t.primaryCameraId)} at {last ? clock(last.at) : ''}</span>
        </div>
      )}
      <Card className="span-5" title="Subject location" sub={`${t.status === 'locked' ? 'Locked on' : t.status === 'lost' ? 'Lost: widening search' : 'Acquiring'} · ${path.length} sightings · now on ${camName(t.primaryCameraId)}`}>
        <svg className="floor cam-map" viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} role="img" aria-label="Subject path on the camera map">
          {view.zones.map((z) => <g key={z.zoneId} className="zone-poly"><polygon points={pts(z.polygon)} fill={ZONE_COLOR[z.kind]} /><text x={Math.min(...z.polygon.map((p) => p.x)) + 0.6} y={Math.min(...z.polygon.map((p) => p.y)) + 1.6}>{z.name}</text></g>)}
          {view.walls.map((w, i) => <line key={i} x1={w.a.x} y1={w.a.y} x2={w.b.x} y2={w.b.y} className="wall" />)}
          {primary?.placement && <polygon points={pts(beamPolygon(primary.placement))} className="beam" style={{ fill: 'var(--critical)', fillOpacity: 0.12, stroke: 'var(--critical)' }} />}
          {view.cameras.filter((c) => c.placement).map((c) => (
            <g key={c.cameraId} className={`cam ${c.cameraId === t.primaryCameraId ? 'on' : ''} ${c.source !== 'store' ? 'external' : ''}`}>
              <circle cx={c.placement!.x} cy={c.placement!.y} r={0.7} className="node" style={{ cursor: 'default' }} />
              <text x={c.placement!.x} y={c.placement!.y + 2} textAnchor="middle" className="cam-label">{c.cameraId}</text>
            </g>
          ))}
          {t.backward.length > 0 && <polyline className="path-back" points={pts([...t.backward, ...t.forward.slice(0, 1)].filter((p) => p.position).map((p) => p.position!))} />}
          {t.forward.length > 1 && <polyline className="path-live" points={pts(t.forward.filter((p) => p.position).map((p) => p.position!))} />}
          {t.entry && path[0]?.position && <g className="marker"><rect x={path[0].position.x - 0.8} y={path[0].position.y - 0.8} width={1.6} height={1.6} fill="var(--text-secondary)" /><text x={path[0].position.x} y={path[0].position.y + 2.6} textAnchor="middle">{t.entry.kind === 'parking' ? 'Arrived (lot)' : 'Entered'} {clock(t.entry.at)}</text></g>}
          {viewer?.replayFrom && (() => { const p = replayPoints.reduce((b, x) => (Math.abs(x.at - viewer.replayFrom!) < Math.abs(b.at - viewer.replayFrom!) ? x : b), replayPoints[0]!); return p?.position ? <circle cx={p.position.x} cy={p.position.y} r={0.8} className="replay-dot" /> : null; })()}
          {last?.position && <><circle cx={last.position.x} cy={last.position.y} r={1} className="subject-pulse" /><circle cx={last.position.x} cy={last.position.y} r={0.8} className="subject" /></>}
        </svg>
        <div className="legend">
          <span><i style={{ background: 'var(--critical)' }} />Live path</span>
          <span><i style={{ border: '2px dashed var(--text-secondary)', background: 'transparent' }} />Traced back from recordings</span>
          <span><i style={{ background: 'var(--critical)', opacity: 0.3 }} />Primary camera's view</span>
        </div>
        <div className="list" style={{ marginTop: 12 }}>
          <div className="list-item small"><span style={{ flex: 1 }}>Entry point</span><strong>{t.entry ? `${t.entry.kind === 'parking' ? 'Parking lot' : t.entry.kind === 'entrance' ? 'Front entrance' : 'Not found yet'} · ${camName(t.entry.cameraId)} · ${clock(t.entry.at)}` : 'Searching recorded video…'}</strong></div>
          <div className="list-item small"><span style={{ flex: 1 }}>Vehicle</span><strong>{view.vehicle ? `${camName(view.vehicle.cameraId)} · ${clock(view.vehicle.at)}${view.vehicle.plate ? ` · plate ${view.vehicle.plate}` : ''}` : 'None found'}</strong></div>
          <div className="list-item small"><span style={{ flex: 1 }}>Evidence stills</span><strong>{t.keyframes.map((k) => k.kind).join(', ') || '—'}</strong></div>
        </div>
      </Card>

      <Card className="span-7" title="Camera feeds" sub={viewer ? `Your view only · ${others.filter((o) => !o.you).length} other${others.filter((o) => !o.you).length === 1 ? '' : 's'} watching` : 'Joining…'}
        action={viewer && (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <span className="seg-ctl" role="group" aria-label="Viewing mode">
              {(['follow', 'pinned', 'grid'] as ViewMode[]).map((m) => <button key={m} aria-pressed={viewer.mode === m} disabled={m === 'pinned' && !viewer.pinnedCameraId} onClick={() => change({ mode: m })}>{MODE_LABEL[m]}</button>)}
            </span>
            <span className="seg-ctl" role="group" aria-label="Layout">
              {([1, 4, 9] as Layout[]).map((l) => <button key={l} aria-pressed={viewer.layout === l} onClick={() => change({ layout: l })}>{l === 1 ? '1' : l === 4 ? '2×2' : '3×3'}</button>)}
            </span>
          </div>
        )}>
        <ErrorBanner error={err} />
        {!active && <div className="banner" style={{ marginTop: 0 }}>Video is only available while the incident is active.</div>}
        {viewer && (
          <>
            <div className={`tiles l${viewer.layout}`}>
              {tiles.map((tile) => <TileView key={`${tile.slot}-${tile.cameraId}-${tile.hlsUrl ?? ''}`} tile={tile} replaying={Boolean(viewer.replayFrom)} onPin={() => change({ pinnedCameraId: tile.cameraId })} pinned={viewer.mode === 'pinned' && viewer.pinnedCameraId === tile.cameraId} />)}
              {tiles.length === 0 && <div className="empty small">No camera with a video stream sees the subject.</div>}
            </div>
            <div className="stack" style={{ gap: 4, marginTop: 12 }}>
              <span className="row small" style={{ justifyContent: 'space-between' }}>
                <span>{viewer.replayFrom ? `Replaying from ${clock(viewer.replayFrom)} (only on your screen)` : 'Live'}</span>
                {viewer.replayFrom && <button className="btn btn-sm" onClick={() => change({ replayFrom: null })}>Back to live</button>}
              </span>
              {path.length > 1 && (
                <input type="range" aria-label="Replay along the subject's path" min={path[0]!.at} max={Date.now()} step={1000} value={viewer.replayFrom ?? Date.now()}
                  onChange={(e) => { const v = Number(e.target.value); change({ replayFrom: Date.now() - v < 5000 ? null : v }); }} />
              )}
              <div className="row small muted" style={{ gap: 10, flexWrap: 'wrap' }}>
                {path.filter((p, i) => i === 0 || p.cameraId !== path[i - 1]!.cameraId).map((p) => (
                  <button key={p.detectionId} className="btn btn-sm btn-ghost" onClick={() => change({ replayFrom: p.at })}>{clock(p.at)} · {camName(p.cameraId)}</button>
                ))}
              </div>
            </div>
            {others.length > 0 && (
              <div className="small muted" style={{ marginTop: 10 }}>
                Watching now: {others.map((o) => `${o.you ? 'you' : o.sub} (${MODE_LABEL[o.mode].toLowerCase()}${o.replaying ? ', replaying' : ''})`).join(' · ')}
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}

function TileView({ tile, replaying, pinned, onPin }: { tile: ViewerTile; replaying: boolean; pinned: boolean; onPin: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = video.current;
    if (!el || !tile.hlsUrl) return;
    if (el.canPlayType('application/vnd.apple.mpegurl')) { el.src = tile.hlsUrl; return; }
    if (!Hls.isSupported()) return;
    const hls = new Hls({ lowLatencyMode: tile.playback.mode === 'LIVE' });
    hls.loadSource(tile.hlsUrl);
    hls.attachMedia(el);
    return () => hls.destroy();
  }, [tile.hlsUrl, tile.playback.mode]);
  return (
    <div className={`tile ${tile.role === 'main' ? 'main' : ''}`}>
      {tile.hlsUrl ? <video ref={video} muted autoPlay playsInline controls={false} aria-label={`${tile.name} feed`} /> : tile.status === 'live' ? <div className="feed" aria-label={`${tile.name} (demo feed)`} /> : <div className="offline">Feed offline</div>}
      <div className="tag">
        {!replaying && tile.status === 'live' && <span className="rec">● REC</span>}
        <span>{tile.cameraId} · {tile.name}</span>
        <span>{ROLE_LABEL[tile.role]}</span>
        {tile.source !== 'store' && <span>{tile.source === 'owner' ? 'Owner feed' : 'Shared feed'}</span>}
      </div>
      <div className="actions">{!pinned && tile.role !== 'main' && <button className="btn btn-sm" onClick={onPin}>Pin</button>}</div>
    </div>
  );
}
