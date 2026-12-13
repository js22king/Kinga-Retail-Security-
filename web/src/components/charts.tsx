import { useRef, useState } from 'react';
import type { Severity } from '../api/types';
import { SEVERITY } from '../format';

/** Segmented horizontal bar for incident severity (status colors, icon + label legend). */
export function SeverityBar({ counts }: { counts: Record<Severity, number> }) {
  const order: Severity[] = ['critical', 'high', 'medium', 'low'];
  const total = order.reduce((s, k) => s + counts[k], 0);
  const [hover, setHover] = useState<Severity | null>(null);
  return (
    <div>
      {total === 0 ? (
        <div className="seg-bar" style={{ background: 'var(--surface-3)' }} aria-label="No active incidents" />
      ) : (
        <div className="seg-bar" role="img" aria-label={order.map((k) => `${SEVERITY[k].label} ${counts[k]}`).join(', ')}>
          {order.filter((k) => counts[k] > 0).map((k) => (
            <div
              key={k}
              style={{ flex: counts[k], background: SEVERITY[k].color, opacity: hover && hover !== k ? 0.45 : 1, transition: 'opacity .15s' }}
              onMouseEnter={() => setHover(k)}
              onMouseLeave={() => setHover(null)}
              title={`${SEVERITY[k].label}: ${counts[k]} (${Math.round((counts[k] / total) * 100)}%)`}
            />
          ))}
        </div>
      )}
      <div className="legend">
        {order.map((k) => (
          <span key={k} style={{ color: 'var(--text-primary)' }}>
            <i style={{ background: SEVERITY[k].color }} />
            <span aria-hidden style={{ color: SEVERITY[k].color }}>{SEVERITY[k].icon}</span>
            {SEVERITY[k].label} <strong>{counts[k]}</strong>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Single-series line chart with crosshair + tooltip. Values are percentages. */
export function LineChart({ points, label, format = (v) => `${v}%`, detail }: {
  points: { x: string; y: number }[];
  label: string;
  format?: (v: number) => string;
  detail?: (i: number) => string;
}) {
  const W = 560, H = 190, P = { l: 36, r: 12, t: 12, b: 24 };
  const ref = useRef<SVGSVGElement>(null);
  const [hi, setHi] = useState<number | null>(null);
  const ys = points.map((p) => p.y);
  const max = Math.min(100, Math.ceil((Math.max(...ys, 1) + 5) / 10) * 10);
  const min = Math.max(0, Math.floor((Math.min(...ys) - 5) / 10) * 10);
  const x = (i: number) => P.l + (i / Math.max(1, points.length - 1)) * (W - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - min) / (max - min || 1)) * (H - P.t - P.b);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join(' ');
  const area = `${path} L${x(points.length - 1)},${H - P.b} L${x(0)},${H - P.b} Z`;
  const ticks = [min, (min + max) / 2, max];

  function onMove(e: React.MouseEvent) {
    const r = ref.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((px - P.l) / (W - P.l - P.r)) * (points.length - 1));
    setHi(Math.max(0, Math.min(points.length - 1, i)));
  }
  const last = points.length - 1;
  return (
    <div style={{ position: 'relative' }}>
      <svg ref={ref} className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} onMouseMove={onMove} onMouseLeave={() => setHi(null)}>
        <defs>
          <linearGradient id="seriesFill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--series-1)" stopOpacity="0.28" />
            <stop offset="1" stopColor="var(--series-1)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid-line" x1={P.l} x2={W - P.r} y1={y(t)} y2={y(t)} />
            <text x={P.l - 6} y={y(t) + 4} textAnchor="end">{format(t)}</text>
          </g>
        ))}
        {[0, Math.floor(last / 2), last].map((i) => (
          <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === last ? 'end' : 'middle'}>{points[i]?.x}</text>
        ))}
        <path d={area} fill="url(#seriesFill)" />
        <path d={path} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" />
        {/* direct label on the latest point */}
        <circle cx={x(last)} cy={y(points[last].y)} r={4} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={2} />
        <text x={x(last) - 8} y={y(points[last].y) - 10} textAnchor="end" style={{ fill: 'var(--text-primary)', fontWeight: 600 }}>{format(points[last].y)}</text>
        {hi !== null && (
          <g>
            <line x1={x(hi)} x2={x(hi)} y1={P.t} y2={H - P.b} stroke="var(--text-muted)" strokeDasharray="3 3" />
            <circle cx={x(hi)} cy={y(points[hi].y)} r={5} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={2} />
          </g>
        )}
        <rect x={P.l} y={P.t} width={W - P.l - P.r} height={H - P.t - P.b} fill="transparent" />
      </svg>
      {hi !== null && (
        <div className="tooltip" style={{ left: `${(x(hi) / W) * 100}%`, top: `${(y(points[hi].y) / H) * 100}%` }}>
          <div className="muted small">{points[hi].x}</div>
          <strong>{format(points[hi].y)}</strong>{detail && <div className="small muted">{detail(hi)}</div>}
        </div>
      )}
    </div>
  );
}
