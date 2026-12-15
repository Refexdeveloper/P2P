import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { accountsApi } from '../../services/api';
import { money, niceDate } from '../../pages/accounts/payment/paymentStatus';
import { invoiceState, type PlanStage, type PoLedger } from './PoLedger';
import '../../styles/purchase-flow.css';

export type PlanPo = PoLedger & { paymentTerms: string };

const pct = (n: number) => `${Math.round(n * 100) / 100}%`;
const WHEN: Record<PlanStage['dueOn'], string> = {
  advance: 'Before goods arrive',
  after_grn: 'After all goods are received',
  date: 'On a date',
  delivery: 'When this delivery arrives',
  progress: 'When this much is done',
  retention: 'Held back after completion',
  milestone: 'When this step is marked done',
  running: 'Certified this period',
};

const whenText = (s: PlanStage) => {
  if (s.dueOn === 'date' || s.dueOn === 'running') return niceDate(s.dueDate);
  if (s.dueOn === 'delivery') return `Delivery ${s.triggerValue || 1}`;
  if (s.dueOn === 'progress') return `At ${pct(s.triggerValue || 0)} done`;
  if (s.dueOn === 'retention') return s.triggerValue ? `${s.triggerValue} months after completion` : 'As soon as the work is complete';
  return WHEN[s.dueOn];
};

const stateOf = (s: PlanStage): [string, string] => {
  if (s.statusRaw) return invoiceState(s);
  if (s.dueOn === 'retention' && s.locked) return [s.doneAt ? 'Retention running' : 'Waiting for completion', ''];
  if (s.dueOn === 'milestone' && s.locked) return ['Waiting for this step', ''];
  if (s.dueOn === 'delivery' && s.locked) return [`Waiting for delivery ${s.triggerValue || 1}`, ''];
  if (s.dueOn === 'progress' && s.locked) return [`Waiting for ${pct(s.triggerValue || 0)}`, ''];
  if (s.locked) return ['Waiting for GRN', ''];
  return ['Not started', ''];
};

/** Every payment of the plan with what is paid and what is next. */
export function PlanList({
  ledger,
  onAdd,
  onMark,
  onProgress,
  onCertify,
}: {
  ledger: PoLedger;
  onAdd?: (stage: PlanStage) => void;
  onMark?: (stage: PlanStage) => void;
  onProgress?: (percent: number) => void;
  onCertify?: () => void;
}) {
  const done = ledger.plan.filter((s) => s.done).length;
  const used = Math.round(ledger.plan.reduce((t, s) => t + s.percent, 0) * 100) / 100;
  const [certified, setCertified] = useState(String(ledger.certifiedPercent || ''));
  const showProgress = Boolean(onProgress) && !ledger.needsGrn && ledger.plan.some((s) => s.dueOn === 'progress');
  return (
    <section className="pp" aria-label="Payment plan">
      <p className="pp-h">
        <b>{ledger.paymentMode === 'running' ? 'Running bills' : 'Payment plan'}</b>
        <span>{ledger.paymentMode === 'running' ? `${pct(used)} certified` : `${done} of ${ledger.plan.length} paid`}</span>
      </p>
      {ledger.plan.length > 0 && (
        <ol className="pp-list">
          {ledger.plan.map((s, i) => {
            const [label, tone] = stateOf(s);
            const mark = onMark && !s.billed && ((s.dueOn === 'milestone' && !s.doneAt) || (s.dueOn === 'retention' && !ledger.needsGrn && !s.doneAt));
            return (
              <li key={s.id} className={s.done ? 'done' : undefined}>
                <i aria-hidden className={s.done ? 'ri-check-line' : undefined}>{s.done ? null : i + 1}</i>
                <div className="min-w-0 flex-1">
                  <p><b>{s.label}</b> · {pct(s.percent)}</p>
                  <small>{[whenText(s), s.invoiceNumber && `Invoice ${s.invoiceNumber}`].filter(Boolean).join(' · ')}</small>
                </div>
                <strong>{money(s.amount)}</strong>
                <span className={`mfx-badge ${tone}`}>{label}</span>
                {mark && (
                  <button type="button" onClick={() => onMark(s)} className="tfx-btn secondary mfx-rowbtn"><i className="ri-check-line" aria-hidden></i> {s.dueOn === 'retention' ? 'Work complete' : 'Mark done'}</button>
                )}
                {onAdd && !s.billed && !s.locked && s.dueOn !== 'running' && (
                  <button type="button" onClick={() => onAdd(s)} className="tfx-btn primary mfx-rowbtn"><i className="ri-upload-2-line" aria-hidden></i> Add invoice</button>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {ledger.paymentMode === 'running' && used < 99.9 && onCertify && (
        <button type="button" onClick={onCertify} className="tfx-btn primary sm mt-3"><i className="ri-add-line" aria-hidden></i> Certify this period</button>
      )}
      {showProgress && (
        <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); onProgress?.(Number(certified)); }}>
          <label className="text-sm text-slate-600" htmlFor="pp-certified">Work certified now, in %</label>
          <input id="pp-certified" className="w-24 rounded-lg border border-slate-200 px-3 py-2 text-sm" type="number" min="0" max="100" step="any" value={certified} onChange={(e) => setCertified(e.target.value)} />
          <button type="submit" className="tfx-btn secondary sm">Update</button>
        </form>
      )}
    </section>
  );
}

type Draft = { label: string; percent: string; dueOn: PlanStage['dueOn']; dueDate: string; trigger: string };
type Template = 'advance' | 'monthly' | 'delivery' | 'progress' | 'retention' | 'milestone' | 'running' | 'terms' | 'own';

const blank = (dueOn: Draft['dueOn'], percent = ''): Draft => ({ label: '', percent, dueOn, dueDate: '', trigger: '' });

const addMonths = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
const isoToday = () => new Date().toLocaleDateString('en-CA');

/** Percentages written in the PO's own terms, e.g. "30% advance, 70% after delivery". */
function fromTerms(terms: string, needsGrn: boolean): Draft[] {
  const found = [...terms.replace(/<[^>]+>/g, ' ').matchAll(/(\d{1,3}(?:\.\d+)?)\s*%\s*([^,;.%\d]*)/g)];
  if (found.length < 2 || Math.abs(found.reduce((t, m) => t + Number(m[1]), 0) - 100) > 0.1) return [];
  return found.map(([, percent, text], i) => {
    const clean = text.replace(/\b(and|balance of|of)\b\s*$/i, '').trim();
    const early = /advance|sign|order|before/i.test(clean);
    return { label: clean ? clean[0].toUpperCase() + clean.slice(1) : `Payment ${i + 1}`, percent, dueOn: early ? 'advance' : needsGrn ? 'after_grn' : 'date', dueDate: '', trigger: '' };
  });
}

const even = (share: number, n: number) => String(Math.round((share / n) * 1000) / 1000);

function draft(template: Template, po: PlanPo, share: number, percent: string, months: number, start: string, deliveries: number, hold: string, holdMonths: string, atPercent: string): Draft[] {
  if (template === 'terms') return fromTerms(po.paymentTerms, po.needsGrn);
  if (template === 'running') return [];
  if (template === 'monthly') {
    const each = even(share, months);
    return Array.from({ length: months }, (_, i) => {
      const dueDate = addMonths(start, i);
      const name = new Date(`${dueDate}T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
      return { label: name, percent: each, dueOn: 'date', dueDate, trigger: '' };
    });
  }
  if (template === 'delivery') {
    const n = Math.min(24, Math.max(1, deliveries));
    return Array.from({ length: n }, (_, i) => ({ label: `Delivery ${i + 1}`, percent: even(share, n), dueOn: 'delivery', dueDate: '', trigger: String(i + 1) }));
  }
  if (template === 'progress') {
    const at = Number(atPercent) || 50;
    const first = Math.round((share / 2) * 1000) / 1000;
    return [
      { label: `At ${at}% done`, percent: String(first), dueOn: 'progress', dueDate: '', trigger: String(at) },
      { label: 'Balance', percent: String(Math.max(0, Math.round((share - first) * 1000) / 1000)), dueOn: 'progress', dueDate: '', trigger: '100' },
    ];
  }
  if (template === 'milestone') {
    return ['Installation', 'Commissioning', 'Completion certificate'].map((label) => ({ label, percent: even(share, 3), dueOn: 'milestone' as const, dueDate: '', trigger: '' }));
  }
  if (template === 'retention') {
    const adv = Number(percent) || 0;
    const ret = Number(hold) || 0;
    const mid = Math.max(0, Math.round((share - adv - ret) * 1000) / 1000);
    return [
      { label: 'Advance', percent: String(adv), dueOn: 'advance', dueDate: '', trigger: '' },
      { label: po.needsGrn ? 'After goods' : 'On completion', percent: String(mid), dueOn: po.needsGrn ? 'after_grn' : 'milestone', dueDate: '', trigger: '' },
      { label: 'Retention', percent: String(ret), dueOn: 'retention', dueDate: '', trigger: holdMonths },
    ];
  }
  const first = Number(percent) || 0;
  return [
    { label: 'Advance', percent, dueOn: 'advance', dueDate: '', trigger: '' },
    { label: 'Balance', percent: String(Math.max(0, Math.round((share - first) * 1000) / 1000)), dueOn: po.needsGrn ? 'after_grn' : 'date', dueDate: '', trigger: '' },
  ];
}

/** Set or change how a PO is paid. Payments that already have an invoice are fixed. */
export function PlanDialog({ pos, poId, onClose, onSaved }: { pos: PlanPo[]; poId?: number; onClose: () => void; onSaved: (message: string, poNumber: string) => void }) {
  const [id, setId] = useState(poId || 0);
  const po = pos.find((p) => p.poId === id);
  const kept = po?.plan.filter((s) => s.billed) || [];
  const share = Math.round((100 - kept.reduce((t, s) => t + s.percent, 0)) * 1000) / 1000;
  const keptAmount = kept.reduce((t, s) => t + s.amount, 0);

  const initial = (p?: PlanPo): Draft[] => {
    if (!p || p.paymentMode === 'running') return [];
    const open = p.plan.filter((s) => !s.billed);
    if (open.length) return open.map((s) => ({ label: s.label, percent: String(s.percent), dueOn: s.dueOn, dueDate: s.dueDate, trigger: s.triggerValue == null ? '' : String(s.triggerValue) }));
    return draft(fromTerms(p.paymentTerms, p.needsGrn).length ? 'terms' : 'advance', p, 100, '30', 12, isoToday(), 2, '10', '12', '50');
  };
  const firstTemplate = (p?: PlanPo): Template => (p?.paymentMode === 'running' ? 'running' : !p || !p.plan.length ? (p && fromTerms(p.paymentTerms, p.needsGrn).length ? 'terms' : 'advance') : 'own');
  const [template, setTemplate] = useState<Template>(firstTemplate(po));
  const [percent, setPercent] = useState('30');
  const [months, setMonths] = useState('12');
  const [start, setStart] = useState(isoToday());
  const [deliveries, setDeliveries] = useState('2');
  const [hold, setHold] = useState('10');
  const [holdMonths, setHoldMonths] = useState('12');
  const [atPercent, setAtPercent] = useState('50');
  const [rows, setRows] = useState<Draft[]>(() => initial(po));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const choosePo = (next: number) => {
    const p = pos.find((x) => x.poId === next);
    setId(next);
    setTemplate(firstTemplate(p));
    setRows(initial(p));
    setError('');
  };
  const fill = (t: Template, patch: Partial<{ percent: string; months: string; start: string; deliveries: string; hold: string; holdMonths: string; atPercent: string }> = {}) => {
    const p = patch.percent ?? percent;
    const m = patch.months ?? months;
    const s = patch.start ?? start;
    const d = patch.deliveries ?? deliveries;
    const h = patch.hold ?? hold;
    const hm = patch.holdMonths ?? holdMonths;
    const at = patch.atPercent ?? atPercent;
    setTemplate(t);
    setError('');
    if (!po || t === 'own') return;
    const n = Math.min(60, Math.floor(Number(m)));
    if (t === 'monthly' && !(n > 0 && s)) return;
    setRows(draft(t, po, share, p, n, s, Math.floor(Number(d)) || 1, h, hm, at));
  };
  const edit = (i: number, change: Partial<Draft>) => {
    setRows((list) => list.map((row, k) => (k === i ? { ...row, ...change } : row)));
    setTemplate('own');
    setError('');
  };

  const sum = rows.reduce((t, r) => t + (Number(r.percent) || 0), 0);
  const total = Math.round((sum + 100 - share) * 100) / 100;
  const running = template === 'running';
  const fits = running || Math.abs(sum - share) <= 0.1;
  const open = po ? po.total - po.closedValue - keptAmount : 0;
  const amountOf = (r: Draft, i: number) => {
    if (!(sum > 0)) return 0;
    const shareOf = (row: Draft) => (open * (Number(row.percent) || 0)) / (fits ? sum : share);
    if (fits && i === rows.length - 1 && rows.length > 1) {
      const prior = rows.slice(0, -1).reduce((t, row) => t + Math.round(shareOf(row) * 100) / 100, 0);
      return Math.round((open - prior) * 100) / 100;
    }
    return shareOf(r);
  };

  const save = async (stages: Draft[], mode: 'fixed' | 'running' = 'fixed') => {
    if (!po || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await accountsApi.savePaymentPlan(
        po.poId,
        stages.map((s) => ({
          label: s.label,
          percent: Number(s.percent),
          dueOn: s.dueOn,
          dueDate: s.dueOn === 'date' ? s.dueDate : null,
          triggerValue: ['delivery', 'progress', 'retention'].includes(s.dueOn) ? Number(s.trigger) : null,
        })),
        mode,
      );
      onSaved(res.message, po.poNumber);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save. Please try again.');
      setSaving(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (template === 'running') return void save([], 'running');
    const bad = rows.find((r) => !r.label.trim() || !(Number(r.percent) > 0) || (r.dueOn === 'date' && !r.dueDate) || (r.dueOn === 'delivery' && !(Number(r.trigger) >= 1)) || (r.dueOn === 'progress' && !(Number(r.trigger) > 0)) || (r.dueOn === 'retention' && r.trigger === ''));
    if (bad) {
      if (!bad.label.trim()) return setError('Give every payment a name');
      if (!(Number(bad.percent) > 0)) return setError(`Enter a percentage for ${bad.label}`);
      if (bad.dueOn === 'date') return setError(`Choose the date for ${bad.label}`);
      if (bad.dueOn === 'delivery') return setError(`Enter the delivery number for ${bad.label}`);
      if (bad.dueOn === 'progress') return setError(`Enter the quantity percent for ${bad.label}`);
      return setError(`Enter how many months ${bad.label} is held`);
    }
    if (!fits) return setError(`The percentages add up to ${total}%. They have to make 100%`);
    void save(rows);
  };

  const choices: [Template, string, string][] = [
    ['advance', 'Advance and balance', po?.needsGrn === false ? 'Part now, the rest on a date' : 'Part before the goods, the rest after GRN'],
    ...(po?.needsGrn ? [['delivery', 'Each delivery', 'One payment every time goods arrive'] as [Template, string, string]] : []),
    ['progress', po?.needsGrn ? 'At a quantity' : 'As work is certified', po?.needsGrn ? 'Pay when this much of the quantity is in' : 'Pay when this much of the work is certified'],
    ['monthly', 'Monthly', 'The same amount every month'],
    ['retention', 'With retention', 'Hold a part back after the work is complete'],
    ['milestone', 'Milestones', 'Installation, commissioning, completion'],
    ['running', 'Running bills', 'Enter each period when the work is measured'],
    ...(po && fromTerms(po.paymentTerms, po.needsGrn).length ? [['terms', 'As in the PO terms', po.paymentTerms.replace(/<[^>]+>/g, ' ').slice(0, 80)] as [Template, string, string]] : []),
    ['own', 'My own split', 'Any number of payments'],
  ];

  return createPortal(
    <div className="pf-ov">
      <div className="pf-modal pp-modal" role="dialog" aria-modal="true" aria-labelledby="pp-title">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h2 id="pp-title">Payment plan</h2>
            <p>{po ? `${po.poNumber} · ${po.vendor}` : 'Choose how a PO is paid'}</p>
          </div>
          <button type="button" className="pf-x" aria-label="Close" disabled={saving} onClick={onClose}><i className="ri-close-line" aria-hidden></i></button>
        </div>
        <form className="pf-form" onSubmit={submit} noValidate>
          <div className="pf-form-b">
            {!poId && (
              <div className="pf-f">
                <label htmlFor="pp-po">Purchase order or work order</label>
                <select id="pp-po" value={id || ''} onChange={(e) => choosePo(Number(e.target.value))}>
                  <option value="">Choose</option>
                  {pos.map((p) => <option key={p.poId} value={p.poId}>{p.poNumber} · {p.vendor} · {money(p.total)}{p.plan.length ? ' · has a plan' : ''}</option>)}
                </select>
                <p className="pf-hint">Signed or accepted orders without an invoice are listed here. The advance can be set as soon as the PO is signed.</p>
              </div>
            )}
            {po && (
              <>
                <div className="pf-total">
                  <div><span>Order total with GST</span><strong>{money(po.total)}</strong></div>
                  <div className="text-right"><span>GRN</span><b className="text-[15px]">{po.needsGrn ? 'Needed' : 'Not needed'}</b></div>
                </div>
                {kept.length > 0 && <p className="pf-note"><i className="ri-lock-line" aria-hidden></i>{kept.length} payment{kept.length > 1 ? 's' : ''} with an invoice stay as they are. You can change the other {share}%.</p>}
                <fieldset>
                  <legend className="pf-label">How is it paid?</legend>
                  <div className="pf-pick pp-pick">
                    {choices.map(([key, label, hint]) => (
                      <label key={key}>
                        <input type="radio" name="pp-type" checked={template === key} onChange={() => fill(key)} />
                        <span><b>{label}</b><small>{hint}</small></span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                {template === 'advance' && (
                  <div className="pf-f">
                    <label htmlFor="pp-adv">Advance in %</label>
                    <input id="pp-adv" type="number" inputMode="decimal" min="0" max={share} step="any" value={percent} onChange={(e) => { setPercent(e.target.value); fill('advance', { percent: e.target.value }); }} />
                  </div>
                )}
                {template === 'delivery' && (
                  <div className="pf-f">
                    <label htmlFor="pp-del">Number of deliveries</label>
                    <input id="pp-del" type="number" inputMode="numeric" min="1" max="24" step="1" value={deliveries} onChange={(e) => { setDeliveries(e.target.value); fill('delivery', { deliveries: e.target.value }); }} />
                  </div>
                )}
                {template === 'progress' && (
                  <div className="pf-f">
                    <label htmlFor="pp-at">{po.needsGrn ? 'First payment when this % of the quantity is in' : 'First payment when this % of the work is certified'}</label>
                    <input id="pp-at" type="number" inputMode="decimal" min="1" max="99" step="any" value={atPercent} onChange={(e) => { setAtPercent(e.target.value); fill('progress', { atPercent: e.target.value }); }} />
                  </div>
                )}
                {template === 'retention' && (
                  <div className="pf-2">
                    <div className="pf-f">
                      <label htmlFor="pp-adv2">Advance in %</label>
                      <input id="pp-adv2" type="number" inputMode="decimal" min="0" max={share} step="any" value={percent} onChange={(e) => { setPercent(e.target.value); fill('retention', { percent: e.target.value }); }} />
                    </div>
                    <div className="pf-f">
                      <label htmlFor="pp-hold">Retention in %</label>
                      <input id="pp-hold" type="number" inputMode="decimal" min="0" max={share} step="any" value={hold} onChange={(e) => { setHold(e.target.value); fill('retention', { hold: e.target.value }); }} />
                    </div>
                    <div className="pf-f">
                      <label htmlFor="pp-hold-m">Months held after completion</label>
                      <input id="pp-hold-m" type="number" inputMode="numeric" min="0" max="120" step="1" value={holdMonths} onChange={(e) => { setHoldMonths(e.target.value); fill('retention', { holdMonths: e.target.value }); }} />
                    </div>
                  </div>
                )}
                {template === 'monthly' && (
                  <div className="pf-2">
                    <div className="pf-f">
                      <label htmlFor="pp-months">Number of months</label>
                      <input id="pp-months" type="number" inputMode="numeric" min="1" max="60" step="1" value={months} onChange={(e) => { setMonths(e.target.value); fill('monthly', { months: e.target.value }); }} />
                    </div>
                    <div className="pf-f">
                      <label htmlFor="pp-start">First payment date</label>
                      <input id="pp-start" type="date" value={start} onChange={(e) => { setStart(e.target.value); fill('monthly', { start: e.target.value }); }} />
                    </div>
                  </div>
                )}
                {running ? (
                  <p className="pf-note"><i className="ri-information-line" aria-hidden></i>No split is fixed now. Each time work is measured, certify that period. The periods together cannot pass 100%.</p>
                ) : (
                  <>
                    <div className="pp-rows">
                      {rows.map((row, i) => (
                        <div key={i} className="pp-row pf-f">
                          <input aria-label={`Payment ${i + 1} name`} placeholder="Name" maxLength={120} value={row.label} onChange={(e) => edit(i, { label: e.target.value })} />
                          <div className="pp-pct"><input aria-label={`${row.label || `Payment ${i + 1}`} percentage`} type="number" inputMode="decimal" min="0" step="any" value={row.percent} onChange={(e) => edit(i, { percent: e.target.value })} /><span aria-hidden>%</span></div>
                          <select aria-label={`When ${row.label || `payment ${i + 1}`} is paid`} value={row.dueOn} onChange={(e) => edit(i, { dueOn: e.target.value as Draft['dueOn'] })}>
                            <option value="advance">Before goods arrive</option>
                            {po.needsGrn && <option value="after_grn">After all goods</option>}
                            {po.needsGrn && <option value="delivery">On delivery number</option>}
                            <option value="progress">{po.needsGrn ? 'At a quantity %' : 'When work % is certified'}</option>
                            <option value="date">On a date</option>
                            <option value="retention">Retention</option>
                            <option value="milestone">When a step is done</option>
                          </select>
                          {row.dueOn === 'date' ? <input aria-label={`Date for ${row.label || `payment ${i + 1}`}`} type="date" value={row.dueDate} onChange={(e) => edit(i, { dueDate: e.target.value })} /> : null}
                          {row.dueOn === 'delivery' ? <input aria-label={`Delivery number for ${row.label || `payment ${i + 1}`}`} type="number" min="1" step="1" placeholder="No." value={row.trigger} onChange={(e) => edit(i, { trigger: e.target.value })} /> : null}
                          {row.dueOn === 'progress' ? <input aria-label={`Quantity percent for ${row.label || `payment ${i + 1}`}`} type="number" min="1" max="100" step="any" placeholder="%" value={row.trigger} onChange={(e) => edit(i, { trigger: e.target.value })} /> : null}
                          {row.dueOn === 'retention' ? <input aria-label={`Months ${row.label || `payment ${i + 1}`} is held`} type="number" min="0" max="120" step="1" placeholder="Months" value={row.trigger} onChange={(e) => edit(i, { trigger: e.target.value })} /> : null}
                          {!['date', 'delivery', 'progress', 'retention'].includes(row.dueOn) ? <span className="pp-nodate" /> : null}
                          <b>{money(Math.round(amountOf(row, i) * 100) / 100)}</b>
                          <button type="button" className="rfx-act danger" aria-label={`Remove ${row.label || `payment ${i + 1}`}`} disabled={rows.length === 1} onClick={() => { setRows((l) => l.filter((_, k) => k !== i)); setTemplate('own'); }}><i className="ri-delete-bin-line" aria-hidden></i></button>
                        </div>
                      ))}
                    </div>
                    <div className="pp-sum">
                      <button type="button" className="tfx-btn secondary sm" onClick={() => { setRows((l) => [...l, blank(po.needsGrn ? 'after_grn' : 'milestone', String(Math.max(0, Math.round((share - sum) * 1000) / 1000)))]); setTemplate('own'); }}>
                        <i className="ri-add-line" aria-hidden></i> Add payment
                      </button>
                      <p className={fits ? undefined : 'bad'} role="status">Total {fits ? '100%' : `${total}%, it has to be 100%`}</p>
                    </div>
                  </>
                )}
                {rows.some((r) => r.dueOn === 'advance') && po.needsGrn && <p className="pf-note orange"><i className="ri-information-line" aria-hidden></i>Goods can be received on the GRN page only after the advance is paid. The advance can be set as soon as the PO is signed.</p>}
              </>
            )}
            {error ? <p className="pf-note red" role="alert"><i className="ri-error-warning-line" aria-hidden></i>{error}</p> : null}
          </div>
          <div className="pf-form-f">
            {po && (po.plan.length > 0 || po.paymentMode === 'running') && !kept.length && <button type="button" className="tfx-btn mfx-danger mr-auto" disabled={saving} onClick={() => void save([], 'fixed')}>Remove plan</button>}
            <button type="button" className="tfx-btn secondary" disabled={saving} onClick={onClose}>Cancel</button>
            <button type="submit" className="tfx-btn primary" disabled={saving || !po}>{saving ? 'Saving…' : 'Save plan'}</button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

/** One measured period on an order that is billed as the work is certified. */
export function RunningBillDialog({ ledger, onClose, onSaved }: { ledger: PoLedger; onClose: () => void; onSaved: (message: string) => void }) {
  const used = Math.round(ledger.plan.reduce((t, s) => t + s.percent, 0) * 100) / 100;
  const left = Math.max(0, Math.round((100 - used) * 1000) / 1000);
  const [label, setLabel] = useState('');
  const [percent, setPercent] = useState(String(left));
  const [date, setDate] = useState(isoToday());
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const base = Math.max(0, ledger.total - ledger.closedValue);
  const amount = base > 0 ? (base * (Number(percent) || 0)) / 100 : 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!label.trim()) return setError('Name this period, for example March 2026');
    if (!(Number(percent) > 0)) return setError('Enter the percentage certified this period');
    if (Number(percent) > left + 0.1) return setError(`Only ${left}% is left to certify`);
    if (!date) return setError('Choose the date of this bill');
    setSaving(true);
    setError('');
    try {
      const res = await accountsApi.certifyRunningBill(ledger.poId, { label: label.trim(), percent: Number(percent), date });
      onSaved(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save. Please try again.');
      setSaving(false);
    }
  };

  return createPortal(
    <div className="pf-ov">
      <div className="pf-modal" role="dialog" aria-modal="true" aria-labelledby="rb-title">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h2 id="rb-title">Certify this period</h2>
            <p>{ledger.poNumber} · {left}% still open</p>
          </div>
          <button type="button" className="pf-x" aria-label="Close" disabled={saving} onClick={onClose}><i className="ri-close-line" aria-hidden></i></button>
        </div>
        <form className="pf-form" onSubmit={(e) => void submit(e)} noValidate>
          <div className="pf-form-b">
            <div className="pf-f">
              <label htmlFor="rb-name">Period</label>
              <input id="rb-name" maxLength={120} placeholder="March 2026" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <div className="pf-2">
              <div className="pf-f">
                <label htmlFor="rb-pct">Certified this period, in %</label>
                <input id="rb-pct" type="number" inputMode="decimal" min="0" max={left} step="any" value={percent} onChange={(e) => setPercent(e.target.value)} />
              </div>
              <div className="pf-f">
                <label htmlFor="rb-date">Bill date</label>
                <input id="rb-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </div>
            </div>
            <p className="pf-note"><i className="ri-information-line" aria-hidden></i>This opens an invoice for {money(Math.round(amount * 100) / 100)}.</p>
            {error ? <p className="pf-note red" role="alert"><i className="ri-error-warning-line" aria-hidden></i>{error}</p> : null}
          </div>
          <div className="pf-form-f">
            <button type="button" className="tfx-btn secondary" disabled={saving} onClick={onClose}>Cancel</button>
            <button type="submit" className="tfx-btn primary" disabled={saving}>{saving ? 'Saving…' : 'Certify'}</button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
