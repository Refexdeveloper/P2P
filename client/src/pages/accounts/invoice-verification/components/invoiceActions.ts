import type { InvoiceData } from '../../../../mocks/invoice-data';

/** Same rule as the server (verifyInvoice): only these invoices can be sent to the manager, held or disputed. */
export const canVerifyInvoice = (invoice: InvoiceData) =>
  ['pending_verification', 'on_hold'].includes(invoice.statusRaw || '') ||
  (invoice.statusRaw === 'awaiting_upload' && Boolean(invoice.hasInvoiceFile));

export const canHoldInvoice = (invoice: InvoiceData) =>
  canVerifyInvoice(invoice) && invoice.statusRaw !== 'on_hold';

export const canSendToManager = (invoice: InvoiceData) => canVerifyInvoice(invoice) && !invoice.grnRejected;

export const canManagerApprove = (invoice: InvoiceData) =>
  invoice.status === 'Pending Manager Approval' && !invoice.grnRejected;

/** The manager can send an invoice back until any of it is paid, also when its GRN is rejected. */
export const canManagerReject = (invoice: InvoiceData) =>
  invoice.status === 'Pending Manager Approval' || (invoice.status === 'Approved for Payment' && !invoice.paidAmount);

/** Same rule as the server (uploadInvoiceDocument). */
export const canUploadInvoice = (invoice: InvoiceData) =>
  ['awaiting_upload', 'pending_verification', 'on_hold', 'discrepancy'].includes(invoice.statusRaw || '');

/** Same rule as the server (voidInvoice): entered, and no money on it yet. */
export const canCancelInvoice = (invoice: InvoiceData) =>
  Boolean(invoice.hasInvoiceFile) && invoice.status !== 'Paid' && invoice.status !== 'Cancelled' && !invoice.paidAmount && !invoice.settlements?.length;
