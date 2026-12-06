import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { diffInventory, matchesSearch, normalizeRows, parseCsvText, parseXlsxBuffer, summarizeDiff, toInventoryItem } from '../src/domain/inventory.js';

const CSV = `﻿SKU,Description,UPC,Unit Price,Category,Brand
TV55,55-inch LED TV,012345678905,$399.00,TVs,Acme
OLED65,"65-inch OLED TV, Gallery",,"1,899.99",TVs,Lumen
,Missing sku,,,,
BAD1,Bad price,,abc,,
TV55,Duplicate,,,,
BAD2,Bad barcode,12AB,,,
`;

describe('inventory parsing', () => {
  it('parses CSV with aliases, quotes, currency and extra columns', () => {
    const { rows, rejected } = normalizeRows(parseCsvText(CSV));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sku: 'TV55', description: '55-inch LED TV', upc: '012345678905', unitPrice: 399, category: 'TVs', extra: { Brand: 'Acme' } });
    expect(rows[1]).toMatchObject({ sku: 'OLED65', description: '65-inch OLED TV, Gallery', unitPrice: 1899.99 });
    expect(rejected.map((r) => [r.rowNumber, r.reason])).toEqual([
      [4, 'missing SKU'],
      [5, 'invalid unit price "abc"'],
      [6, 'duplicate SKU TV55 in file'],
      [7, 'invalid UPC/barcode "12AB"'],
    ]);
  });

  it('parses Excel workbooks', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Inventory');
    ws.addRow(['Item Number', 'Product Name', 'Barcode', 'Price']);
    ws.addRow(['SB100', 'Soundbar', 712345678901, 149.5]);
    ws.addRow(['HD200', { richText: [{ text: 'Head' }, { text: 'phones' }] }, null, { formula: '10*2', result: 20 }]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const { rows, rejected } = normalizeRows(await parseXlsxBuffer(buf));
    expect(rejected).toEqual([]);
    expect(rows).toEqual([
      expect.objectContaining({ sku: 'SB100', description: 'Soundbar', upc: '712345678901', unitPrice: 149.5 }),
      expect.objectContaining({ sku: 'HD200', description: 'Headphones', unitPrice: 20 }),
    ]);
  });

  it('diffs a re-upload: create, change, unchanged, deactivate (never delete)', () => {
    const now = 1000;
    const existing = [
      toInventoryItem('s1', { rowNumber: 2, sku: 'TV55', description: '55-inch LED TV', unitPrice: 399 }, 1),
      toInventoryItem('s1', { rowNumber: 3, sku: 'OLD', description: 'Discontinued', unitPrice: 10 }, 1),
      toInventoryItem('s1', { rowNumber: 4, sku: 'SAME', description: 'Same', unitPrice: 5 }, 1),
    ];
    const parsed = normalizeRows(parseCsvText('sku,description,price\nTV55,55-inch LED TV,349\nSAME,Same,5\nNEW,New thing,1\n'));
    const diff = diffInventory('s1', existing, parsed, now);
    expect(summarizeDiff(diff)).toEqual({ created: 1, changed: 1, unchanged: 1, deactivated: 1, rejected: 0 });
    expect(diff.changed[0]!.after.unitPrice).toBe(349);
    expect(diff.deactivated[0]).toMatchObject({ sku: 'OLD', active: false, updatedAt: now });
  });

  it('searches by any term in SKU or description', () => {
    const item = toInventoryItem('s1', { rowNumber: 2, sku: 'TV55', description: '55-inch LED TV' }, 1);
    expect(matchesSearch(item, 'led')).toBe(true);
    expect(matchesSearch(item, 'tv55 55-inch')).toBe(true);
    expect(matchesSearch(item, 'oled')).toBe(false);
    expect(matchesSearch({ ...item, active: false }, 'led')).toBe(false);
    expect(item.storeUpc).toBeUndefined();
  });
});
