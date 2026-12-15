import { useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { fileToAttachmentPayload } from '../../services/api';
import FileDrop from './FileDrop';
import '../../styles/dashboard-fx.css';
import '../../styles/match-fx.css';
import '../../styles/purchase-flow.css';

export type DialogField = {
  key: string;
  label: string;
  type?: 'text' | 'textarea' | 'money' | 'number' | 'date' | 'select' | 'choice' | 'file' | 'check';
  value?: string;
  /** `[value, label, explanation]` for select and choice. */
  options?: [string, string, string?][];
  optional?: boolean;
  placeholder?: string;
  /** Highest number, or last date. */
  max?: number | string;
  hint?: string;
  /** Two short fields may share a row. */
  half?: boolean;
  /** Hide the field unless this is true for the current values. */
  when?: (values: Record<string, string>) => boolean;
};

export type DialogValues = Record<string, string> & { fileName?: string; fileData?: string };

/** One small form in a popup. Errors from `onSubmit` stay in it, so nothing typed is lost. */
export default function FormDialog({
  title,
  subtitle,
  intro,
  fields,
  submitLabel = 'Save',
  danger,
  children,
  onSubmit,
  onClose,
}: {
  title: string;
  subtitle?: string;
  intro?: ReactNode;
  fields: DialogField[];
  submitLabel?: string;
  danger?: boolean;
  children?: ReactNode;
  onSubmit: (values: DialogValues) => Promise<void>;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, f.value ?? ''])));
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const shown = fields.filter((f) => !f.when || f.when(values));

  const set = (key: string, value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, [key]: '', save: '' }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const found: Record<string, string> = {};
    for (const f of shown) {
      if (f.type === 'check') continue;
      if (f.type === 'file') {
        if (!file && !f.optional) found[f.key] = 'Add the file';
        continue;
      }
      const value = values[f.key].trim();
      if (!value) {
        if (!f.optional) found[f.key] = f.type === 'select' ? 'Choose one' : `Enter the ${f.label.toLowerCase()}`;
      } else if (f.type === 'money' || f.type === 'number') {
        const n = Number(value);
        if (!(n >= 0) || (f.type === 'money' && n === 0)) found[f.key] = 'Enter a number above zero';
        else if (typeof f.max === 'number' && n > f.max + 0.005) found[f.key] = `Not more than ${f.max.toLocaleString('en-IN')}`;
      } else if (f.type === 'date' && typeof f.max === 'string' && value > f.max) found[f.key] = 'Date cannot be in the future';
    }
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    try {
      const upload = file ? await fileToAttachmentPayload(file) : null;
      await onSubmit({ ...values, ...(upload ? { fileName: upload.fileName, fileData: upload.data } : {}) });
    } catch (err) {
      setErrors({ save: err instanceof Error ? err.message : 'Could not save. Please try again.' });
      setSaving(false);
    }
  };

  const control = (f: DialogField) => {
    const common = {
      id: `fd-${f.key}`,
      value: values[f.key],
      'aria-invalid': Boolean(errors[f.key]),
      placeholder: f.placeholder,
      onChange: (e: { target: { value: string } }) => set(f.key, e.target.value),
    };
    if (f.type === 'textarea') return <textarea rows={2} maxLength={500} {...common} />;
    if (f.type === 'select') {
      return (
        <select {...common}>
          <option value="">Choose</option>
          {f.options?.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      );
    }
    if (f.type === 'money') {
      return (
        <div className="pf-money">
          <span aria-hidden>₹</span>
          <input type="number" inputMode="decimal" min="0" step="0.01" {...common} />
        </div>
      );
    }
    return <input type={f.type || 'text'} step={f.type === 'number' ? 'any' : undefined} max={f.max} maxLength={150} {...common} />;
  };

  const field = (f: DialogField) => {
    const error = errors[f.key] ? <p className="pf-err">{errors[f.key]}</p> : null;
    if (f.type === 'choice' || f.type === 'check') {
      return (
        <fieldset key={f.key} className="full">
          {f.type === 'choice' && <legend className="pf-label">{f.label}</legend>}
          <div className="pf-pick">
            {(f.type === 'check' ? ([['yes', f.label, f.hint]] as [string, string, string?][]) : f.options || []).map(([value, label, hint]) => (
              <label key={value}>
                <input
                  type={f.type === 'check' ? 'checkbox' : 'radio'}
                  name={f.key}
                  checked={values[f.key] === value}
                  onChange={(e) => set(f.key, e.target.checked ? value : '')}
                />
                <span><b>{label}</b>{hint ? <small>{hint}</small> : null}</span>
              </label>
            ))}
          </div>
        </fieldset>
      );
    }
    if (f.type === 'file') {
      return (
        <div key={f.key} className="full">
          <span className="pf-label">{f.label} {f.optional ? <em>(optional)</em> : null}</span>
          <FileDrop id={`fd-${f.key}`} file={file} onFile={(next) => { setFile(next); set(f.key, ''); }} error={errors[f.key]} prompt={f.placeholder || 'Add the file'} />
        </div>
      );
    }
    return (
      <div key={f.key} className={`pf-f ${f.half ? '' : 'full'}`}>
        <label htmlFor={`fd-${f.key}`}>{f.label} {f.optional ? <em>(optional)</em> : null}</label>
        {control(f)}
        {error || (f.hint ? <p className="pf-hint">{f.hint}</p> : null)}
      </div>
    );
  };

  return createPortal(
    <div className="pf-ov">
      <div className="pf-modal" role="dialog" aria-modal="true" aria-labelledby="fd-title">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h2 id="fd-title">{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="pf-x" aria-label="Close" disabled={saving} onClick={onClose}><i className="ri-close-line" aria-hidden></i></button>
        </div>
        <form className="pf-form" onSubmit={submit} noValidate>
          <div className="pf-form-b">
            {intro ? <p className="pf-note">{intro}</p> : null}
            {children}
            {shown.length > 0 && <div className="pf-2">{shown.map(field)}</div>}
            {errors.save ? <p className="pf-note red" role="alert"><i className="ri-error-warning-line" aria-hidden></i>{errors.save}</p> : null}
          </div>
          <div className="pf-form-f">
            <button type="button" className="tfx-btn secondary" disabled={saving} onClick={onClose}>Back</button>
            <button type="submit" className={`tfx-btn ${danger ? 'mfx-danger' : 'primary'}`} disabled={saving}>{saving ? 'Saving…' : submitLabel}</button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
