import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import type { CustodyEntry, EvidenceCase } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Card, ErrorBanner, Loading, StatusChip } from '../components/ui';
import { IconDownload } from '../components/icons';
import { money } from '../format';

const CAD = {
  pending_integration: { label: 'CAD pending', color: 'var(--warning)', icon: '●' },
  sent: { label: 'Sent to dispatch', color: 'var(--serious)', icon: '▲' },
  acknowledged: { label: 'Police acknowledged', color: 'var(--good)', icon: '✓' },
} as const;

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CaseCard({ c }: { c: EvidenceCase }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [log, setLog] = useState<{ verified: boolean; entries: CustodyEntry[] } | null>(null);
  const showLog = log !== null;
  async function toggleLog() {
    if (log) return setLog(null);
    try { setLog(c.transfers ? { verified: true, entries: c.transfers } : await api.custody(c.incidentId)); }
    catch (e) { setErr((e as Error).message); }
  }
  async function exportCad(format: 'eido' | 'text') {
    setBusy(format); setErr(null);
    try { download(await api.cadExport(c.incidentId, format), `${c.incidentId}-cad.${format === 'eido' ? 'json' : 'txt'}`); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  }
  const when = new Date(c.committedAt);
  return (
    <Card>
      <div className="case-thumb">{c.clips !== undefined ? `${c.clips} clips · ${c.stills ?? 0} stills` : 'Sealed bundle'}</div>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <Link to={`/incidents/${c.incidentId}`} className="mono"><strong>{c.incidentId}</strong></Link>
        <StatusChip {...CAD[c.cadStatus]} />
      </div>
      <h2 style={{ margin: '8px 0 2px' }}>{c.items}</h2>
      <div className="small muted">{c.committedAt ? `${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ` : ''}{c.storeName}{c.zone ? ` · ${c.zone}` : ''}</div>
      <div className="small muted">{c.moduleId && <>Module <span className="mono">{c.moduleId}</span> · </>}{money(c.value)}{c.committedBy ? ` · committed by ${c.committedBy}` : ''}</div>
      {c.manifestSha256 && (
        <div className="small" style={{ marginTop: 8 }}>
          <span className="muted">Manifest SHA-256 </span><span className="mono" title={c.manifestSha256}>{c.manifestSha256.slice(0, 16)}…</span>
        </div>
      )}
      {c.retentionUntil && <div className="small muted">Locked until {new Date(c.retentionUntil).toLocaleDateString()}{c.legalHold ? ' · legal hold' : ''}</div>}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => exportCad('eido')}><IconDownload width={16} />{busy === 'eido' ? 'Generating…' : 'CAD package'}</button>
        <button className="btn btn-sm" disabled={!!busy} onClick={() => exportCad('text')}>{busy === 'text' ? 'Generating…' : 'Text summary'}</button>
        <button className="btn btn-sm btn-ghost" aria-expanded={showLog} onClick={toggleLog}>Transfer log</button>
      </div>
      {err && <div className="small" style={{ color: 'var(--critical)', marginTop: 8 }}>{err}</div>}
      {log && (
        <ol className="list" style={{ listStyle: 'none', padding: 0, marginTop: 12 }}>
          <li className="small">{log.verified ? <span style={{ color: 'var(--good)' }}>✓ Hash chain verified</span> : <span style={{ color: 'var(--critical)' }}>✕ Hash chain problem: review before export</span>}</li>
          {log.entries.map((t, k) => (
            <li key={k} className="list-item small">
              <span className="muted" style={{ minWidth: 120 }}>{new Date(t.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              <span style={{ flex: 1 }}>{t.action}{t.to ? ` → ${t.to}` : ''}<div className="muted">{t.actor}</div></span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

export default function Evidence() {
  const { session } = useSession();
  const { data, error } = useData(() => api.evidence(), [session.role]);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<'newest' | 'value'>('newest');
  const list = useMemo(() => (data ?? [])
    .filter((c) => !q || `${c.incidentId} ${c.items} ${c.storeName} ${c.zone ?? ''} ${c.moduleId ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (sort === 'value' ? b.value - a.value : b.committedAt.localeCompare(a.committedAt))), [data, q, sort]);

  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">Chain of custody</div><h1>Evidence locker</h1><p>Permanently archived footage of confirmed thefts, signed and locked, ready to export to law enforcement.</p></div>
      </div>
      <ErrorBanner error={error} />
      <div className="row" style={{ marginBottom: 16 }}>
        <input className="grow" placeholder="Search incident, item, store, zone or module" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search evidence" />
        <div className="tabs" role="tablist" aria-label="Sort">
          <button role="tab" aria-selected={sort === 'newest'} onClick={() => setSort('newest')}>Newest</button>
          <button role="tab" aria-selected={sort === 'value'} onClick={() => setSort('value')}>Highest value</button>
        </div>
      </div>
      {!data ? <Loading /> : list.length === 0 ? <Card><div className="empty">No committed cases yet. Only incidents confirmed as Stolen are kept here.</div></Card> : (
        <div className="case-grid">{list.map((c) => <CaseCard key={c.incidentId} c={c} />)}</div>
      )}
    </>
  );
}
