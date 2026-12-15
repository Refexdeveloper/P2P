import { useState } from 'react';
import { accountsApi } from '../../services/api';
import { money, niceDate } from '../../pages/accounts/payment/paymentStatus';
import { useFilePreview } from './useFilePreview';
import { PlanList } from './PaymentPlan';
import type { PurchaseAction } from './usePurchaseActions';
import '../../styles/match-fx.css';
import '../../styles/purchase-flow.css';

/** Everything received, billed and paid on one PO. Built by the server (poLedger.js). */
export interface PoLedger {
  poId: number;
  poNumber: string;
  vendor: string;
  prTitle: string;
  statusRaw: string;
  needsGrn: boolean;
  /** fixed: percentages agreed up front. running: each period is certified when measured. */
  paymentMode: 'fixed' | 'running';
  /** Work certified so far, when the order has no GRN quantity. */
  certifiedPercent: number;
  /** Payments agreed for this PO; empty when it is paid per invoice. */
  plan: PlanStage[];
  total: number;
  tax: number;
  received: number;
  /** Will never be delivered, so never paid. */
  closedValue: number;
  shortClosed: boolean;
  shortCloseReason: string;
  invoiced: number;
  paid: number;
  deducted: number;
  dueNow: number;
  remaining: number;
  /** Kept back from invoices and still owed. */
  retention: number;
  advancePaid: number;
  advanceLeft: number;
  /** Advance payments of the plan not paid yet. Goods are received after them. */
  advanceDue: number;
  advances: LedgerAdvance[];
  notes: LedgerNote[];
  goodsComplete: boolean;
  orderedQty: number;
  receivedQty: number;
  pendingQty: number;
  lines: { poLineItemId: number; description: string; unitPrice: number; ordered: number; received: number; pending: number; closed: number }[];
  grns: { id: number; grnNumber: string; deliveryNo: number; receivedDate: string; statusRaw: string; rejected: boolean; cancelled: boolean; returnedQty: number; value: number }[];
  invoices: LedgerInvoice[];
}

/** One agreed payment, e.g. 30% advance or one month. */
export interface PlanStage {
  id: number;
  label: string;
  percent: number;
  amount: number;
  dueOn: 'advance' | 'after_grn' | 'date' | 'delivery' | 'progress' | 'retention' | 'milestone' | 'running';
  dueDate: string;
  /** Delivery number, quantity percent, or months the retention is held. */
  triggerValue: number | null;
  /** Set when a milestone is done, or when work is marked complete for retention. */
  doneAt: string;
  /** Waits for its event. */
  locked: boolean;
  invoiceId: number | null;
  invoiceNumber: string;
  statusRaw: string;
  /** An invoice is entered. */
  billed: boolean;
  paid: number;
  done: boolean;
}

export interface LedgerPayment {
  id: number;
  paymentDate: string;
  paymentMode: string;
  bankAccount: string;
  utrReference: string;
  amountPaid: number;
  remarks: string;
  receiptFileName: string;
  uploadedBy: string;
  purpose: 'invoice' | 'retention';
  reversed: boolean;
  reversalReason: string;
  adviceSentAt: string;
}

/** Part of an invoice covered without a transfer. */
export interface LedgerSettlement {
  id: number;
  kind: 'tds' | 'retention' | 'discount' | 'advance' | 'note';
  amount: number;
  refId: number | null;
  paymentId: number | null;
  section: string;
  rate: number;
  date: string;
}

export interface LedgerAdvance {
  id: number;
  advanceNumber: string;
  amount: number;
  reason: string;
  statusRaw: 'requested' | 'approved' | 'rejected' | 'cancelled' | 'paid';
  used: number;
  left: number;
  requestedById: number;
  requestedBy: string;
  requestedOn: string;
  decidedBy: string;
  decisionRemarks: string;
  paymentDate: string;
  utrReference: string;
  receiptFileName: string;
}

export interface LedgerNote {
  id: number;
  noteNumber: string;
  noteType: 'credit' | 'debit';
  invoiceId: number | null;
  forReturn: boolean;
  vendor: string;
  date: string;
  amount: number;
  reason: string;
  vendorReference: string;
  statusRaw: 'open' | 'refunded' | 'cancelled';
  used: number;
  left: number;
  refundAmount: number;
}

export interface LedgerInvoice {
  id: number;
  invoiceNumber: string;
  grnId: number | null;
  grnNumber: string;
  dueDate: string;
  statusRaw: string;
  billed: boolean;
  amount: number;
  paid: number;
  balance: number;
  deducted: number;
  retention: number;
  settlements: LedgerSettlement[];
  payments: LedgerPayment[];
}

const STATUS: Record<string, [string, string]> = {
  awaiting_upload: ['Invoice needed', 'orange'],
  pending_verification: ['Checking', 'blue'],
  pending_manager_approval: ['With manager', 'violet'],
  approved_for_payment: ['To pay', 'orange'],
  paid: ['Paid', 'green'],
  on_hold: ['On hold', 'orange'],
  discrepancy: ['Sent back', 'red'],
  rejected: ['Cancelled', ''],
};

export const invoiceState = (inv: Pick<LedgerInvoice, 'statusRaw' | 'paid'>): [string, string] =>
  inv.statusRaw === 'approved_for_payment' && inv.paid > 0 ? ['Part paid', 'teal'] : STATUS[inv.statusRaw] || [inv.statusRaw, ''];

const SETTLED: Record<LedgerSettlement['kind'], [string, string]> = {
  tds: ['TDS', 'ri-government-line'],
  retention: ['Kept back', 'ri-lock-line'],
  discount: ['Discount', 'ri-percent-line'],
  advance: ['Used from advance', 'ri-hand-coin-line'],
  note: ['Credit or debit note', 'ri-refund-2-line'],
};

/** What the viewer may do from a payment list. */
export interface LedgerActions {
  ask: (action: PurchaseAction) => void;
  /** Accounts Manager: may reverse payments. */
  manager: boolean;
}

const share = (part: number, total: number) => (total > 0 ? Math.min(100, Math.max(0, (part / total) * 100)) : 0);

/** Paid, approved to pay, and the rest of the PO in one line. */
export function LedgerBar({ ledger }: { ledger: PoLedger }) {
  const paid = share(ledger.paid + ledger.deducted, ledger.total);
  const due = Math.min(100 - paid, share(ledger.dueNow, ledger.total));
  return (
    <div className="pl-bar" role="img" aria-label={`${Math.round(paid)}% of the PO is paid`}>
      <span className="paid" style={{ width: `${paid}%` }} />
      {due > 0 && <span className="due" style={{ width: `${due}%` }} />}
    </div>
  );
}

/** One payment with its proof. */
export function PaymentLines({
  invoiceId,
  label,
  payments,
  settlements = [],
  canOpen,
  actions,
}: {
  invoiceId: number;
  /** Shown in popups, e.g. invoice number and vendor. */
  label: string;
  payments: LedgerPayment[];
  settlements?: LedgerSettlement[];
  canOpen: boolean;
  actions?: LedgerActions;
}) {
  const [opening, setOpening] = useState(0);
  const [error, setError] = useState('');
  const { openFile, preview } = useFilePreview();
  const view = async (p: LedgerPayment) => {
    setOpening(p.id);
    setError('');
    try {
      await openFile(accountsApi.paymentReceiptUrl(invoiceId, p.id), p.receiptFileName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the payment proof');
    } finally {
      setOpening(0);
    }
  };
  return (
    <>
      <ul className="pl-pays">
        {payments.map((p) => (
          <li key={p.id} className={p.reversed ? 'off' : undefined}>
            <i className={p.reversed ? 'ri-arrow-go-back-line' : 'ri-bank-card-line'} aria-hidden></i>
            <div className="min-w-0 flex-1">
              <p>
                <b>{money(p.amountPaid)}</b> on {niceDate(p.paymentDate)}
                {p.purpose === 'retention' ? ' · kept-back money paid' : ''}
                {p.reversed && <span className="mfx-badge red ml-2">Reversed</span>}
              </p>
              <small>
                {[p.paymentMode, p.utrReference && `UTR ${p.utrReference}`, p.bankAccount, p.uploadedBy && `by ${p.uploadedBy}`].filter(Boolean).join(' · ')}
              </small>
              {p.remarks ? <small>{p.remarks}</small> : null}
              {p.reversed ? <small>Reason: {p.reversalReason}</small> : null}
              {p.adviceSentAt ? <small>Advice emailed on {niceDate(p.adviceSentAt)}</small> : null}
            </div>
            {canOpen && p.receiptFileName ? (
              <button type="button" disabled={Boolean(opening)} onClick={() => void view(p)} className="tfx-btn secondary mfx-rowbtn">
                <i className="ri-eye-line" aria-hidden></i> {opening === p.id ? 'Opening…' : 'Proof'}
              </button>
            ) : null}
            {actions && !p.reversed && (
              <button type="button" onClick={() => actions.ask({ kind: 'advice', payment: p, label })} className="tfx-btn secondary mfx-rowbtn">
                <i className="ri-mail-send-line" aria-hidden></i> {p.adviceSentAt ? 'Email again' : 'Email advice'}
              </button>
            )}
            {actions?.manager && !p.reversed && (
              <button type="button" onClick={() => actions.ask({ kind: 'reverse', payment: p, label })} className="tfx-btn mfx-danger mfx-rowbtn">Reverse</button>
            )}
          </li>
        ))}
        {settlements.map((s) => {
          const [name, icon] = SETTLED[s.kind];
          return (
            <li key={`s${s.id}`}>
              <i className={`soft ${icon}`} aria-hidden></i>
              <div className="min-w-0 flex-1">
                <p><b>{money(s.amount)}</b> {name}{s.section ? ` · ${s.section}` : ''}{s.rate ? ` · ${s.rate}%` : ''}</p>
                <small>{niceDate(s.date)}{s.paymentId ? ' · saved with a payment' : ''}</small>
              </div>
              {actions?.manager && !s.paymentId && (
                <button type="button" onClick={() => actions.ask({ kind: 'undo', settlement: s, label })} className="tfx-btn mfx-danger mfx-rowbtn">Remove</button>
              )}
            </li>
          );
        })}
      </ul>
      {error ? <p className="pf-note red mt-2" role="alert">{error}</p> : null}
      {preview}
    </>
  );
}

/** PO money at a glance: already paid, to pay now, left to pay, and every GRN and invoice behind it. */
export default function PoLedgerPanel({
  ledger,
  currentInvoiceId,
  canOpenProof = false,
  actions,
  onAddStage,
  onMarkStage,
  onProgress,
  onCertify,
}: {
  ledger: PoLedger;
  currentInvoiceId?: number;
  canOpenProof?: boolean;
  actions?: LedgerActions;
  /** Adds the invoice of a planned payment. */
  onAddStage?: (stage: PlanStage) => void;
  /** Marks a milestone done, or starts retention on a work order. */
  onMarkStage?: (stage: PlanStage) => void;
  /** Records how much of a work order is certified. */
  onProgress?: (percent: number) => void;
  /** Opens the form for one running-bill period. */
  onCertify?: () => void;
}) {
  const [openId, setOpenId] = useState<number | null>(null);
  const notes = ledger.notes.filter((n) => n.statusRaw !== 'cancelled');
  const returned = notes.filter((n) => n.forReturn).reduce((s, n) => s + n.amount, 0);
  const toBill = Math.max(0, ledger.total - ledger.closedValue - (ledger.invoiced - returned));
  const advances = ledger.advances.filter((a) => !['rejected', 'cancelled'].includes(a.statusRaw));
  const stageOf = (id: number) => ledger.plan.find((s) => s.invoiceId === id);
  // With a plan, goods do not ask for an invoice of their own.
  const grnRest = ledger.plan.length ? [] : ledger.grns.filter((g) => !g.cancelled && !ledger.invoices.some((i) => i.grnId === g.id));
  return (
    <section className="pl" aria-label={`Payments on ${ledger.poNumber}`}>
      <div className="pl-top">
        <div className="pl-main">
          <span>Already paid</span>
          <strong>{money(ledger.paid)}</strong>
          <small>of {money(ledger.total)} PO total with GST</small>
        </div>
        <div className="pl-main left">
          <span>Left to pay</span>
          <strong>{money(ledger.remaining)}</strong>
          <small>{ledger.dueNow > 0 ? `${money(ledger.dueNow)} is approved to pay now` : ledger.remaining > 0 ? 'Nothing approved to pay now' : 'This PO is fully paid'}</small>
        </div>
      </div>
      <LedgerBar ledger={ledger} />
      <dl className="pl-facts">
        {ledger.needsGrn && ledger.grns.length > 0 && (
          <div><dt>Goods received</dt><dd>{money(ledger.received)} <small>{ledger.receivedQty} of {ledger.orderedQty} units</small></dd></div>
        )}
        <div><dt>Invoiced so far</dt><dd>{money(ledger.invoiced)}</dd></div>
        {toBill >= 1 && <div><dt>Not invoiced yet</dt><dd>{money(toBill)}</dd></div>}
        {ledger.deducted > 0 && <div><dt>Deducted, for example TDS</dt><dd>{money(ledger.deducted)}</dd></div>}
        {ledger.advancePaid > 0 && <div><dt>Advance paid</dt><dd>{money(ledger.advancePaid)} <small>{ledger.advanceLeft > 0 ? `${money(ledger.advanceLeft)} not used yet` : 'all used'}</small></dd></div>}
        {ledger.retention > 0 && <div><dt>Kept back, still to pay</dt><dd>{money(ledger.retention)}</dd></div>}
        {ledger.closedValue > 0 && <div><dt>Will not be delivered</dt><dd>{money(ledger.closedValue)}</dd></div>}
      </dl>
      {ledger.shortClosed && <p className="pf-note orange"><i className="ri-lock-line" aria-hidden></i>PO closed without the rest. {ledger.shortCloseReason}</p>}
      {(ledger.plan.length > 0 || ledger.paymentMode === 'running') && (
        <PlanList ledger={ledger} onAdd={onAddStage} onMark={onMarkStage} onProgress={onProgress} onCertify={onCertify} />
      )}
      <div className="pl-scroll">
        <table className="pl-table">
          <thead>
            <tr>
              <th>Invoice</th>
              {ledger.needsGrn && <th>GRN</th>}
              <th>Status</th>
              <th className="num">Invoice total</th>
              <th className="num">Paid</th>
              <th className="num">Left</th>
              <th><span className="sr-only">Payments</span></th>
            </tr>
          </thead>
          {ledger.invoices.map((inv) => {
            const [label, tone] = invoiceState(inv);
            const open = openId === inv.id;
            return (
              <tbody key={inv.id} className={inv.id === currentInvoiceId ? 'now' : undefined}>
                <tr>
                  <td>
                    <b>{inv.invoiceNumber || 'No invoice yet'}</b>
                    {stageOf(inv.id) ? <small>{stageOf(inv.id)?.label}</small> : null}
                    {inv.id === currentInvoiceId && ledger.invoices.length > 1 ? <small>This invoice</small> : null}
                  </td>
                  {ledger.needsGrn && <td data-l="GRN">{inv.grnNumber || '—'}</td>}
                  <td data-l="Status"><span className={`mfx-badge ${tone}`}>{label}</span></td>
                  <td data-l="Invoice total" className="num">{inv.amount ? money(inv.amount) : '—'}</td>
                  <td data-l="Paid" className="num">{money(inv.paid)}</td>
                  <td data-l="Left" className="num">{inv.billed ? money(inv.balance) : '—'}{inv.deducted > 0 ? <small>{money(inv.deducted)} deducted</small> : null}{inv.retention > 0 ? <small>{money(inv.retention)} kept back</small> : null}</td>
                  <td className="num">
                    {inv.payments.length + inv.settlements.length > 0 && (
                      <button type="button" className="pl-more" aria-expanded={open} onClick={() => setOpenId(open ? null : inv.id)}>
                        {inv.payments.length ? `${inv.payments.length} payment${inv.payments.length > 1 ? 's' : ''}` : 'Details'}
                        <i className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} aria-hidden></i>
                      </button>
                    )}
                  </td>
                </tr>
                {open && (
                  <tr>
                    <td colSpan={ledger.needsGrn ? 7 : 6}><PaymentLines invoiceId={inv.id} label={`${inv.invoiceNumber} · ${ledger.vendor}`} payments={inv.payments} settlements={inv.settlements} canOpen={canOpenProof} actions={actions} /></td>
                  </tr>
                )}
              </tbody>
            );
          })}
          {grnRest.map((g) => (
            <tbody key={`grn-${g.id}`}>
              <tr>
                <td>No invoice yet</td>
                <td data-l="GRN">{g.grnNumber}</td>
                <td data-l="Status"><span className={`mfx-badge ${g.rejected ? 'red' : 'orange'}`}>{g.rejected ? 'GRN rejected' : 'Invoice needed'}</span></td>
                <td data-l="Invoice total" className="num">—</td>
                <td data-l="Paid" className="num">{money(0)}</td>
                <td data-l="Left" className="num">—</td>
                <td></td>
              </tr>
            </tbody>
          ))}
        </table>
      </div>
      {(advances.length > 0 || notes.length > 0) && (
        <ul className="pl-pays">
          {advances.map((a) => (
            <li key={`a${a.id}`}>
              <i className="soft ri-hand-coin-line" aria-hidden></i>
              <div className="min-w-0 flex-1">
                <p><b>{money(a.amount)}</b> advance {a.advanceNumber}</p>
                <small>{{ requested: 'Waiting for approval', approved: 'Approved, not paid yet', paid: `Paid on ${niceDate(a.paymentDate)} · ${money(a.left)} not used yet` }[a.statusRaw as 'paid']}</small>
              </div>
            </li>
          ))}
          {notes.map((n) => (
            <li key={`n${n.id}`}>
              <i className="soft ri-refund-2-line" aria-hidden></i>
              <div className="min-w-0 flex-1">
                <p><b>{money(n.amount)}</b> {n.noteType} note {n.noteNumber}</p>
                <small>{[niceDate(n.date), n.reason, n.refundAmount ? `${money(n.refundAmount)} paid back` : n.left > 0 && `${money(n.left)} not used yet`].filter(Boolean).join(' · ')}</small>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
