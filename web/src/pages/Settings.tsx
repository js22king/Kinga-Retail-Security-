import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { NotificationPrefs, Role, Severity, Store, StoreSettings, User } from '../api/types';
import { useData } from '../hooks';
import { ROLE_LABEL, useSession } from '../session';
import { Card, ErrorBanner, Loading, StatusChip } from '../components/ui';
import { SEVERITY, timeAgo } from '../format';

function Toggle({ label, hint, value, onChange, disabled }: { label: string; hint?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <div className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
      <div><div>{label}</div>{hint && <div className="small muted">{hint}</div>}</div>
      <button type="button" className="switch" role="switch" aria-checked={value} aria-label={label} disabled={disabled} onClick={() => onChange(!value)} />
    </div>
  );
}

function Notifications() {
  const { data, setData, error } = useData(() => api.prefs(), []);
  const [saved, setSaved] = useState(false);
  if (!data) return error ? <ErrorBanner error={error} /> : <Loading />;
  const set = (p: Partial<NotificationPrefs>) => { setData({ ...data, ...p }); setSaved(false); };
  return (
    <Card title="Notification preferences" sub="Silent alerts reach you here. Nothing sounds on the sales floor.">
      <div style={{ maxWidth: 560 }}>
        <Toggle label="Push notifications" hint="Staff app and console" value={data.push} onChange={(v) => set({ push: v })} />
        <Toggle label="SMS" hint="Used for escalations when an alert is not acknowledged" value={data.sms} onChange={(v) => set({ sms: v })} />
        <Toggle label="Email" value={data.email} onChange={(v) => set({ email: v })} />
        <Toggle label="Battery alerts" hint="At 20% (plan a swap) and 10% (replace now), on the channels above" value={data.batteryAlerts} onChange={(v) => set({ batteryAlerts: v })} />
        <Toggle label="Daily digest" value={data.dailyDigest} onChange={(v) => set({ dailyDigest: v })} />
        <Toggle label="Quiet hours" hint="10 PM to 6 AM local time. Critical incidents still come through" value={data.quietHours} onChange={(v) => set({ quietHours: v })} />
        <label className="field" style={{ marginTop: 10 }}>Notify me from severity
          <select value={data.minSeverity} onChange={(e) => set({ minSeverity: e.target.value as Severity })}>
            {(['low', 'medium', 'high', 'critical'] as Severity[]).map((s) => <option key={s} value={s}>{SEVERITY[s].label} and above</option>)}
          </select>
        </label>
        <div className="row" style={{ marginTop: 16 }}>
          <button className="btn btn-primary" onClick={async () => { await api.savePrefs(data); setSaved(true); }}>Save</button>
          {saved && <span className="small" style={{ color: 'var(--good)' }}>✓ Saved</span>}
        </div>
      </div>
    </Card>
  );
}

function Users() {
  const { can } = useSession();
  const audit = useData(() => api.userAudit(), []);
  const stores = useData(() => api.stores(), []);
  const [edit, setEdit] = useState<User | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  if (!audit.data) return audit.error ? <ErrorBanner error={audit.error} /> : <Loading />;
  const flagsFor = (id: string) => audit.data!.flags.filter((f) => f.userId === id);
  return (
    <div className="grid">
      <Card className="span-12" title="User permission audit" sub="Active administrator, regional manager and store operator accounts">
        <div className="row" style={{ gap: 28, marginBottom: 16 }}>
          {(Object.keys(audit.data.counts) as Role[]).map((r) => <div key={r}><div className="stat-label">{ROLE_LABEL[r]}s</div><div className="stat-value" style={{ fontSize: '1.8rem' }}>{audit.data!.counts[r]}</div></div>)}
          <div><div className="stat-label">Disabled</div><div className="stat-value" style={{ fontSize: '1.8rem' }}>{audit.data.disabled}</div></div>
          <div><div className="stat-label">Needs review</div><div className="stat-value" style={{ fontSize: '1.8rem', color: audit.data.flags.length ? 'var(--serious)' : undefined }}>{audit.data.flags.length}</div></div>
        </div>
        {msg && <div className="banner ok">{msg}</div>}
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Role</th><th>Stores</th><th>Status</th><th>Review</th><th className="num">Last active</th><th /></tr></thead>
            <tbody>
              {audit.data.users.map((u) => (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong><div className="small muted">{u.email}</div></td>
                  <td>{ROLE_LABEL[u.role]}</td>
                  <td className="small">{u.role === 'administrator' ? 'All stores' : u.storeIds.map((id) => stores.data?.find((s) => s.id === id)?.name ?? id).join(', ') || '—'}</td>
                  <td>{u.active ? <StatusChip color="var(--good)" icon="✓" label="Active" /> : <StatusChip color="var(--text-muted)" label="Disabled" />}</td>
                  <td>{flagsFor(u.id).map((f) => <div key={f.issue}><StatusChip color="var(--serious)" icon="▲" label={f.issue} /></div>)}</td>
                  <td className="num muted">{u.lastLogin ? timeAgo(u.lastLogin) : '—'}</td>
                  <td>{can('manageUsers') && <button className="btn btn-sm" onClick={() => setEdit({ ...u })}>Edit access</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {edit && (
        <Card className="span-12" title={`Edit access · ${edit.name}`} sub="Takes effect at the user's next sign-in or token refresh (within 60 minutes).">
          <div className="grid" style={{ gap: 14 }}>
            <label className="field span-4">Role
              <select value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value as Role })}>
                {(Object.keys(ROLE_LABEL) as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
              </select>
            </label>
            <fieldset className="span-6" style={{ border: 0, padding: 0, margin: 0 }} disabled={edit.role === 'administrator'}>
              <legend className="small muted" style={{ marginBottom: 6 }}>Stores {edit.role === 'administrator' && '(administrators see all)'}</legend>
              <div className="row">
                {(stores.data ?? []).map((s) => (
                  <label key={s.id} className="chip" style={{ cursor: 'pointer' }}>
                    <input type="checkbox" style={{ width: 14, minHeight: 14 }} checked={edit.storeIds.includes(s.id)} onChange={(e) => setEdit({ ...edit, storeIds: e.target.checked ? [...edit.storeIds, s.id] : edit.storeIds.filter((x) => x !== s.id) })} />
                    {s.name}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="span-2"><Toggle label="Active" value={edit.active} onChange={(v) => setEdit({ ...edit, active: v })} /></div>
          </div>
          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn btn-primary" onClick={async () => { await api.saveUser(edit); setEdit(null); setMsg('Access updated.'); audit.refresh(); }}>Save access</button>
            <button className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </Card>
      )}
    </div>
  );
}

function StoreSettingsForm({ store, readOnly }: { store: Store; readOnly: boolean }) {
  const { data, setData } = useData(() => api.storeSettings(store.id), [store.id]);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => setSaved(null), [store.id]);
  if (!data) return <Loading />;
  const set = (p: Partial<StoreSettings>) => { setData({ ...data, ...p }); setSaved(null); };
  return (
    <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0 }}>
      <div className="grid" style={{ gap: 14 }}>
        <label className="field span-6">Decision window (hours)<input type="number" min={1} max={72} value={data.decisionWindowHours} onChange={(e) => set({ decisionWindowHours: Number(e.target.value) })} /></label>
        <label className="field span-6">Escalate if not acknowledged (seconds)<input type="number" min={15} max={600} value={data.ackTimeoutSeconds} onChange={(e) => set({ ackTimeoutSeconds: Number(e.target.value) })} /></label>
        <label className="field span-6">Evidence retention (days)<input type="number" min={30} max={3650} value={data.evidenceRetentionDays} onChange={(e) => set({ evidenceRetentionDays: Number(e.target.value) })} /></label>
        <label className="field span-6">Face mode
          <select value={data.faceMode} onChange={(e) => set({ faceMode: e.target.value as StoreSettings['faceMode'] })}>
            <option value="off">Off</option><option value="capture">Capture only</option><option value="match">Match (watchlist)</option>
          </select>
        </label>
        <div className="span-6"><Toggle label="Plate reads" value={data.plateReadsEnabled} onChange={(v) => set({ plateReadsEnabled: v })} /></div>
        <div className="span-6"><Toggle label="Watchlist" hint="Needs face mode Match" value={data.watchlistEnabled} disabled={readOnly || data.faceMode !== 'match'} onChange={(v) => set({ watchlistEnabled: v })} /></div>
        <div className="span-6"><Toggle label="Customer safety alerts" hint="Large-format stores, always human-approved" value={data.customerAlertsEnabled} onChange={(v) => set({ customerAlertsEnabled: v })} /></div>
      </div>
      {!readOnly && (
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn btn-primary" onClick={async () => {
            try { setData(await api.saveStoreSettings(store.id, data)); setSaved('✓ Saved'); } catch (e) { setSaved((e as Error).message); }
          }}>Save store settings</button>
          {saved && <span className="small">{saved}</span>}
        </div>
      )}
    </fieldset>
  );
}

function Hierarchy() {
  const { session, can } = useSession();
  const orgs = useData(() => api.orgs(), []);
  const stores = useData(() => api.stores(), []);
  const [sel, setSel] = useState<string | null>(null);
  if (!stores.data) return <Loading />;
  const visible = stores.data.filter((s) => session.storeIds.includes(s.id));
  const regions = [...new Set(visible.map((s) => s.region))].sort();
  const current = visible.find((s) => s.id === sel) ?? visible[0];
  return (
    <div className="grid">
      <Card className="span-4" title="Multi-store hierarchy" sub={orgs.data?.[0]?.name}>
        {regions.map((r) => (
          <div key={r} style={{ marginBottom: 12 }}>
            <div className="stat-label" style={{ marginBottom: 6 }}>{r} region</div>
            <div className="list">
              {visible.filter((s) => s.region === r).map((s) => (
                <button key={s.id} className="list-item" style={{ font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer', borderColor: current?.id === s.id ? 'var(--accent)' : undefined }} onClick={() => setSel(s.id)}>
                  <span style={{ flex: 1 }}><strong>{s.name}</strong><div className="small muted">{s.address}</div></span>
                  <span className="chip">{s.modules} modules</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </Card>
      {current && (
        <Card className="span-8" title={`${current.name} settings`} sub={can('editStores') ? 'Applies to this store only.' : 'Read only: only administrators can change store settings.'}>
          <StoreSettingsForm store={current} readOnly={!can('editStores')} />
        </Card>
      )}
    </div>
  );
}

const TABS = { notifications: 'Notifications', users: 'Users & permissions', stores: 'Stores' } as const;
type Tab = keyof typeof TABS;

export default function Settings() {
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const tabs = (Object.keys(TABS) as Tab[]).filter((t) => t === 'notifications' || (t === 'users' ? can('manageUsers') : can('admin')));
  const tab = tabs.includes(params.get('tab') as Tab) ? (params.get('tab') as Tab) : tabs[0];
  return (
    <>
      <div className="page-head"><div><div className="eyebrow">System</div><h1>Settings</h1><p>Notifications, user permission audits and multi-store controls.</p></div></div>
      {tabs.length > 1 && (
        <div className="tabs" role="tablist" style={{ marginBottom: 16 }}>
          {tabs.map((t) => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setParams({ tab: t })}>{TABS[t]}</button>)}
        </div>
      )}
      {tab === 'notifications' && <Notifications />}
      {tab === 'users' && <Users />}
      {tab === 'stores' && <Hierarchy />}
    </>
  );
}
