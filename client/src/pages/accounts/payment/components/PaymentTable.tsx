import { Fragment, type CSSProperties } from 'react';
import type { InvoiceData } from '../../../../mocks/invoice-data';
import type { LedgerActions } from '../../../../components/feature/PoLedger';
import PaymentExpandedRow from './PaymentExpandedRow';
import { isOverdue, isPartPaid, money, niceDate } from '../paymentStatus';

interface Props {
  invoices: InvoiceData[];
  expandedRow: number | null;
  /** This user may send an approved invoice back. */
  canDecide: boolean;
  onToggleRow: (id: number) => void;
  onUploadPayment: (invoice: InvoiceData) => void;
  onSendBack: (invoice: InvoiceData) => void;
  actions: LedgerActions;
}

function StatusBadge({ invoice }: { invoice: InvoiceData }) {
  if (invoice.paymentStatus === 'Paid') return <span className="mfx-badge green">Paid</span>;
  if (invoice.grnRejected) return <span className="mfx-badge red" title="This invoice cannot be paid">GRN rejected</span>;
  if (isOverdue(invoice)) return <span className="mfx-badge red">Overdue</span>;
  if (isPartPaid(invoice)) return <span className="mfx-badge teal">Part paid</span>;
  return <span className="mfx-badge orange">To pay</span>;
}

const stageText = ({ stage }: InvoiceData) => (stage ? `${stage.label} · ${stage.no} of ${stage.count}` : '');

const toneOf = (invoice: InvoiceData) =>
  invoice.paymentStatus === 'Paid' ? 'green' : invoice.grnRejected || isOverdue(invoice) ? 'red' : 'orange';

export default function PaymentTable({ invoices, expandedRow, canDecide, onToggleRow, onUploadPayment, onSendBack, actions }: Props) {
  const payButton = (invoice: InvoiceData) =>
    invoice.paymentStatus !== 'Paid' && !invoice.grnRejected ? (
      <button type="button" onClick={() => onUploadPayment(invoice)} className="tfx-btn primary mfx-rowbtn">
        <i className="ri-bank-card-line" aria-hidden></i> {isPartPaid(invoice) ? 'Pay the rest' : 'Record payment'}
      </button>
    ) : null;
  const details = (invoice: InvoiceData) => (
    <PaymentExpandedRow invoice={invoice} canDecide={canDecide} onUploadPayment={onUploadPayment} onSendBack={onSendBack} actions={actions} />
  );

  return (
    <>
      {/* Phone / tablet */}
      <div className="space-y-3 p-3 min-[992px]:hidden">
        {invoices.map((invoice) => {
          const open = expandedRow === invoice.id;
          return (
            <div key={invoice.id} className={`mfx-card ${open ? 'is-open' : ''}`}>
              <button type="button" aria-expanded={open} onClick={() => onToggleRow(invoice.id || 0)} className="block w-full cursor-pointer text-left">
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words text-sm font-bold text-[#0f6b7a]">{invoice.invoiceNumber}</span>
                  <i className={`text-xl leading-none text-[#0f6b7a] ${open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}`} aria-hidden></i>
                </span>
                <span className="mt-1.5 block text-sm font-semibold text-[#16222f]">{invoice.vendor}</span>
                <span className="mt-0.5 block text-[13px] text-slate-500">
                  {invoice.poNumber}{invoice.dueDate ? ` · due ${niceDate(invoice.dueDate)}` : ''}
                </span>
                {invoice.stage && <span className="mt-1 block text-[13px] font-semibold text-[#0f6b7a]">{stageText(invoice)}</span>}
                <span className="mt-2 block text-lg font-bold tabular-nums text-[#0e1726]">{money(invoice.invoiceGrandTotal)}</span>
                <span className="mt-1 flex justify-between gap-3 text-[13px] text-slate-600">
                  <span>Paid <b className="text-[#08764d]">{money(invoice.paidAmount || 0)}</b></span>
                  <span>Left <b className="text-[#0e1726]">{money(invoice.balance || 0)}</b></span>
                </span>
              </button>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <StatusBadge invoice={invoice} />
                {payButton(invoice)}
              </div>
              {open && <div className="mt-4 border-t border-[#e6eff2] pt-4">{details(invoice)}</div>}
            </div>
          );
        })}
      </div>

      {/* Desktop */}
      <div className="hidden px-4 pb-4 pt-1 min-[992px]:block">
        <table className="rfx-table mfx-table w-full border-separate border-spacing-x-0 border-spacing-y-2.5">
          <colgroup>
            <col className="w-[15%]" />
            <col className="w-[13%]" />
            <col className="w-[14%]" />
            <col className="w-[12%]" />
            <col className="w-[11%]" />
            <col className="w-[12%]" />
            <col className="w-[11%]" />
            <col className="w-[12%]" />
          </colgroup>
          <thead>
            <tr>
              {['Invoice', 'Vendor', 'PO / GRN', 'Invoice total', 'Already paid', 'Left to pay', 'Status', 'Actions'].map((label) => (
                <th key={label} className={`tfx-th text-[12.5px] font-semibold text-slate-600 ${['Invoice total', 'Already paid', 'Left to pay', 'Actions'].includes(label) ? 'text-right' : 'text-left'}`}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {invoices.map((invoice, rowIndex) => {
              const open = expandedRow === invoice.id;
              return (
                <Fragment key={invoice.id}>
                  <tr
                    className={`rfx-row tone-${toneOf(invoice)} cursor-pointer ${open ? 'is-open' : ''}`}
                    style={{ '--r': Math.min(rowIndex, 8) } as CSSProperties}
                    onClick={() => onToggleRow(invoice.id || 0)}
                  >
                    <td>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <button type="button" className="mfx-toggle" aria-expanded={open} aria-label={`Payment details for ${invoice.invoiceNumber}`}>
                          <i className="ri-arrow-right-s-line" aria-hidden></i>
                        </button>
                        <p className="rfx-prno min-w-0 break-words leading-snug">{invoice.invoiceNumber}</p>
                      </div>
                    </td>
                    <td>
                      <p className="line-clamp-2 text-sm font-semibold leading-snug text-slate-800">{invoice.vendor || '—'}</p>
                      <p className="mt-0.5 truncate text-xs text-slate-500">{invoice.department || '—'}</p>
                    </td>
                    <td>
                      <p className="break-words text-[13px] font-semibold leading-snug text-slate-800" title={invoice.poNumber}>{invoice.poNumber || '—'}</p>
                      <p className="mt-0.5 truncate text-xs text-slate-500" title={invoice.grnNumber}>{invoice.stage ? <b className="font-semibold text-[#0f6b7a]">{stageText(invoice)}</b> : invoice.grnNumber || '—'}</p>
                    </td>
                    <td className="text-right">
                      <span className="text-sm font-bold tabular-nums text-slate-900">{money(invoice.invoiceGrandTotal)}</span>
                    </td>
                    <td className="text-right">
                      <span className={`text-sm font-semibold tabular-nums ${invoice.paidAmount ? 'text-[#08764d]' : 'text-slate-500'}`}>{money(invoice.paidAmount || 0)}</span>
                    </td>
                    <td className="text-right">
                      <span className="text-sm font-bold tabular-nums text-slate-900">{money(invoice.balance || 0)}</span>
                    </td>
                    <td>
                      <StatusBadge invoice={invoice} />
                      <p className={`mt-1 pl-1 text-xs ${isOverdue(invoice) ? 'font-semibold text-[#b91f38]' : 'text-slate-500'}`}>{invoice.dueDate ? `Due ${niceDate(invoice.dueDate)}` : 'No due date'}</p>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="flex justify-end">{payButton(invoice)}</div>
                    </td>
                  </tr>
                  {open && (
                    <tr>
                      <td colSpan={8} className="p-0">
                        <div className="mfx-detail">{details(invoice)}</div>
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
