import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import '../../styles/purchase-flow.css';

/** The road from delivery to payment, shown the same way on every page of it. */
const STEPS = [
  { key: 'grn', label: 'GRN', hint: 'Goods arrive', icon: 'ri-truck-line', paths: ['/grn'] },
  { key: 'invoice', label: 'Invoice', hint: 'Add vendor bill', icon: 'ri-file-upload-line', paths: ['/requester/vendor-invoice', '/scm/vendor-invoice'] },
  { key: 'match', label: '3-Way Match', hint: 'Check PO, GRN, bill', icon: 'ri-scales-3-line', paths: ['/accounts/invoice-verification'] },
  { key: 'approve', label: 'Approval', hint: 'Manager decides', icon: 'ri-shield-check-line', paths: ['/accounts/scm-payment-approval'] },
  { key: 'pay', label: 'Payment', hint: 'Pay and add proof', icon: 'ri-bank-card-line', paths: ['/accounts/payment'] },
] as const;

export type FlowStep = (typeof STEPS)[number]['key'];

/** Path of a step's page when this user has it in their menu. */
export function useFlowPath() {
  const { user } = useAuth();
  const mine = new Set((user?.navigation || []).map((item) => item.path));
  return (step: FlowStep) => STEPS.find((s) => s.key === step)?.paths.find((p) => mine.has(p));
}

export function FlowBar({ current }: { current: FlowStep }) {
  const pathOf = useFlowPath();
  const bar = useRef<HTMLElement>(null);

  // On a phone the bar scrolls sideways: bring the current step into view.
  useEffect(() => {
    const el = bar.current;
    const now = el?.querySelector<HTMLElement>('[aria-current]');
    if (el && now) el.scrollLeft = now.offsetLeft - (el.clientWidth - now.offsetWidth) / 2;
  }, [current]);

  return (
    <nav ref={bar} className="pf-bar" aria-label="From delivery to payment">
      {STEPS.map((step) => {
        const now = step.key === current;
        const path = now ? undefined : pathOf(step.key);
        const body = (
          <>
            <i className={step.icon} aria-hidden></i>
            <span className="min-w-0">
              <b>{step.label}</b>
              <small>{step.hint}</small>
            </span>
          </>
        );
        return path ? (
          <Link key={step.key} to={path} className="pf-step">{body}</Link>
        ) : (
          <div key={step.key} className={`pf-step ${now ? 'now' : ''}`} aria-current={now ? 'page' : undefined}>{body}</div>
        );
      })}
    </nav>
  );
}

type Progress = { at: FlowStep | 'done'; stop?: boolean; next: string };

/** Where a record stands and what has to happen next. */
export function flowProgress({
  invoiceStatus,
  grnRejected,
  hasInvoiceFile,
  partPaid,
}: {
  /** Raw invoice status; empty while there is no invoice yet. */
  invoiceStatus?: string | null;
  grnRejected?: boolean;
  hasInvoiceFile?: boolean;
  partPaid?: boolean;
}): Progress {
  if (invoiceStatus === 'paid') return { at: 'done', next: 'This invoice is paid.' };
  if (grnRejected) {
    return { at: 'grn', stop: true, next: 'GRN is rejected. Record the replacement goods on the GRN page to continue.' };
  }
  switch (invoiceStatus) {
    case 'awaiting_upload':
      return hasInvoiceFile
        ? { at: 'match', next: 'Accounts checks the invoice and sends it to the manager.' }
        : { at: 'invoice', next: 'Add the vendor invoice, or email the vendor a link to upload it.' };
    case 'discrepancy':
      return { at: 'invoice', stop: true, next: 'Invoice was sent back. Upload the corrected invoice.' };
    case 'pending_verification':
      return { at: 'match', next: 'Accounts checks the invoice and sends it to the manager.' };
    case 'on_hold':
      return { at: 'match', stop: true, next: 'On hold. Send it to the manager when it is cleared, or replace the invoice.' };
    case 'pending_manager_approval':
      return { at: 'approve', next: 'Manager approves the payment or sends the invoice back.' };
    case 'approved_for_payment':
      return { at: 'pay', next: partPaid ? 'Part is paid. Pay the rest and upload the proof.' : 'Pay the vendor and upload the payment proof.' };
    default:
      return { at: 'grn', next: 'Record the goods that arrived.' };
  }
}

export function RecordFlow({ progress, needsGrn = true }: { progress: Progress; needsGrn?: boolean }) {
  const steps = STEPS.filter((s) => needsGrn || s.key !== 'grn');
  const at = progress.at === 'done' ? steps.length : steps.findIndex((s) => s.key === progress.at);
  return (
    <div className="pf-track">
      <ol>
        {steps.map((step, i) => {
          const state = i < at ? 'done' : i === at ? (progress.stop ? 'stop' : 'now') : '';
          return (
            <li key={step.key} className={state} aria-current={i === at ? 'step' : undefined}>
              <i className={state === 'done' ? 'ri-check-line' : state === 'stop' ? 'ri-error-warning-line' : undefined} aria-hidden>
                {state === 'done' || state === 'stop' ? null : i + 1}
              </i>
              {step.label}
            </li>
          );
        })}
      </ol>
      <p className={`pf-next ${progress.stop ? 'stop' : ''}`}>
        <b>{progress.at === 'done' ? 'Completed' : 'Next step'}</b>
        {progress.next}
      </p>
    </div>
  );
}
