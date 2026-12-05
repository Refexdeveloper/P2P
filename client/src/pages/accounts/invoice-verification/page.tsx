import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import InvoiceStatsCards from './components/InvoiceStatsCards';
import InvoiceTable from './components/InvoiceTable';
import InvoiceActionModal from './components/InvoiceActionModal';
import { InvoiceData, InvoiceStatus } from '../../../mocks/invoice-data';
import { accountsApi } from '../../../services/api';
import { PM_PAGE_BG } from '../../../constants/pmTheme';
import { useAuth } from '../../../contexts/AuthContext';

function mapApiInvoice(raw: Record<string, unknown>): InvoiceData {
  return {
    id: Number(raw.id),
    invoiceNumber: String(raw.invoiceNumber || `DRAFT-${raw.id}`),
    invoiceDate: String(raw.invoiceDate || ''),
    submittedDate: String(raw.submittedDate || ''),
    dueDate: String(raw.dueDate || ''),
    vendor: String(raw.vendor || ''),
    vendorGSTIN: String(raw.vendorGSTIN || ''),
    vendorAddress: String(raw.vendorAddress || ''),
    poId: Number(raw.poId) || 0,
    poNumber: String(raw.poNumber || ''),
    grnNumber: String(raw.grnNumber || ''),
    prId: String(raw.prId || ''),
    prTitle: String(raw.prTitle || ''),
    department: String(raw.department || ''),
    requester: String(raw.requester || ''),
    paymentTerms: String(raw.paymentTerms || ''),
    lineItems: ((raw.lineItems as InvoiceData['lineItems']) || []).map((li) => ({
      ...li,
      id: String(li.id),
    })),
    invoiceSubtotal: Number(raw.invoiceSubtotal) || 0,
    invoiceGST: Number(raw.invoiceGST) || 0,
    invoiceGrandTotal: Number(raw.invoiceGrandTotal) || 0,
    poGrandTotal: Number(raw.poGrandTotal) || 0,
    grnReceivedValue: Number(raw.grnReceivedValue) || 0,
    matchStatus: (raw.matchStatus as InvoiceData['matchStatus']) || {
      poMatch: true,
      grnMatch: true,
      priceMatch: true,
      overallMatch: true,
    },
    discrepancies: (raw.discrepancies as string[]) || [],
    status: (raw.status as InvoiceStatus) || 'Pending Verification',
    statusRaw: String(raw.statusRaw || ''),
    priority: (raw.priority as InvoiceData['priority']) || 'medium',
    accountsRemarks: String(raw.accountsRemarks || ''),
    approvalHistory: (raw.approvalHistory as InvoiceData['approvalHistory']) || [],
    paymentStatus: raw.paymentStatus as InvoiceData['paymentStatus'],
    paymentDetails: raw.paymentDetails as InvoiceData['paymentDetails'],
    hasInvoiceFile: Boolean(raw.hasInvoiceFile),
    invoiceFileName: (raw.invoiceFileName as string) || null,
    prRecordId: Number(raw.prRecordId) || 0,
    purchaseType: String(raw.purchaseType || ''),
    isSass: Boolean(raw.isSass),
    prAttachments: (raw.prAttachments as InvoiceData['prAttachments']) || [],
    quotationFiles: (raw.quotationFiles as InvoiceData['quotationFiles']) || [],
    poStatus: String(raw.poStatus || ''),
  };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export default function InvoiceVerificationPage() {
  const { user } = useAuth();
  const isManager = user?.role === 'Accounts Manager' || user?.role === 'Super Admin' || user?.role === 'SCM Manager';
  const [invoices, setInvoices] = useState<InvoiceData[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | InvoiceStatus>('all');
  const [toast, setToast] = useState<string | null>(null);
  const [actionModal, setActionModal] = useState<{
    type:
      | 'approve'
      | 'hold'
      | 'reject'
      | 'send_back'
      | 'manager_approve'
      | 'manager_reject'
      | 'manager_send_back';
    invoice: InvoiceData;
  } | null>(null);
  const [uploadModal, setUploadModal] = useState<InvoiceData | null>(null);
  const [uploadForm, setUploadForm] = useState({
    invoiceNumber: '',
    invoiceDate: new Date().toISOString().slice(0, 10),
    dueDate: '',
    remarks: '',
    amount: '',
    file: null as File | null,
  });
  const [openPos, setOpenPos] = useState<
    Array<{
      poId: number;
      poNumber: string;
      vendorName: string;
      poGrandTotal: number;
      invoicedAmount: number;
      remainingAmount: number;
    }>
  >([]);
  const [newInvoice, setNewInvoice] = useState({
    poId: '',
    invoiceNumber: '',
    invoiceDate: new Date().toISOString().slice(0, 10),
    amount: '',
    file: null as File | null,
  });
  const [uploading, setUploading] = useState(false);

  const showToast = (text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, openRes] = await Promise.all([
        accountsApi.listInvoices(),
        accountsApi.listOpenInvoicePos().catch(() => ({ data: [] })),
      ]);
      setInvoices(((res.data as Record<string, unknown>[]) || []).map(mapApiInvoice));
      setOpenPos(openRes.data || []);
    } catch (err) {
      setInvoices([]);
      showToast(err instanceof Error ? err.message : 'Failed to load invoices');
    } finally {
      setLoading(false);
    }
  }, []);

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

  const handleAction = (
    type:
      | 'approve'
      | 'hold'
      | 'reject'
      | 'send_back'
      | 'manager_approve'
      | 'manager_reject'
      | 'manager_send_back'
      | 'upload',
    invoice: InvoiceData
  ) => {
    if (type === 'upload') {
      setUploadForm({
        invoiceNumber: invoice.invoiceNumber.startsWith('DRAFT-') ? '' : invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate || new Date().toISOString().slice(0, 10),
        dueDate: invoice.dueDate || '',
        remarks: '',
        amount: '',
        file: null,
      });
      setUploadModal(invoice);
      return;
    }
    if (
      (type === 'manager_approve' || type === 'manager_reject' || type === 'manager_send_back') &&
      !isManager
    ) {
      showToast('Only Accounts Manager can decide at this step');
      return;
    }
    setActionModal({ type, invoice });
  };

  const handleSubmitAction = async (remarks: string) => {
    if (!actionModal?.invoice.id) return;
    const { type, invoice } = actionModal;
    try {
      if (type === 'manager_approve') {
        await accountsApi.managerApprove(invoice.id, 'approve', remarks);
        showToast('Approved — ready for payment upload');
      } else if (type === 'manager_reject') {
        await accountsApi.managerApprove(invoice.id, 'reject', remarks);
        showToast('Rejected');
      } else if (type === 'manager_send_back') {
        await accountsApi.managerApprove(invoice.id, 'send_back', remarks);
        showToast('Sent back to Accounts verification');
      } else {
        const verifyAction = type === 'send_back' ? 'send_back' : type;
        await accountsApi.verifyInvoice(invoice.id, verifyAction, remarks);
        showToast(
          type === 'approve'
            ? 'Approved — sent to Accounts Manager'
            : type === 'reject'
              ? 'Rejected'
              : 'Sent back'
        );
      }
      setActionModal(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Action failed');
    }
  };

  const handleCreateInvoice = async () => {
    const amount = Number(newInvoice.amount);
    if (!newInvoice.poId || !newInvoice.invoiceNumber.trim() || !(amount > 0) || !newInvoice.file) {
      showToast('PO, invoice number, amount, and file are required');
      return;
    }
    setUploading(true);
    try {
      const fileData = await fileToBase64(newInvoice.file);
      const res = await accountsApi.createInvoice({
        poId: Number(newInvoice.poId),
        invoiceNumber: newInvoice.invoiceNumber.trim(),
        invoiceDate: newInvoice.invoiceDate,
        invoiceGrandTotal: amount,
        invoiceSubtotal: amount,
        invoiceTax: 0,
        fileName: newInvoice.file.name,
        fileData,
      });
      setNewInvoice({
        poId: '',
        invoiceNumber: '',
        invoiceDate: new Date().toISOString().slice(0, 10),
        amount: '',
        file: null,
      });
      showToast(res.message || 'Invoice saved');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save invoice');
    } finally {
      setUploading(false);
    }
  };

  const handleUploadSubmit = async () => {
    if (!uploadModal?.id) return;
    const amount = Number(uploadForm.amount);
    if (!uploadForm.invoiceNumber.trim() || !uploadForm.file || !(amount > 0)) {
      showToast('Invoice number, amount, and file are required');
      return;
    }
    setUploading(true);
    try {
      const fileData = await fileToBase64(uploadForm.file);
      await accountsApi.uploadInvoice(uploadModal.id, {
        invoiceNumber: uploadForm.invoiceNumber.trim(),
        invoiceDate: uploadForm.invoiceDate,
        dueDate: uploadForm.dueDate || null,
        remarks: uploadForm.remarks,
        fileName: uploadForm.file.name,
        fileData,
        invoiceGrandTotal: amount,
        invoiceSubtotal: amount,
        invoiceTax: 0,
      });
      setUploadModal(null);
      showToast('Invoice uploaded — original PO/GRN shown for verification');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="min-h-full font-sans text-[#0F172A]" style={{ background: PM_PAGE_BG }}>
        <div className="w-full min-w-0 max-w-full space-y-4 p-2 pb-6 sm:p-4 lg:p-6">
        {toast && (
          <div className="fixed top-4 right-4 z-50 rounded-xl bg-[#1565C0] px-4 py-3 text-sm text-white shadow-lg">
            {toast}
          </div>
        )}

        <header className="flex flex-col gap-3 border-b border-white/50 bg-gradient-to-b from-[#edf1ff]/92 to-[#eef2ff]/88 px-1 pb-3 pt-1 shadow-[0_8px_30px_-18px_rgba(30,41,59,0.12)] backdrop-blur-md sm:flex-row sm:items-start sm:justify-between sm:px-0 sm:pb-4">
          <div className="min-w-0">
            <h1 className="text-base font-semibold leading-snug tracking-tight text-slate-800 sm:text-2xl">3-Way Match</h1>
            <p className="mt-0.5 text-[11px] font-medium text-slate-500 sm:text-sm">
              {isManager ? 'Accounts Manager' : 'Accounts Payable'} · Invoice vs PO vs GRN · open a row to review the match
            </p>
          </div>
          <button
            type="button"
            onClick={load}
            className="inline-flex cursor-pointer items-center gap-2 self-start rounded-xl bg-white px-4 py-2 text-sm font-semibold text-[#1565C0] shadow-[0_8px_24px_-12px_rgba(15,23,42,0.10)]"
          >
            <i className="ri-refresh-line"></i>
            Refresh
          </button>
        </header>

        <div className="rounded-2xl border border-white/80 bg-white p-4 shadow-lg shadow-slate-200/40">
          <h2 className="text-sm font-semibold text-slate-800">Add invoice</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Invoice amount unlocks with GRN progress. Example: PO ₹100 with GRN ₹50 → invoice up to ₹50 until GRN is complete.
          </p>
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <select
              value={newInvoice.poId}
              onChange={(e) => setNewInvoice((f) => ({ ...f, poId: e.target.value }))}
              className="h-10 rounded-lg border border-slate-200 px-2 text-sm"
            >
              <option value="">Select PO</option>
              {openPos.map((po) => (
                <option key={po.poId} value={po.poId}>
                  {po.poNumber} · unlocked ₹{po.remainingAmount.toLocaleString('en-IN')} / PO ₹
                  {po.poGrandTotal.toLocaleString('en-IN')}
                </option>
              ))}
            </select>
            <input
              value={newInvoice.invoiceNumber}
              onChange={(e) => setNewInvoice((f) => ({ ...f, invoiceNumber: e.target.value }))}
              placeholder="Invoice number"
              className="h-10 rounded-lg border border-slate-200 px-3 text-sm"
            />
            <input
              type="number"
              min={0}
              step="0.01"
              value={newInvoice.amount}
              onChange={(e) => setNewInvoice((f) => ({ ...f, amount: e.target.value }))}
              placeholder="Amount (₹)"
              className="h-10 rounded-lg border border-slate-200 px-3 text-sm"
            />
            <input
              type="file"
              accept=".pdf,image/*"
              onChange={(e) => setNewInvoice((f) => ({ ...f, file: e.target.files?.[0] || null }))}
              className="h-10 text-sm"
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => void handleCreateInvoice()}
              className="h-10 rounded-lg bg-[#1E88E5] text-sm font-semibold text-white disabled:opacity-60"
            >
              {uploading ? 'Saving…' : 'Save invoice'}
            </button>
          </div>
          {openPos.length === 0 ? (
            <p className="mt-2 text-xs text-slate-500">No PO has an open amount right now.</p>
          ) : null}
        </div>

        <InvoiceStatsCards invoices={invoices} filter={statusFilter} onFilter={setStatusFilter} />

        <div className="relative overflow-hidden rounded-2xl border border-transparent bg-white px-4 py-4 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px]">
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                'radial-gradient(120% 90% at 100% 0%, rgba(30, 136, 229, 0.10) 0%, rgba(255,255,255,0) 55%)',
            }}
          />
          <div className="relative z-[1] space-y-3">
            <div className="relative w-full min-w-0 max-w-md">
              <i className="ri-search-line absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"></i>
              <input
                type="text"
                placeholder="Search by invoice, vendor, PO, GRN, or PR..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="box-border h-11 w-full min-w-0 rounded-2xl border border-transparent bg-white pl-10 pr-4 text-sm shadow-[0_8px_24px_-12px_rgba(15,23,42,0.10)] outline-none focus:border-[#90CAF9] focus:ring-2 focus:ring-[#1E88E5]/15"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ['all', 'All'],
                  ['Pending Verification', 'Pending'],
                  ['Matched', 'Matched'],
                  ['Pending Manager Approval', 'Manager'],
                  ['Approved for Payment', 'Approved'],
                  ['Discrepancy', 'Discrepancy'],
                  ['On Hold', 'On Hold'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStatusFilter(key as 'all' | InvoiceStatus)}
                  className={`cursor-pointer whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold ${
                    statusFilter === key ? 'bg-[#1E88E5] text-white' : 'bg-[#F8FAFC] text-slate-600'
                  }`}
                >
                  {label} (
                  {key === 'all' ? invoices.length : invoices.filter((i) => i.status === key).length})
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading ? (
          <p className="text-sm text-gray-500">Loading invoices…</p>
        ) : filteredInvoices.length === 0 ? (
          <div className="bg-white border border-dashed border-gray-300 rounded-xl p-10 text-center text-gray-500">
            No invoice base entries yet. Submit a GRN to create one with original PO data.
          </div>
        ) : (
          <InvoiceTable invoices={filteredInvoices} onAction={handleAction} />
        )}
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

      {uploadModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/40" onClick={() => !uploading && setUploadModal(null)} />
          <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-lg overflow-hidden">
            <div className="px-6 py-4 bg-amber-50 border-b border-amber-100">
              <h3 className="text-base font-bold text-amber-900">Upload Invoice</h3>
              <p className="text-xs text-gray-600 mt-1">
                PO {uploadModal.poNumber} · GRN {uploadModal.grnNumber || '—'} · Original amount{' '}
                ₹{uploadModal.poGrandTotal.toLocaleString('en-IN')}
              </p>
            </div>
            <div className="p-6 space-y-3">
              <div className="grid grid-cols-2 gap-3 text-xs bg-gray-50 rounded-lg p-3">
                <div>
                  <p className="text-gray-500">Vendor</p>
                  <p className="font-semibold text-gray-800">{uploadModal.vendor}</p>
                </div>
                <div>
                  <p className="text-gray-500">GRN received value</p>
                  <p className="font-semibold text-gray-800">
                    ₹{uploadModal.grnReceivedValue.toLocaleString('en-IN')}
                  </p>
                </div>
              </div>
              <label className="block text-sm font-medium text-gray-700">
                Invoice number *
                <input
                  value={uploadForm.invoiceNumber}
                  onChange={(e) => setUploadForm((f) => ({ ...f, invoiceNumber: e.target.value }))}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm font-medium text-gray-700">
                  Invoice date
                  <input
                    type="date"
                    value={uploadForm.invoiceDate}
                    onChange={(e) => setUploadForm((f) => ({ ...f, invoiceDate: e.target.value }))}
                    className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  />
                </label>
                <label className="block text-sm font-medium text-gray-700">
                  Due date
                  <input
                    type="date"
                    value={uploadForm.dueDate}
                    onChange={(e) => setUploadForm((f) => ({ ...f, dueDate: e.target.value }))}
                    className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  />
                </label>
              </div>
              <label className="block text-sm font-medium text-gray-700">
                Invoice amount (₹) *
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={uploadForm.amount}
                  onChange={(e) => setUploadForm((f) => ({ ...f, amount: e.target.value }))}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  placeholder={`Up to ${uploadModal.poGrandTotal}`}
                />
              </label>
              <label className="block text-sm font-medium text-gray-700">
                Invoice file (PDF/image) *
                <input
                  type="file"
                  accept=".pdf,image/*"
                  onChange={(e) =>
                    setUploadForm((f) => ({ ...f, file: e.target.files?.[0] || null }))
                  }
                  className="mt-1 w-full text-sm"
                />
              </label>
              <label className="block text-sm font-medium text-gray-700">
                Remarks
                <textarea
                  value={uploadForm.remarks}
                  onChange={(e) => setUploadForm((f) => ({ ...f, remarks: e.target.value }))}
                  rows={2}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                />
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setUploadModal(null)}
                  className="px-4 py-2 text-sm border border-gray-200 rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={handleUploadSubmit}
                  className="px-5 py-2 text-sm font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700 cursor-pointer disabled:opacity-50"
                >
                  {uploading ? 'Uploading…' : 'Upload & Submit'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}
