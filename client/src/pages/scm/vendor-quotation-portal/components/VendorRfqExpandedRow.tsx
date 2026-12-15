import { useState, type CSSProperties } from 'react';
import type { VendorRFQItem } from '../../../../mocks/vendor-quotation-portal-data';
import '../../../../styles/dashboard-fx.css';
import '../../../../styles/po-workspace.css';

interface Props {
  rfq: VendorRFQItem;
  colSpan?: number;
  /** Card layout (phones) — no table row wrapper */
  embedded?: boolean;
  onQuote?: () => void;
}

const formatCurrency = (amount: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(amount);

function fieldTone(label: string): string {
  const l = label.toLowerCase();
  if (l.includes('priority') || l.includes('due')) return 'red';
  if (l.includes('buyer') || l.includes('department')) return 'orange';
  if (l.includes('quoted') || l.includes('value') || l.includes('round')) return 'green';
  if (l.includes('company') || l.includes('rfq')) return 'violet';
  return 'teal';
}

function fieldIcon(label: string): string {
  const l = label.toLowerCase();
  if (l.includes('rfq') || l.includes('pr number')) return 'ri-hashtag';
  if (l.includes('buyer')) return 'ri-user-3-line';
  if (l.includes('department')) return 'ri-team-line';
  if (l.includes('company')) return 'ri-building-2-line';
  if (l.includes('date') || l.includes('due') || l.includes('issued') || l.includes('delivery')) return 'ri-calendar-event-line';
  if (l.includes('priority')) return 'ri-flag-2-line';
  if (l.includes('round')) return 'ri-loop-left-line';
  if (l.includes('value') || l.includes('quoted')) return 'ri-money-rupee-circle-line';
  return 'ri-information-line';
}

export default function VendorRfqExpandedRow({ rfq, colSpan = 11, embedded = false, onQuote }: Props) {
  const [tab, setTab] = useState<'details' | 'items' | 'history'>('details');
  const canSubmit = rfq.status === 'Pending Quote' || rfq.status === 'Re-quote Requested';

  const tabs = [
    { key: 'details' as const, label: 'PR Details', icon: 'ri-information-line' },
    { key: 'items' as const, label: 'Line Items', icon: 'ri-list-check-2', count: rfq.lineItems.length },
    { key: 'history' as const, label: 'Quote History', icon: 'ri-history-line', count: rfq.quoteHistory.length },
  ];

  const details: Array<[string, string]> = [
    ['RFQ Number', rfq.rfqNumber],
    ['PR Number', rfq.prNumber],
    ['Buyer', rfq.buyerName],
    ['Department', rfq.buyerDepartment],
    ['Company', rfq.company],
    ['Issued', rfq.issuedDate],
    ['Quote Due', rfq.dueDate],
    ['Delivery By', rfq.requiredDeliveryDate],
    ['Priority', rfq.priority],
    ['Round', `Q${rfq.currentRound}`],
    ['Est. Value', formatCurrency(rfq.estimatedValue)],
    ['Quoted', rfq.quotedValue ? formatCurrency(rfq.quotedValue) : '—'],
  ];

  const panel = (
    <div className="xfx-card relative box-border w-full max-w-full overflow-hidden">
      <div className="xfx-top relative">
        <div className="xfx-art" aria-hidden="true" />
        <div className="xfx-head relative z-[1] flex flex-wrap items-start justify-between gap-3 px-4 pb-3 pt-5 sm:px-6">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <span className="xfx-head-ic">
              <i className="ri-file-list-3-line" aria-hidden />
            </span>
            <div className="min-w-0">
              <span className="xfx-docno">{rfq.rfqNumber}</span>
              <p className="xfx-title mt-2 font-bold text-slate-900" title={rfq.prTitle}>
                {rfq.prTitle}
              </p>
              <p className="text-xs text-slate-500">
                {rfq.prNumber} · {rfq.buyerName}
              </p>
              <div className="xfx-stats">
                {[
                  { label: 'Est. Value', value: formatCurrency(rfq.estimatedValue), icon: 'ri-money-rupee-circle-line' },
                  { label: 'Items', value: String(rfq.lineItems.length), icon: 'ri-list-check-2' },
                  { label: 'Due', value: rfq.dueDate, icon: 'ri-calendar-event-line' },
                  { label: 'Round', value: `Q${rfq.currentRound}`, icon: 'ri-loop-left-line' },
                ].map((st, i) => (
                  <div key={st.label} className="xfx-stat" style={{ '--i': i } as CSSProperties} title={st.value}>
                    <span className="xfx-stat-ic">
                      <i className={st.icon} aria-hidden />
                    </span>
                    <div className="min-w-0">
                      <small>{st.label}</small>
                      <b>{st.value}</b>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {canSubmit && onQuote ? (
              <button type="button" onClick={onQuote} className="xfx-hbtn">
                <i className="ri-send-plane-line" aria-hidden />
                Submit Quote
              </button>
            ) : null}
            <span className="xfx-hbtn status">
              <i className="xfx-live" aria-hidden />
              {rfq.status}
            </span>
          </div>
        </div>
        <div className="relative z-[1] px-4 pb-4 sm:px-6">
          <div className="xfx-tabs inline-flex max-w-full flex-wrap gap-1">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                className={`tfx-tab xfx-tab${tab === t.key ? ' is-active' : ''}`}
              >
                <i className={t.icon}></i>
                {t.label}
                {t.count ? <span className="tfx-cnt">{t.count}</span> : null}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="xfx-body relative z-[1] max-w-full overflow-visible">
        {tab === 'details' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {details.map(([label, value], index) => (
                <div key={label} className={`xfx-field tone-${fieldTone(label)}`} style={{ '--i': index } as CSSProperties}>
                  <span className="xfx-field-ic">
                    <i className={fieldIcon(label)} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="xfx-label">{label}</p>
                    <div className="xfx-value">{value || '—'}</div>
                  </div>
                </div>
              ))}
            </div>
            {rfq.specialInstructions ? (
              <div className="xfx-hl tone-notes min-h-[100px]">
                <span className="xfx-hl-ic">
                  <i className="ri-sticky-note-line" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="xfx-label">Special Instructions</p>
                  <p className="xfx-content mt-1.5 break-words whitespace-pre-wrap">{rfq.specialInstructions}</p>
                </div>
              </div>
            ) : null}
            {rfq.terms ? (
              <div className="xfx-hl tone-address min-h-[100px]">
                <span className="xfx-hl-ic">
                  <i className="ri-file-list-3-line" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="xfx-label">Terms</p>
                  <p className="xfx-content mt-1.5 break-words whitespace-pre-wrap">{rfq.terms}</p>
                </div>
              </div>
            ) : null}
          </div>
        )}

        {tab === 'items' && (
          <div className="w-full min-w-0 overflow-x-auto">
            <table className="xfx-items w-full min-w-[680px] text-sm">
              <thead>
                <tr>
                  <th className="px-3 py-2.5 text-left">#</th>
                  <th className="px-3 py-2.5 text-left">Description</th>
                  <th className="px-3 py-2.5 text-left">Specifications</th>
                  <th className="px-3 py-2.5 text-center">Qty</th>
                  <th className="px-3 py-2.5 text-right">Est. Unit</th>
                  <th className="px-3 py-2.5 text-right">Est. Total</th>
                </tr>
              </thead>
              <tbody>
                {rfq.lineItems.map((item, idx) => (
                  <tr key={item.id} style={{ '--i': idx } as CSSProperties}>
                    <td className="px-3 py-2.5">{idx + 1}</td>
                    <td className="px-3 py-2.5">
                      <p className="font-medium text-slate-900">{item.description}</p>
                      <p className="text-xs text-slate-400">{item.category}</p>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-slate-600">{item.specifications}</td>
                    <td className="px-3 py-2.5 text-center tabular-nums">
                      {item.quantity} <span className="text-xs text-slate-400">{item.unit}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{formatCurrency(item.estimatedUnitPrice)}</td>
                    <td className="px-3 py-2.5 text-right font-semibold tabular-nums">
                      {formatCurrency(item.estimatedUnitPrice * item.quantity)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'history' && (
          <div className="space-y-3">
            {rfq.quoteHistory.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-500">No quote history yet.</p>
            ) : (
              rfq.quoteHistory.map((h) => (
                <div key={h.round} className="xfx-field tone-teal">
                  <span className="xfx-field-ic">
                    <i className="ri-history-line" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="xfx-label">Round Q{h.round}</p>
                    <p className="xfx-value">
                      {formatCurrency(h.totalAmount)} · {h.leadTimeDays} days · {h.paymentTerms}
                    </p>
                    <p className="mt-1 text-xs capitalize text-slate-500">
                      {h.submittedDate} · {h.status.replace(/-/g, ' ')}
                    </p>
                    {h.rejectionReason ? (
                      <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{h.rejectionReason}</p>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );

  if (embedded) return panel;

  return (
    <tr>
      <td colSpan={colSpan} className="max-w-0 bg-transparent p-0 align-top">
        <div className="box-border w-full max-w-full overflow-x-hidden px-2 py-2 sm:px-3">
          {panel}
        </div>
      </td>
    </tr>
  );
}
