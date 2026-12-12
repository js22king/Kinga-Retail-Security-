import { useState } from 'react';
import { api } from '../api/client';
import type { UploadPreview } from '../api/types';
import { useData } from '../hooks';
import { useSession } from '../session';
import { Card, Loading } from './ui';
import { IconUpload } from './icons';
import { money } from '../format';

/** Inventory upload (CSV/Excel with preview before saving) and search. */
export default function InventoryPanel({ storeId }: { storeId: string }) {
  const { can } = useSession();
  const [q, setQ] = useState('');
  const { data, refresh } = useData(() => api.inventory(storeId, q), [storeId, q]);
  const [preview, setPreview] = useState<UploadPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <div className="grid">
      {can('uploadInventory') && (
        <Card className="span-5" title="Upload inventory" sub="CSV or Excel. SKU and description are required; UPC, unit price and category are optional. Items missing from a new file become inactive, never deleted.">
          <label className="btn btn-primary" style={{ width: '100%' }}>
            <IconUpload width={18} />{busy ? 'Reading file…' : 'Choose file'}
            <input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" disabled={busy} onChange={async (e) => {
              const f = e.target.files?.[0]; e.target.value = '';
              if (!f) return;
              setBusy(true); setMsg(null); setPreview(null);
              try { setPreview(await api.uploadInventory(storeId, f)); }
              catch (err) { setMsg({ ok: false, text: (err as Error).message }); } finally { setBusy(false); }
            }} />
          </label>
          {preview && (
            <div className="stack" style={{ marginTop: 14 }}>
              <table className="table"><tbody>
                <tr><td>New items</td><td className="num">{preview.newRows}</td></tr>
                <tr><td>Changed items</td><td className="num">{preview.changedRows}</td></tr>
                <tr><td>Will become inactive</td><td className="num">{preview.inactivated}</td></tr>
                <tr><td style={{ color: preview.rejectedRows.length ? 'var(--serious)' : undefined }}>Rejected rows</td><td className="num">{preview.rejectedRows.length}</td></tr>
              </tbody></table>
              {preview.rejectedRows.length > 0 && (
                <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>{preview.rejectedRows.map((r) => <li key={r.row}>Row {r.row}: {r.reason}</li>)}</ul>
              )}
              <div className="row">
                <button className="btn btn-primary" disabled={busy} onClick={async () => {
                  setBusy(true);
                  try { await api.applyUpload(storeId, preview.uploadId); setMsg({ ok: true, text: 'Inventory saved.' }); setPreview(null); refresh(); }
                  catch (err) { setMsg({ ok: false, text: (err as Error).message }); } finally { setBusy(false); }
                }}>Save changes</button>
                <button className="btn btn-ghost" onClick={() => setPreview(null)}>Discard</button>
              </div>
            </div>
          )}
          {msg && <div className={`banner ${msg.ok ? 'ok' : 'error'}`} style={{ marginTop: 12, marginBottom: 0 }}>{msg.text}</div>}
        </Card>
      )}
      <Card className={can('uploadInventory') ? 'span-7' : 'span-12'} title="Items" action={<input style={{ maxWidth: 240 }} placeholder="Search name or SKU" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search inventory" />}>
        {!data ? <Loading /> : data.length === 0 ? <div className="empty">No items match.</div> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>SKU</th><th>Description</th><th>UPC</th><th>Category</th><th className="num">Price</th></tr></thead>
              <tbody>{data.map((i) => (
                <tr key={i.sku} style={{ opacity: i.active ? 1 : 0.5 }}>
                  <td className="mono">{i.sku}</td><td>{i.description}{!i.active && <span className="chip" style={{ marginLeft: 8 }}>Inactive</span>}</td>
                  <td className="mono muted">{i.upc ?? '—'}</td><td className="muted">{i.category ?? '—'}</td>
                  <td className="num">{i.unitPrice !== undefined ? money(i.unitPrice) : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
