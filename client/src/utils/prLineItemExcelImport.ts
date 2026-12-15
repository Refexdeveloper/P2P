/** Parse Create PR line items from Excel (.xlsx / .xls) or CSV. */
import * as XLSX from 'xlsx';
import type { CategoryRecord, ItemRecord } from '../services/api';
import type { LineItem } from '../pages/requester/create-pr/LineItemEditorForm';

export const PR_LINE_ITEM_EXCEL_HEADERS = [
  'Item Name',
  'Description',
  'Category',
  'Quantity',
  'Unit',
  'Unit Price',
  'HSN',
  'GST %',
] as const;

type HeaderKey =
  | 'itemName'
  | 'description'
  | 'category'
  | 'quantity'
  | 'unit'
  | 'unitPrice'
  | 'hsnCode'
  | 'gstPercentage';

const HEADER_ALIASES: Record<HeaderKey, string[]> = {
  itemName: ['item name', 'item', 'itemname', 'name', 'material', 'product'],
  description: ['description', 'item description', 'desc', 'specification', 'specs'],
  category: ['category', 'item category', 'category name'],
  quantity: ['quantity', 'qty', 'qnty', 'qty.'],
  unit: ['unit', 'uom', 'unit of measure', 'units'],
  unitPrice: ['unit price', 'price', 'unit cost', 'estimated cost', 'rate', 'unitprice'],
  hsnCode: ['hsn', 'hsn code', 'hsncode', 'sac', 'sac code'],
  gstPercentage: ['gst %', 'gst', 'gst%', 'gst percentage', 'tax %', 'tax', 'gstpercent'],
};

export type PrLineItemImportResult = {
  items: LineItem[];
  skipped: number;
  warnings: string[];
};

function cellToString(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim();
}

function normalizeHeader(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function headerKeyFor(label: string): HeaderKey | null {
  const n = normalizeHeader(label);
  if (!n) return null;
  for (const [key, aliases] of Object.entries(HEADER_ALIASES) as Array<[HeaderKey, string[]]>) {
    if (aliases.includes(n) || n === key.toLowerCase()) return key;
  }
  return null;
}

function parseNumber(raw: string, fallback: number): number {
  const cleaned = String(raw || '')
    .replace(/,/g, '')
    .replace(/[₹$€£]/g, '')
    .trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function newLineId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function matchMasterItem(items: ItemRecord[], name: string): ItemRecord | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return items.find((m) => m.name.trim().toLowerCase() === key) || null;
}

function matchCategory(categories: CategoryRecord[], name: string): string {
  const key = name.trim().toLowerCase();
  if (!key) return '';
  const hit = categories.find((c) => c.name.trim().toLowerCase() === key);
  return hit?.name || name.trim();
}

function mapExcelRow(
  raw: Record<string, string>,
  masterItems: ItemRecord[],
  masterCategories: CategoryRecord[],
  rowNumber: number,
  warnings: string[]
): LineItem | null {
  const itemName = (raw.itemName || raw.description || '').trim();
  if (!itemName) return null;

  const master = matchMasterItem(masterItems, itemName);
  const description = (raw.description || '').trim() || master?.description || itemName;
  const category =
    matchCategory(masterCategories, raw.category || '') ||
    master?.categoryName ||
    (raw.category || '').trim();
  const quantity = parseNumber(raw.quantity || '', 1);
  if (!(quantity > 0)) {
    warnings.push(`Row ${rowNumber}: quantity must be greater than 0 — skipped`);
    return null;
  }
  const estimatedCost = Math.max(0, parseNumber(raw.unitPrice || '', 0));
  const gstRaw = raw.gstPercentage;
  const gstPercentage =
    gstRaw === '' || gstRaw == null
      ? Number(master?.gstPercentage ?? 18)
      : Math.min(100, Math.max(0, parseNumber(gstRaw, 18)));

  if (!category) {
    warnings.push(`Row ${rowNumber}: category is empty for "${itemName}"`);
  }

  return {
    id: newLineId(),
    itemId: master?.id ?? null,
    itemName: master?.name || itemName,
    description,
    quantity,
    estimatedCost,
    category,
    unit: (raw.unit || '').trim() || master?.unit || 'Nos',
    hsnCode: (raw.hsnCode || '').trim() || master?.hsnCode || '',
    gstPercentage: Number.isFinite(gstPercentage) ? gstPercentage : 18,
  };
}

function rowsFromSheet(sheet: XLSX.WorkSheet): Record<string, string>[] {
  const matrix = XLSX.utils.sheet_to_json<(string | number | Date | null)[]>(sheet, {
    header: 1,
    raw: false,
    defval: '',
    blankrows: false,
  }) as unknown[][];

  if (!matrix.length) return [];

  let headerRowIndex = 0;
  for (let i = 0; i < Math.min(matrix.length, 8); i += 1) {
    const labels = (matrix[i] || []).map((c) => cellToString(c));
    if (labels.some((label) => headerKeyFor(label))) {
      headerRowIndex = i;
      break;
    }
  }

  const headerCells = (matrix[headerRowIndex] || []).map((c) => cellToString(c));
  const keys = headerCells.map((label) => headerKeyFor(label));
  if (!keys.some(Boolean)) {
    throw new Error(
      'Could not find line item columns. Use Item Name, Description, Category, Quantity, Unit, Unit Price, HSN, GST %.'
    );
  }

  const rows: Record<string, string>[] = [];
  for (let r = headerRowIndex + 1; r < matrix.length; r += 1) {
    const cells = matrix[r] || [];
    const mapped: Record<string, string> = {};
    let any = false;
    keys.forEach((key, idx) => {
      if (!key) return;
      const value = cellToString(cells[idx]);
      mapped[key] = value;
      if (value) any = true;
    });
    if (any) rows.push(mapped);
  }
  return rows;
}

export function isPrLineItemExcelFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return (
    name.endsWith('.xlsx') ||
    name.endsWith('.xls') ||
    name.endsWith('.csv') ||
    file.type.includes('spreadsheet') ||
    file.type === 'text/csv' ||
    file.type === 'application/vnd.ms-excel'
  );
}

export async function parsePrLineItemExcelFile(
  file: File,
  masterItems: ItemRecord[] = [],
  masterCategories: CategoryRecord[] = []
): Promise<PrLineItemImportResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error('The file has no sheets');
  const sheet = workbook.Sheets[sheetName];
  const rawRows = rowsFromSheet(sheet);
  const warnings: string[] = [];
  const items: LineItem[] = [];
  let skipped = 0;
  rawRows.forEach((raw, idx) => {
    const item = mapExcelRow(raw, masterItems, masterCategories, idx + 2, warnings);
    if (item) items.push(item);
    else skipped += 1;
  });
  return { items, skipped, warnings };
}

export function downloadPrLineItemExcelTemplate(): void {
  const ws = XLSX.utils.aoa_to_sheet([
    [...PR_LINE_ITEM_EXCEL_HEADERS],
    ['Laptop Dell Latitude 5540', 'Business laptop with 16GB RAM', 'IT Services', 2, 'Nos', 55000, '8471', 18],
    ['A4 Copier Paper', '500 sheets pack', 'Office Supplies', 10, 'Nos', 280, '4802', 12],
  ]);
  ws['!cols'] = [
    { wch: 32 },
    { wch: 36 },
    { wch: 18 },
    { wch: 10 },
    { wch: 10 },
    { wch: 12 },
    { wch: 10 },
    { wch: 8 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Line Items');
  XLSX.writeFile(wb, 'pr-line-items-template.xlsx');
}
