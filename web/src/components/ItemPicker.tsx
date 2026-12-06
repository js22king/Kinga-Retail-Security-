import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { InventoryItem } from '../api/types';
import { money } from '../format';
import Scanner from './Scanner';

/** Searchable inventory drop-down plus product-barcode scan. */
export default function ItemPicker({ storeId, value, onChange }: { storeId: string; value: InventoryItem | null; onChange: (i: InventoryItem | null) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [active, setActive] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => api.inventory(storeId, q).then((r) => { setItems(r.filter((i) => i.active)); setActive(0); }), 150);
    return () => clearTimeout(t);
  }, [q, open, storeId]);

  useEffect(() => {
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const pick = (i: InventoryItem) => { onChange(i); setOpen(false); setQ(''); setMsg(null); };

  if (value) {
    return (
      <div className="list-item" style={{ borderColor: 'var(--border-strong)' }}>
        <div style={{ flex: 1 }}><strong>{value.description}</strong><div className="small muted mono">{value.sku}{value.unitPrice ? ` · ${money(value.unitPrice)}` : ''}</div></div>
        <button className="btn btn-sm btn-ghost" onClick={() => onChange(null)}>Change</button>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="dropdown" ref={box}>
        <label className="field">
          Item
          <input
            role="combobox" aria-expanded={open} aria-controls="item-list" aria-autocomplete="list"
            placeholder="Type a few letters of the name or SKU"
            value={q}
            onFocus={() => setOpen(true)}
            onChange={(e) => { setQ(e.target.value); setOpen(true); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(items.length - 1, a + 1)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
              if (e.key === 'Enter' && items[active]) { e.preventDefault(); pick(items[active]); }
              if (e.key === 'Escape') setOpen(false);
            }}
          />
        </label>
        {open && (
          <div className="dropdown-menu" id="item-list" role="listbox">
            {items.length === 0 ? <div className="empty small">No matching items</div> : items.map((i, k) => (
              <button key={i.sku} role="option" aria-selected={k === active} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
                <span>{i.description}<div className="small muted mono">{i.sku}</div></span>
                {i.unitPrice !== undefined && <span className="small muted">{money(i.unitPrice)}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="small muted">or scan the product barcode</div>
      <Scanner
        label="Product barcode (UPC)"
        placeholder="UPC / EAN barcode"
        formats={['ean_13', 'upc_a', 'upc_e', 'ean_8', 'code_128']}
        onScan={async (upc) => {
          const item = await api.barcode(storeId, upc);
          if (item) pick(item); else setMsg(`No item with barcode ${upc}`);
        }}
      />
      {msg && <div className="small" style={{ color: 'var(--serious)' }}>{msg}</div>}
    </div>
  );
}
