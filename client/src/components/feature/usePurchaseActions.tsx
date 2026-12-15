import { useState } from 'react';
import type { GRNData } from '../../mocks/grn-data';
import { accountsApi } from '../../services/api';
import { money } from '../../pages/accounts/payment/paymentStatus';
import { today } from '../invoice/InvoiceUploadForm';
import FormDialog, { type DialogField, type DialogValues } from './FormDialog';
import type { LedgerAdvance, LedgerNote, LedgerPayment, LedgerSettlement, PoLedger } from './PoLedger';

/** Everything that can be done to a GRN, invoice or payment through one small popup. */
export type PurchaseAction =
  | { kind: 'return'; grn: GRNData }
  | { kind: 'cancelGrn'; grn: GRNData }
  | { kind: 'closeShort'; ledger: PoLedger }
  | { kind: 'advance'; ledger: PoLedger }
  | { kind: 'decideAdvance'; advance: LedgerAdvance; approve: boolean }
  | { kind: 'cancelAdvance'; advance: LedgerAdvance }
  | { kind: 'payAdvance'; advance: LedgerAdvance }
  | { kind: 'note'; ledger: PoLedger; invoiceId?: number }
  | { kind: 'cancelNote' | 'refundNote'; note: LedgerNote }
  | { kind: 'cancelInvoice'; invoiceId: number; label: string }
  | { kind: 'release'; invoiceId: number; label: string; amount: number }
  | { kind: 'reverse'; payment: LedgerPayment; label: string }
  | { kind: 'undo'; settlement: LedgerSettlement; label: string }
  | { kind: 'advice'; payment: LedgerPayment; label: string }
  | { kind: 'decideRun'; run: { id: number; batchNumber: string }; action: 'approve' | 'reject' | 'cancel'; summary: string }
  | { kind: 'takeOut'; item: { id: number; invoiceNumber: string }; label: string };

type Spec = {
  title: string;
  subtitle?: string;
  intro?: string;
  fields: DialogField[];
  submitLabel: string;
  danger?: boolean;
  send: (v: DialogValues) => [path: string, body?: Record<string, unknown>];
};

const reason = (label = 'Reason', placeholder?: string): DialogField => ({ key: 'reason', label, type: 'textarea', placeholder });

export const payFields = (amount?: number): DialogField[] => [
  ...(amount ? [{ key: 'amountPaid', label: 'Amount paid', type: 'money', value: String(amount), max: amount, half: true } as DialogField] : []),
  { key: 'paymentDate', label: 'Payment date', type: 'date', value: today(), max: today(), half: true },
  {
    key: 'paymentMode', label: 'Payment mode', type: 'select', value: 'NEFT', half: true,
    options: [['NEFT', 'NEFT'], ['RTGS', 'RTGS'], ['IMPS', 'IMPS'], ['Cheque', 'Cheque'], ['DD', 'Demand Draft (DD)']],
  },
  { key: 'utrReference', label: 'UTR / reference number', half: true },
  { key: 'bankAccount', label: 'Bank account', placeholder: 'Account paid from', half: !amount },
  { key: 'file', label: 'Payment proof', type: 'file', placeholder: 'Add the bank receipt' },
];

function specOf(a: PurchaseAction): Spec {
  switch (a.kind) {
    case 'return':
      return {
        title: 'Return goods to vendor',
        subtitle: `${a.grn.grnNumber} · ${a.grn.vendor}`,
        intro: 'If these goods are already billed, a debit note is raised on the vendor by itself.',
        fields: [
          ...a.grn.lineItems
            .map((li): [GRNData['lineItems'][number], number] => [li, Math.round((li.receivedQty - (li.returnedQty || 0)) * 1000) / 1000])
            .filter(([, left]) => left > 0)
            .map(([li, left]): DialogField => ({ key: `q${li.id}`, label: li.description, type: 'number', optional: true, max: left, hint: `${left} can go back`, placeholder: '0', half: true })),
          {
            key: 'replacement', label: 'Will the vendor send a replacement?', type: 'choice', value: 'yes',
            options: [['yes', 'Yes, replacement will come', 'The quantity is open again on the PO'], ['no', 'No replacement', 'The quantity is closed and not paid']],
          },
          { key: 'returnDate', label: 'Return date', type: 'date', value: today(), max: today(), half: true },
          reason('Reason', 'For example damaged or wrong item'),
        ],
        submitLabel: 'Return goods',
        send: ({ reason: why, returnDate, replacement, ...v }) => [
          `grn/${a.grn.id}/return`,
          {
            reason: why,
            returnDate,
            replacement: replacement === 'yes',
            items: a.grn.lineItems.map((li) => ({ id: Number(li.id), quantity: Number(v[`q${li.id}`]) || 0 })),
          },
        ],
      };
    case 'cancelGrn':
      return {
        title: 'Cancel this GRN',
        subtitle: `${a.grn.grnNumber} · ${a.grn.poNumber}`,
        intro: 'Use this when the GRN was entered by mistake. Its goods are open again on the PO.',
        fields: [reason()],
        submitLabel: 'Cancel GRN',
        danger: true,
        send: (v) => [`grn/${a.grn.id}/cancel`, v],
      };
    case 'closeShort':
      return {
        title: 'Close the PO without the rest',
        subtitle: `${a.ledger.poNumber} · ${a.ledger.vendor}`,
        intro: `${a.ledger.pendingQty} units are still to come. They are taken off the PO and will not be paid.`,
        fields: [reason('Reason', 'For example vendor cannot supply')],
        submitLabel: 'Close PO',
        danger: true,
        send: (v) => [`po/${a.ledger.poId}/close-short`, v],
      };
    case 'advance':
      return {
        title: 'Request advance payment',
        subtitle: `${a.ledger.poNumber} · ${a.ledger.vendor}`,
        intro: `${money(a.ledger.remaining)} is left to pay on this PO. The Accounts Manager approves the advance before it is paid.`,
        fields: [{ key: 'amount', label: 'Advance amount', type: 'money', max: a.ledger.remaining }, reason('Reason', 'For example 30% before dispatch')],
        submitLabel: 'Send for approval',
        send: (v) => ['advances', { ...v, poId: a.ledger.poId }],
      };
    case 'decideAdvance':
      return {
        title: a.approve ? 'Approve advance' : 'Reject advance',
        subtitle: `${a.advance.advanceNumber} · ${money(a.advance.amount)}`,
        intro: a.advance.reason,
        fields: [{ key: 'remarks', label: a.approve ? 'Remarks' : 'Reason', type: 'textarea', optional: a.approve }],
        submitLabel: a.approve ? 'Approve' : 'Reject',
        danger: !a.approve,
        send: (v) => [`advances/${a.advance.id}/decide`, { ...v, action: a.approve ? 'approve' : 'reject' }],
      };
    case 'cancelAdvance':
      return {
        title: 'Cancel advance',
        subtitle: `${a.advance.advanceNumber} · ${money(a.advance.amount)}`,
        fields: [{ key: 'remarks', label: 'Reason', type: 'textarea' }],
        submitLabel: 'Cancel advance',
        danger: true,
        send: (v) => [`advances/${a.advance.id}/decide`, { ...v, action: 'cancel' }],
      };
    case 'payAdvance':
      return {
        title: 'Record advance payment',
        subtitle: `${a.advance.advanceNumber} · ${money(a.advance.amount)}`,
        fields: payFields(),
        submitLabel: 'Save payment',
        send: (v) => [`advances/${a.advance.id}/pay`, v],
      };
    case 'note': {
      const billed = a.ledger.invoices.filter((i) => i.billed);
      return {
        title: 'Add credit or debit note',
        subtitle: `${a.ledger.poNumber} · ${a.ledger.vendor}`,
        fields: [
          {
            key: 'noteType', label: 'Who made the note?', type: 'choice', value: 'credit',
            options: [['credit', 'Vendor sent a credit note', 'The vendor bills less'], ['debit', 'We raise a debit note', 'For damage, shortage or a wrong price']],
          },
          { key: 'invoiceId', label: 'Invoice', type: 'select', value: String(a.invoiceId || billed[0]?.id || ''), options: billed.map((i) => [String(i.id), `${i.invoiceNumber} · ${money(i.amount)}`]) },
          { key: 'amount', label: 'Amount with GST', type: 'money', half: true },
          { key: 'date', label: 'Note date', type: 'date', value: today(), max: today(), half: true },
          { key: 'vendorReference', label: "Vendor's credit note number", when: (v) => v.noteType === 'credit' },
          reason('Reason', 'For example wrong price on the invoice'),
        ],
        submitLabel: 'Save note',
        send: (v) => ['notes', { ...v, poId: a.ledger.poId }],
      };
    }
    case 'cancelNote':
      return {
        title: 'Cancel note',
        subtitle: `${a.note.noteNumber} · ${money(a.note.amount)}`,
        fields: [reason()],
        submitLabel: 'Cancel note',
        danger: true,
        send: (v) => [`notes/${a.note.id}/cancel`, v],
      };
    case 'refundNote':
      return {
        title: 'Vendor paid the money back',
        subtitle: `${a.note.noteNumber} · ${a.note.vendor}`,
        intro: `${money(a.note.left)} is closed on this note.`,
        fields: [
          { key: 'date', label: 'Received on', type: 'date', value: today(), max: today(), half: true },
          { key: 'reference', label: 'Bank reference', half: true },
        ],
        submitLabel: 'Save refund',
        send: (v) => [`notes/${a.note.id}/refund`, v],
      };
    case 'cancelInvoice':
      return {
        title: 'Cancel this invoice',
        subtitle: a.label,
        intro: 'Use this when the invoice is wrong and a new one will come. The goods can then be billed again.',
        fields: [reason()],
        submitLabel: 'Cancel invoice',
        danger: true,
        send: (v) => [`invoices/${a.invoiceId}/cancel`, v],
      };
    case 'release':
      return {
        title: 'Pay the kept-back money',
        subtitle: a.label,
        fields: payFields(a.amount),
        submitLabel: 'Save payment',
        send: (v) => [`invoices/${a.invoiceId}/release-retention`, v],
      };
    case 'reverse':
      return {
        title: 'Reverse this payment',
        subtitle: `${money(a.payment.amountPaid)} · ${a.label}`,
        intro: 'Use this when the bank returned the money or the entry is wrong. The invoice is open to pay again, and the payment stays in the history.',
        fields: [reason('Reason', 'For example returned by the bank')],
        submitLabel: 'Reverse payment',
        danger: true,
        send: (v) => [`payments/${a.payment.id}/reverse`, v],
      };
    case 'undo':
      return {
        title: 'Remove this entry',
        subtitle: `${money(a.settlement.amount)} · ${a.label}`,
        intro: 'The amount is open to pay again on the invoice.',
        fields: [],
        submitLabel: 'Remove',
        danger: true,
        send: () => [`settlements/${a.settlement.id}/undo`],
      };
    case 'advice':
      return {
        title: 'Email payment advice',
        subtitle: `${money(a.payment.amountPaid)} · ${a.label}`,
        intro: 'The vendor gets an email with the amount, deductions, date and UTR of this payment.',
        fields: [],
        submitLabel: 'Send email',
        send: () => [`payments/${a.payment.id}/advice`],
      };
    case 'decideRun':
      return {
        title: { approve: 'Approve payment run', reject: 'Reject payment run', cancel: 'Cancel payment run' }[a.action],
        subtitle: a.run.batchNumber,
        intro: a.summary,
        fields: [{ key: 'remarks', label: a.action === 'approve' ? 'Remarks' : 'Reason', type: 'textarea', optional: a.action === 'approve' }],
        submitLabel: { approve: 'Approve', reject: 'Reject', cancel: 'Cancel run' }[a.action],
        danger: a.action !== 'approve',
        send: (v) => [`runs/${a.run.id}/decide`, { ...v, action: a.action }],
      };
    case 'takeOut':
      return {
        title: 'Take this invoice out',
        subtitle: `${a.item.invoiceNumber} · ${a.label}`,
        intro: 'It can then be paid on its own or in another run.',
        fields: [],
        submitLabel: 'Take out',
        danger: true,
        send: () => [`run-items/${a.item.id}/remove`],
      };
  }
}

/** Render `dialog` once and call `ask` from any button. `onDone` gets the server's message; reload there. */
export function usePurchaseActions(onDone: (message: string) => void) {
  const [action, setAction] = useState<PurchaseAction | null>(null);
  const spec = action && specOf(action);
  const dialog = spec ? (
    <FormDialog
      key={action.kind}
      {...spec}
      onClose={() => setAction(null)}
      onSubmit={async (values) => {
        const res = await accountsApi.act(...spec.send(values));
        setAction(null);
        onDone(res.message);
      }}
    />
  ) : null;
  return { ask: setAction, dialog };
}
