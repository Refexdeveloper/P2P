import { Fragment, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { InvoiceData } from '../../../../mocks/invoice-data';
import InvoiceExpandedRow from './InvoiceExpandedRow';
import { canHoldInvoice, canManagerApprove, canManagerReject, canSendToManager, canUploadInvoice, canVerifyInvoice } from './invoiceActions';

interface Props {
  invoices: InvoiceData[];
  /** This user may approve for payment or send back. */
  canDecide: boolean;
  /** Payment page, when this user has it. */
  paymentPath?: string;
  onAction: (
    type: 'approve' | 'hold' | 'reject' | 'manager_approve' | 'manager_reject' | 'upload',
    invoice: InvoiceData
  ) => void;
}

/** Whole rupees stay clean; paise always show two digits. */
const rupees = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

/** Row accent + badge colour per status. */
const STATUS_TONE: Record<string, { row: string; badge: string; label?: string }> = {
  'Pending Verification': { row: 'teal', badge: 'blue' },
  Matched: { row: 'green', badge: 'green' },
  'Pending Manager Approval': { row: 'violet', badge: 'violet', label: 'Pending Manager' },
  Discrepancy: { row: 'red', badge: 'red' },
  'On Hold': { row: 'orange', badge: 'orange' },
  'Approved for Payment': { row: 'green', badge: 'green', label: 'Approved' },
  Paid: { row: 'green', badge: 'green' },
};
const toneOf = (status: string) => STATUS_TONE[status] || { row: 'teal', badge: '' };

const GrnRejectedNote = () => (
  <p className="mt-1 flex items-center gap-1 pl-1 text-xs font-semibold text-[#b91f38]" title="This invoice cannot be approved or paid">
    <i className="ri-forbid-2-line" aria-hidden></i> GRN rejected
  </p>
);

function StatusCell({ invoice }: { invoice: InvoiceData }) {
  const tone = toneOf(invoice.status);
  return (
    <>
      <span className={`mfx-badge ${tone.badge}`} title={invoice.status}>
        {tone.label || invoice.status}
      </span>
      {invoice.grnRejected && <GrnRejectedNote />}
      <p className={`mt-1 pl-1 text-xs capitalize ${invoice.priority === 'high' ? 'font-semibold text-[#b91f38]' : 'text-slate-500'}`}>
        {invoice.priority} priority
      </p>
    </>
  );
}

function MatchCell({ ok }: { ok: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-[13px] font-semibold ${ok ? 'text-[#08764d]' : 'text-[#b91f38]'}`}>
      <i className={`text-base ${ok ? 'ri-checkbox-circle-fill' : 'ri-error-warning-fill'}`} aria-hidden></i>
      {ok ? 'All match' : 'Mismatch'}
    </span>
  );
}

function RowActions({ invoice, canDecide, paymentPath, onAction }: { invoice: InvoiceData } & Omit<Props, 'invoices'>) {
  // A wrong invoice is replaced after it was held or disputed.
  const canUpload =
    canUploadInvoice(invoice) && (!invoice.hasInvoiceFile || invoice.statusRaw === 'discrepancy' || invoice.statusRaw === 'on_hold');
  const canVerify = canVerifyInvoice(invoice) && invoice.hasInvoiceFile;
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {canUpload && (
        <button type="button" onClick={() => onAction('upload', invoice)} className="tfx-btn primary mfx-rowbtn">
          <i className="ri-upload-2-line" aria-hidden></i> {invoice.hasInvoiceFile ? 'Replace' : 'Add invoice'}
        </button>
      )}
      {canVerify && (
        <>
          {canSendToManager(invoice) && (
            <button type="button" onClick={() => onAction('approve', invoice)} className="rfx-act solid" title="Send to Manager" aria-label="Send to Manager">
              <i className="ri-send-plane-fill" aria-hidden></i>
            </button>
          )}
          {canHoldInvoice(invoice) && (
            <button type="button" onClick={() => onAction('hold', invoice)} className="rfx-act warn" title="Put On Hold" aria-label="Put On Hold">
              <i className="ri-pause-circle-line" aria-hidden></i>
            </button>
          )}
          <button type="button" onClick={() => onAction('reject', invoice)} className="rfx-act danger" title="Raise Discrepancy" aria-label="Raise Discrepancy">
            <i className="ri-error-warning-line" aria-hidden></i>
          </button>
        </>
      )}
      {canDecide && canManagerApprove(invoice) && (
        <button type="button" onClick={() => onAction('manager_approve', invoice)} className="tfx-btn primary mfx-rowbtn" title="Manager Approve">
          <i className="ri-shield-check-line" aria-hidden></i> Approve
        </button>
      )}
      {paymentPath && invoice.status === 'Approved for Payment' && !invoice.grnRejected && (
        <Link to={`${paymentPath}?q=${encodeURIComponent(invoice.invoiceNumber)}`} className="tfx-btn primary mfx-rowbtn">
          <i className="ri-bank-card-line" aria-hidden></i> Pay
        </Link>
      )}
      {canDecide && canManagerReject(invoice) && (
        <button type="button" onClick={() => onAction('manager_reject', invoice)} className="rfx-act danger" title="Raise Discrepancy" aria-label="Raise Discrepancy">
          <i className="ri-error-warning-line" aria-hidden></i>
        </button>
      )}
    </div>
  );
}

export default function InvoiceTable({ invoices, ...actions }: Props) {
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const didAutoExpand = useRef(false);

  useEffect(() => {
    if (didAutoExpand.current || !invoices.length) return;
    didAutoExpand.current = true;
    const first =
      invoices.find((i) => i.status === 'Pending Verification' || i.status === 'Pending Manager Approval') ||
      invoices[0];
    setExpandedRow(first.id ?? null);
  }, [invoices]);

  const toggle = (invoice: InvoiceData) =>
    setExpandedRow((prev) => (prev === invoice.id ? null : invoice.id ?? null));

  return (
    <>
      {/* Phone / tablet */}
      <div className="space-y-3 p-3 min-[992px]:hidden">
        {invoices.map((invoice) => {
          const isExpanded = expandedRow === invoice.id;
          return (
            <div key={invoice.id || invoice.invoiceNumber} className={`mfx-card ${isExpanded ? 'is-open' : ''}`}>
              <button type="button" onClick={() => toggle(invoice)} aria-expanded={isExpanded} className="block w-full cursor-pointer text-left">
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words text-sm font-bold text-[#0f6b7a]">{invoice.invoiceNumber}</span>
                  <i className={`text-xl leading-none text-[#0f6b7a] ${isExpanded ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}`} aria-hidden></i>
                </span>
                <span className="mt-1.5 block text-sm font-semibold text-[#16222f]">{invoice.prTitle || '—'}</span>
                <span className="mt-0.5 block text-[13px] text-slate-500">
                  {invoice.vendor} · {invoice.poNumber}
                </span>
                <span className="mt-3 flex items-center justify-between gap-3">
                  <span className="text-lg font-bold tabular-nums text-[#0e1726]">{rupees(invoice.invoiceGrandTotal)}</span>
                  <MatchCell ok={invoice.matchStatus.overallMatch} />
                </span>
              </button>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <span className={`mfx-badge ${toneOf(invoice.status).badge}`}>{invoice.status}</span>
                  {invoice.grnRejected && <GrnRejectedNote />}
                </div>
                <RowActions invoice={invoice} {...actions} />
              </div>
              {isExpanded && (
                <div className="mt-4 border-t border-[#e6eff2] pt-4">
                  <InvoiceExpandedRow invoice={invoice} canDecide={actions.canDecide} onAction={actions.onAction} />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Desktop */}
      <div className="hidden px-4 pb-4 pt-1 min-[992px]:block">
        <table className="rfx-table mfx-table w-full border-separate border-spacing-x-0 border-spacing-y-2.5">
          <colgroup>
            <col className="w-[16%]" />
            <col className="w-[15%]" />
            <col className="w-[12%]" />
            <col className="w-[14%]" />
            <col className="w-[14%]" />
            <col className="w-[13%]" />
            <col className="w-[16%]" />
          </colgroup>
          <thead>
            <tr>
              {['Invoice', 'Title', 'Vendor', 'PO / GRN', 'Amount', 'Status', 'Actions'].map((label) => (
                <th
                  key={label}
                  className={`tfx-th text-[12.5px] font-semibold text-slate-600 ${label === 'Amount' || label === 'Actions' ? 'text-right' : 'text-left'}`}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {invoices.map((invoice, rowIndex) => {
              const isExpanded = expandedRow === invoice.id;
              return (
                <Fragment key={invoice.id || invoice.invoiceNumber}>
                  <tr
                    className={`rfx-row tone-${toneOf(invoice.status).row} cursor-pointer ${isExpanded ? 'is-open' : ''}`}
                    style={{ '--r': Math.min(rowIndex, 8) } as CSSProperties}
                    onClick={() => toggle(invoice)}
                  >
                    <td>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <button type="button" className="mfx-toggle" aria-expanded={isExpanded} aria-label={`Match details for ${invoice.invoiceNumber}`}>
                          <i className="ri-arrow-right-s-line" aria-hidden></i>
                        </button>
                        <div className="min-w-0">
                          <p className="rfx-prno break-words leading-snug">{invoice.invoiceNumber}</p>
                          <p className="mt-0.5 text-xs text-slate-500">Due {invoice.dueDate || '—'}</p>
                        </div>
                      </div>
                    </td>
                    <td title={invoice.prTitle}>
                      <p className="line-clamp-2 text-sm font-semibold leading-snug text-slate-800">{invoice.prTitle || '—'}</p>
                      <p className="mt-0.5 truncate text-xs text-slate-500" title={invoice.prId}>{invoice.prId || '—'}</p>
                    </td>
                    <td>
                      <p className="line-clamp-2 text-sm font-medium leading-snug text-slate-800" title={invoice.vendor}>{invoice.vendor || '—'}</p>
                    </td>
                    <td>
                      <p className="truncate text-[13px] font-semibold text-slate-800" title={invoice.poNumber}>{invoice.poNumber || '—'}</p>
                      <p className="mt-0.5 truncate text-xs text-slate-500" title={invoice.grnNumber}>{invoice.stage ? <b className="font-semibold text-[#0f6b7a]">{invoice.stage.label} · {invoice.stage.no} of {invoice.stage.count}</b> : invoice.grnNumber || '—'}</p>
                    </td>
                    <td className="text-right">
                      <span className="text-sm font-bold tabular-nums text-slate-900">{rupees(invoice.invoiceGrandTotal)}</span>
                    </td>
                    <td>
                      <StatusCell invoice={invoice} />
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <RowActions invoice={invoice} {...actions} />
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr>
                      <td colSpan={7} className="p-0">
                        <div className="mfx-detail">
                          <InvoiceExpandedRow invoice={invoice} canDecide={actions.canDecide} onAction={actions.onAction} />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
