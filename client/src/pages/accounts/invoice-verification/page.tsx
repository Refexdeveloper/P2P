import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import InvoiceStatsCards from './components/InvoiceStatsCards';
import InvoiceTable from './components/InvoiceTable';
import InvoiceActionModal from './components/InvoiceActionModal';
import type { InvoiceAction } from './components/InvoiceExpandedRow';
import { usePurchaseActions } from '../../../components/feature/usePurchaseActions';
import { InvoiceUploadModal, type InvoicePayload } from '../../../components/invoice/InvoiceUploadForm';
import { FlowBar, useFlowPath } from '../../../components/feature/PurchaseFlow';
import { InvoiceData, InvoiceStatus } from '../../../mocks/invoice-data';
import { mapApiInvoice } from '../mapInvoice';
import { accountsApi } from '../../../services/api';
import { useAuth } from '../../../contexts/AuthContext';
import '../../../styles/dashboard-fx.css';
import '../../../styles/match-fx.css';

/** Statuses the manager works with on Payment Authorization. */
const MANAGER_STATUSES: InvoiceStatus[] = ['Pending Manager Approval', 'Approved for Payment', 'Paid'];

/** `authorize` is the manager's view of the same invoices: only those waiting for, or past, approval. */
export default function InvoiceVerificationPage({ authorize = false }: { authorize?: boolean }) {
  const [searchParams] = useSearchParams();
  const flowPath = useFlowPath();
  const { user } = useAuth();
  const isManager = user?.role === 'Accounts Manager' || user?.role === 'Super Admin' || user?.role === 'SCM Manager';
  const [invoices, setInvoices] = useState<InvoiceData[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const [statusFilter, setStatusFilter] = useState<'all' | InvoiceStatus>(
    authorize && !searchParams.get('q') ? 'Pending Manager Approval' : 'all'
  );
  const [toast, setToast] = useState<string | null>(null);
  const [actionModal, setActionModal] = useState<{
    type: 'approve' | 'hold' | 'reject' | 'manager_approve' | 'manager_reject';
    invoice: InvoiceData;
  } | null>(null);
  const [uploadModal, setUploadModal] = useState<InvoiceData | null>(null);

  const showToast = (text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await accountsApi.listInvoices();
      const rows = ((res.data as Record<string, unknown>[]) || []).map(mapApiInvoice);
      setInvoices(authorize ? rows.filter((inv) => MANAGER_STATUSES.includes(inv.status)) : rows);
    } catch (err) {
      setInvoices([]);
      showToast(err instanceof Error ? err.message : 'Failed to load invoices');
    } finally {
      setLoading(false);
    }
  }, [authorize]);

  useEffect(() => {
    load();
  }, [load]);

  const filteredInvoices = invoices.filter((inv) => {
    const matchesSearch =
      inv.invoiceNumber.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.vendor.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.poNumber.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.grnNumber.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.prId.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.prTitle.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesStatus = statusFilter === 'all' || inv.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  const { ask, dialog } = usePurchaseActions((message) => {
    showToast(message);
    void load();
  });

  const handleAction = (
    type: InvoiceAction,
    invoice: InvoiceData
  ) => {
    if (type === 'upload') {
      setUploadModal(invoice);
      return;
    }
    if (type === 'cancel') {
      ask({ kind: 'cancelInvoice', invoiceId: invoice.id || 0, label: `${invoice.invoiceNumber} · ${invoice.vendor}` });
      return;
    }
    if ((type === 'manager_approve' || type === 'manager_reject') && !isManager) {
      showToast('Only Accounts Manager can decide on this invoice');
      return;
    }
    setActionModal({ type, invoice });
  };

  const handleSubmitAction = async (remarks: string) => {
    if (!actionModal?.invoice.id) throw new Error('Invoice not found. Refresh the page and try again.');
    const { type, invoice } = actionModal;
    // Errors go back to the popup, which stays open and shows them.
    if (type === 'manager_approve' || type === 'manager_reject') {
      await accountsApi.managerApprove(invoice.id, type === 'manager_approve' ? 'approve' : 'reject', remarks);
    } else {
      await accountsApi.verifyInvoice(invoice.id, type, remarks);
    }
    void load();
  };

  // Errors go back to the popup, which keeps what was typed.
  const handleUploadSubmit = async (payload: InvoicePayload) => {
    if (!uploadModal?.id) throw new Error('Invoice not found. Refresh the page and try again.');
    await accountsApi.uploadInvoice(uploadModal.id, payload);
    setUploadModal(null);
    showToast('Invoice saved. Check the match and send it to the manager.');
    void load();
  };

  const statusTabs = (
    [
      ['all', 'All'],
      ['Pending Verification', 'Pending'],
      ['Matched', 'Matched'],
      ['Pending Manager Approval', authorize ? 'To approve' : 'Manager'],
      ['Approved for Payment', 'Approved'],
      ['Paid', 'Paid'],
      ['Discrepancy', 'Discrepancy'],
      ['On Hold', 'On Hold'],
    ] as Array<['all' | InvoiceStatus, string]>
  ).filter(([key]) => !authorize || key === 'all' || MANAGER_STATUSES.includes(key));
  const paymentPath = flowPath('pay');
  const readyToPay = invoices.filter((i) => i.status === 'Approved for Payment').length;

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
        {toast && (
          <div role="status" className="fixed right-4 top-4 z-50 rounded-xl bg-[#0b5361] px-4 py-3 text-sm text-white shadow-lg">
            {toast}
          </div>
        )}

        <section className="tfx-hero tfx-hero--plain">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="tfx-hi">{authorize ? 'Manager approval' : isManager ? 'Accounts Manager' : 'Accounts Payable'}</div>
            <h1>
              <span className="tfx-shimmer">{authorize ? 'Payment Authorization' : '3-Way Match'}</span>
            </h1>
            <p>
              {authorize
                ? 'Approve checked invoices for payment, or send them back'
                : 'Compare each invoice with its purchase order and goods receipt'}
            </p>
          </div>
        </section>

        <section className="tfx-kpis mb-4">
          <InvoiceStatsCards only={authorize ? MANAGER_STATUSES : undefined} invoices={invoices} filter={statusFilter} onFilter={setStatusFilter} />
        </section>

        <div className="p-2 pb-6 pt-0 sm:p-3 sm:pt-0 lg:p-6 lg:pt-0">
          <FlowBar current={authorize ? 'approve' : 'match'} />
          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white">
            <div className="space-y-4 px-4 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3.5">
                  <div className="tfx-panel-ic flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
                    <i className="ri-scales-3-line text-xl" aria-hidden />
                  </div>
                  <div>
                    <h2 className="tfx-panel-title text-lg font-semibold text-slate-900">{authorize ? 'Invoices to approve' : 'Invoices to match'}</h2>
                    <p className="mt-1.5 text-sm text-slate-500">Open a row to review the match</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                {paymentPath && readyToPay > 0 && (
                  <Link to={paymentPath} className="tfx-btn primary sm">
                    <i className="ri-bank-card-line" aria-hidden></i> Pay {readyToPay} approved
                  </Link>
                )}
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void load()}
                  className="tfx-btn secondary sm disabled:opacity-60"
                >
                  <i className={`ri-refresh-line ${loading ? 'animate-spin' : ''}`} aria-hidden></i>
                  Refresh
                </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative w-full sm:w-80">
                  <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden></i>
                  <input
                    type="text"
                    aria-label="Search invoices"
                    placeholder="Search invoice, vendor, PO, GRN or PR"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="tfx-input h-10 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {statusTabs.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={statusFilter === key}
                      onClick={() => setStatusFilter(key)}
                      className={`tfx-tab inline-flex h-10 cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl px-3.5 text-[13px] font-semibold ${
                        statusFilter === key
                          ? 'is-active border border-transparent text-white'
                          : 'border border-[#e3eaef] bg-white text-slate-700'
                      }`}
                    >
                      {label}
                      <span className="tfx-cnt">
                        {key === 'all' ? invoices.length : invoices.filter((i) => i.status === key).length}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {loading && invoices.length === 0 ? (
              <p className="p-10 text-center text-sm text-slate-500">Loading invoices…</p>
            ) : filteredInvoices.length === 0 ? (
              <div className="p-12 text-center">
                <i className="ri-file-search-line text-5xl text-[#bfdfe5]" aria-hidden></i>
                <p className="mt-3 text-sm text-slate-600">
                  {invoices.length
                    ? 'No invoices match this search or filter.'
                    : authorize
                      ? 'Nothing to approve yet. Accounts sends invoices here after the 3-way match.'
                      : 'No invoices yet. They come here after a GRN or from a payment plan.'}
                </p>
                {invoices.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchTerm('');
                      setStatusFilter('all');
                    }}
                    className="tfx-btn secondary sm mt-4"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <InvoiceTable
                invoices={filteredInvoices}
                canDecide={isManager}
                paymentPath={paymentPath}
                onAction={handleAction}
              />
            )}
          </div>
        </div>
      </div>

      {actionModal && (
        <InvoiceActionModal
          type={actionModal.type}
          invoice={actionModal.invoice}
          onSubmit={handleSubmitAction}
          onClose={() => setActionModal(null)}
        />
      )}

      {dialog}
      {uploadModal && (
        <InvoiceUploadModal
          title={uploadModal.hasInvoiceFile ? 'Replace invoice' : 'Add invoice'}
          subtitle={[uploadModal.vendor, uploadModal.poNumber, uploadModal.stage?.label || uploadModal.grnNumber].filter(Boolean).join(' · ')}
          context={{
            expected: uploadModal.expectedAmount || 0,
            expectedTax: uploadModal.expectedTax || 0,
            stageLabel: uploadModal.stage?.label,
            partOfPo: (uploadModal.expectedAmount || 0) < uploadModal.poGrandTotal - 1,
            invoiceNumber: uploadModal.invoiceNumber.startsWith('DRAFT-') ? '' : uploadModal.invoiceNumber,
            invoiceDate: uploadModal.invoiceDate,
            dueDate: uploadModal.dueDate,
            returnedFor: uploadModal.statusRaw === 'discrepancy' ? uploadModal.accountsRemarks : '',
          }}
          onSubmit={handleUploadSubmit}
          onClose={() => setUploadModal(null)}
        />
      )}
    </DashboardLayout>
  );
}
