import { parse as parseCsv } from 'csv-parse/sync';
import type { InventoryItem } from './types.js';

/**
 * Inventory upload: CSV or Excel. SKU and description are required; UPC/barcode,
 * unit price and category are optional; every other column is kept as extra details.
 */

export type RawRow = Record<string, string>;

const HEADER_ALIASES: Record<string, 'sku' | 'description' | 'upc' | 'unitPrice' | 'category'> = {
  sku: 'sku',
  'item number': 'sku',
  'item #': 'sku',
  description: 'description',
  'item description': 'description',
  name: 'description',
  'product name': 'description',
  upc: 'upc',
  barcode: 'upc',
  'upc/barcode': 'upc',
  ean: 'upc',
  gtin: 'upc',
  'unit price': 'unitPrice',
  price: 'unitPrice',
  'retail price': 'unitPrice',
  category: 'category',
  department: 'category',
};

export function normalizeHeader(h: string): string {
  return h.replace(/^﻿/, '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface ParsedRow {
  rowNumber: number;
  sku: string;
  description: string;
  upc?: string;
  unitPrice?: number;
  category?: string;
  extra?: Record<string, string>;
}

export interface RejectedRow {
  rowNumber: number;
  reason: string;
  raw: RawRow;
}

export interface ParseResult {
  rows: ParsedRow[];
  rejected: RejectedRow[];
}

export const MAX_ROWS = 100_000;

export function parseCsvText(text: string): RawRow[] {
  return parseCsv(text, {
    columns: (header: string[]) => header.map((h) => h.replace(/^﻿/, '').trim()),
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
    bom: true,
  }) as RawRow[];
}

export async function parseXlsxBuffer(buf: Buffer | Uint8Array): Promise<RawRow[]> {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const sheet = wb.worksheets[0];
  if (!sheet) return [];
  const headers: string[] = [];
  const rows: RawRow[] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = (row.values as unknown[]).slice(1).map(cellText);
    if (rowNumber === 1) {
      headers.push(...values.map((v) => v.trim()));
      return;
    }
    const obj: RawRow = {};
    headers.forEach((h, i) => {
      if (h) obj[h] = (values[i] ?? '').trim();
    });
    rows.push(obj);
  });
  return rows;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('result' in o) return cellText(o.result); // formula
    if ('text' in o) return String(o.text); // hyperlink
    if ('richText' in o && Array.isArray(o.richText)) return o.richText.map((r: { text: string }) => r.text).join('');
    if (v instanceof Date) return v.toISOString();
  }
  return String(v);
}

export function normalizeRows(raw: readonly RawRow[]): ParseResult {
  const rows: ParsedRow[] = [];
  const rejected: RejectedRow[] = [];
  const seen = new Set<string>();
  raw.slice(0, MAX_ROWS).forEach((r, i) => {
    const rowNumber = i + 2; // header is row 1
    const known: Partial<Record<'sku' | 'description' | 'upc' | 'unitPrice' | 'category', string>> = {};
    const extra: Record<string, string> = {};
    for (const [header, value] of Object.entries(r)) {
      const field = HEADER_ALIASES[normalizeHeader(header)];
      if (field) {
        if (known[field] === undefined || known[field] === '') known[field] = value;
      } else if (value !== '' && header.trim() !== '') {
        extra[header.trim()] = value;
      }
    }
    const sku = (known.sku ?? '').trim();
    const description = (known.description ?? '').trim();
    if (!sku) return rejected.push({ rowNumber, reason: 'missing SKU', raw: r });
    if (sku.length > 64) return rejected.push({ rowNumber, reason: 'SKU longer than 64 characters', raw: r });
    if (!description) return rejected.push({ rowNumber, reason: 'missing description', raw: r });
    if (seen.has(sku)) return rejected.push({ rowNumber, reason: `duplicate SKU ${sku} in file`, raw: r });

    let unitPrice: number | undefined;
    if (known.unitPrice) {
      const n = Number(known.unitPrice.replace(/[$,£€\s]/g, ''));
      if (!Number.isFinite(n) || n < 0) return rejected.push({ rowNumber, reason: `invalid unit price "${known.unitPrice}"`, raw: r });
      unitPrice = Math.round(n * 100) / 100;
    }
    const upc = known.upc?.replace(/\s/g, '') || undefined;
    if (upc && !/^\d{6,14}$/.test(upc)) return rejected.push({ rowNumber, reason: `invalid UPC/barcode "${known.upc}"`, raw: r });

    seen.add(sku);
    rows.push({
      rowNumber,
      sku,
      description,
      upc,
      unitPrice,
      category: known.category?.trim() || undefined,
      extra: Object.keys(extra).length ? extra : undefined,
    });
  });
  if (raw.length > MAX_ROWS) {
    rejected.push({ rowNumber: MAX_ROWS + 2, reason: `file has more than ${MAX_ROWS} rows; extra rows ignored`, raw: {} });
  }
  return { rows, rejected };
}

export function toInventoryItem(storeId: string, row: ParsedRow, now: number): InventoryItem {
  return {
    storeId,
    sku: row.sku,
    description: row.description,
    upc: row.upc,
    unitPrice: row.unitPrice,
    category: row.category,
    extra: row.extra,
    active: true,
    updatedAt: now,
    searchText: `${row.sku} ${row.description}`.toLowerCase(),
    storeUpc: row.upc ? `${storeId}#${row.upc}` : undefined,
  };
}

const COMPARED: (keyof InventoryItem)[] = ['description', 'upc', 'unitPrice', 'category', 'extra', 'active'];

function sameItem(a: InventoryItem, b: InventoryItem): boolean {
  return COMPARED.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));
}

export interface InventoryDiff {
  created: InventoryItem[];
  changed: { before: InventoryItem; after: InventoryItem }[];
  unchanged: number;
  /** Active items missing from the new file. They are marked inactive, never deleted, so old reports still resolve. */
  deactivated: InventoryItem[];
  rejected: RejectedRow[];
}

export function diffInventory(storeId: string, existing: readonly InventoryItem[], parsed: ParseResult, now: number): InventoryDiff {
  const bySku = new Map(existing.map((i) => [i.sku, i]));
  const diff: InventoryDiff = { created: [], changed: [], unchanged: 0, deactivated: [], rejected: parsed.rejected };
  const inFile = new Set<string>();
  for (const row of parsed.rows) {
    inFile.add(row.sku);
    const next = toInventoryItem(storeId, row, now);
    const before = bySku.get(row.sku);
    if (!before) diff.created.push(next);
    else if (!sameItem(before, next)) diff.changed.push({ before, after: next });
    else diff.unchanged += 1;
  }
  for (const item of existing) {
    if (item.active && !inFile.has(item.sku)) diff.deactivated.push({ ...item, active: false, updatedAt: now });
  }
  return diff;
}

export function summarizeDiff(d: InventoryDiff) {
  return {
    created: d.created.length,
    changed: d.changed.length,
    unchanged: d.unchanged,
    deactivated: d.deactivated.length,
    rejected: d.rejected.length,
  };
}

/** Drop-down search: matches every whitespace-separated term against "sku description". */
export function matchesSearch(item: Pick<InventoryItem, 'searchText' | 'active'>, query: string): boolean {
  if (!item.active) return false;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return terms.every((t) => item.searchText.includes(t));
}
