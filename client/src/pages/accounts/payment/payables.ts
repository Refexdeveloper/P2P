import type { LedgerAdvance, LedgerNote, LedgerPayment } from '../../../components/feature/PoLedger';

/** Everything Accounts sees beyond single invoices. Built by the server (payablesService.js). */
export interface ApSettings {
  tolerancePercent: number;
  toleranceAmount: number;
  autoMatch: boolean;
  separateApproval: boolean;
  msmeDays: number;
}

type OnPo = { poId: number; poNumber: string; vendor: string };

export interface VendorAccount {
  vendor: string;
  gstin?: string;
  pan?: string;
  msme?: string;
  billed: number;
  paid: number;
  deducted: number;
  owed: number;
  overdue: number;
  retention: number;
  advanceLeft: number;
  creditLeft: number;
  /** Not due, 1-30, 31-60, 61-90 and over 90 days late. */
  ageing: number[];
  openInvoices: number;
  /** Below zero: the vendor owes us. */
  balance: number;
  entries: { date: string; type: string; number: string; poNumber: string; amount: number; balance: number }[];
}

export interface PaymentRun {
  id: number;
  batchNumber: string;
  payDate: string;
  bankAccount: string;
  paymentMode: string;
  statusRaw: 'pending_approval' | 'approved' | 'rejected' | 'paid' | 'cancelled';
  remarks: string;
  createdById: number;
  createdBy: string;
  decidedBy: string;
  decisionRemarks: string;
  items: {
    id: number;
    invoiceId: number;
    invoiceNumber: string;
    vendor: string;
    poNumber: string;
    amount: number;
    statusRaw: 'open' | 'paid' | 'removed' | 'reversed';
    utrReference: string;
  }[];
}

export interface Payables {
  settings: ApSettings;
  vendors: VendorAccount[];
  advances: (LedgerAdvance & OnPo)[];
  notes: (LedgerNote & OnPo)[];
  runs: PaymentRun[];
  unbilled: (OnPo & { grnNumber: string; receivedDate: string; amount: number })[];
  tds: (OnPo & { pan: string; invoiceNumber: string; date: string; section: string; rate: number; base: number; amount: number })[];
  payments: (LedgerPayment & OnPo & { invoiceId: number; invoiceNumber: string })[];
}

/** Sum over the items of a run that are still in it. */
export const runTotal = (run: PaymentRun) => run.items.filter((i) => i.statusRaw !== 'removed').reduce((s, i) => s + i.amount, 0);

/** Saves rows as a CSV file that Excel opens correctly. */
export function downloadCsv(fileName: string, header: string[], rows: (string | number)[][]) {
  const cell = (value: string | number) => {
    let text = String(value ?? '');
    // A text that starts like a formula must not run in Excel.
    if (typeof value === 'string' && /^[=+\-@\t]/.test(text)) text = `'${text}`;
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const csv = [header, ...rows].map((row) => row.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
