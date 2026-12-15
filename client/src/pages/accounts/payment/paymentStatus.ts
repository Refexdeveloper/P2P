import type { InvoiceData } from '../../../mocks/invoice-data';

export type PaymentFilter = 'all' | 'due' | 'part' | 'overdue' | 'paid';

/** Dates are plain days (YYYY-MM-DD), so they compare as text. */
export const isOverdue = (invoice: InvoiceData) =>
  invoice.paymentStatus !== 'Paid' &&
  Boolean(invoice.dueDate) &&
  invoice.dueDate < new Date().toLocaleDateString('en-CA');

/** Some money went out, and some is still owed. */
export const isPartPaid = (invoice: InvoiceData) => invoice.paymentStatus !== 'Paid' && (invoice.paidAmount || 0) > 0;

export const matchesPaymentFilter = (invoice: InvoiceData, filter: PaymentFilter) => {
  if (filter === 'due') return invoice.paymentStatus !== 'Paid';
  if (filter === 'part') return isPartPaid(invoice);
  if (filter === 'overdue') return isOverdue(invoice);
  if (filter === 'paid') return invoice.paymentStatus === 'Paid';
  return true;
};

export const money = (value: number) => {
  const n = Number(value) || 0;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
};

export const niceDate = (day: string) => {
  if (!day) return '—';
  const date = new Date(day);
  return Number.isNaN(date.getTime())
    ? day
    : date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};
