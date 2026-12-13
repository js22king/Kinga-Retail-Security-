import type { CSSProperties, ReactNode } from 'react';
import type { Severity } from '../api/types';
import { SEVERITY, batteryStatus, lifeLeft, signalStatus } from '../format';

export function Card({ title, sub, action, children, className = '' }: { title?: ReactNode; sub?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || action) && (
        <div className="card-head">
          <div>{title && <h2 className="card-title">{title}</h2>}{sub && <p>{sub}</p>}</div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function StatusChip({ color, icon, label }: { color: string; icon?: string; label: string }) {
  return (
    <span className="chip" style={{ '--chip-c': color } as CSSProperties}>
      {icon ? <span aria-hidden style={{ color }}>{icon}</span> : <span className="dot" style={{ background: color }} aria-hidden />}{label}
    </span>
  );
}

export const SeverityChip = ({ s }: { s: Severity }) => <StatusChip color={SEVERITY[s].color} icon={SEVERITY[s].icon} label={SEVERITY[s].label} />;

export function Battery({ pct, months, warn, crit, compact }: { pct: number; months?: number; warn?: number; crit?: number; compact?: boolean }) {
  const st = batteryStatus(pct, warn, crit);
  return (
    <div style={{ display: 'grid', gap: 4, minWidth: compact ? 90 : 140 }} title={`${st.label}`}>
      <div className="row small" style={{ gap: 6, justifyContent: 'space-between' }}>
        <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{pct}%</strong>
        {!compact && months !== undefined && <span className="muted">{lifeLeft(months)}</span>}
      </div>
      <div className="meter" role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`Battery ${pct}%, ${st.label}`}>
        <span style={{ width: `${pct}%`, background: st.color }} />
      </div>
    </div>
  );
}

export function Signal({ dbm }: { dbm: number }) {
  const st = signalStatus(dbm);
  return <StatusChip color={st.color} label={`${st.label} · ${dbm} dBm`} />;
}

export function Loading() { return <div className="empty">Loading…</div>; }
export function ErrorBanner({ error }: { error: string | null }) { return error ? <div className="banner error" role="alert">{error}</div> : null; }
