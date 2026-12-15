import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import FileDrop from '../feature/FileDrop';
import { fileToAttachmentPayload } from '../../services/api';
import '../../styles/purchase-flow.css';

export type InvoicePayload = {
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string | null;
  remarks: string;
  fileName: string;
  fileData: string;
  invoiceGrandTotal: number;
  invoiceSubtotal: number;
  invoiceTax: number;
};

export type InvoiceFormContext = {
  /** What the invoice should come to, with GST. */
  expected: number;
  expectedTax: number;
  /** The GRN covers only part of the PO. */
  partOfPo?: boolean;
  /** Payment of the plan, e.g. "Advance". */
  stageLabel?: string;
  creditDays?: number | null;
  invoiceNumber?: string;
  invoiceDate?: string;
  dueDate?: string;
  /** Why the last invoice came back, if it did. */
  returnedFor?: string;
};

const inr = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Local calendar day, not the UTC one. */
export const today = () => new Date().toLocaleDateString('en-CA');

type Errors = Partial<Record<'number' | 'total' | 'gst' | 'date' | 'due' | 'file' | 'save', string>>;

/** Vendor bill entry, used by SCM, requesters, Accounts and the vendor's own link. */
export function InvoiceUploadForm({
  context,
  onSubmit,
  onCancel,
  submitLabel = 'Save invoice',
}: {
  context: InvoiceFormContext;
  onSubmit: (payload: InvoicePayload) => Promise<void>;
  onCancel?: () => void;
  submitLabel?: string;
}) {
  const [number, setNumber] = useState(context.invoiceNumber || '');
  const [date, setDate] = useState(context.invoiceDate || today());
  const [due, setDue] = useState(context.dueDate || '');
  const [total, setTotal] = useState('');
  const [gst, setGst] = useState('');
  const [remarks, setRemarks] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);

  const amount = round2(Number(total) || 0);
  const tax = round2(Number(gst) || 0);
  const gap = round2(amount - context.expected);
  const basis = context.stageLabel ? context.stageLabel : context.partOfPo ? 'what is still to be billed' : 'the PO total';
  const clear = (key: keyof Errors) => setErrors((e) => ({ ...e, [key]: undefined, save: undefined }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const found: Errors = {};
    if (!number.trim()) found.number = 'Enter the invoice number';
    if (!date) found.date = 'Choose the invoice date';
    if (due && date && due < date) found.due = 'Due date is before the invoice date';
    if (!(amount > 0)) found.total = 'Enter the total on the invoice';
    if (tax < 0 || (amount > 0 && tax >= amount)) found.gst = 'GST must be less than the total';
    if (!file) found.file = 'Add the invoice file';
    setErrors(found);
    if (Object.keys(found).length || !file) return;

    setSaving(true);
    try {
      const { fileName, data } = await fileToAttachmentPayload(file);
      await onSubmit({
        invoiceNumber: number.trim(),
        invoiceDate: date,
        dueDate: due || null,
        remarks: remarks.trim(),
        fileName,
        fileData: data,
        invoiceGrandTotal: amount,
        invoiceSubtotal: round2(amount - tax),
        invoiceTax: tax,
      });
    } catch (err) {
      setErrors({ save: err instanceof Error ? err.message : 'Could not save. Please try again.' });
      setSaving(false);
    }
  };

  return (
    <form className="pf-form" onSubmit={submit} noValidate>
      <div className="pf-form-b">
        {context.returnedFor ? (
          <p className="pf-note red"><i className="ri-arrow-go-back-line" aria-hidden></i>Sent back: {context.returnedFor}</p>
        ) : null}
        <div>
          <span className="pf-label">Invoice file</span>
          <FileDrop id="inv-file" file={file} onFile={(f) => { setFile(f); clear('file'); }} error={errors.file} prompt="Add the vendor invoice" />
        </div>
        <div className="pf-total">
          <div>
            <span>{context.stageLabel ? `${context.stageLabel}, with GST` : context.partOfPo ? 'Still to be billed, with GST' : 'PO total with GST'}</span>
            <strong>{inr(context.expected)}</strong>
          </div>
          <button
            type="button"
            className="tfx-btn secondary sm"
            onClick={() => {
              setTotal(String(round2(context.expected)));
              setGst(context.expectedTax ? String(round2(context.expectedTax)) : '');
              setErrors((e) => ({ ...e, total: undefined, gst: undefined }));
            }}
          >
            Invoice has the same total
          </button>
        </div>
        <div className="pf-2">
          <div className="pf-f">
            <label htmlFor="inv-total">Invoice total with GST</label>
            <div className="pf-money">
              <span aria-hidden>₹</span>
              <input id="inv-total" type="number" inputMode="decimal" min="0" step="0.01" value={total} aria-invalid={Boolean(errors.total)} onChange={(e) => { setTotal(e.target.value); clear('total'); }} />
            </div>
            {errors.total ? <p className="pf-err">{errors.total}</p> : null}
          </div>
          <div className="pf-f">
            <label htmlFor="inv-gst">GST in this total <em>(optional)</em></label>
            <div className="pf-money">
              <span aria-hidden>₹</span>
              <input id="inv-gst" type="number" inputMode="decimal" min="0" step="0.01" value={gst} aria-invalid={Boolean(errors.gst)} onChange={(e) => { setGst(e.target.value); clear('gst'); }} />
            </div>
            {errors.gst ? <p className="pf-err">{errors.gst}</p> : null}
          </div>
        </div>
        {amount > 0 ? (
          <p className={`pf-note ${Math.abs(gap) < 1 ? '' : 'orange'}`} role="status">
            <i className={Math.abs(gap) < 1 ? 'ri-checkbox-circle-line' : 'ri-error-warning-line'} aria-hidden></i>
            {Math.abs(gap) < 1
              ? `Matches ${basis}`
              : gap > 0
                ? `${inr(gap)} more than ${basis}. You can still save it, and Accounts will see the difference.`
                : `${inr(-gap)} less than ${basis}. ${context.stageLabel ? 'You can still save it, and Accounts will see the difference.' : 'You can add another invoice for the rest later.'}`}
          </p>
        ) : null}
        <div className="pf-f">
          <label htmlFor="inv-no">Invoice number</label>
          <input id="inv-no" value={number} maxLength={100} placeholder="As printed on the invoice" aria-invalid={Boolean(errors.number)} onChange={(e) => { setNumber(e.target.value); clear('number'); }} />
          {errors.number ? <p className="pf-err">{errors.number}</p> : null}
        </div>
        <div className="pf-2">
          <div className="pf-f">
            <label htmlFor="inv-date">Invoice date</label>
            <input id="inv-date" type="date" value={date} aria-invalid={Boolean(errors.date)} onChange={(e) => { setDate(e.target.value); clear('date'); }} />
            {errors.date ? <p className="pf-err">{errors.date}</p> : null}
          </div>
          <div className="pf-f">
            <label htmlFor="inv-due">Due date <em>(optional)</em></label>
            <input id="inv-due" type="date" value={due} min={date || undefined} aria-invalid={Boolean(errors.due)} onChange={(e) => { setDue(e.target.value); clear('due'); }} />
            {errors.due ? <p className="pf-err">{errors.due}</p> : null}
          </div>
        </div>
        <div className="pf-f">
          <label htmlFor="inv-remarks">Remarks <em>(optional)</em></label>
          <textarea id="inv-remarks" rows={2} value={remarks} maxLength={500} onChange={(e) => setRemarks(e.target.value)} />
        </div>
        {errors.save ? (
          <p className="pf-note red" role="alert"><i className="ri-error-warning-line" aria-hidden></i>{errors.save}</p>
        ) : null}
      </div>
      <div className="pf-form-f">
        {onCancel ? (
          <button type="button" className="tfx-btn secondary" disabled={saving} onClick={onCancel}>Cancel</button>
        ) : null}
        <button type="submit" className="tfx-btn primary" disabled={saving}>{saving ? 'Saving…' : submitLabel}</button>
      </div>
    </form>
  );
}

export function InvoiceUploadModal({
  title,
  subtitle,
  onClose,
  ...form
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  context: InvoiceFormContext;
  onSubmit: (payload: InvoicePayload) => Promise<void>;
}) {
  return createPortal(
    <div className="pf-ov">
      <div className="pf-modal" role="dialog" aria-modal="true" aria-labelledby="inv-modal-title">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h2 id="inv-modal-title">{title}</h2>
            <p>{subtitle}</p>
          </div>
          <button type="button" className="pf-x" aria-label="Close" onClick={onClose}><i className="ri-close-line" aria-hidden></i></button>
        </div>
        <InvoiceUploadForm {...form} onCancel={onClose} />
      </div>
    </div>,
    document.body
  );
}
