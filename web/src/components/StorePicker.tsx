import { useEffect } from 'react';
import { api } from '../api/client';
import { useData } from '../hooks';
import { useSession } from '../session';

/** Picks one of the caller's stores for store-scoped actions. */
export default function StorePicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { session } = useSession();
  const { data } = useData(() => api.stores(), [session.role]);
  const mine = (data ?? []).filter((s) => session.storeIds.includes(s.id));
  useEffect(() => { if (!session.storeIds.includes(value) && session.storeIds[0]) onChange(session.storeIds[0]); }, [session.storeIds, value, onChange]);
  if (session.storeIds.length <= 1) return null;
  return (
    <label className="row small" style={{ gap: 8 }}>
      <span className="muted">Store</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{ width: 'auto' }}>
        {(mine.length ? mine : session.storeIds.map((id) => ({ id, name: id }))).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </label>
  );
}
