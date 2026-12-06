import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { useData } from '../hooks';
import { ROLE_LABEL, useSession } from '../session';
import { Battery, Card, ErrorBanner, Loading, SeverityChip, StatusChip } from '../components/ui';
import Ticker from '../components/Ticker';
import { LineChart, SeverityBar } from '../components/charts';
import { TRIGGER_LABEL, lifeLeft, money, timeAgo } from '../format';
import type { Handoff, Role, SignalQuality } from '../api/types';
import { IconPin } from '../components/icons';

const CAD: Record<Handoff['cadStatus'], { label: string; color: string; icon: string }> = {
  pending_integration: { label: 'CAD pending', color: 'var(--warning)', icon: '●' },
  sent: { label: 'Sent to dispatch', color: 'var(--serious)', icon: '▲' },
  acknowledged: { label: 'Police acknowledged', color: 'var(--good)', icon: '✓' },
};
const QUALITY: Record<SignalQuality, { label: string; color: string; icon: string }> = {
  excellent: { label: 'Excellent', color: 'var(--good)', icon: '▮▮▮▮' },
  good: { label: 'Good', color: 'var(--good)', icon: '▮▮▮' },
  fair: { label: 'Fair', color: 'var(--warning)', icon: '▮▮' },
  poor: { label: 'Poor', color: 'var(--serious)', icon: '▮' },
  offline: { label: 'Offline', color: 'var(--critical)', icon: '✕' },
};

function AnalyticsDashboard() {
  const { session, can } = useSession();
  const nav = useNavigate();
  const ov = useData(() => api.overview(), [session.role], 10000);
  const handoffs = useData(() => api.handoffs(), [session.role], 15000);
  const recovered = useData(() => api.recovered(), [session.role]);
  const health = useData(() => api.health(session.storeIds), [session.role], 30000);
  const triage = useData(() => api.incidents(session.storeIds), [session.role], 8000);
  const gateways = useData(() => api.gateways(), [session.role], 30000);
  const audit = useData(() => (can('manageUsers') ? api.userAudit() : Promise.resolve(null)), [session.role]);

  const o = ov.data;
  const trend = o?.falseAlarms.trend;
  const rate = trend?.map((d) => ({ x: d.day.slice(5), y: Math.round((d.suppressed / d.raised) * 100) })) ?? [];
  const totalMods = o?.modules.total ?? 0;
  const recoveredValue = recovered.data?.reduce((s, r) => s + r.value, 0) ?? 0;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Enterprise analytics</div>
          <h1>Good {new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 18 ? 'afternoon' : 'evening'}, {session.name.split(' ')[0]}</h1>
          <p>Live view across {session.storeIds.length} location{session.storeIds.length === 1 ? '' : 's'} · {ROLE_LABEL[session.role]}</p>
        </div>
        {o && <span className="small muted">Updated {timeAgo(o.updatedAt)} · refreshes every 10s</span>}
      </div>
      <Ticker />
      <ErrorBanner error={ov.error} />
      {!o ? <Loading /> : (
        <div className="grid">
          {/* ---- Real-time incident & alarm metrics ---- */}
          <Card className="span-3" title={<span className="row" style={{ gap: 8 }}>{o.unacknowledged > 0 && <span className="pulse" aria-hidden />}Active tamper alerts</span>} sub="Unacknowledged perimeter or hardware tamper events">
            <div className="stat-value gold">{o.activeTamperAlerts}</div>
            <div className="stat-sub"><strong style={{ color: o.unacknowledged ? 'var(--critical)' : undefined }}>{o.unacknowledged}</strong> awaiting acknowledgement</div>
            <Link to="/incidents?filter=unacked" className="btn btn-sm" style={{ marginTop: 12 }}>Review alerts</Link>
          </Card>
          <Card className="span-3" title="System health" sub="Modules, gateways and pipeline">
            {!health.data ? <Loading /> : <>
              <div className="stat-value gold">{health.data.score}%</div>
              <div className="stat-sub">{health.data.modulesOnlinePct}% modules online · {health.data.gatewaysOnlinePct}% gateways</div>
            </>}
          </Card>
          <Card className="span-3" title="7-day rolling buffer" sub="Edge video buffer; only Stolen footage is kept">
            {!health.data ? <Loading /> : <>
              {(() => {
                const bf = health.data.buffer;
                if (bf.storesOk === undefined) return <>
                  <div className="stat-value">{bf.days}<span className="muted" style={{ fontSize: '1.1rem' }}> days</span></div>
                  <div className="stat-sub">Configured across {bf.storesTotal} store{bf.storesTotal === 1 ? '' : 's'} · live status arrives with the edge box</div>
                </>;
                return <>
                  <div className="stat-value">{bf.storesOk}<span className="muted" style={{ fontSize: '1.1rem' }}> / {bf.storesTotal} stores</span></div>
                  <div className="stat-sub">
                    <StatusChip {...(bf.storesOk === bf.storesTotal ? { color: 'var(--good)', icon: '✓', label: 'Recording' } : { color: 'var(--serious)', icon: '▲', label: 'Gap' })} />
                    {bf.oldestSegmentHours !== undefined && <> oldest {Math.floor(bf.oldestSegmentHours / 24)}d {bf.oldestSegmentHours % 24}h</>}{bf.usedPct !== undefined && <> · {bf.usedPct}% full</>}
                  </div>
                </>;
              })()}
            </>}
          </Card>
          <Card className="span-3" title="Modules deployed" sub="Active vs inactive across the enterprise">
            <div className="stat-value gold">{o.modules.active}<span className="muted" style={{ fontSize: '1.1rem' }}> / {totalMods}</span></div>
            <div className="stat-sub">{o.modules.inactive} inactive · {o.modules.offline} offline</div>
          </Card>

          <Card className="span-12" title="Quick triage" sub="Active incidents, unacknowledged and most severe first" action={<Link to="/incidents" className="btn btn-sm">All incidents</Link>}>
            {!triage.data ? <Loading /> : (() => {
              const order = { critical: 0, high: 1, medium: 2, low: 3 };
              const live = triage.data.filter((i) => ['open', 'identifying', 'tracking'].includes(i.state))
                .sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || order[a.severity] - order[b.severity]).slice(0, 4);
              return live.length === 0 ? <div className="empty">All clear. No active incidents.</div> : (
                <div className="list">
                  {live.map((i) => (
                    <Link key={i.id} to={`/incidents/${i.id}`} className="list-item" style={{ textDecoration: 'none', color: 'inherit' }}>
                      {!i.acknowledged ? <span className="pulse" aria-label="Unacknowledged" /> : <span style={{ width: 8 }} />}
                      <SeverityChip s={i.severity} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <strong>{i.item?.description ?? `Module ${i.moduleId}`}</strong>
                        <div className="small muted">{i.storeName} · {i.zone} · {TRIGGER_LABEL[i.trigger as keyof typeof TRIGGER_LABEL] ?? i.trigger} · {timeAgo(i.openedAt)}</div>
                      </div>
                      <span className="btn btn-sm btn-gold">Triage</span>
                    </Link>
                  ))}
                </div>
              );
            })()}
          </Card>

          <Card className="span-6" title="Incident escalation" sub="Active incidents by severity, temporary vs verified theft">
            <SeverityBar counts={o.bySeverity} />
            <div className="row" style={{ marginTop: 18, gap: 24 }}>
              <div><div className="stat-label">Temporary</div><div className="stat-value" style={{ fontSize: '1.8rem' }}>{o.temporaryIncidents}</div></div>
              <div><div className="stat-label">Verified theft</div><div className="stat-value" style={{ fontSize: '1.8rem' }}>{o.verifiedTheft}</div></div>
            </div>
          </Card>

          <Card className="span-6" title="Law enforcement handoff" sub="Cases transitioned to police, with live tracking links">
            {!handoffs.data ? <Loading /> : handoffs.data.length === 0 ? <div className="empty">No active handoffs</div> : (
              <div className="list">
                {handoffs.data.map((h) => (
                  <div className="list-item" key={h.incidentId}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div><Link to={`/incidents/${h.incidentId}`}><strong>{h.incidentId}</strong></Link> · {h.items}</div>
                      <div className="small muted">{h.storeName}{h.committedAt ? ` · committed ${timeAgo(h.committedAt)}` : ''}</div>
                    </div>
                    <StatusChip {...CAD[h.cadStatus]} />
                    {h.liveTracking && (
                      <Link className="btn btn-sm btn-gold" to={`/incidents/${h.incidentId}#map`}><IconPin width={16} />Live map</Link>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* ---- Inventory & module health ---- */}
          <Card className="span-5" title="Module deployment" sub="By status and hardware tier">
            <div className="seg-bar" role="img" aria-label={`Active ${o.modules.active}, inactive ${o.modules.inactive}`}>
              <div style={{ flex: o.modules.active, background: 'var(--series-1)' }} title={`Active ${o.modules.active}`} />
              <div style={{ flex: o.modules.inactive, background: 'var(--surface-3)' }} title={`Inactive ${o.modules.inactive}`} />
            </div>
            <div className="legend">
              <span><i style={{ background: 'var(--series-1)' }} />Active (armed) {o.modules.active}</span>
              <span><i style={{ background: 'var(--surface-3)', border: '1px solid var(--border)' }} />Inactive {o.modules.inactive}</span>
              <span>In an incident {o.modules.inIncident}</span>
              <span>Offline {o.modules.offline}</span>
            </div>
            <table className="table" style={{ marginTop: 14 }}>
              <thead><tr><th>Tier</th><th>Radio</th><th className="num">Modules</th></tr></thead>
              <tbody>
                <tr><td>Standard</td><td className="muted">BLE</td><td className="num">{o.modules.byTier.standard}</td></tr>
                <tr><td><span className="chip chip-gold">Premium</span></td><td className="muted">BLE + LTE-M + GNSS</td><td className="num">{o.modules.byTier.premium}</td></tr>
              </tbody>
            </table>
          </Card>

          <Card className="span-7" title="Battery & connectivity" sub="Lowest batteries first, and gateway signal" action={<Link to="/modules" className="btn btn-sm">All modules</Link>}>
            <div className="grid" style={{ gap: 14 }}>
              <div className="span-6 list">
                {o.lowBattery.length === 0 && <div className="empty">No modules below 20%</div>}
                {o.lowBattery.slice(0, 5).map((m) => (
                  <div className="list-item" key={m.moduleId}>
                    <div style={{ flex: 1 }}><strong className="mono">{m.moduleId}</strong><div className="small muted">{m.displayId ?? m.storeId}{m.lifeLeftMonths !== undefined ? ` · ${lifeLeft(m.lifeLeftMonths)}` : ''}</div></div>
                    <Battery pct={m.batteryPct} compact />
                  </div>
                ))}
              </div>
              <div className="span-6 list">
                {!gateways.data ? <Loading /> : gateways.data.slice(0, 5).map((g) => (
                  <div className="list-item" key={g.id}>
                    <div style={{ flex: 1 }}>
                      <strong className="mono">{g.id}</strong>
                      <div className="small muted">{g.storeName}{g.modulesSeen !== undefined ? ` · ${g.modulesSeen} modules` : ''}{g.uplink === 'cellular' ? ' · LTE backup' : ''}{g.packetLossPct ? ` · ${g.packetLossPct}% loss` : ''}</div>
                    </div>
                    <StatusChip {...QUALITY[g.quality]} />
                  </div>
                ))}
              </div>
            </div>
          </Card>

          <Card className="span-7" title="Recovered assets" sub="Merchandise retrieved after a security event" action={<span className="chip chip-gold">{money(recoveredValue)} recovered</span>}>
            {!recovered.data ? <Loading /> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Incident</th><th>Item</th><th>Store</th><th>Recovered</th><th className="num">Value</th></tr></thead>
                  <tbody>
                    {recovered.data.map((r) => (
                      <tr key={r.incidentId} className="clickable" onClick={() => nav(`/incidents/${r.incidentId}`)}>
                        <td className="mono">{r.incidentId}</td><td>{r.item}</td><td className="muted">{r.storeName}</td>
                        <td className="muted">{r.recoveredAt ? timeAgo(r.recoveredAt) : '—'}</td>
                        <td className="num">{money(r.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* ---- System & administrative logs ---- */}
          <Card className="span-5" title="False alarm filtering rate" sub="Decided incidents purged as false alarm or no theft, last 30 days">
            <div className="row" style={{ alignItems: 'baseline', gap: 10 }}>
              <div className="stat-value gold">{Math.round(o.falseAlarms.rate * 100)}%</div>
              <span className="muted small">filtered before evidence was kept</span>
            </div>
            <table className="table" style={{ marginTop: 10 }}>
              <tbody>
                <tr><td>False alarms purged</td><td className="num">{o.falseAlarms.falseAlarms}</td></tr>
                <tr><td>No theft purged</td><td className="num">{o.falseAlarms.noTheft}</td></tr>
                <tr><td>Timed out (auto-purged)</td><td className="num">{o.falseAlarms.timedOut}</td></tr>
                <tr><td>Verified theft</td><td className="num">{o.falseAlarms.verifiedTheft}</td></tr>
              </tbody>
            </table>
            {trend && rate.length > 1 && (
              <>
                <div className="stat-label" style={{ marginTop: 14 }}>Daily suppression rate, 14 days</div>
                <LineChart points={rate} label="False alarm suppression rate by day" detail={(i) => `${trend[i].suppressed} of ${trend[i].raised} suppressed`} />
              </>
            )}
          </Card>

          {can('manageUsers') && (
            <Card className="span-12" title="User permission audit" sub="Active accounts by role, and access that needs review" action={<Link to="/admin?tab=users" className="btn btn-sm">Manage users</Link>}>
              {!audit.data ? <Loading /> : (
                <div className="grid" style={{ gap: 14 }}>
                  {(Object.keys(audit.data.counts) as Role[]).map((r) => (
                    <div key={r} className="span-3"><div className="stat-label">{ROLE_LABEL[r]}s</div><div className="stat-value" style={{ fontSize: '2rem' }}>{audit.data!.counts[r]}</div></div>
                  ))}
                  <div className="span-3">
                    <div className="stat-label">Needs review · {audit.data.disabled} disabled</div>
                    <div className="stat-value" style={{ fontSize: '2rem', color: audit.data.flags.length ? 'var(--serious)' : undefined }}>{audit.data.flags.length}</div>
                  </div>
                  {audit.data.flags.length > 0 && (
                    <div className="span-12 list">
                      {audit.data.flags.map((f, i) => {
                        const u = audit.data!.users.find((x) => x.id === f.userId);
                        return (
                          <div className="list-item" key={i}>
                            <StatusChip color="var(--serious)" icon="▲" label={f.issue} />
                            <span style={{ flex: 1 }}><strong>{u?.name}</strong> <span className="muted small">· {u && ROLE_LABEL[u.role]} · last login {u?.lastLogin ? timeAgo(u.lastLogin) : 'never'}</span></span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </Card>
          )}
        </div>
      )}
    </>
  );
}

/** Floor staff and monitors (no analytics permission): alerts first, then module health. */
function StaffHome() {
  const { session } = useSession();
  const incidents = useData(() => api.incidents(session.storeIds), [session.role], 5000);
  const modules = useData(() => api.modules(session.storeIds), [session.role], 30000);
  const live = (incidents.data ?? []).filter((i) => ['open', 'identifying', 'tracking'].includes(i.state));
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  const low = (modules.data ?? []).filter((m) => m.batteryPct <= 20).sort((a, b) => a.batteryPct - b.batteryPct).slice(0, 6);
  return (
    <>
      <div className="page-head">
        <div><div className="eyebrow">On shift</div><h1>Hello, {session.name.split(' ')[0]}</h1><p>Silent alerts for your store{session.storeIds.length === 1 ? '' : 's'}. Do not engage; follow your monitor's instructions.</p></div>
      </div>
      <Ticker />
      <ErrorBanner error={incidents.error} />
      <div className="grid">
        <Card className="span-4" title={<span className="row" style={{ gap: 8 }}>{live.some((i) => !i.acknowledged) && <span className="pulse" aria-hidden />}Active alerts</span>}>
          <div className="stat-value gold">{live.length}</div>
          <div className="stat-sub">{live.filter((i) => !i.acknowledged).length} awaiting acknowledgement</div>
        </Card>
        <Card className="span-4" title="Pair a module" sub="Scan a module, pick or scan the item">
          <Link to="/modules?tab=tag" className="btn btn-gold" style={{ width: '100%' }}>Pair module</Link>
        </Card>
        <Card className="span-4" title="Release a module" sub="At checkout or when an item leaves the floor">
          <Link to="/modules?tab=release" className="btn" style={{ width: '100%' }}>Release module</Link>
        </Card>
        <Card className="span-8" title="Alerts" sub="Most severe first">
          {!incidents.data ? <Loading /> : live.length === 0 ? <div className="empty">All clear.</div> : (
            <div className="list">
              {[...live].sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || order[a.severity] - order[b.severity]).map((i) => (
                <Link key={i.id} to={`/incidents/${i.id}`} className="list-item" style={{ textDecoration: 'none', color: 'inherit' }}>
                  <SeverityChip s={i.severity} />
                  <div style={{ flex: 1, minWidth: 0 }}><strong>{i.item?.description ?? `Module ${i.moduleId}`}</strong><div className="small muted">{i.zone} · {TRIGGER_LABEL[i.trigger as keyof typeof TRIGGER_LABEL] ?? i.trigger} · {timeAgo(i.openedAt)}</div></div>
                </Link>
              ))}
            </div>
          )}
        </Card>
        <Card className="span-4" title="Batteries to swap" sub="20% or lower">
          {!modules.data ? <Loading /> : low.length === 0 ? <div className="empty small">None</div> : (
            <div className="list">{low.map((m) => (
              <div key={m.id} className="list-item"><strong className="mono" style={{ flex: 1 }}>{m.id}</strong><Battery pct={m.batteryPct} compact /></div>
            ))}</div>
          )}
        </Card>
      </div>
    </>
  );
}

export default function Dashboard() {
  const { can } = useSession();
  return can('analytics') ? <AnalyticsDashboard /> : <StaffHome />;
}
