import { useState, useMemo, useEffect, useCallback, Fragment, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../components/feature/DashboardLayout';
import AnimatedKpiCard from '../../components/feature/AnimatedKpiCard';
import { FlowBar, RecordFlow, flowProgress, useFlowPath } from '../../components/feature/PurchaseFlow';
import PoLedgerPanel, { type PoLedger } from '../../components/feature/PoLedger';
import { usePurchaseActions, type PurchaseAction } from '../../components/feature/usePurchaseActions';
import { DetailList, DetailTabs, HistoryTimeline } from '../../components/feature/FxDetail';
import { GRNData, GRNStatus } from '../../mocks/grn-data';
import { accountsApi, fileToAttachmentPayload } from '../../services/api';
import CreateGRNModal, { NewGRNData } from './components/CreateGRNModal';
import GRNApprovalModal from './components/GRNApprovalModal';
import '../../styles/dashboard-fx.css';
import '../../styles/match-fx.css';

const GRN_STORAGE_KEY = 'p2p_grn_entries_v1';

type ApiPo = {
  id: number;
  poNumber: string;
  prNumber?: string;
  prTitle?: string;
  vendorName?: string;
  department?: string;
  requester?: string;
  createdAt?: string;
  expectedDeliveryDate?: string;
  deliveryAddress?: string;
  paymentTerms?: string;
  gstPercentage?: number;
  subtotal?: number;
  taxAmount?: number;
  grandTotal?: number;
  priority?: string;
  vendorAcceptanceStatus?: string | null;
  vendorAcceptedAt?: string | null;
  vendorAcceptanceRemarks?: string;
  lineItems?: Array<{
    id?: string | number;
    itemName?: string;
    description?: string;
    quantity?: number;
    unitPrice?: number;
    total?: number;
  }>;
};

function loadStoredGrns(): GRNData[] {
  try {
    const raw = localStorage.getItem(GRN_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as GRNData[]) : [];
  } catch {
    return [];
  }
}

function saveStoredGrns(rows: GRNData[]) {
  try {
    localStorage.setItem(GRN_STORAGE_KEY, JSON.stringify(rows));
  } catch {
    /* ignore */
  }
}

function mapAcceptedPoToPendingGrn(po: ApiPo): GRNData {
  const lineItems = (po.lineItems || []).map((li, idx) => {
    const qty = Number(li.quantity) || 0;
    const unitPrice = Number(li.unitPrice) || 0;
    return {
      id: String(li.id || idx + 1),
      description: String(li.itemName || li.description || `Item ${idx + 1}`)
        .replace(/<[^>]+>/g, ' ')
        .trim(),
      orderedQty: qty,
      receivedQty: 0,
      pendingQty: qty,
      unitPrice,
      total: Number(li.total) || qty * unitPrice,
      condition: 'Pending Inspection' as const,
    };
  });

  return {
    grnNumber: `AWAITING-${po.poNumber}`,
    poNumber: po.poNumber,
    poId: po.id,
    prId: po.prNumber || '',
    prTitle: po.prTitle || '',
    vendor: po.vendorName || '',
    department: po.department || '',
    requester: po.requester || '',
    poDate: po.poDate || po.createdAt || '',
    expectedDeliveryDate: po.expectedDeliveryDate || '',
    receivedDate: null,
    deliveryAddress: po.deliveryAddress || '',
    paymentTerms: po.paymentTerms || '',
    lineItems,
    subtotal: Number(po.subtotal) || 0,
    gstPercentage: Number(po.gstPercentage) || 18,
    taxAmount: Number(po.taxAmount) || 0,
    grandTotal: Number(po.grandTotal) || 0,
    receivedValue: 0,
    status: 'Pending Receipt',
    priority: (po.priority === 'high' || po.priority === 'low' ? po.priority : 'medium') as
      | 'high'
      | 'medium'
      | 'low',
    receivedBy: null,
    inspectedBy: null,
    remarks: po.vendorAcceptanceRemarks || '',
    awaitingEntry: true,
    receiptHistory: [
      {
        action: 'Vendor Accepted — Ready for GRN',
        performedBy: po.vendorName || 'Vendor',
        role: 'Vendor',
        date: po.vendorAcceptedAt || po.createdAt || '',
        notes: `PO ${po.poNumber} accepted by vendor. Click Mark as Received to enter GRN details.`,
      },
    ],
  };
}

const formatCurrency = (amount: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(amount);

const formatPercent = (received: number, total: number) => {
  if (total === 0) return 0;
  return Math.round((received / total) * 100);
};

const STATUS_STYLE: Record<GRNStatus, { row: string; badge: string; icon: string; label: string }> = {
  'Pending Receipt': { row: 'teal', badge: 'blue', icon: 'ri-time-line', label: 'Pending' },
  'Partially Received': { row: 'orange', badge: 'orange', icon: 'ri-loader-2-line', label: 'Partial' },
  'Fully Received': { row: 'green', badge: 'green', icon: 'ri-check-double-line', label: 'Received' },
  'Quality Rejected': { row: 'red', badge: 'red', icon: 'ri-close-circle-line', label: 'Rejected' },
  Cancelled: { row: '', badge: '', icon: 'ri-forbid-line', label: 'Cancelled' },
};

const GRNStatusBadge = ({ status }: { status: GRNStatus }) => {
  const style = STATUS_STYLE[status] || { badge: '', icon: 'ri-time-line', label: status };
  return (
    <span className={`mfx-badge ${style.badge}`} title={status}>
      <i className={style.icon} aria-hidden></i>
      {style.label}
    </span>
  );
};

const ApprovedNote = () => (
  <p className="mt-1 flex items-center gap-1 pl-1 text-xs font-semibold text-[#08764d]">
    <i className="ri-shield-check-fill" aria-hidden></i> Approved
  </p>
);

const isRejected = (grn: GRNData) => grn.status === 'Quality Rejected';

/** More goods are coming on this PO. The button sits on its latest GRN, and saves a new one. */
const hasMoreToCome = (grn: GRNData) =>
  !grn.awaitingEntry && !isRejected(grn) && grn.status !== 'Cancelled' && grn.deliveryNo === grn.deliveryCount && (grn.ledger?.pendingQty || 0) > 0;

/** GRNs that still wait for goods: first delivery, the rest of it, or a replacement. */
const advanceDue = (grn: GRNData) => grn.advanceDue || grn.ledger?.advanceDue || 0;

const canReceive = (grn: GRNData) => !advanceDue(grn) && (grn.awaitingEntry || isRejected(grn) || hasMoreToCome(grn));

const receiveLabel = (grn: GRNData) =>
  grn.awaitingEntry ? 'Receive' : isRejected(grn) ? 'Replacement received' : 'Receive the rest';

const deliveryLabel = (grn: GRNData) =>
  (grn.deliveryCount || 0) > 1 || hasMoreToCome(grn) ? `Delivery ${grn.deliveryNo}${(grn.deliveryCount || 0) > 1 ? ` of ${grn.deliveryCount}` : ''}` : '';

/** The invoice waits to be added, or came back for a correction. */
const needsInvoice = (grn: GRNData) =>
  !isRejected(grn) && grn.status !== 'Cancelled' && ['awaiting_upload', 'discrepancy'].includes(grn.invoiceStatus || '');

/** The PO vs GRN check is done once, on a saved GRN that has goods on it. */
const canReviewGrn = (grn: GRNData) =>
  !grn.awaitingEntry &&
  !grn.reviewStatus &&
  (grn.status === 'Fully Received' || grn.status === 'Partially Received');

const ConditionBadge = ({ condition }: { condition: string }) => {
  const tone = condition === 'Good' ? 'green' : condition === 'Damaged' ? 'red' : '';
  return <span className={`mfx-badge whitespace-nowrap ${tone}`}>{condition}</span>;
};

/** Units can be fractional (e.g. 24.75 sqm); trim floating-point noise. */
const units = (n: number) => Math.round(n * 100) / 100;

/** Received so far on the PO, all its GRNs together. */
const receiptOf = (grn: GRNData) => {
  if (grn.ledger) {
    const { orderedQty, receivedQty } = grn.ledger;
    return { ordered: units(orderedQty), received: units(receivedQty), pct: formatPercent(receivedQty, orderedQty) };
  }
  const ordered = grn.lineItems.reduce((s, i) => s + i.orderedQty, 0);
  const received = grn.lineItems.reduce((s, i) => s + i.receivedQty, 0);
  return { ordered: units(ordered), received: units(received), pct: formatPercent(received, ordered) };
};

function ReceiptProgress({ grn }: { grn: GRNData }) {
  const { ordered, received, pct } = receiptOf(grn);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-bold tabular-nums text-slate-800">{pct}%</span>
        <span className="tabular-nums text-slate-500">
          {received}/{ordered}
        </span>
      </div>
      <div className="mfx-progress mt-1.5">
        <span className={pct >= 100 ? 'full' : ''} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
    </div>
  );
}

interface ReceiptModalProps {
  isOpen: boolean;
  grn: GRNData | null;
  /** Saves the receipt. Throws when the server refuses it. */
  onConfirm: (remarks: string) => Promise<void>;
  onClose: () => void;
}

function ReceiptModal({ isOpen, grn, onConfirm, onClose }: ReceiptModalProps) {
  const [remarks, setRemarks] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!isOpen || !grn) return null;

  const close = () => {
    setRemarks('');
    setError('');
    onClose();
  };
  const confirm = async () => {
    if (!remarks.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      await onConfirm(remarks.trim());
      setRemarks('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save. Please try again.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md mx-4 overflow-hidden">
        <div className="bg-gradient-to-r from-[#138899] to-[#0b5361] px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center">
              <i className="ri-truck-line text-white text-xl"></i>
            </div>
            <div>
              <h3 className="text-white font-bold text-base">Replacement Goods Received</h3>
              <p className="text-[#d8f3f6] text-xs mt-0.5">{grn.grnNumber} · {grn.vendor}</p>
            </div>
          </div>
        </div>
        <div className="p-6">
          <div className="bg-[#e6f6f8] border border-[#c5e6eb] rounded-xl p-4 mb-5">
            <p className="text-xs text-gray-500 mb-1">PO Reference</p>
            <p className="text-sm font-semibold text-gray-900">{grn.poNumber}</p>
            <p className="text-xs text-gray-500 mt-2 mb-1">Item(s)</p>
            <p className="text-sm text-gray-800">{grn.prTitle}</p>
            <p className="mt-3 text-sm text-[#0b5361]">
              This records that good replacements arrived for this GRN. It then needs a new PO vs GRN check, and its invoice can move on again.
            </p>
          </div>
          <label className="block text-sm font-semibold text-gray-700 mb-2">
            Receipt Remarks <span className="text-gray-400 font-normal">(required)</span>
          </label>
          <textarea
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder="Enter receipt notes, condition of goods, any discrepancies..."
            rows={3}
            maxLength={500}
            className="w-full border border-gray-200 rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a] resize-none"
          />
          <p className="text-xs text-gray-400 text-right mt-1">{remarks.length}/500</p>
          {error && (
            <p role="alert" className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
          <div className="flex gap-3 mt-4">
            <button
              onClick={close}
              disabled={saving}
              className="flex-1 px-4 py-2.5 text-sm font-semibold text-gray-700 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors cursor-pointer whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              onClick={() => void confirm()}
              disabled={!remarks.trim() || saving}
              className="flex-1 px-4 py-2.5 text-sm font-semibold text-white bg-[#0f6b7a] rounded-xl hover:bg-[#0b5361] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <i className="ri-check-line mr-1"></i> {saving ? 'Saving…' : 'Confirm Receipt'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function formatFileSize(bytes?: number) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function GrnLineAttachments({
  attachments,
}: {
  attachments?: Array<{ id: number; fileName: string; size?: number }>;
}) {
  const [openingKey, setOpeningKey] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ url: string; fileName: string; kind: 'pdf' | 'image' | 'other' } | null>(
    null
  );

  useEffect(() => {
    return () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const sniffKind = (blob: Blob, fileName: string): 'pdf' | 'image' | 'other' => {
    const type = String(blob.type || '').toLowerCase();
    const name = String(fileName || '').toLowerCase();
    if (type.includes('pdf') || name.endsWith('.pdf')) return 'pdf';
    if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
    return 'other';
  };

  const openFile = async (
    file: { id: number; fileName: string },
    download = false
  ) => {
    setError('');
    setOpeningKey(download ? `dl-${file.id}` : String(file.id));
    try {
      const blob = await accountsApi.fetchAuthFile(accountsApi.grnLineAttachmentUrl(file.id));
      const url = URL.createObjectURL(blob);
      if (download) {
        const a = document.createElement('a');
        a.href = url;
        a.download = file.fileName || 'grn-attachment';
        a.click();
        URL.revokeObjectURL(url);
        return;
      }
      if (preview?.url) URL.revokeObjectURL(preview.url);
      setPreview({ url, fileName: file.fileName, kind: sniffKind(blob, file.fileName) });
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not open ${file.fileName}`);
    } finally {
      setOpeningKey('');
    }
  };

  if (!attachments?.length) {
    return <span className="text-xs text-gray-400">—</span>;
  }

  return (
    <div className="space-y-1.5 min-w-[160px]">
      {error ? <p className="text-xs text-red-600">{error}</p> : null}
      {attachments.map((file) => (
        <div key={file.id} className="flex items-center gap-2">
          <i className="ri-attachment-2 text-gray-400"></i>
          <span className="text-xs text-gray-800 truncate max-w-[140px]" title={file.fileName}>
            {file.fileName}
          </span>
          {file.size ? (
            <span className="text-[10px] text-gray-400 whitespace-nowrap">{formatFileSize(file.size)}</span>
          ) : null}
          <button
            type="button"
            onClick={() => void openFile(file)}
            disabled={openingKey === String(file.id)}
            className="text-xs font-semibold text-[#0b5361] hover:underline disabled:opacity-50 cursor-pointer"
          >
            {openingKey === String(file.id) ? 'Opening…' : 'View'}
          </button>
          <button
            type="button"
            onClick={() => void openFile(file, true)}
            disabled={openingKey === `dl-${file.id}`}
            className="text-xs font-semibold text-gray-600 hover:underline disabled:opacity-50 cursor-pointer"
          >
            {openingKey === `dl-${file.id}` ? '…' : 'Download'}
          </button>
        </div>
      ))}
      {preview &&
        createPortal(
          <div className="fixed inset-0 z-[80] bg-black/60 flex items-center justify-center p-4">
            <div className="bg-white rounded-xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b">
                <p className="text-sm font-semibold text-gray-900 truncate pr-4">{preview.fileName}</p>
                <button
                  type="button"
                  onClick={() => {
                    URL.revokeObjectURL(preview.url);
                    setPreview(null);
                  }}
                  className="text-gray-500 hover:text-gray-800 cursor-pointer"
                >
                  <i className="ri-close-line text-xl"></i>
                </button>
              </div>
              <div className="flex-1 min-h-0 bg-gray-100">
                {preview.kind === 'pdf' ? (
                  <iframe title={preview.fileName} src={preview.url} className="w-full h-[70vh]" />
                ) : preview.kind === 'image' ? (
                  <div className="h-[70vh] overflow-auto flex items-center justify-center p-4">
                    <img src={preview.url} alt={preview.fileName} className="max-w-full max-h-full object-contain" />
                  </div>
                ) : (
                  <div className="p-8 text-center text-sm text-gray-600">
                    Preview is not available for this file type.{' '}
                    <button
                      type="button"
                      className="text-[#0b5361] font-semibold hover:underline cursor-pointer"
                      onClick={() => {
                        const a = document.createElement('a');
                        a.href = preview.url;
                        a.download = preview.fileName;
                        a.click();
                      }}
                    >
                      Download
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

type GrnTab = 'details' | 'items' | 'po' | 'history';

interface ExpandedGRNRowProps {
  grn: GRNData;
  onMarkReceived: () => void;
  onApprove: () => void;
  ask: (action: PurchaseAction) => void;
}

function ExpandedGRNRow({ grn, onMarkReceived, onApprove, ask }: ExpandedGRNRowProps) {
  const [activeTab, setActiveTab] = useState<GrnTab>('details');
  const { ordered, received, pct } = receiptOf(grn);

  return (
    <div className="min-w-0 space-y-6">
      <RecordFlow progress={flowProgress({ invoiceStatus: grn.invoiceStatus, grnRejected: isRejected(grn) })} />
      <div className="mfx-bar">
        <DetailTabs<GrnTab>
          tabs={[
            { key: 'details', label: 'Receipt' },
            { key: 'items', label: `Line items (${grn.lineItems.length})` },
            ...(grn.ledger ? [{ key: 'po' as const, label: 'All GRNs and invoices' }] : []),
            { key: 'history', label: 'History' },
          ]}
          active={activeTab}
          onChange={setActiveTab}
        />
        <div className="mfx-actions">
          {grn.canCancel && (
            <button type="button" onClick={() => ask({ kind: 'cancelGrn', grn })} className="tfx-btn secondary sm">
              <i className="ri-forbid-line" aria-hidden></i> Cancel GRN
            </button>
          )}
          {!grn.awaitingEntry && !isRejected(grn) && grn.status !== 'Cancelled' && grn.lineItems.some((li) => li.receivedQty > (li.returnedQty || 0)) && (
            <button type="button" onClick={() => ask({ kind: 'return', grn })} className="tfx-btn secondary sm">
              <i className="ri-arrow-go-back-line" aria-hidden></i> Return goods
            </button>
          )}
          {grn.ledger && hasMoreToCome(grn) && (
            <button type="button" onClick={() => grn.ledger && ask({ kind: 'closeShort', ledger: grn.ledger })} className="tfx-btn secondary sm">
              <i className="ri-lock-line" aria-hidden></i> Rest will not come
            </button>
          )}
          {canReceive(grn) && (
            <button type="button" onClick={onMarkReceived} className="tfx-btn primary sm">
              <i className="ri-checkbox-circle-line" aria-hidden></i>
              {grn.awaitingEntry ? 'Mark as Received' : receiveLabel(grn)}
            </button>
          )}
          {canReviewGrn(grn) && (
            <button type="button" onClick={onApprove} className="tfx-btn primary sm">
              <i className="ri-shield-check-line" aria-hidden></i> PO vs GRN Check &amp; Approve
            </button>
          )}
        </div>
      </div>

      {activeTab === 'details' && (
        <>
          {advanceDue(grn) > 0 && (
            <p className="pf-note orange"><i className="ri-information-line" aria-hidden></i>Pay the advance of {formatCurrency(advanceDue(grn))} first. Then goods can be received.</p>
          )}
          {(grn.returns || []).map((r) => (
            <p key={r.returnNumber} className="pf-note orange">
              <i className="ri-arrow-go-back-line" aria-hidden></i>
              <span>{r.returnNumber} on {r.date}: {r.items} returned. {r.reason}. {r.replacement ? 'Replacement will come.' : 'No replacement.'}{r.noteNumber ? ` Debit note ${r.noteNumber}.` : ''}</span>
            </p>
          ))}
          <div className="mfx-match">
            <div className="mfx-doc">
              <p className="mfx-doc-k">
                <i className="ri-file-text-line" aria-hidden></i> Ordered
              </p>
              <p className="mfx-doc-v">{formatCurrency(grn.subtotal)}</p>
              <p className="mfx-doc-n">{grn.poNumber} · before GST</p>
            </div>
            <div className={`mfx-link ${pct >= 100 ? '' : 'na'}`}>
              <i className={pct >= 100 ? 'ri-check-line' : 'ri-truck-line'} aria-hidden></i>
              <span>
                {received} of {ordered} units
              </span>
            </div>
            <div className="mfx-doc is-main">
              <p className="mfx-doc-k">
                <i className="ri-inbox-archive-line" aria-hidden></i> Received on this GRN
              </p>
              <p className="mfx-doc-v">{formatCurrency(grn.receivedValue)}</p>
              <p className="mfx-doc-n">{grn.awaitingEntry ? 'Awaiting GRN entry' : [grn.grnNumber, deliveryLabel(grn), 'before GST'].filter(Boolean).join(' · ')}</p>
            </div>
            <div className={`mfx-link ${pct >= 100 ? '' : 'na'}`}>
              <i className={pct >= 100 ? 'ri-check-line' : 'ri-time-line'} aria-hidden></i>
              <span>{pct}% received{(grn.deliveryCount || 0) > 1 ? ` in ${grn.deliveryCount} deliveries` : ''}</span>
            </div>
            <div className="mfx-doc">
              <p className="mfx-doc-k">
                <i className="ri-hourglass-2-line" aria-hidden></i> Pending value
              </p>
              <p className="mfx-doc-v">{formatCurrency(grn.ledger ? grn.ledger.lines.reduce((s, li) => s + li.pending * li.unitPrice, 0) : Math.max(0, grn.subtotal - grn.receivedValue))}</p>
              <p className="mfx-doc-n">{ordered > received ? `${units(ordered - received)} units still to come · before GST` : 'Nothing left to receive'}</p>
            </div>
          </div>

          {grn.remarks ? (
            <div className="rounded-xl bg-[#fff6e9] px-4 py-3 text-sm text-[#7a3d09]">
              <p className="font-semibold">Remarks</p>
              <p className="mt-0.5">{grn.remarks}</p>
            </div>
          ) : null}

          <div className="mfx-section">
            <DetailList
              title="Delivery"
              items={[
                { label: 'Expected delivery', value: grn.expectedDeliveryDate },
                { label: 'Received date', value: grn.receivedDate || 'Not yet received' },
                { label: 'Received by', value: grn.receivedBy || 'Not yet assigned' },
                { label: 'Inspected by', value: grn.inspectedBy || 'Not yet inspected' },
                ...(grn.challanNumber ? [{ label: 'Delivery challan', value: grn.challanNumber }] : []),
                ...(grn.vehicleNumber ? [{ label: 'Vehicle', value: grn.vehicleNumber }] : []),
                ...(grn.ewayBillNumber ? [{ label: 'E-way bill', value: grn.ewayBillNumber }] : []),
                { label: 'Delivery address', value: grn.deliveryAddress, wide: true },
              ]}
            />
          </div>
          <div className="mfx-section">
            <DetailList
              title="Order"
              items={[
                { label: 'Vendor', value: grn.vendor },
                { label: 'PR title', value: grn.prTitle },
                { label: 'Department', value: grn.department },
                { label: 'Requester', value: grn.requester },
                { label: 'Payment terms', value: grn.paymentTerms },
                { label: 'Subtotal', value: formatCurrency(grn.subtotal) },
                { label: `GST (${grn.gstPercentage}%)`, value: formatCurrency(grn.taxAmount) },
                { label: 'Grand total', value: formatCurrency(grn.grandTotal) },
              ]}
            />
          </div>
        </>
      )}

      {activeTab === 'items' && (
        <div className="mfx-lines">
          <table>
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">PO qty</th>
                <th className="num">On this GRN</th>
                <th className="num">Still to come</th>
                <th className="num">Unit price</th>
                <th className="num">Total</th>
                <th>Condition</th>
                <th>Attachments</th>
              </tr>
            </thead>
            <tbody>
              {grn.lineItems.map((item) => {
                const pending = grn.ledger?.lines.find((li) => li.poLineItemId === item.poLineItemId)?.pending ?? item.pendingQty;
                return (
                <tr key={item.id}>
                  <td className="min-w-[200px] font-medium">
                    {item.description}
                    {[
                      item.rejectedQty ? `${units(item.rejectedQty)} rejected` : '',
                      item.returnedQty ? `${units(item.returnedQty)} returned` : '',
                      item.batchNumber && `Batch ${item.batchNumber}`,
                      item.expiryDate && `Expires ${item.expiryDate}`,
                      item.remarks,
                    ].filter(Boolean).map((text) => <small key={text} className="block text-[12.5px] font-normal text-[#5f6b79]">{text}</small>)}
                  </td>
                  <td className="num">{units(item.poQuantity ?? item.orderedQty)}</td>
                  <td className="num font-semibold !text-[#08764d]">{units(item.receivedQty)}</td>
                  <td className={`num font-semibold ${pending > 0 ? '!text-[#9a4a08]' : ''}`}>{units(pending)}</td>
                  <td className="num">{formatCurrency(item.unitPrice)}</td>
                  <td className="num font-semibold">{formatCurrency(item.total)}</td>
                  <td>
                    <ConditionBadge condition={item.condition} />
                  </td>
                  <td>
                    <GrnLineAttachments attachments={item.attachments} />
                  </td>
                </tr>
                );
              })}
            </tbody>
            <tfoot>
              {[
                ['PO subtotal', grn.subtotal],
                [`GST (${grn.gstPercentage}%)`, grn.taxAmount],
                ['PO grand total', grn.grandTotal],
              ].map(([label, amount]) => (
                <tr key={String(label)}>
                  <td colSpan={5} className="num">{label}</td>
                  <td className="num">{formatCurrency(Number(amount))}</td>
                  <td colSpan={2}></td>
                </tr>
              ))}
            </tfoot>
          </table>
        </div>
      )}

      {activeTab === 'po' && grn.ledger && <PoLedgerPanel ledger={grn.ledger} />}

      {activeTab === 'history' && <HistoryTimeline items={grn.receiptHistory} />}
    </div>
  );
}

export default function GRNPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [filter, setFilter] = useState(() => searchParams.get('filter') || 'all');
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const invoicePath = useFlowPath()('invoice');
  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [receiptModal, setReceiptModal] = useState<{ isOpen: boolean; grn: GRNData | null }>({ isOpen: false, grn: null });
  const [approvalModal, setApprovalModal] = useState<{ isOpen: boolean; grn: GRNData | null }>({ isOpen: false, grn: null });
  const [openingInvoice, setOpeningInvoice] = useState<number | null>(null);
  const { ask, dialog } = usePurchaseActions((message) => {
    showToast(message, 'success');
    void loadAcceptedPos();
  });
  const [createGRNOpen, setCreateGRNOpen] = useState(false);
  const [newGRNs, setNewGRNs] = useState<GRNData[]>(() => loadStoredGrns());
  const [pendingFromPos, setPendingFromPos] = useState<GRNData[]>([]);
  const [loading, setLoading] = useState(true);
  const [prefillPoNumber, setPrefillPoNumber] = useState<string | undefined>();
  /** What is still to come, when earlier GRNs brought a part. */
  const [prefillOpen, setPrefillOpen] = useState<PoLedger['lines'] | undefined>();
  const [prefillPoId, setPrefillPoId] = useState<number | undefined>();

  const showToast = (text: string, type: 'success' | 'error') => {
    setToast({ text, type });
    setTimeout(() => setToast(null), 3500);
  };

  const loadAcceptedPos = useCallback(async () => {
    setLoading(true);
    try {
      const [pendingRes, grnRes] = await Promise.all([
        accountsApi.listPendingGrnPos(),
        accountsApi.listGrns(),
      ]);
      const pending = ((pendingRes.data as Record<string, unknown>[]) || []).map((row) => {
        const mapped = mapAcceptedPoToPendingGrn({
          id: Number(row.poId),
          poNumber: String(row.poNumber || ''),
          prNumber: String(row.prId || ''),
          prTitle: String(row.prTitle || ''),
          vendorName: String(row.vendor || ''),
          department: String(row.department || ''),
          requester: String(row.requester || ''),
          createdAt: String(row.poDate || ''),
          expectedDeliveryDate: String(row.expectedDeliveryDate || ''),
          deliveryAddress: String(row.deliveryAddress || ''),
          paymentTerms: String(row.paymentTerms || ''),
          gstPercentage: Number(row.gstPercentage) || 18,
          subtotal: Number(row.subtotal) || 0,
          taxAmount: Number(row.taxAmount) || 0,
          grandTotal: Number(row.grandTotal) || 0,
          vendorAcceptanceStatus: String(row.vendorAcceptanceStatus || 'accepted'),
          vendorAcceptedAt: row.vendorAcceptedAt ? String(row.vendorAcceptedAt) : null,
          vendorAcceptanceRemarks: String(row.remarks || ''),
          lineItems: ((row.lineItems as Array<Record<string, unknown>>) || []).map((li) => ({
            id: li.id as string | number,
            itemName: String(li.description || ''),
            description: String(li.description || ''),
            quantity: Number(li.orderedQty) || 0,
            unitPrice: Number(li.unitPrice) || 0,
            total: Number(li.total) || 0,
          })),
        });
        return { ...mapped, advanceDue: Number(row.advanceDue) || 0 };
      });
      setPendingFromPos(pending);

      const saved = ((grnRes.data as Record<string, unknown>[]) || []).map((g) => ({
        ...(g as unknown as GRNData),
        awaitingEntry: false,
      }));
      setNewGRNs(saved);
    } catch (err) {
      setPendingFromPos([]);
      showToast(err instanceof Error ? err.message : 'Failed to load GRN queue', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAcceptedPos();
  }, [loadAcceptedPos]);

  useEffect(() => {
    // Deep-link from Vendor Acceptance: highlight awaiting GRN only — do NOT auto-open popup.
    // Enter-fields popup opens when user clicks Mark as Received.
    const poNumber = searchParams.get('poNumber') || undefined;
    const poIdRaw = searchParams.get('poId');
    const poId = poIdRaw ? Number(poIdRaw) : undefined;
    if (poNumber || (poId && !Number.isNaN(poId))) {
      setPrefillPoNumber(poNumber);
      setPrefillPoId(poId && !Number.isNaN(poId) ? poId : undefined);
      if (searchParams.get('from') === 'vendor-acceptance') {
        showToast('PO ready for GRN — click Mark as Received to enter details', 'success');
      }
      setSearchParams({}, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openEnterGrn = (grn: GRNData) => {
    setPrefillOpen(grn.ledger?.lines);
    setPrefillPoId(grn.poId);
    setPrefillPoNumber(grn.poNumber);
    setCreateGRNOpen(true);
  };

  // Errors go back to the open popup, which shows them and keeps the typed remarks.
  const handleConfirmReceipt = async (remarks: string) => {
    if (!receiptModal.grn?.id) throw new Error('GRN not found. Refresh the page and try again.');
    const res = await accountsApi.confirmGrnReceipt(receiptModal.grn.id, remarks);
    showToast(res.message, 'success');
    setReceiptModal({ isOpen: false, grn: null });
    void loadAcceptedPos();
  };

  const openInvoice = async (grn: GRNData) => {
    if (!grn.id || openingInvoice) return;
    setOpeningInvoice(grn.id);
    try {
      await accountsApi.addInvoiceForGrn(grn.id);
      navigate(`${invoicePath}?q=${encodeURIComponent(grn.grnNumber)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not open an invoice', 'error');
    } finally {
      setOpeningInvoice(null);
    }
  };

  const handleGRNReview = async (action: 'approve' | 'reject', remarks: string) => {
    if (!approvalModal.grn?.id) throw new Error('GRN not found. Refresh the page and try again.');
    const res = await accountsApi.reviewGrn(approvalModal.grn.id, action, remarks);
    showToast(res.message, 'success');
    setApprovalModal({ isOpen: false, grn: null });
    void loadAcceptedPos();
  };

  const handleCreateGRN = async (data: NewGRNData) => {
    const matchedPo = pendingFromPos.find((p) => p.poNumber === data.poNumber);
    const poId = matchedPo?.poId || prefillPoId;
    if (!poId) throw new Error('PO not found. Refresh the page and try again.');
    // Errors go back to the popup, which keeps what was typed.
    const res = await accountsApi.submitGrn({
        poId,
        receivedDate: data.receivedDate,
        receivedBy: data.receivedBy,
        inspectedBy: data.inspectedBy,
        remarks: data.remarks,
        challanNumber: data.challanNumber,
        vehicleNumber: data.vehicleNumber,
        ewayBillNumber: data.ewayBillNumber,
        lineItems: await Promise.all(
          data.lineItems.map(async (item) => ({
            id: item.id,
            poLineItemId: item.id,
            description: item.description,
            orderedQty: item.orderedQty,
            receivedQty: item.receivedQty,
            unitPrice: item.unitPrice,
            condition: item.condition,
            remarks: item.remarks,
            rejectedQty: item.rejectedQty,
            batchNumber: item.batchNumber,
            expiryDate: item.expiryDate || null,
            attachments: await Promise.all(
              (item.attachments || []).map(async (file) => {
                const payload = await fileToAttachmentPayload(file);
                return {
                  fileName: payload.fileName,
                  fileData: payload.data,
                  mimeType: payload.mimeType,
                };
              })
            ),
          }))
        ),
      });
      setCreateGRNOpen(false);
      setPrefillPoId(undefined);
      setPrefillPoNumber(undefined);
      setPrefillOpen(undefined);
      showToast(
        res.message ||
          'GRN submitted — invoice base created. Opening Vendor Invoice to add invoice…',
        'success'
      );
      await loadAcceptedPos();
      // Straight to the next step, with this delivery already searched.
      navigate(`${invoicePath || '/scm/vendor-invoice'}?q=${encodeURIComponent(String((res.data.invoiceId && res.data.grnNumber) || data.poNumber))}`);
  };

  const processedGRNs = useMemo(() => {
    const enteredPoNumbers = new Set(newGRNs.filter((g) => g.status !== 'Cancelled').map((g) => g.poNumber));
    const awaiting = pendingFromPos.filter((p) => !enteredPoNumbers.has(p.poNumber));
    return [...newGRNs, ...awaiting];
  }, [newGRNs, pendingFromPos]);

  const filteredGRNs = useMemo(() => {
    let result = [...processedGRNs];
    if (searchTerm) {
      const q = searchTerm.toLowerCase();
      result = result.filter(g =>
        g.grnNumber.toLowerCase().includes(q) ||
        g.poNumber.toLowerCase().includes(q) ||
        g.prId.toLowerCase().includes(q) ||
        g.vendor.toLowerCase().includes(q) ||
        g.department.toLowerCase().includes(q) ||
        g.requester.toLowerCase().includes(q)
      );
    }
    if (filter !== 'all') {
      result = result.filter(g => g.status === filter);
    }
    result.sort((a, b) => {
      const order: Record<GRNStatus, number> = {
        'Pending Receipt': 0,
        'Partially Received': 1,
        'Quality Rejected': 2,
        'Fully Received': 3,
        Cancelled: 4,
      };
      return (order[a.status] ?? 5) - (order[b.status] ?? 5);
    });
    return result;
  }, [processedGRNs, searchTerm, filter]);

  const stats = useMemo(() => ({
    pending: processedGRNs.filter(g => g.status === 'Pending Receipt').length,
    partial: processedGRNs.filter(g => g.status === 'Partially Received').length,
    received: processedGRNs.filter(g => g.status === 'Fully Received').length,
    rejected: processedGRNs.filter(g => g.status === 'Quality Rejected').length,
    totalPendingValue: processedGRNs
      .filter(g => g.status === 'Pending Receipt' || g.status === 'Partially Received')
      .reduce((s, g) => s + (g.grandTotal - g.receivedValue), 0),
  }), [processedGRNs]);

  const toggleRow = (grnNumber: string) => {
    setExpandedRow(prev => prev === grnNumber ? null : grnNumber);
  };

  const toggleFilter = (key: GRNStatus) => setFilter(filter === key ? 'all' : key);

  const openReceive = (grn: GRNData) =>
    isRejected(grn) ? setReceiptModal({ isOpen: true, grn }) : openEnterGrn(grn);
  const openApproval = (grn: GRNData) => setApprovalModal({ isOpen: true, grn });

  const renderActions = (grn: GRNData) => {
    return (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {advanceDue(grn) > 0 && (grn.awaitingEntry || isRejected(grn) || hasMoreToCome(grn)) ? <p className="text-right text-[13px] font-medium leading-snug text-[#8a4207]">Advance {formatCurrency(advanceDue(grn))} has to be paid first</p> : null}
        {canReceive(grn) && (
          <button type="button" onClick={() => openReceive(grn)} className="tfx-btn primary mfx-rowbtn">
            <i className="ri-checkbox-circle-line" aria-hidden></i>
            {receiveLabel(grn)}
          </button>
        )}
        {canReviewGrn(grn) && (
          <button type="button" onClick={() => openApproval(grn)} className="tfx-btn secondary mfx-rowbtn">
            <i className="ri-shield-check-line" aria-hidden></i> Approve
          </button>
        )}
        {invoicePath && needsInvoice(grn) && (
          <Link to={`${invoicePath}?q=${encodeURIComponent(grn.grnNumber)}`} className="tfx-btn primary mfx-rowbtn">
            <i className="ri-file-upload-line" aria-hidden></i> Add invoice
          </Link>
        )}
        {invoicePath && (grn.unbilled || 0) >= 1 && (
          <button type="button" disabled={openingInvoice === grn.id} onClick={() => void openInvoice(grn)} className="tfx-btn secondary mfx-rowbtn">
            <i className="ri-file-add-line" aria-hidden></i> {grn.invoiceStatus ? 'Another invoice' : 'Add invoice'}
          </button>
        )}
      </div>
    );
  };

  const total = processedGRNs.length;
  const kpis = [
    { status: 'Pending Receipt', value: stats.pending, variant: 'pending_approval', sub: stats.pending ? 'Waiting for delivery' : 'Nothing waiting', live: stats.pending > 0 },
    { status: 'Partially Received', value: stats.partial, variant: 'hold', sub: stats.partial ? 'Some items to come' : 'No part deliveries', live: stats.partial > 0 },
    { status: 'Fully Received', value: stats.received, variant: 'approved', sub: stats.received ? 'Everything arrived' : 'None received yet', live: false },
    { status: 'Quality Rejected', value: stats.rejected, variant: 'rejected', sub: stats.rejected ? 'Failed inspection' : 'No rejections', live: false },
  ] as const;

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
        <section className="tfx-hero tfx-hero--plain">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="tfx-hi">Goods receipt</div>
            <h1>
              <span className="tfx-shimmer">Goods Receipt Note (GRN)</span>
            </h1>
            <p>Record what arrived against each vendor-accepted purchase order</p>
          </div>
        </section>

        <section className="tfx-kpis mb-4">
          <div className="tfx-kpis-6 grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5">
            {kpis.map((k, i) => (
              <AnimatedKpiCard
                key={k.status}
                title={k.status}
                value={k.value}
                variant={k.variant}
                index={i}
                total={total}
                subtitle={k.sub}
                live={k.live}
                selected={filter === k.status}
                toastText={filter === k.status ? 'Showing all receipts' : `Showing ${k.status.toLowerCase()}`}
                onClick={() => toggleFilter(k.status)}
              />
            ))}
            <AnimatedKpiCard
              title="Pending Value"
              value={stats.totalPendingValue}
              displayValue={new Intl.NumberFormat('en-IN', {
                style: 'currency',
                currency: 'INR',
                notation: 'compact',
                maximumFractionDigits: 1,
              }).format(stats.totalPendingValue)}
              variant="payments"
              index={4}
              total={total}
              percent={total ? ((stats.pending + stats.partial) / total) * 100 : 0}
              subtitle="Still to be received"
              footText={`${stats.pending + stats.partial} awaiting receipt`}
              interactive={false}
            />
          </div>
        </section>

        <div className="p-2 pb-6 pt-0 sm:p-3 sm:pt-0 lg:p-6 lg:pt-0">
          <FlowBar current="grn" />
          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white">
            <div className="space-y-4 px-4 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3.5">
                  <div className="tfx-panel-ic flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
                    <i className="ri-truck-line text-xl" aria-hidden />
                  </div>
                  <div>
                    <h2 className="tfx-panel-title text-lg font-semibold text-slate-900">Receipts</h2>
                    <p className="mt-1.5 text-sm text-slate-500">Open a row to see delivery details</p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => void loadAcceptedPos()}
                    className="tfx-btn secondary sm disabled:opacity-60"
                  >
                    <i className={`ri-refresh-line ${loading ? 'animate-spin' : ''}`} aria-hidden></i> Refresh
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPrefillPoId(undefined);
                      setPrefillPoNumber(undefined);
                      setCreateGRNOpen(true);
                    }}
                    className="tfx-btn primary sm"
                  >
                    <i className="ri-add-line" aria-hidden></i> Enter GRN
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative w-full sm:w-80">
                  <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden></i>
                  <input
                    type="text"
                    aria-label="Search receipts"
                    placeholder="Search GRN, PO, vendor, requester"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="tfx-input h-10 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    { key: 'all', label: 'All', count: total },
                    { key: 'Pending Receipt', label: 'Pending', count: stats.pending },
                    { key: 'Partially Received', label: 'Partial', count: stats.partial },
                    { key: 'Fully Received', label: 'Received', count: stats.received },
                    { key: 'Quality Rejected', label: 'Rejected', count: stats.rejected },
                  ].map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      aria-pressed={filter === tab.key}
                      onClick={() => setFilter(tab.key)}
                      className={`tfx-tab inline-flex h-10 cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl px-3.5 text-[13px] font-semibold ${
                        filter === tab.key
                          ? 'is-active border border-transparent text-white'
                          : 'border border-[#e3eaef] bg-white text-slate-700'
                      }`}
                    >
                      {tab.label}
                      <span className="tfx-cnt">{tab.count}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {loading && total === 0 ? (
              <p className="p-10 text-center text-sm text-slate-500">Loading vendor-accepted POs…</p>
            ) : filteredGRNs.length === 0 ? (
              <div className="p-12 text-center">
                <i className="ri-truck-line text-5xl text-[#bfdfe5]" aria-hidden></i>
                <p className="mt-3 text-sm text-slate-600">
                  {total
                    ? 'No receipts match this search or filter.'
                    : 'No vendor-accepted POs ready for GRN. Accept a PO on Vendor PO Acceptance first.'}
                </p>
                {(searchTerm || filter !== 'all') && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchTerm('');
                      setFilter('all');
                    }}
                    className="tfx-btn secondary sm mt-4"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Phone / tablet */}
                <div className="space-y-3 p-3 min-[992px]:hidden">
                  {filteredGRNs.map((grn) => {
                    const isExpanded = expandedRow === grn.grnNumber;
                    return (
                      <div key={grn.grnNumber} className={`mfx-card ${isExpanded ? 'is-open' : ''}`}>
                        <button
                          type="button"
                          onClick={() => toggleRow(grn.grnNumber)}
                          aria-expanded={isExpanded}
                          className="block w-full cursor-pointer text-left"
                        >
                          <span className="flex items-start justify-between gap-3">
                            <span className="min-w-0 break-words text-sm font-bold text-[#0f6b7a]">
                              {grn.awaitingEntry ? 'Awaiting GRN' : grn.grnNumber}
                              {deliveryLabel(grn) && <span className="block text-xs font-semibold text-slate-600">{deliveryLabel(grn)}</span>}
                            </span>
                            <i
                              className={`text-xl leading-none text-[#0f6b7a] ${isExpanded ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}`}
                              aria-hidden
                            ></i>
                          </span>
                          <span className="mt-1.5 block text-sm font-semibold text-[#16222f]">{grn.prTitle || '—'}</span>
                          <span className="mt-0.5 block text-[13px] text-slate-500">
                            {grn.vendor || '—'} · {grn.poNumber}
                          </span>
                          <span className="mt-2 block text-lg font-bold tabular-nums text-[#0e1726]">
                            {formatCurrency(grn.grandTotal)}
                          </span>
                        </button>
                        <div className="mt-2">
                          <ReceiptProgress grn={grn} />
                        </div>
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <GRNStatusBadge status={grn.status} />
                            {grn.reviewStatus === 'approved' && <ApprovedNote />}
                          </div>
                          {renderActions(grn)}
                        </div>
                        {isExpanded && (
                          <div className="mt-4 border-t border-[#e6eff2] pt-4">
                            <ExpandedGRNRow
                              grn={grn}
                              onMarkReceived={() => openReceive(grn)}
                              onApprove={() => openApproval(grn)}
                              ask={ask}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Desktop */}
                <div className="hidden px-4 pb-4 pt-1 min-[992px]:block">
                  <table className="rfx-table mfx-table w-full border-separate border-spacing-x-0 border-spacing-y-2.5">
                    <colgroup>
                      <col className="w-[20%]" />
                      <col className="w-[18%]" />
                      <col className="w-[14%]" />
                      <col className="w-[10%]" />
                      <col className="w-[10%]" />
                      <col className="w-[14%]" />
                      <col className="w-[14%]" />
                    </colgroup>
                    <thead>
                      <tr>
                        {['GRN / PO', 'Title', 'Vendor', 'PO value', 'Received', 'Status', 'Actions'].map((label) => (
                          <th
                            key={label}
                            className={`tfx-th text-[12.5px] font-semibold text-slate-600 ${
                              label === 'PO value' || label === 'Actions' ? 'text-right' : 'text-left'
                            }`}
                          >
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredGRNs.map((grn, rowIndex) => {
                        const isExpanded = expandedRow === grn.grnNumber;
                        return (
                          <Fragment key={grn.grnNumber}>
                            <tr
                              className={`rfx-row tone-${STATUS_STYLE[grn.status]?.row || 'teal'} cursor-pointer ${isExpanded ? 'is-open' : ''}`}
                              style={{ '--r': Math.min(rowIndex, 8) } as CSSProperties}
                              onClick={() => toggleRow(grn.grnNumber)}
                            >
                              <td>
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <button
                                    type="button"
                                    className="mfx-toggle"
                                    aria-expanded={isExpanded}
                                    aria-label={`Receipt details for ${grn.poNumber}`}
                                  >
                                    <i className="ri-arrow-right-s-line" aria-hidden></i>
                                  </button>
                                  <div className="min-w-0">
                                    <p className="rfx-prno break-words leading-snug">
                                      {grn.awaitingEntry ? 'Awaiting GRN' : grn.grnNumber}
                                    </p>
                                    <p className="mt-0.5 truncate text-xs text-slate-500" title={grn.poNumber}>
                                      {grn.poNumber}
                                    </p>
                                    {deliveryLabel(grn) && <p className="mt-0.5 text-xs font-semibold text-[#0f6b7a]">{deliveryLabel(grn)}</p>}
                                  </div>
                                </div>
                              </td>
                              <td title={grn.prTitle}>
                                <p className="line-clamp-2 text-sm font-semibold leading-snug text-slate-800">{grn.prTitle || '—'}</p>
                                <p className="mt-0.5 truncate text-xs text-slate-500" title={grn.prId}>{grn.prId || '—'}</p>
                              </td>
                              <td>
                                <p className="line-clamp-2 text-sm font-medium leading-snug text-slate-800" title={grn.vendor}>
                                  {grn.vendor || '—'}
                                </p>
                                <p className="mt-0.5 truncate text-xs text-slate-500" title={`${grn.department} · ${grn.requester}`}>
                                  {grn.department || '—'}
                                </p>
                              </td>
                              <td className="text-right">
                                <span className="text-sm font-bold tabular-nums text-slate-900">{formatCurrency(grn.grandTotal)}</span>
                              </td>
                              <td>
                                <ReceiptProgress grn={grn} />
                              </td>
                              <td>
                                <GRNStatusBadge status={grn.status} />
                                {grn.reviewStatus === 'approved' && <ApprovedNote />}
                                {grn.priority ? (
                                  <p className={`mt-1 pl-1 text-xs capitalize ${grn.priority === 'high' ? 'font-semibold text-[#b91f38]' : 'text-slate-500'}`}>
                                    {grn.priority} priority
                                  </p>
                                ) : null}
                              </td>
                              <td onClick={(e) => e.stopPropagation()}>{renderActions(grn)}</td>
                            </tr>
                            {isExpanded && (
                              <tr>
                                <td colSpan={7} className="p-0">
                                  <div className="mfx-detail">
                                    <ExpandedGRNRow
                                      grn={grn}
                                      onMarkReceived={() => openReceive(grn)}
                                      onApprove={() => openApproval(grn)}
                              ask={ask}
                                    />
                                  </div>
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

      {/* Receipt Modal */}
      <ReceiptModal
        isOpen={receiptModal.isOpen}
        grn={receiptModal.grn}
        onConfirm={handleConfirmReceipt}
        onClose={() => setReceiptModal({ isOpen: false, grn: null })}
      />

      {/* GRN Approval Modal */}
      <GRNApprovalModal
        isOpen={approvalModal.isOpen}
        grn={approvalModal.grn}
        onReview={handleGRNReview}
        onClose={() => setApprovalModal({ isOpen: false, grn: null })}
      />

      {/* Create GRN Modal */}
      <CreateGRNModal
        isOpen={createGRNOpen}
        onClose={() => {
          setCreateGRNOpen(false);
          setPrefillPoNumber(undefined);
          setPrefillPoId(undefined);
          setPrefillOpen(undefined);
        }}
        onSubmit={handleCreateGRN}
        initialPoNumber={prefillPoNumber}
        initialPoId={prefillPoId}
        openLines={prefillOpen}
      />

      {dialog}
      {/* Toast */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50">
          <div className={`px-5 py-3 rounded-xl shadow-lg flex items-center gap-2 text-sm font-semibold ${
            toast.type === 'success' ? 'bg-emerald-700 text-white' : 'bg-red-700 text-white'
          }`}>
            <i className={toast.type === 'success' ? 'ri-check-double-line' : 'ri-close-circle-line'}></i>
            {toast.text}
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}
