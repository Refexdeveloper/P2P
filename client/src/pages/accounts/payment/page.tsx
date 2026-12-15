import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import { FlowBar } from '../../../components/feature/PurchaseFlow';
import { useAuth } from '../../../contexts/AuthContext';
import type { InvoiceData } from '../../../mocks/invoice-data';
import { accountsApi, fileToAttachmentPayload } from '../../../services/api';
import { mapApiInvoice } from '../mapInvoice';
import InvoiceActionModal from '../invoice-verification/components/InvoiceActionModal';
import PaymentStatsCards from './components/PaymentStatsCards';
import PaymentTable from './components/PaymentTable';
import PoAccountsTable, { PO_TABS, matchesPoFilter, type PoFilter } from './components/PoAccountsTable';
import { usePurchaseActions } from '../../../components/feature/usePurchaseActions';
import type { PoLedger } from '../../../components/feature/PoLedger';
import UploadPaymentModal, { type PaymentData } from './components/UploadPaymentModal';
import { matchesPaymentFilter, type PaymentFilter } from './paymentStatus';
import '../../../styles/dashboard-fx.css';
import '../../../styles/match-fx.css';

const TABS: Array<[PaymentFilter, string]> = [
  ['all', 'All'],
  ['due', 'To pay'],
  ['part', 'Part paid'],
  ['overdue', 'Overdue'],
  ['paid', 'Paid'],
];

export default function PaymentPage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const linked = searchParams.get('q') || '';
  const canDecide = ['Accounts Manager', 'Super Admin', 'SCM Manager'].includes(user?.role || '');
  const [invoices, setInvoices] = useState<InvoiceData[]>([]);
  const [pos, setPos] = useState<PoLedger[]>([]);
  const [view, setView] = useState<'invoices' | 'pos'>(searchParams.get('view') === 'po' ? 'pos' : 'invoices');
  const [poFilter, setPoFilter] = useState<PoFilter>('all');
  const [loading, setLoading] = useState(true);
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const [filter, setFilter] = useState<PaymentFilter>(linked ? 'all' : 'due');
  const [search, setSearch] = useState(linked);
  const [paying, setPaying] = useState<InvoiceData | null>(null);
  const [sendingBack, setSendingBack] = useState<InvoiceData | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, poRes] = await Promise.all([accountsApi.listInvoices(true), accountsApi.listPoAccounts()]);
      const rows = ((res.data as Record<string, unknown>[]) || []).map(mapApiInvoice);
      setInvoices(rows);
      setPos(poRes.data || []);
      // Opened from another page's Pay link: show that invoice at once.
      if (linked) setExpandedRow((prev) => prev ?? rows.find((i) => i.invoiceNumber === linked)?.id ?? null);
    } catch (err) {
      setInvoices([]);
      setPos([]);
      showToast(err instanceof Error ? err.message : 'Failed to load payments');
    } finally {
      setLoading(false);
    }
  }, [linked]);

  useEffect(() => {
    void load();
  }, [load]);

  const { ask, dialog } = usePurchaseActions((message) => {
    showToast(message);
    void load();
  });
  const actions = { ask, manager: ['Accounts Manager', 'Super Admin'].includes(user?.role || '') };

  const q = search.trim().toLowerCase();
  const filtered = invoices.filter(
    (inv) =>
      matchesPaymentFilter(inv, filter) &&
      (!q || [inv.invoiceNumber, inv.vendor, inv.poNumber, inv.grnNumber, inv.prId].some((text) => text.toLowerCase().includes(q)))
  );

  const filteredPos = pos.filter(
    (po) =>
      matchesPoFilter(po, poFilter) &&
      (!q ||
        [po.poNumber, po.vendor, po.prTitle, ...po.grns.map((g) => g.grnNumber), ...po.invoices.map((i) => i.invoiceNumber)].some((text) =>
          text.toLowerCase().includes(q)
        ))
  );
  const byPo = view === 'pos';
  const shown = byPo ? filteredPos : filtered;
  const all = byPo ? pos : invoices;
  const tabs = byPo
    ? PO_TABS.map(([key, label]) => ({ key, label, on: poFilter === key, count: pos.filter((po) => matchesPoFilter(po, key)).length, pick: () => setPoFilter(key) }))
    : TABS.map(([key, label]) => ({ key, label, on: filter === key, count: invoices.filter((inv) => matchesPaymentFilter(inv, key)).length, pick: () => setFilter(key) }));

  // Errors from both go back to the open popup, which shows them.
  const savePayment = async ({ receiptFile, ...payment }: PaymentData) => {
    if (!paying?.id) throw new Error('Invoice not found. Refresh the page and try again.');
    const proof = receiptFile ? await fileToAttachmentPayload(receiptFile) : null;
    const res = await accountsApi.uploadPayment(paying.id, { ...payment, fileName: proof?.fileName, fileData: proof?.data });
    setPaying(null);
    showToast(res.message);
    void load();
  };
  const sendBack = async (remarks: string) => {
    if (!sendingBack?.id) throw new Error('Invoice not found. Refresh the page and try again.');
    await accountsApi.managerApprove(sendingBack.id, 'reject', remarks);
    void load();
  };

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
        {toast && (
          <div role="status" className="fixed right-4 top-4 z-[60] rounded-xl bg-[#0b5361] px-4 py-3 text-sm text-white shadow-lg">{toast}</div>
        )}

        <section className="tfx-hero tfx-hero--plain">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="tfx-hi">Accounts</div>
            <h1><span className="tfx-shimmer">Payment</span></h1>
            <p>Record payments for approved invoices and keep the bank proof</p>
          </div>
        </section>

        <section className="tfx-kpis mb-4">
          <PaymentStatsCards invoices={invoices} filter={filter} onFilter={(key) => { setFilter(key); setView('invoices'); }} />
        </section>

        <div className="p-2 pb-6 pt-0 sm:p-3 sm:pt-0 lg:p-6 lg:pt-0">
          <FlowBar current="pay" />
          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white">
            <div className="space-y-4 px-4 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3.5">
                  <div className="tfx-panel-ic flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
                    <i className="ri-bank-card-line text-xl" aria-hidden />
                  </div>
                  <div>
                    <h2 className="tfx-panel-title text-lg font-semibold text-slate-900">{byPo ? 'Purchase orders' : 'Approved invoices'}</h2>
                    <p className="mt-1.5 text-sm text-slate-500">{byPo ? 'See what is already paid and what is left on each PO' : 'Open a row to see the invoice and its payments'}</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                <div className="mfx-tabs" role="group" aria-label="Show payments by">
                  {([['invoices', 'By invoice'], ['pos', 'By PO']] as const).map(([key, label]) => (
                    <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}>{label}</button>
                  ))}
                </div>
                <button type="button" disabled={loading} onClick={() => void load()} className="tfx-btn secondary sm">
                  <i className={`ri-refresh-line ${loading ? 'animate-spin' : ''}`} aria-hidden></i> Refresh
                </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative w-full sm:w-80">
                  <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden></i>
                  <input
                    type="text"
                    aria-label="Search payments"
                    placeholder="Search invoice, vendor, PO or GRN"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="tfx-input h-10 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {tabs.map(({ key, label, on, count, pick }) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={on}
                      onClick={pick}
                      className={`tfx-tab inline-flex h-10 cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl px-3.5 text-[13px] font-semibold ${
                        on ? 'is-active border border-transparent text-white' : 'border border-[#e3eaef] bg-white text-slate-700'
                      }`}
                    >
                      {label}
                      <span className="tfx-cnt">{count}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {loading && all.length === 0 ? (
              <p className="p-10 text-center text-sm text-slate-500">Loading payments…</p>
            ) : shown.length === 0 ? (
              <div className="p-12 text-center">
                <i className="ri-bank-card-line text-5xl text-[#bfdfe5]" aria-hidden></i>
                <p className="mt-3 text-sm text-slate-600">
                  {all.length ? 'Nothing matches this search or filter.' : 'Nothing to pay yet. Invoices come here after manager approval.'}
                </p>
                {all.length > 0 && (
                  <button type="button" onClick={() => { setSearch(''); setFilter('all'); setPoFilter('all'); }} className="tfx-btn secondary sm mt-4">Clear filters</button>
                )}
              </div>
            ) : byPo ? (
              <PoAccountsTable key={filteredPos.length === 1 ? filteredPos[0].poId : 'list'} pos={filteredPos} actions={actions} />
            ) : (
              <PaymentTable
                invoices={filtered}
                expandedRow={expandedRow}
                canDecide={canDecide}
                onToggleRow={(id) => setExpandedRow((prev) => (prev === id ? null : id))}
                onUploadPayment={setPaying}
                onSendBack={setSendingBack}
                actions={actions}
              />
            )}
          </div>
        </div>
      </div>

      {paying && <UploadPaymentModal invoice={paying} onClose={() => setPaying(null)} onSubmit={savePayment} />}
      {dialog}
      {sendingBack && (
        <InvoiceActionModal type="manager_reject" invoice={sendingBack} onSubmit={sendBack} onClose={() => setSendingBack(null)} />
      )}
    </DashboardLayout>
  );
}
