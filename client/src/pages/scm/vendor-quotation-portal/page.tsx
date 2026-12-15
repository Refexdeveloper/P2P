import { Fragment, useState, useMemo, type CSSProperties } from 'react';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import AnimatedKpiCard, { type KpiVariant } from '../../../components/feature/AnimatedKpiCard';
import { vendorRFQData, type VendorRFQItem, type RFQItemStatus } from '../../../mocks/vendor-quotation-portal-data';
import '../../../styles/dashboard-fx.css';
import PRDetailModal from './components/PRDetailModal';
import QuoteSubmitModal from './components/QuoteSubmitModal';
import VendorRfqExpandedRow from './components/VendorRfqExpandedRow';

const formatCurrency = (amount: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(amount);

const statusConfig: Record<RFQItemStatus, { bg: string; text: string; icon: string }> = {
  'Pending Quote':      { bg: '#fef3c7', text: '#92400e', icon: 'ri-time-line' },
  'Re-quote Requested': { bg: '#fee2e2', text: '#991b1b', icon: 'ri-refresh-line' },
  'Quote Submitted':    { bg: '#dbeafe', text: '#1e40af', icon: 'ri-send-plane-line' },
  'Quote Accepted':     { bg: '#d1fae5', text: '#065f46', icon: 'ri-checkbox-circle-line' },
  'Quote Rejected':     { bg: '#fce7f3', text: '#9d174d', icon: 'ri-close-circle-line' },
  'Expired':            { bg: '#f1f5f9', text: '#475569', icon: 'ri-calendar-close-line' },
};

const priorityConfig = {
  High:   { bg: '#fee2e2', text: '#991b1b' },
  Medium: { bg: '#fef3c7', text: '#92400e' },
  Low:    { bg: '#f1f5f9', text: '#475569' },
};

const ALL_STATUSES: RFQItemStatus[] = [
  'Pending Quote', 'Re-quote Requested', 'Quote Submitted',
  'Quote Accepted', 'Quote Rejected', 'Expired',
];

export default function VendorQuotationPortalPage() {
  const [data, setData] = useState<VendorRFQItem[]>(vendorRFQData);
  const [detailRFQ, setDetailRFQ] = useState<VendorRFQItem | null>(null);
  const [submitModal, setSubmitModal] = useState<VendorRFQItem | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<RFQItemStatus | 'All'>('All');
  const [priorityFilter, setPriorityFilter] = useState<'All' | 'High' | 'Medium' | 'Low'>('All');
  const [successMsg, setSuccessMsg] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const stats = useMemo(() => ({
    total: data.length,
    pending: data.filter(r => r.status === 'Pending Quote').length,
    reQuote: data.filter(r => r.status === 'Re-quote Requested').length,
    submitted: data.filter(r => r.status === 'Quote Submitted').length,
    accepted: data.filter(r => r.status === 'Quote Accepted').length,
    totalValue: data.reduce((s, r) => s + (r.quotedValue || r.estimatedValue), 0),
  }), [data]);

  const filtered = useMemo(() => data.filter(r => {
    const q = searchQuery.toLowerCase();
    const matchSearch = !q ||
      r.rfqNumber.toLowerCase().includes(q) ||
      r.prNumber.toLowerCase().includes(q) ||
      r.prTitle.toLowerCase().includes(q) ||
      r.buyerDepartment.toLowerCase().includes(q);
    const matchStatus = statusFilter === 'All' || r.status === statusFilter;
    const matchPriority = priorityFilter === 'All' || r.priority === priorityFilter;
    return matchSearch && matchStatus && matchPriority;
  }), [data, searchQuery, statusFilter, priorityFilter]);

  // When user clicks "Upload Quotation" inside PR Detail modal
  const handleOpenUpload = (rfq: VendorRFQItem) => {
    setSubmitModal(rfq);
  };

  const handleSubmitQuote = (
    rfqId: string,
    quotedLines: { id: string; quotedUnitPrice: number; quantity: number }[],
    paymentTerms: string,
    _notes: string,
  ) => {
    const total = quotedLines.reduce((s, l) => s + l.quotedUnitPrice * l.quantity, 0);
    setData(prev => prev.map(r => {
      if (r.id !== rfqId) return r;
      const updatedLines = r.lineItems.map(li => {
        const ql = quotedLines.find(q => q.id === li.id);
        return ql ? { ...li, quotedUnitPrice: ql.quotedUnitPrice, quotedTotal: ql.quotedUnitPrice * li.quantity } : li;
      });
      const newRound = {
        round: r.currentRound,
        submittedDate: new Date().toISOString().slice(0, 10),
        totalAmount: total,
        leadTimeDays: 14,
        paymentTerms,
        status: 'rejected' as const,
      };
      return {
        ...r,
        status: 'Quote Submitted' as RFQItemStatus,
        quotedValue: total,
        lineItems: updatedLines,
        quoteHistory: [...r.quoteHistory, newRound],
        reQuoteReason: undefined,
        reQuoteFields: undefined,
      };
    }));
    setSubmitModal(null);
    setDetailRFQ(null);
    setSuccessMsg('Quotation submitted successfully! The buyer will review and respond shortly.');
    setTimeout(() => setSuccessMsg(''), 4500);
  };

  const kpiCards: Array<{
    label: string;
    value: number;
    sub: string;
    variant: KpiVariant;
    icon: string;
    displayValue?: string;
    footText?: string;
    onClick: () => void;
  }> = [
    { label: 'Total RFQs', value: stats.total, sub: 'All open requests', variant: 'all', icon: 'ri-file-list-3-line', onClick: () => setStatusFilter('All') },
    { label: 'Pending Quote', value: stats.pending, sub: 'Waiting for your price', variant: 'pending_approval', icon: 'ri-time-line', onClick: () => setStatusFilter('Pending Quote') },
    { label: 'Re-quote', value: stats.reQuote, sub: 'Buyer asked again', variant: 'returned', icon: 'ri-refresh-line', onClick: () => setStatusFilter('Re-quote Requested') },
    { label: 'Submitted', value: stats.submitted, sub: 'Sent to the buyer', variant: 'draft', icon: 'ri-send-plane-line', onClick: () => setStatusFilter('Quote Submitted') },
    { label: 'Accepted', value: stats.accepted, sub: 'Won quotations', variant: 'approved', icon: 'ri-checkbox-circle-line', onClick: () => setStatusFilter('Quote Accepted') },
    { label: 'Quote Value', value: stats.total, sub: 'Quoted or estimated', variant: 'payments', icon: 'ri-money-rupee-circle-line', displayValue: formatCurrency(stats.totalValue), footText: 'Across all RFQs', onClick: () => setStatusFilter('All') },
  ];

  const renderActions = (rfq: VendorRFQItem, canSubmit: boolean) =>
    canSubmit ? (
      <button type="button" onClick={() => setDetailRFQ(rfq)} className="tfx-btn primary sm">
        <i className="ri-eye-line"></i>
        View & Quote
      </button>
    ) : (
      <button type="button" onClick={() => setDetailRFQ(rfq)} className="tfx-btn secondary sm">
        <i className="ri-eye-line"></i>
        View
      </button>
    );

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
        <section className="tfx-hero">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="tfx-hi">Vendor portal</div>
            <h1>
              <span className="tfx-shimmer">Quotation Portal</span>
            </h1>
            <p>
              Open a request, check the lines, and send your price
              <span className="tfx-role-inline"> · Vendor</span>
            </p>
          </div>
          {(stats.pending + stats.reQuote) > 0 && (
            <div className="tfx-period">
              <p className="tfx-period-lbl">Action required</p>
              <div className="flex items-center gap-3 px-1 pb-1">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-rose-50 text-rose-600">
                  <i className="ri-error-warning-line text-xl" aria-hidden />
                </span>
                <p className="text-lg font-extrabold tabular-nums text-slate-900">
                  {stats.pending + stats.reQuote}
                </p>
              </div>
            </div>
          )}
        </section>

        <div className="space-y-4 p-2 pb-8 pt-0 sm:p-3 sm:pt-0 lg:p-6 lg:pt-0">
          {successMsg && (
            <div className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
              <i className="ri-checkbox-circle-fill text-xl text-emerald-600"></i>
              <p className="text-sm font-semibold text-emerald-800">{successMsg}</p>
            </div>
          )}

          <section className="tfx-kpis">
            <div className="grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
              {kpiCards.map((card, i) => (
                <AnimatedKpiCard
                  key={card.label}
                  title={card.label}
                  value={card.displayValue ? 0 : card.value}
                  displayValue={card.displayValue}
                  variant={card.variant}
                  index={i}
                  total={Math.max(stats.total, 1)}
                  subtitle={card.sub}
                  live={card.value > 0 && card.label !== 'Quote Value'}
                  fallbackIcon={card.icon}
                  footText={card.footText}
                  selected={
                    (card.label === 'Total RFQs' && statusFilter === 'All') ||
                    (card.label === 'Pending Quote' && statusFilter === 'Pending Quote') ||
                    (card.label === 'Re-quote' && statusFilter === 'Re-quote Requested') ||
                    (card.label === 'Submitted' && statusFilter === 'Quote Submitted') ||
                    (card.label === 'Accepted' && statusFilter === 'Quote Accepted')
                  }
                  toastText={null}
                  onClick={card.onClick}
                />
              ))}
            </div>
          </section>

          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white px-4 py-4 sm:px-5">
            <div className="flex flex-col gap-3">
              <div className="relative min-w-0">
                <i className="ri-search-line absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"></i>
                <input
                  type="text"
                  placeholder="Search RFQ no., PR no., title..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="tfx-input h-11 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Status</span>
                {(['All', ...ALL_STATUSES] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStatusFilter(s)}
                    className={`tfx-tab inline-flex h-9 cursor-pointer items-center rounded-xl px-3 text-xs font-semibold ${
                      statusFilter === s ? 'is-active border border-transparent text-white' : 'border border-transparent bg-white text-slate-600'
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Priority</span>
                {(['All', 'High', 'Medium', 'Low'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPriorityFilter(p)}
                    className={`tfx-tab inline-flex h-9 cursor-pointer items-center rounded-xl px-3 text-xs font-semibold ${
                      priorityFilter === p ? 'is-active border border-transparent text-white' : 'border border-transparent bg-white text-slate-600'
                    }`}
                  >
                    {p}
                  </button>
                ))}
                <p className="ml-auto text-xs text-slate-400">{filtered.length} of {data.length}</p>
              </div>
            </div>
          </div>

          <div className="space-y-3 md:hidden">
            {filtered.length === 0 && (
              <div className="tfx-panel rounded-2xl px-4 py-10 text-center text-sm text-slate-400">
                No RFQs match your filters
              </div>
            )}
            {filtered.map((rfq) => {
              const sc = statusConfig[rfq.status];
              const canSubmit = rfq.status === 'Pending Quote' || rfq.status === 'Re-quote Requested';
              const open = expandedId === rfq.id;
              return (
                <div key={rfq.id} className="tfx-panel overflow-hidden rounded-2xl border border-white/70 bg-white">
                  <button
                    type="button"
                    onClick={() => setExpandedId(open ? null : rfq.id)}
                    className="flex w-full cursor-pointer items-start gap-3 px-4 py-3 text-left"
                  >
                    <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#e6f6f8] text-[#0f6b7a]">
                      <i className={`ri-arrow-${open ? 'down' : 'right'}-s-line`} aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-bold text-[#0f6b7a]">{rfq.rfqNumber}</span>
                      <span className="mt-0.5 block truncate text-sm font-semibold text-slate-800">{rfq.prTitle}</span>
                      <span className="mt-1 block text-xs text-slate-500">{rfq.prNumber} · {rfq.buyerName}</span>
                    </span>
                    <span className="shrink-0 rounded-full px-2 py-1 text-[11px] font-semibold" style={{ background: sc.bg, color: sc.text }}>
                      {rfq.status}
                    </span>
                  </button>
                  <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3">
                    <p className="text-sm font-bold tabular-nums text-slate-900">{formatCurrency(rfq.estimatedValue)}</p>
                    {renderActions(rfq, canSubmit)}
                  </div>
                  {open && (
                    <div className="border-t border-slate-100 p-2">
                      <VendorRfqExpandedRow rfq={rfq} embedded onQuote={() => setDetailRFQ(rfq)} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="tfx-panel relative hidden overflow-hidden rounded-2xl border border-white/70 bg-white md:block">
            <div className="overflow-x-auto px-3 pb-4 pt-2">
            <table className="rfx-table w-full min-w-[1080px] border-separate border-spacing-x-0 border-spacing-y-2.5 text-sm">
              <thead>
                <tr>
                  {['RFQ / PR', 'Description', 'Buyer', 'Priority', 'Due', 'Round', 'Est. Value', 'Quoted', 'Status', 'Action'].map((h) => (
                    <th
                      key={h}
                      className={`tfx-th px-3 py-3 text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-500 ${
                        h === 'Est. Value' || h === 'Quoted' || h === 'Action' ? 'text-right' : h === 'Priority' || h === 'Due' || h === 'Round' || h === 'Status' ? 'text-center' : 'text-left'
                      }`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-5 py-16 text-center text-sm text-slate-400">
                      No RFQs match your filters
                    </td>
                  </tr>
                )}
                {filtered.map((rfq, idx) => {
                  const sc = statusConfig[rfq.status];
                  const pc = priorityConfig[rfq.priority];
                  const canSubmit = rfq.status === 'Pending Quote' || rfq.status === 'Re-quote Requested';
                  const open = expandedId === rfq.id;
                  return (
                    <Fragment key={rfq.id}>
                      <tr
                        className={`rfx-row cursor-pointer ${rfq.priority === 'High' ? 'tone-red' : rfq.priority === 'Medium' ? 'tone-orange' : 'tone-teal'}`}
                        style={{ '--r': idx } as CSSProperties}
                        onClick={() => setExpandedId(open ? null : rfq.id)}
                      >
                        <td className="pl-5 pr-3">
                          <p className="rfx-prno">{rfq.rfqNumber}</p>
                          <p className="mt-0.5 text-xs text-slate-500">{rfq.prNumber}</p>
                        </td>
                        <td className="px-3">
                          <p className="truncate font-semibold text-slate-800">{rfq.prTitle}</p>
                          <p className="text-xs text-slate-400">{rfq.lineItems.length} items</p>
                        </td>
                        <td className="px-3">
                          <p className="font-medium text-slate-800">{rfq.buyerName}</p>
                          <p className="text-xs text-slate-400">{rfq.buyerDepartment}</p>
                        </td>
                        <td className="px-3 text-center">
                          <span className="rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: pc.bg, color: pc.text }}>{rfq.priority}</span>
                        </td>
                        <td className={`px-3 text-center text-sm font-semibold ${canSubmit ? 'text-rose-600' : 'text-slate-600'}`}>{rfq.dueDate}</td>
                        <td className="px-3 text-center">
                          <span className="rounded-full bg-[#e6f6f8] px-2.5 py-1 text-xs font-bold text-[#0f6b7a]">Q{rfq.currentRound}</span>
                        </td>
                        <td className="px-3 text-right tabular-nums text-slate-600">{formatCurrency(rfq.estimatedValue)}</td>
                        <td className="px-3 text-right font-bold tabular-nums text-[#0f6b7a]">{rfq.quotedValue ? formatCurrency(rfq.quotedValue) : '—'}</td>
                        <td className="px-3 text-center">
                          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: sc.bg, color: sc.text }}>
                            <i className={sc.icon}></i>
                            {rfq.status}
                          </span>
                        </td>
                        <td className="pl-3 pr-5 text-right" onClick={(e) => e.stopPropagation()}>
                          {renderActions(rfq, canSubmit)}
                        </td>
                      </tr>
                      {open && (
                        <VendorRfqExpandedRow rfq={rfq} colSpan={10} onQuote={() => setDetailRFQ(rfq)} />
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            </div>
          </div>
        </div>

        {/* PR Detail Modal */}
        {detailRFQ && (
          <PRDetailModal
            rfq={detailRFQ}
            onClose={() => setDetailRFQ(null)}
            onUploadQuotation={rfq => handleOpenUpload(rfq)}
          />
        )}

        {/* Quote Submit Modal */}
        {submitModal && (
          <QuoteSubmitModal
            rfq={submitModal}
            onClose={() => setSubmitModal(null)}
            onSubmit={handleSubmitQuote}
          />
        )}
      </div>
    </DashboardLayout>
  );
}
