import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import FileDrop from '../../../../components/feature/FileDrop';
import { today } from '../../../../components/invoice/InvoiceUploadForm';
import type { InvoiceData } from '../../../../mocks/invoice-data';
import { money, niceDate } from '../paymentStatus';

export interface PaymentData {
  paymentDate: string;
  paymentMode: string;
  bankAccount: string;
  utrReference: string;
  amountPaid: number;
  /** Less was paid and nothing more will follow. */
  closeInvoice: boolean;
  remarks: string;
  /** Taken off the invoice and paid to the tax office. */
  tds?: { section: string; rate: number; base: number; amount: number };
  /** Kept back and paid later. */
  retention: number;
  discount: number;
  /** Advance or credit notes used instead of cash. */
  credits: { kind: 'advance' | 'note'; id: number; amount: number }[];
  /** Missing when nothing is transferred. */
  receiptFile: File | null;
}

interface Props {
  invoice: InvoiceData;
  onClose: () => void;
  /** Saves the payment. Throws when the server refuses it. */
  onSubmit: (data: PaymentData) => Promise<void>;
}

const MODES = [
  ['NEFT', 'NEFT'],
  ['RTGS', 'RTGS'],
  ['IMPS', 'IMPS'],
  ['Cheque', 'Cheque'],
  ['DD', 'Demand Draft (DD)'],
] as const;

type Field = 'paymentDate' | 'paymentMode' | 'bankAccount' | 'utrReference' | 'amountPaid' | 'remarks' | 'receiptFile' | 'off' | 'save';

export default function UploadPaymentModal({ invoice, onClose, onSubmit }: Props) {
  const balance = invoice.balance ?? invoice.invoiceGrandTotal;
  const alreadyPaid = invoice.paidAmount || 0;
  const [closeInvoice, setCloseInvoice] = useState(false);
  const [form, setForm] = useState({
    paymentDate: today(),
    paymentMode: '',
    bankAccount: '',
    utrReference: '',
    amountPaid: String(balance),
    remarks: '',
  });
  const [off, setOff] = useState({ section: '', rate: '', tds: '', retention: '', discount: '' });
  const [used, setUsed] = useState<Record<string, string>>({});
  /** Follows the deductions until the person types an amount. */
  const [ownAmount, setOwnAmount] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [saving, setSaving] = useState(false);

  const set = (field: keyof typeof form, value: string) => {
    setForm((f) => ({ ...f, [field]: value }));
    setErrors((e) => ({ ...e, [field]: undefined, save: undefined }));
  };
  const credits = invoice.credits || [];
  const base = invoice.invoiceSubtotal || invoice.invoiceGrandTotal;
  const round = (n: number) => Math.round(n * 100) / 100;
  const offOf = (o: typeof off, u: typeof used) =>
    round((Number(o.tds) || 0) + (Number(o.retention) || 0) + (Number(o.discount) || 0) + credits.reduce((t, c) => t + (Number(u[c.kind + c.id]) || 0), 0));
  const taken = offOf(off, used);
  const follow = (o: typeof off, u: typeof used) => {
    setOff(o);
    setUsed(u);
    setErrors((e) => ({ ...e, amountPaid: undefined, off: undefined, save: undefined }));
    if (!ownAmount) setForm((f) => ({ ...f, amountPaid: String(Math.max(0, round(balance - offOf(o, u)))) }));
  };
  const amount = Number(form.amountPaid) || 0;
  const short = round(balance - amount - taken);
  const isShort = amount + taken > 0 && short >= 1;
  /** Money leaves the bank, so the transfer details are needed. */
  const cash = amount > 0 || taken === 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const found: Partial<Record<Field, string>> = {};
    if (cash && !form.paymentDate) found.paymentDate = 'Choose the payment date';
    else if (cash && form.paymentDate > today()) found.paymentDate = 'Payment date cannot be in the future';
    if (cash && !form.paymentMode) found.paymentMode = 'Choose how it was paid';
    if (cash && !form.bankAccount.trim()) found.bankAccount = 'Enter the bank account';
    if (cash && form.utrReference.trim().length < 6) found.utrReference = 'Enter at least 6 characters';
    if (amount < 0 || (!(amount > 0) && taken <= 0)) found.amountPaid = 'Enter the amount paid';
    else if (short <= -1) found.amountPaid = `Only ${money(round(balance - taken))} is left to pay`;
    const over = credits.find((c) => Number(used[c.kind + c.id]) > c.left + 0.005);
    if (over) found.off = `Only ${money(over.left)} is left on ${over.number}`;
    if (Number(off.tds) > 0 && !off.section.trim()) found.off = 'Enter the TDS section';
    if ([off.tds, off.retention, off.discount, ...Object.values(used)].some((v) => Number(v) < 0)) found.off = 'Amounts cannot be negative';
    if (isShort && closeInvoice && !form.remarks.trim()) found.remarks = 'Say why less was paid';
    if (cash && !file) found.receiptFile = 'Add the payment proof';
    setErrors(found);
    if (Object.keys(found).length) return;

    setSaving(true);
    try {
      await onSubmit({
        ...form,
        amountPaid: amount,
        closeInvoice: isShort && closeInvoice,
        tds: Number(off.tds) > 0 ? { section: off.section.trim(), rate: Number(off.rate) || 0, base, amount: Number(off.tds) } : undefined,
        retention: Number(off.retention) || 0,
        discount: Number(off.discount) || 0,
        credits: credits.map((c) => ({ kind: c.kind, id: c.id, amount: Number(used[c.kind + c.id]) || 0 })).filter((c) => c.amount > 0),
        receiptFile: cash ? file : null,
      });
    } catch (err) {
      setErrors({ save: err instanceof Error ? err.message : 'Could not save. Please try again.' });
      setSaving(false);
    }
  };
  const problem = (field: Field) => (errors[field] ? <p className="pf-err">{errors[field]}</p> : null);

  return createPortal(
    <div className="pf-ov">
      <div className="pf-modal" role="dialog" aria-modal="true" aria-labelledby="pay-title">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h2 id="pay-title">Record payment</h2>
            <p>{invoice.invoiceNumber} · {invoice.vendor}</p>
          </div>
          <button type="button" className="pf-x" aria-label="Close" disabled={saving} onClick={onClose}><i className="ri-close-line" aria-hidden></i></button>
        </div>
        <form className="pf-form" onSubmit={submit} noValidate>
          <div className="pf-form-b">
            <div className="pf-total">
              <div>
                <span>{alreadyPaid > 0 ? 'Left to pay on this invoice' : 'Invoice total with GST'}</span>
                <strong>{money(balance)}</strong>
              </div>
              {alreadyPaid > 0 ? (
                <div className="text-right"><span>Already paid</span><b className="text-[15px]">{money(alreadyPaid)} of {money(invoice.invoiceGrandTotal)}</b></div>
              ) : (
                <div className="text-right"><span>Due date</span><b className="text-[15px]">{niceDate(invoice.dueDate)}</b></div>
              )}
            </div>
            {credits.length > 0 && (
              <fieldset>
                <legend className="pf-label">Money already with {invoice.vendor}</legend>
                <div className="pf-2">
                  {credits.map((c) => {
                    const key = c.kind + c.id;
                    return (
                      <div key={key} className="pf-f">
                        <label htmlFor={`pay-${key}`}>Use {c.kind === 'advance' ? 'advance' : `${c.noteType || 'credit'} note`} {c.number}</label>
                        <div className="pf-money">
                          <span aria-hidden>₹</span>
                          <input id={`pay-${key}`} type="number" inputMode="decimal" min="0" max={c.left} step="0.01" placeholder="0" value={used[key] || ''} onChange={(e) => follow(off, { ...used, [key]: e.target.value })} />
                        </div>
                        <p className="pf-hint">{money(c.left)} can be used</p>
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            )}
            <details className="pay-off" open={Boolean(errors.off) || undefined}>
              <summary>TDS, discount or money kept back {taken > 0 ? <b>{money(taken)} taken off</b> : null}</summary>
              <div className="pf-2">
                <div className="pf-f">
                  <label htmlFor="pay-section">TDS section</label>
                  <input id="pay-section" maxLength={80} value={off.section} placeholder="As confirmed by Accounts" onChange={(e) => follow({ ...off, section: e.target.value }, used)} />
                </div>
                <div className="pf-f">
                  <label htmlFor="pay-rate">TDS rate in %</label>
                  <input id="pay-rate" type="number" inputMode="decimal" min="0" max="30" step="any" value={off.rate} onChange={(e) => follow({ ...off, rate: e.target.value, tds: Number(e.target.value) > 0 ? String(Math.round((base * Number(e.target.value)) / 100)) : '' }, used)} />
                  <p className="pf-hint">On {money(base)} before GST</p>
                </div>
                {([['tds', 'TDS amount'], ['retention', 'Keep back, pay later'], ['discount', 'Discount from vendor']] as const).map(([key, label]) => (
                  <div key={key} className="pf-f">
                    <label htmlFor={`pay-${key}`}>{label}</label>
                    <div className="pf-money">
                      <span aria-hidden>₹</span>
                      <input id={`pay-${key}`} type="number" inputMode="decimal" min="0" step="0.01" placeholder="0" value={off[key]} onChange={(e) => follow({ ...off, [key]: e.target.value }, used)} />
                    </div>
                  </div>
                ))}
              </div>
            </details>
            {problem('off')}
            <div className="pf-2">
              <div className="pf-f">
                <label htmlFor="pay-amount">Amount paid now</label>
                <div className="pf-money">
                  <span aria-hidden>₹</span>
                  <input id="pay-amount" type="number" inputMode="decimal" min="0" step="0.01" value={form.amountPaid} aria-invalid={Boolean(errors.amountPaid)} onChange={(e) => { setOwnAmount(true); set('amountPaid', e.target.value); }} />
                </div>
                {problem('amountPaid')}
              </div>
              {cash && <>
              <div className="pf-f">
                <label htmlFor="pay-date">Payment date</label>
                <input id="pay-date" type="date" max={today()} value={form.paymentDate} aria-invalid={Boolean(errors.paymentDate)} onChange={(e) => set('paymentDate', e.target.value)} />
                {problem('paymentDate')}
              </div>
              <div className="pf-f">
                <label htmlFor="pay-mode">Payment mode</label>
                <select id="pay-mode" value={form.paymentMode} aria-invalid={Boolean(errors.paymentMode)} onChange={(e) => set('paymentMode', e.target.value)}>
                  <option value="">Choose</option>
                  {MODES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                {problem('paymentMode')}
              </div>
              <div className="pf-f">
                <label htmlFor="pay-utr">UTR / reference number</label>
                <input id="pay-utr" value={form.utrReference} maxLength={120} aria-invalid={Boolean(errors.utrReference)} onChange={(e) => set('utrReference', e.target.value)} />
                {problem('utrReference')}
              </div>
              </>}
            </div>
            {cash && (
            <div className="pf-f">
              <label htmlFor="pay-bank">Bank account</label>
              <input id="pay-bank" value={form.bankAccount} maxLength={150} placeholder="Account paid from" aria-invalid={Boolean(errors.bankAccount)} onChange={(e) => set('bankAccount', e.target.value)} />
              {problem('bankAccount')}
            </div>
            )}
            {isShort && (
              <fieldset>
                <legend className="pf-label">{money(short)} is not covered. What happens with it?</legend>
                <div className="pf-pick">
                  <label>
                    <input type="radio" name="pay-rest" checked={!closeInvoice} onChange={() => setCloseInvoice(false)} />
                    <span><b>Pay the rest later</b><small>The invoice stays open with {money(short)} left to pay</small></span>
                  </label>
                  <label>
                    <input type="radio" name="pay-rest" checked={closeInvoice} onChange={() => setCloseInvoice(true)} />
                    <span><b>Nothing more to pay</b><small>The invoice is closed. Give the reason in the remarks</small></span>
                  </label>
                </div>
              </fieldset>
            )}
            <div className="pf-f">
              <label htmlFor="pay-remarks">Remarks {isShort && closeInvoice ? null : <em>(optional)</em>}</label>
              <textarea id="pay-remarks" rows={2} maxLength={500} value={form.remarks} aria-invalid={Boolean(errors.remarks)} onChange={(e) => set('remarks', e.target.value)} />
              {problem('remarks')}
            </div>
            {cash && (
            <div>
              <span className="pf-label">Payment proof</span>
              <FileDrop
                id="pay-file"
                file={file}
                onFile={(f) => { setFile(f); setErrors((e) => ({ ...e, receiptFile: undefined, save: undefined })); }}
                error={errors.receiptFile}
                prompt="Add the bank receipt"
              />
            </div>
            )}
            {errors.save ? <p className="pf-note red" role="alert"><i className="ri-error-warning-line" aria-hidden></i>{errors.save}</p> : null}
          </div>
          <div className="pf-form-f">
            <button type="button" className="tfx-btn secondary" disabled={saving} onClick={onClose}>Cancel</button>
            <button type="submit" className="tfx-btn primary" disabled={saving}>{saving ? 'Saving…' : cash ? 'Save payment' : 'Save without transfer'}</button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
