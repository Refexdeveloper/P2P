import { Fragment, useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import AnimatedKpiCard from '../../../components/feature/AnimatedKpiCard';
import { DetailList } from '../../../components/feature/FxDetail';
import { FlowBar, RecordFlow, flowProgress, useFlowPath } from '../../../components/feature/PurchaseFlow';
import { PlanDialog, RunningBillDialog, type PlanPo } from '../../../components/feature/PaymentPlan';
import PoLedgerPanel, { type PoLedger } from '../../../components/feature/PoLedger';
import { useFilePreview } from '../../../components/feature/useFilePreview';
import { InvoiceUploadModal, type InvoicePayload } from '../../../components/invoice/InvoiceUploadForm';
import { accountsApi } from '../../../services/api';
import '../../../styles/dashboard-fx.css';
import '../../../styles/match-fx.css';

const money = (value: number) => {
  const n = Number(value) || 0;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
};

type Row = {
  id: number;
  invoiceNumber: string;
  poNumber: string;
  grnNumber: string;
  prId: string;
  prTitle: string;
  vendorName: string;
  vendorEmail: string;
  department: string;
  statusRaw: string;
  grandTotal: number;
  poGrandTotal: number;
  expectedAmount: number;
  expectedTax: number;
  notes: string[];
  discrepancies: string[];
  ledger?: PoLedger;
  poId: number;
  stage: { label: string; percent: number; no: number; count: number } | null;
  needsGrn: boolean;
  grnRejected: boolean;
  isSass: boolean;
  accountsRemarks: string;
  grnReceivedValue: number;
  hasInvoiceFile: boolean;
  invoiceFileName: string | null;
  invoiceDate: string;
  dueDate: string;
  vendorInvoiceMode: string | null;
  vendorNotifiedAt: string | null;
  canSendMail: boolean;
  canManualEntry: boolean;
  lineItems: Array<{ id: string; description: string; poQty: number; grnQty: number; unitPrice: number; total: number }>;
};

function mapRow(raw: Record<string, unknown>): Row {
  const statusRaw = String(raw.statusRaw || '');
  return {
    id: Number(raw.id),
    invoiceNumber: String(raw.invoiceNumber || `DRAFT-${raw.id}`),
    poNumber: String(raw.poNumber || ''),
    grnNumber: String(raw.grnNumber || ''),
    prId: String(raw.prId || ''),
    prTitle: String(raw.prTitle || ''),
    vendorName: String(raw.vendor || ''),
    vendorEmail: String(raw.vendorEmail || ''),
    department: String(raw.department || ''),
    statusRaw,
    grandTotal: Number(raw.invoiceGrandTotal) || Number(raw.poGrandTotal) || 0,
    poGrandTotal: Number(raw.poGrandTotal) || 0,
    expectedAmount: Number(raw.expectedAmount) || 0,
    expectedTax: Number(raw.expectedTax) || 0,
    notes: (raw.notes as string[]) || [],
    discrepancies: (raw.discrepancies as string[]) || [],
    ledger: raw.ledger as PoLedger | undefined,
    poId: Number(raw.poId) || 0,
    stage: (raw.stage as Row['stage']) || null,
    needsGrn: raw.needsGrn !== false,
    grnRejected: Boolean(raw.grnRejected),
    isSass: Boolean(raw.isSass),
    accountsRemarks: String(raw.accountsRemarks || ''),
    grnReceivedValue: Number(raw.grnReceivedValue) || 0,
    hasInvoiceFile: Boolean(raw.hasInvoiceFile),
    invoiceFileName: raw.invoiceFileName ? String(raw.invoiceFileName) : null,
    invoiceDate: String(raw.invoiceDate || ''),
    dueDate: String(raw.dueDate || ''),
    vendorInvoiceMode: raw.vendorInvoiceMode ? String(raw.vendorInvoiceMode) : null,
    vendorNotifiedAt: raw.vendorNotifiedAt ? String(raw.vendorNotifiedAt) : null,
    canSendMail: Boolean(raw.canSendMail),
    canManualEntry: Boolean(raw.canManualEntry),
    lineItems: ((raw.lineItems as Array<Record<string, unknown>>) || []).map((li, idx) => ({
      id: String(li.id || idx + 1),
      description: String(li.description || ''),
      poQty: Number(li.poQty) || 0,
      grnQty: Number(li.grnQty) || 0,
      unitPrice: Number(li.poUnitPrice || li.invoicedUnitPrice) || 0,
      total: Number(li.poTotal || li.invoicedTotal) || 0,
    })),
  };
}

type Filter = 'all' | 'todo' | 'back' | 'accounts' | 'paid';

const GROUPS: Record<Exclude<Filter, 'all'>, string[]> = {
  todo: ['awaiting_upload'],
  back: ['discrepancy', 'on_hold'],
  accounts: ['pending_verification', 'pending_manager_approval', 'approved_for_payment'],
  paid: ['paid'],
};
const inGroup = (row: Row, filter: Filter) => filter === 'all' || GROUPS[filter].includes(row.statusRaw);

const STATUS: Record<string, { label: string; tone: string }> = {
  awaiting_upload: { label: 'Invoice needed', tone: 'orange' },
  pending_verification: { label: 'With Accounts', tone: 'blue' },
  pending_manager_approval: { label: 'With manager', tone: 'violet' },
  approved_for_payment: { label: 'Approved', tone: 'green' },
  paid: { label: 'Paid', tone: 'green' },
  on_hold: { label: 'On hold', tone: 'orange' },
  discrepancy: { label: 'Sent back', tone: 'red' },
  rejected: { label: 'Cancelled', tone: '' },
};
const statusOf = (row: Row) => STATUS[row.statusRaw] || { label: row.statusRaw || 'New', tone: '' };

const stageText = (row: Row) => (row.stage ? `${row.stage.label} · payment ${row.stage.no} of ${row.stage.count}` : '');

export default function VendorInvoicePage() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const matchPath = useFlowPath()('match');
  const linked = searchParams.get('q') || '';
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState(linked);
  const [filter, setFilter] = useState<Filter>(searchParams.get('pending') === '1' ? 'todo' : 'all');
  const [toast, setToast] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [uploadRow, setUploadRow] = useState<Row | null>(null);
  const [plans, setPlans] = useState<PlanPo[]>([]);
  /** Open plan popup: 0 to choose a PO first. */
  const [planFor, setPlanFor] = useState<number | null>(null);
  const [billFor, setBillFor] = useState<PoLedger | null>(null);
  const { openFile, preview } = useFilePreview();

  const showToast = (text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 4500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, planRes] = await Promise.all([accountsApi.listInvoices(), accountsApi.listPlanPos()]);
      const next = ((res.data as Record<string, unknown>[]) || []).map(mapRow);
      setRows(next);
      setPlans(planRes.data || []);
      return next;
    } catch (err) {
      setRows([]);
      showToast(err instanceof Error ? err.message : 'Failed to load invoices');
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows
      .filter((r) => inGroup(r, filter))
      .filter(
        (r) =>
          !q ||
          [r.invoiceNumber, r.poNumber, r.grnNumber, r.prId, r.prTitle, r.vendorName, r.vendorEmail].some((text) =>
            text.toLowerCase().includes(q)
          )
      );
  }, [rows, search, filter]);

  const handleSendMail = async (row: Row) => {
    setBusyId(row.id);
    try {
      const res = await accountsApi.sendVendorInvoiceMail(row.id);
      const info = (res.data || {}) as Record<string, unknown>;
      const link = info.mailSkipped && info.portalUrl ? ` · Link: ${info.portalUrl}` : '';
      showToast(`${res.message || 'Invoice request mailed'}${link}`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Send mail failed');
    } finally {
      setBusyId(null);
    }
  };

  /** Next invoice on the same PO: a planned payment, goods of this GRN not billed yet, or the rest of an order without GRN. */
  const addNext = async (row: Row, stageId?: number) => {
    setBusyId(row.id);
    try {
      const res = await accountsApi.openPoInvoice(row.poId, stageId);
      const opened = (await load()).find((r) => r.id === res.data.invoiceId);
      if (opened) setUploadRow(opened);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not open an invoice');
    } finally {
      setBusyId(null);
    }
  };
  const afterPlan = async (message: string) => {
    showToast(message);
    setBillFor(null);
    await load();
  };
  const markStage = async (row: Row, stageId: number) => {
    setBusyId(row.id);
    try {
      const res = await accountsApi.markPlanStage(row.poId, stageId);
      await afterPlan(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update this payment');
    } finally {
      setBusyId(null);
    }
  };
  const saveProgress = async (row: Row, percent: number) => {
    setBusyId(row.id);
    try {
      const res = await accountsApi.recordProgress(row.poId, percent);
      await afterPlan(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save the certified percent');
    } finally {
      setBusyId(null);
    }
  };
  const planOf = (row: Row) => plans.find((p) => p.poId === row.poId);
  const canAddNext = (row: Row) =>
    !row.isSass && row.ledger && !row.ledger.needsGrn && !row.ledger.plan.length && row.ledger.total - row.ledger.invoiced >= 1 && row.ledger.invoices.every((i) => i.billed || i.statusRaw === 'rejected');

  const viewInvoice = async (row: Row) => {
    setBusyId(row.id);
    try {
      await openFile(accountsApi.invoiceFileUrl(row.id), row.invoiceFileName || `${row.invoiceNumber}.pdf`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not open invoice file');
    } finally {
      setBusyId(null);
    }
  };

  // Errors go back to the popup, which keeps what was typed.
  const saveInvoice = async (payload: InvoicePayload) => {
    if (!uploadRow) return;
    await accountsApi.manualInvoiceEntry(uploadRow.id, payload);
    setUploadRow(null);
    showToast('Invoice saved and sent to Accounts for the 3-way match');
    void load();
  };

  const actions = (row: Row) => {
    const needsInvoice = row.canManualEntry && row.statusRaw !== 'pending_verification';
    return (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {needsInvoice && (
          <button type="button" onClick={() => setUploadRow(row)} className="tfx-btn primary mfx-rowbtn">
            <i className="ri-upload-2-line" aria-hidden></i> {row.hasInvoiceFile ? 'Replace' : 'Add invoice'}
          </button>
        )}
        {row.canSendMail && (
          <button
            type="button"
            disabled={busyId === row.id || !row.vendorEmail}
            onClick={() => void handleSendMail(row)}
            className="rfx-act"
            aria-label={row.vendorNotifiedAt ? 'Email the vendor again' : 'Email the vendor an upload link'}
            title={!row.vendorEmail ? 'Vendor email is missing on this PO' : row.vendorNotifiedAt ? 'Email the vendor again' : 'Email the vendor an upload link'}
          >
            <i className={busyId === row.id ? 'ri-loader-4-line animate-spin' : 'ri-mail-send-line'} aria-hidden></i>
          </button>
        )}
        {row.hasInvoiceFile && (
          <button type="button" disabled={busyId === row.id} onClick={() => void viewInvoice(row)} className="rfx-act" title="View invoice" aria-label="View invoice">
            <i className="ri-eye-line" aria-hidden></i>
          </button>
        )}
      </div>
    );
  };

  const details = (row: Row) => (
    <div className="min-w-0 space-y-6">
      <RecordFlow
        needsGrn={row.needsGrn}
        progress={flowProgress({ invoiceStatus: row.statusRaw, grnRejected: row.grnRejected, hasInvoiceFile: row.hasInvoiceFile })}
      />
      {GROUPS.back.includes(row.statusRaw) && row.accountsRemarks && (
        <p className="pf-note red"><i className="ri-arrow-go-back-line" aria-hidden></i>Accounts wrote: {row.accountsRemarks}</p>
      )}
      <div className="mfx-actions">
        {row.canManualEntry && (
          <button type="button" onClick={() => setUploadRow(row)} className="tfx-btn primary sm">
            <i className="ri-upload-2-line" aria-hidden></i> {row.hasInvoiceFile ? 'Replace invoice' : 'Add invoice'}
          </button>
        )}
        {row.canSendMail && (
          <button type="button" disabled={busyId === row.id || !row.vendorEmail} onClick={() => void handleSendMail(row)} className="tfx-btn secondary sm">
            <i className="ri-mail-send-line" aria-hidden></i>
            {busyId === row.id ? 'Please wait…' : row.vendorNotifiedAt ? 'Email vendor again' : 'Email vendor a link'}
          </button>
        )}
        {row.hasInvoiceFile && (
          <button type="button" disabled={busyId === row.id} onClick={() => void viewInvoice(row)} className="tfx-btn secondary sm">
            <i className="ri-eye-line" aria-hidden></i> View invoice
          </button>
        )}
        {canAddNext(row) && (
          <button type="button" disabled={busyId === row.id} onClick={() => void addNext(row)} className="tfx-btn secondary sm">
            <i className="ri-file-add-line" aria-hidden></i> Add another invoice
          </button>
        )}
        {planOf(row) && (
          <button type="button" onClick={() => setPlanFor(row.poId)} className="tfx-btn secondary sm">
            <i className="ri-calendar-check-line" aria-hidden></i> {row.ledger?.plan.length ? 'Change payment plan' : 'Set payment plan'}
          </button>
        )}
        {matchPath && GROUPS.accounts.includes(row.statusRaw) && (
          <Link to={`${matchPath}?q=${encodeURIComponent(row.invoiceNumber)}`} className="tfx-btn secondary sm">
            <i className="ri-scales-3-line" aria-hidden></i> Open 3-Way Match
          </Link>
        )}
      </div>
      {[...row.discrepancies, ...row.notes].length > 0 && (
        <p className="pf-note orange"><i className="ri-information-line" aria-hidden></i>{[...row.discrepancies, ...row.notes].join('. ')}</p>
      )}
      {row.ledger && (
        <div className="space-y-4">
          <h3 className="mfx-h">All invoices on {row.poNumber}</h3>
          <PoLedgerPanel
            ledger={row.ledger}
            currentInvoiceId={row.id}
            onAddStage={(stage) => void addNext(row, stage.id)}
            onMarkStage={(stage) => void markStage(row, stage.id)}
            onProgress={(percent) => void saveProgress(row, percent)}
            onCertify={row.ledger.paymentMode === 'running' ? () => row.ledger && setBillFor(row.ledger) : undefined}
          />
        </div>
      )}
      <DetailList
        items={[
          { label: 'Invoice date', value: row.invoiceDate },
          { label: 'Due date', value: row.dueDate },
          { label: 'Vendor email', value: row.vendorEmail },
          { label: 'Vendor emailed', value: row.vendorNotifiedAt || 'Not yet' },
          { label: 'Department', value: row.department },
          { label: 'PR', value: [row.prId, row.prTitle].filter(Boolean).join(' · '), wide: true },
        ]}
      />
      <div className="mfx-lines">
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">PO qty</th>
              <th className="num">On this GRN</th>
              <th className="num">Unit price</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {row.lineItems.map((li) => (
              <tr key={li.id}>
                <td className="min-w-[200px]">{li.description}</td>
                <td className="num">{li.poQty}</td>
                <td className="num">{row.grnNumber ? li.grnQty : 'N/A'}</td>
                <td className="num">{money(li.unitPrice)}</td>
                <td className="num font-semibold">{money(li.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  const count = (key: Filter) => rows.filter((r) => inGroup(r, key)).length;
  const toggle = (id: number) => setExpandedId((prev) => (prev === id ? null : id));
  const cards = [
    { key: 'todo', title: 'Invoice needed', variant: 'pending_approval', sub: 'Add it or email the vendor', empty: 'Nothing waiting', live: true },
    { key: 'back', title: 'Sent back', variant: 'mismatch', sub: 'Needs a correction', empty: 'Nothing sent back', live: true },
    { key: 'accounts', title: 'With Accounts', variant: 'draft', sub: 'Being checked or approved', empty: 'None with Accounts', live: false },
    { key: 'paid', title: 'Paid', variant: 'approved', sub: 'Payment recorded', empty: 'None paid yet', live: false },
  ] as const;
  const tabs: Array<[Filter, string]> = [
    ['all', 'All'],
    ['todo', 'Invoice needed'],
    ['back', 'Sent back'],
    ['accounts', 'With Accounts'],
    ['paid', 'Paid'],
  ];

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
        {toast && (
          <div role="status" className="fixed right-4 top-4 z-[60] max-w-md break-words rounded-xl bg-[#0b5361] px-4 py-3 text-sm text-white shadow-lg">{toast}</div>
        )}

        <section className="tfx-hero tfx-hero--plain">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="tfx-hi">{location.pathname.startsWith('/requester/') ? 'Your purchases' : 'Vendor bills'}</div>
            <h1><span className="tfx-shimmer">Vendor Invoice</span></h1>
            <p>Add vendor invoices for an advance, a delivery or a month, or email the vendor a link</p>
          </div>
        </section>

        <section className="tfx-kpis mb-4">
          <div className="tfx-kpis-6 grid w-full min-w-0 grid-cols-1 items-stretch gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {cards.map((card, i) => {
              const value = count(card.key);
              return (
                <AnimatedKpiCard
                  key={card.key}
                  title={card.title}
                  value={value}
                  variant={card.variant}
                  index={i}
                  total={rows.length}
                  subtitle={value ? card.sub : card.empty}
                  live={card.live && value > 0}
                  selected={filter === card.key}
                  toastText={filter === card.key ? 'Showing all invoices' : `Showing ${card.title.toLowerCase()}`}
                  onClick={() => setFilter(filter === card.key ? 'all' : card.key)}
                />
              );
            })}
          </div>
        </section>

        <div className="p-2 pb-6 pt-0 sm:p-3 sm:pt-0 lg:p-6 lg:pt-0">
          <FlowBar current="invoice" />
          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white">
            <div className="space-y-4 px-4 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3.5">
                  <div className="tfx-panel-ic flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
                    <i className="ri-file-upload-line text-xl" aria-hidden />
                  </div>
                  <div>
                    <h2 className="tfx-panel-title text-lg font-semibold text-slate-900">Invoices</h2>
                    <p className="mt-1.5 text-sm text-slate-500">Open a row to see what happens next</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={loading} onClick={() => void load()} className="tfx-btn secondary sm">
                    <i className={`ri-refresh-line ${loading ? 'animate-spin' : ''}`} aria-hidden></i> Refresh
                  </button>
                  <button type="button" disabled={loading} onClick={() => setPlanFor(0)} className="tfx-btn primary sm">
                    <i className="ri-calendar-check-line" aria-hidden></i> Payment plan
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative w-full sm:w-80">
                  <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden></i>
                  <input
                    type="text"
                    aria-label="Search invoices"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search invoice, PO, GRN or vendor"
                    className="tfx-input h-10 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {tabs.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={filter === key}
                      onClick={() => setFilter(key)}
                      className={`tfx-tab inline-flex h-10 cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl px-3.5 text-[13px] font-semibold ${
                        filter === key ? 'is-active border border-transparent text-white' : 'border border-[#e3eaef] bg-white text-slate-700'
                      }`}
                    >
                      {label}
                      <span className="tfx-cnt">{count(key)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {loading && rows.length === 0 ? (
              <p className="p-10 text-center text-sm text-slate-500">Loading invoices…</p>
            ) : filtered.length === 0 ? (
              <div className="p-12 text-center">
                <i className="ri-file-search-line text-5xl text-[#bfdfe5]" aria-hidden></i>
                <p className="mt-3 text-sm text-slate-600">
                  {rows.length ? 'No invoices match this search or filter.' : 'No invoices yet. Enter a GRN, or set a payment plan for an advance or monthly invoices.'}
                </p>
                {rows.length > 0 && (
                  <button type="button" onClick={() => { setSearch(''); setFilter('all'); }} className="tfx-btn secondary sm mt-4">Clear filters</button>
                )}
              </div>
            ) : (
              <>
                {/* Phone / tablet */}
                <div className="space-y-3 p-3 min-[992px]:hidden">
                  {filtered.map((row) => {
                    const open = expandedId === row.id;
                    const status = statusOf(row);
                    return (
                      <div key={row.id} className={`mfx-card ${open ? 'is-open' : ''}`}>
                        <button type="button" aria-expanded={open} onClick={() => toggle(row.id)} className="block w-full cursor-pointer text-left">
                          <span className="flex items-start justify-between gap-3">
                            <span className="min-w-0 break-words text-sm font-bold text-[#0f6b7a]">{row.hasInvoiceFile || !row.invoiceNumber.startsWith('DRAFT-') ? row.invoiceNumber : 'No invoice yet'}</span>
                            <i className={`text-xl leading-none text-[#0f6b7a] ${open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}`} aria-hidden></i>
                          </span>
                          <span className="mt-1.5 block text-sm font-semibold text-[#16222f]">{row.prTitle || row.vendorName}</span>
                          <span className="mt-0.5 block text-[13px] text-slate-500">{row.vendorName} · {row.poNumber}</span>
                          {row.stage && <span className="mt-1 block text-[13px] font-semibold text-[#0f6b7a]">{stageText(row)}</span>}
                          <span className="mt-2 block text-lg font-bold tabular-nums text-[#0e1726]">{money(row.grandTotal)}</span>
                        </button>
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                          <span className={`mfx-badge ${status.tone}`}>{status.label}</span>
                          {actions(row)}
                        </div>
                        {open && <div className="mt-4 border-t border-[#e6eff2] pt-4">{details(row)}</div>}
                      </div>
                    );
                  })}
                </div>

                {/* Desktop */}
                <div className="hidden px-4 pb-4 pt-1 min-[992px]:block">
                  <table className="rfx-table mfx-table w-full border-separate border-spacing-x-0 border-spacing-y-2.5">
                    <colgroup>
                      <col className="w-[17%]" />
                      <col className="w-[16%]" />
                      <col className="w-[12%]" />
                      <col className="w-[14%]" />
                      <col className="w-[13%]" />
                      <col className="w-[12%]" />
                      <col className="w-[16%]" />
                    </colgroup>
                    <thead>
                      <tr>
                        {['Invoice', 'Title', 'Vendor', 'PO / GRN', 'Amount', 'Status', 'Actions'].map((label) => (
                          <th key={label} className={`tfx-th text-[12.5px] font-semibold text-slate-600 ${label === 'Amount' || label === 'Actions' ? 'text-right' : 'text-left'}`}>
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((row, i) => {
                        const open = expandedId === row.id;
                        const status = statusOf(row);
                        return (
                          <Fragment key={row.id}>
                            <tr
                              className={`rfx-row tone-${['red', 'orange', 'green', 'violet'].includes(status.tone) ? status.tone : 'teal'} cursor-pointer ${open ? 'is-open' : ''}`}
                              style={{ '--r': Math.min(i, 8) } as CSSProperties}
                              onClick={() => toggle(row.id)}
                            >
                              <td>
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <button type="button" className="mfx-toggle" aria-expanded={open} aria-label={`Invoice details for ${row.poNumber}`}>
                                    <i className="ri-arrow-right-s-line" aria-hidden></i>
                                  </button>
                                  <div className="min-w-0">
                                    <p className="rfx-prno break-words leading-snug">
                                      {row.invoiceNumber.startsWith('DRAFT-') ? 'No invoice yet' : row.invoiceNumber}
                                    </p>
                                    <p className="mt-0.5 text-xs text-slate-500">
                                      {row.vendorNotifiedAt && row.statusRaw === 'awaiting_upload' ? `Vendor emailed ${row.vendorNotifiedAt}` : `Due ${row.dueDate || '—'}`}
                                    </p>
                                  </div>
                                </div>
                              </td>
                              <td title={row.prTitle}>
                                <p className="line-clamp-2 text-sm font-semibold leading-snug text-slate-800">{row.prTitle || '—'}</p>
                                <p className="mt-0.5 truncate text-xs text-slate-500">{row.prId || '—'}</p>
                              </td>
                              <td>
                                <p className="line-clamp-2 text-sm font-medium leading-snug text-slate-800">{row.vendorName || '—'}</p>
                                <p className="mt-0.5 truncate text-xs text-slate-500" title={row.vendorEmail}>{row.vendorEmail || 'No email'}</p>
                              </td>
                              <td>
                                <p className="truncate text-[13px] font-semibold text-slate-800" title={row.poNumber}>{row.poNumber}</p>
                                <p className="mt-0.5 truncate text-xs text-slate-500" title={row.grnNumber}>{row.stage ? <b className="font-semibold text-[#0f6b7a]">{stageText(row)}</b> : row.grnNumber || (row.needsGrn ? '—' : 'No GRN needed')}</p>
                              </td>
                              <td className="text-right">
                                <span className="text-sm font-bold tabular-nums text-slate-900">{money(row.grandTotal)}</span>
                              </td>
                              <td><span className={`mfx-badge ${status.tone}`}>{status.label}</span></td>
                              <td onClick={(e) => e.stopPropagation()}>{actions(row)}</td>
                            </tr>
                            {open && (
                              <tr>
                                <td colSpan={7} className="p-0">
                                  <div className="mfx-detail">{details(row)}</div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {uploadRow && (
        <InvoiceUploadModal
          title={uploadRow.hasInvoiceFile ? 'Replace invoice' : 'Add invoice'}
          subtitle={[uploadRow.vendorName, uploadRow.poNumber, uploadRow.stage?.label || uploadRow.grnNumber].filter(Boolean).join(' · ')}
          context={{
            expected: uploadRow.expectedAmount,
            expectedTax: uploadRow.expectedTax,
            stageLabel: uploadRow.stage?.label,
            partOfPo: uploadRow.expectedAmount < uploadRow.poGrandTotal - 1,
            invoiceNumber: uploadRow.invoiceNumber.startsWith('DRAFT-') ? '' : uploadRow.invoiceNumber,
            invoiceDate: uploadRow.invoiceDate,
            dueDate: uploadRow.dueDate,
            returnedFor: uploadRow.statusRaw === 'discrepancy' ? uploadRow.accountsRemarks : '',
          }}
          onSubmit={saveInvoice}
          onClose={() => setUploadRow(null)}
        />
      )}
      {billFor && <RunningBillDialog ledger={billFor} onClose={() => setBillFor(null)} onSaved={(message) => void afterPlan(message)} />}
      {planFor !== null && (
        <PlanDialog
          pos={plans}
          poId={planFor || undefined}
          onClose={() => setPlanFor(null)}
          onSaved={(message, poNumber) => {
            setPlanFor(null);
            showToast(message);
            // Show the invoices that the plan just opened.
            setFilter('all');
            setSearch(poNumber);
            void load();
          }}
        />
      )}
      {preview}
    </DashboardLayout>
  );
}
