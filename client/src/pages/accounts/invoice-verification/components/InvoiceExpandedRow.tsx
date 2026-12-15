import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { InvoiceData } from '../../../../mocks/invoice-data';
import { accountsApi, poApi, prApi, rfqApi } from '../../../../services/api';
import { canCancelInvoice, canHoldInvoice, canManagerApprove, canManagerReject, canSendToManager, canUploadInvoice, canVerifyInvoice } from './invoiceActions';
import { RecordFlow, flowProgress } from '../../../../components/feature/PurchaseFlow';
import PoLedgerPanel from '../../../../components/feature/PoLedger';
import { DetailList, DetailTabs, HistoryTimeline } from '../../../../components/feature/FxDetail';

export type InvoiceAction = 'approve' | 'hold' | 'reject' | 'manager_approve' | 'manager_reject' | 'upload' | 'cancel';

interface Props {
  invoice: InvoiceData;
  canDecide: boolean;
  onAction: (type: InvoiceAction, invoice: InvoiceData) => void;
}

type TabKey = 'match' | 'payments' | 'files' | 'lineitems' | 'history';

type PreviewKind = 'pdf' | 'image' | 'other';

type FilePreview = {
  url: string;
  fileName: string;
  kind: PreviewKind;
};

type FileRow = {
  key: string;
  kind: 'invoice' | 'po' | 'pr' | 'quotation';
  label: string;
  fileName: string;
  extra?: string;
  size?: number;
  uploadedAt?: string;
  url: string;
  open?: () => Promise<void>;
};

function formatFileSize(bytes?: number) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function sniffPreview(blob: Blob, fileName: string): PreviewKind {
  const type = String(blob.type || '').toLowerCase();
  const name = String(fileName || '').toLowerCase();
  if (type.includes('pdf') || name.endsWith('.pdf')) return 'pdf';
  if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
  return 'other';
}

const KIND_META: Record<FileRow['kind'], { badge: string; icon: string; tone: string }> = {
  invoice: { badge: 'Invoice', icon: 'ri-file-list-3-line', tone: 'teal' },
  po: { badge: 'PO', icon: 'ri-file-text-line', tone: 'blue' },
  quotation: { badge: 'Quotation', icon: 'ri-file-paper-2-line', tone: 'orange' },
  pr: { badge: 'PR document', icon: 'ri-attachment-2', tone: 'violet' },
};

/** Connector between two documents in the match strip. */
function MatchLink({ ok, label, na = false }: { ok: boolean; label: string; na?: boolean }) {
  return (
    <div className={`mfx-link ${na ? 'na' : ok ? '' : 'bad'}`}>
      <i className={na ? 'ri-subtract-line' : ok ? 'ri-check-line' : 'ri-close-line'} aria-hidden></i>
      <span>{label}</span>
    </div>
  );
}

const Check = ({ ok }: { ok: boolean }) => (
  <i
    className={ok ? 'ri-checkbox-circle-fill mfx-ok' : 'ri-close-circle-fill mfx-no'}
    role="img"
    aria-label={ok ? 'Match' : 'Mismatch'}
  ></i>
);

export default function InvoiceExpandedRow({ invoice, canDecide, onAction }: Props) {
  const [tab, setTab] = useState<TabKey>('match');
  const [openingKey, setOpeningKey] = useState('');
  const [fileError, setFileError] = useState('');
  const [filePreview, setFilePreview] = useState<FilePreview | null>(null);

  const isSass = Boolean(invoice.isSass);
  const { stage } = invoice;
  /** Billed without a GRN of its own: advance, monthly payment or work order. */
  const noGrn = isSass || !invoice.grnNumber;
  const files = useMemo<FileRow[]>(() => {
    const rows: FileRow[] = [];
    if (invoice.hasInvoiceFile && invoice.id) {
      rows.push({
        key: `invoice-${invoice.id}`,
        kind: 'invoice',
        label: 'Vendor invoice',
        fileName: invoice.invoiceFileName || `Invoice-${invoice.id}`,
        extra: invoice.invoiceNumber,
        url: accountsApi.invoiceFileUrl(invoice.id),
      });
    }
    const poId = Number(invoice.poId) || 0;
    if (poId > 0) {
      const poLabel = String(invoice.poNumber || `PO-${poId}`).trim();
      rows.push({
        key: `po-${poId}`,
        kind: 'po',
        label: 'Purchase Order',
        fileName: `${poLabel}.pdf`,
        extra: poLabel,
        url: poApi.getPdfUrl(poId),
      });
    }
    (invoice.prAttachments || []).forEach((file) => {
      if (!file?.id || !file.fileName) return;
      const prId = Number(file.prId || invoice.prRecordId) || 0;
      rows.push({
        key: `pr-${file.id}`,
        kind: 'pr',
        label: 'PR / FSD document',
        fileName: file.fileName,
        extra: file.uploadedAt || '',
        size: file.size,
        uploadedAt: file.uploadedAt,
        url: prId ? prApi.attachmentFileUrl(prId, file.id) : '',
      });
    });
    (invoice.quotationFiles || []).forEach((file, idx) => {
      if (!file?.fileName) return;
      const extraId = Number(file.extraFileId || file.id) || 0;
      const submissionId = Number(file.submissionId) || 0;
      rows.push({
        key: `quote-${extraId || submissionId}-${idx}`,
        kind: 'quotation',
        label: 'Vendor quotation',
        fileName: file.fileName,
        extra: [file.vendorName, file.round ? `Round ${file.round}` : '']
          .filter(Boolean)
          .join(' · '),
        url: extraId
          ? rfqApi.quotationExtraFileUrl(extraId)
          : submissionId
            ? rfqApi.quotationFileUrl(submissionId)
            : '',
      });
    });
    return rows;
  }, [invoice]);

  useEffect(() => {
    return () => {
      if (filePreview?.url) URL.revokeObjectURL(filePreview.url);
    };
  }, [filePreview]);

  const openFile = async (row: FileRow, download = false) => {
    setFileError('');
    setOpeningKey(download ? `dl-${row.key}` : row.key);
    try {
      if (row.open && (download || !row.url)) {
        await row.open();
        return;
      }
      if (!row.url) {
        setFileError('File URL is not available');
        return;
      }
      const blob = await accountsApi.fetchAuthFile(row.url);
      if (download) {
        const a = document.createElement('a');
        const url = URL.createObjectURL(blob);
        a.href = url;
        a.download = row.fileName || 'document';
        a.click();
        URL.revokeObjectURL(url);
        return;
      }
      if (filePreview?.url) URL.revokeObjectURL(filePreview.url);
      const url = URL.createObjectURL(blob);
      setFilePreview({ url, fileName: row.fileName, kind: sniffPreview(blob, row.fileName) });
    } catch (err) {
      setFileError(err instanceof Error ? err.message : `Could not open ${row.fileName}`);
    } finally {
      setOpeningKey('');
    }
  };

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'match', label: 'Match' },
    { key: 'payments', label: 'PO payments' },
    { key: 'files', label: `Files (${files.length})` },
    { key: 'lineitems', label: 'Line items' },
    { key: 'history', label: 'History' },
  ];

  const filesPanel = (
    <div className="space-y-2.5">
      {fileError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">
          {fileError}
        </div>
      )}
      {files.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[#c5dfe5] p-6 text-center text-sm text-slate-500">
          No invoice, PR, or quotation files attached yet.
        </p>
      ) : (
        files.map((file) => {
          const meta = KIND_META[file.kind];
          const sub = [file.label, file.extra, formatFileSize(file.size)].filter(Boolean).join(' · ');
          return (
            <div key={file.key} className="mfx-file">
              <span className="mfx-file-ic">
                <i className={meta.icon} aria-hidden />
              </span>
              <div className="min-w-[180px] flex-1">
                <p className="break-all text-sm font-semibold text-[#16222f]">{file.fileName}</p>
                <p className="mt-0.5 break-words text-[13px] text-[#5f6b79]">{sub}</p>
              </div>
              <span className={`mfx-badge ${meta.tone}`}>{meta.badge}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={openingKey === file.key}
                  onClick={() => void openFile(file, false)}
                  className="tfx-btn secondary mfx-rowbtn disabled:opacity-50"
                >
                  <i className="ri-eye-line" aria-hidden></i>
                  {openingKey === file.key ? 'Opening…' : 'View'}
                </button>
                <button
                  type="button"
                  disabled={openingKey === `dl-${file.key}`}
                  onClick={() => void openFile(file, true)}
                  className="rfx-act"
                  title="Download"
                  aria-label={`Download ${file.fileName}`}
                >
                  <i className={openingKey === `dl-${file.key}` ? 'ri-loader-4-line animate-spin' : 'ri-download-2-line'} aria-hidden></i>
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );

  const previewModal =
    filePreview &&
    createPortal(
      <div className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/50">
        <div className="bg-white rounded-xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-xl">
          <div className="p-4 border-b border-gray-200 flex justify-between items-center gap-3">
            <span className="font-semibold text-gray-900 truncate">{filePreview.fileName}</span>
            <button
              type="button"
              onClick={() => {
                URL.revokeObjectURL(filePreview.url);
                setFilePreview(null);
              }}
              className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100 text-gray-500 text-xl cursor-pointer"
            >
              ×
            </button>
          </div>
          <div className="p-4 flex-1 overflow-auto bg-slate-50">
            {filePreview.kind === 'image' ? (
              <img src={filePreview.url} alt={filePreview.fileName} className="max-h-[75vh] mx-auto rounded-lg" />
            ) : filePreview.kind === 'other' ? (
              <p className="text-sm text-gray-600 text-center py-10">
                Preview is not available for this file type. Use Download.
              </p>
            ) : (
              <iframe
                title="Document preview"
                src={filePreview.url}
                className="w-full h-[75vh] border border-gray-200 rounded-lg bg-white"
              />
            )}
          </div>
        </div>
      </div>,
      document.body
    );

  const money = (value: number) => {
    const n = Number(value) || 0;
    return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
  };

  const { poMatch, grnMatch, priceMatch, overallMatch } = invoice.matchStatus;
  const ledger = invoice.ledger;
  /** One of several deliveries or invoices on the PO. */
  const partOfPo = !isSass && (invoice.expectedAmount || 0) < invoice.poGrandTotal - 1;

  return (
    <div className="min-w-0 space-y-6">
      <RecordFlow
        needsGrn={invoice.needsGrn !== false}
        progress={flowProgress({
          invoiceStatus: invoice.statusRaw,
          grnRejected: invoice.grnRejected,
          hasInvoiceFile: invoice.hasInvoiceFile,
          partPaid: Boolean(invoice.paidAmount),
        })}
      />
      <div className="mfx-bar">
        <DetailTabs<TabKey> tabs={tabs} active={tab} onChange={setTab} />
        <div className="mfx-actions">
          {canUploadInvoice(invoice) && (
            <button type="button" onClick={() => onAction('upload', invoice)} className="tfx-btn secondary sm">
              <i className="ri-upload-2-line" aria-hidden></i> {invoice.hasInvoiceFile ? 'Replace Invoice' : 'Add Invoice'}
            </button>
          )}
          {canCancelInvoice(invoice) && (
            <button type="button" onClick={() => onAction('cancel', invoice)} className="tfx-btn secondary sm">
              <i className="ri-forbid-line" aria-hidden></i> Cancel Invoice
            </button>
          )}
          {canDecide && canManagerReject(invoice) && (
            <button type="button" onClick={() => onAction('manager_reject', invoice)} className="tfx-btn mfx-danger sm">
              <i className="ri-error-warning-line" aria-hidden></i> Raise Discrepancy
            </button>
          )}
          {canDecide && canManagerApprove(invoice) && (
            <button type="button" onClick={() => onAction('manager_approve', invoice)} className="tfx-btn primary sm">
              <i className="ri-shield-check-line" aria-hidden></i> Manager Approve Payment
            </button>
          )}
          {canVerifyInvoice(invoice) && (
            <button type="button" onClick={() => onAction('reject', invoice)} className="tfx-btn mfx-danger sm">
              <i className="ri-error-warning-line" aria-hidden></i> Raise Discrepancy
            </button>
          )}
          {canHoldInvoice(invoice) && (
            <button type="button" onClick={() => onAction('hold', invoice)} className="tfx-btn mfx-warn sm">
              <i className="ri-pause-circle-line" aria-hidden></i> Put On Hold
            </button>
          )}
          {canSendToManager(invoice) && (
            <button type="button" onClick={() => onAction('approve', invoice)} className="tfx-btn primary sm">
              <i className="ri-send-plane-fill" aria-hidden></i> Send to Manager
            </button>
          )}
        </div>
      </div>

      {tab === 'match' && (
        <>
          <div className="space-y-4">
            <div className="mfx-match">
              <div className="mfx-doc">
                <p className="mfx-doc-k">
                  <i className="ri-file-text-line" aria-hidden></i> {isSass ? 'PR / Cloud amount' : 'Purchase order'}
                </p>
                <p className="mfx-doc-v">{money(invoice.poGrandTotal)}</p>
                <p className="mfx-doc-n">{invoice.poNumber || '—'}</p>
              </div>
              <MatchLink ok={poMatch} label={!poMatch ? 'PO mismatch' : stage ? `${Math.round(stage.percent * 100) / 100}% of the PO` : partOfPo ? 'Part of the PO' : 'PO matches'} />
              <div className="mfx-doc is-main">
                <p className="mfx-doc-k">
                  <i className="ri-file-list-3-line" aria-hidden></i> Invoice
                </p>
                <p className="mfx-doc-v">{money(invoice.invoiceGrandTotal)}</p>
                <p className="mfx-doc-n">{invoice.invoiceNumber}</p>
              </div>
              <MatchLink
                ok={grnMatch}
                na={noGrn}
                label={stage?.dueOn === 'after_grn' ? 'Goods received' : noGrn ? 'GRN not required' : invoice.grnRejected ? 'GRN rejected' : grnMatch ? 'GRN matches' : 'Billed more than received'}
              />
              <div className="mfx-doc">
                <p className="mfx-doc-k">
                  <i className="ri-truck-line" aria-hidden></i> Goods received
                </p>
                <p className="mfx-doc-v">{isSass ? 'N/A' : noGrn ? (ledger?.grns.length ? money(ledger.received) : 'None') : money(invoice.grnValue ?? invoice.grnReceivedValue)}</p>
                <p className="mfx-doc-n">
                  {isSass ? 'Cloud Subscription, no GRN' : stage ? `${stage.label} · payment ${stage.no} of ${stage.count}` : noGrn ? 'This order needs no GRN' : `${invoice.grnNumber || '—'}${invoice.grnNumber ? ' · with GST' : ''}`}
                </p>
              </div>
            </div>

            <div className={`mfx-verdict ${overallMatch ? '' : 'bad'}`}>
              <b>
                <i className={`text-lg ${overallMatch ? 'ri-checkbox-circle-fill' : 'ri-error-warning-fill'}`} aria-hidden></i>
                {overallMatch ? 'Full match' : 'Mismatch found'}
              </b>
              {priceMatch && (
                <span>
                  <i className="ri-check-line" aria-hidden></i> {stage ? 'Invoice equals this payment of the plan' : partOfPo ? 'Invoice equals the goods on this GRN' : 'Invoice total equals the PO'}
                </span>
              )}
              {[...invoice.discrepancies, ...(invoice.notes || [])].map((d, i) => (
                <span key={i}>{d}</span>
              ))}
            </div>
            {ledger && (ledger.plan.length > 0 || ledger.invoices.length > 1 || ledger.paid > 0 || !ledger.goodsComplete) && (
              <button type="button" onClick={() => setTab('payments')} className="pl-strip">
                <span>Already paid on this PO <b>{money(ledger.paid)}</b></span>
                <span>Left to pay <b>{money(ledger.remaining)}</b></span>
                <span className="more">{ledger.invoices.length} invoice{ledger.invoices.length > 1 ? 's' : ''} on this PO <i className="ri-arrow-right-s-line" aria-hidden></i></span>
              </button>
            )}
          </div>

          {invoice.accountsRemarks && (
            <div className="rounded-xl bg-[#fff6e9] px-4 py-3 text-sm text-[#7a3d09]">
              <p className="font-semibold">Accounts remarks</p>
              <p className="mt-0.5">{invoice.accountsRemarks}</p>
            </div>
          )}

          <div className="mfx-section">
            <h3 className="mfx-h mb-3">Documents ({files.length})</h3>
            {filesPanel}
          </div>

          <div className="mfx-section">
            <DetailList
              title="Invoice details"
              items={[
                { label: 'Invoice date', value: invoice.invoiceDate },
                { label: 'Due date', value: invoice.dueDate },
                { label: 'Payment terms', value: invoice.paymentTerms },
                { label: 'Subtotal', value: money(invoice.invoiceSubtotal) },
                { label: 'GST', value: money(invoice.invoiceGST) },
                { label: 'Grand total', value: money(invoice.invoiceGrandTotal) },
              ]}
            />
          </div>
          <div className="mfx-section">
            <DetailList
              title="Vendor and request"
              items={[
                { label: 'Vendor', value: invoice.vendor },
                { label: 'GSTIN', value: invoice.vendorGSTIN },
                { label: 'PAN', value: invoice.vendorPAN },
                { label: 'Bank', value: invoice.vendorBank ? `${invoice.vendorBank.bank} ${invoice.vendorBank.account} · ${invoice.vendorBank.ifsc}` : '' },
                ...(invoice.vendorMsme ? [{ label: 'Small vendor (MSME)', value: `${invoice.vendorMsme}${invoice.msmePayBy ? ` · pay by ${invoice.msmePayBy}` : ''}` }] : []),
                { label: 'Department', value: invoice.department },
                { label: 'Requester', value: invoice.requester },
                { label: 'PR title', value: invoice.prTitle },
                { label: 'Address', value: invoice.vendorAddress, wide: true },
              ]}
            />
          </div>
        </>
      )}

      {tab === 'payments' && ledger && <PoLedgerPanel ledger={ledger} currentInvoiceId={invoice.id} canOpenProof />}

      {tab === 'files' && filesPanel}

      {tab === 'lineitems' && (
        <div className="mfx-lines">
          <table>
            <thead>
              <tr>
                <th>Description</th>
                <th className="num">Invoice qty</th>
                <th className="num">PO qty</th>
                <th className="num">This GRN</th>
                <th className="num">All GRNs</th>
                <th className="num">Invoice price</th>
                <th className="num">PO price</th>
                <th className="num">Invoice total</th>
                <th className="mid">Qty</th>
                <th className="mid">Price</th>
                <th className="mid">GRN</th>
              </tr>
            </thead>
            <tbody>
              {invoice.lineItems.map((item) => (
                <tr key={item.id} className={!item.qtyMatch || !item.priceMatch || !item.grnMatch ? 'bad' : undefined}>
                  <td className="min-w-[200px]">{item.description}</td>
                  <td className="num">{item.invoicedQty}</td>
                  <td className="num">{item.poQty}</td>
                  <td className={`num ${!noGrn && item.grnQty < item.invoicedQty ? '!text-[#b91f38] font-semibold' : ''}`}>
                    {noGrn ? 'N/A' : item.grnQty}
                  </td>
                  <td className="num">{isSass ? 'N/A' : item.receivedQty ?? item.grnQty}</td>
                  <td className={`num ${!item.priceMatch ? '!text-[#b91f38] font-semibold' : ''}`}>{money(item.invoicedUnitPrice)}</td>
                  <td className="num">{money(item.poUnitPrice)}</td>
                  <td className="num font-semibold">{money(item.invoicedTotal)}</td>
                  <td className="mid"><Check ok={item.qtyMatch} /></td>
                  <td className="mid"><Check ok={item.priceMatch} /></td>
                  <td className="mid"><Check ok={isSass || item.grnMatch} /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={7} className="num">Invoice grand total</td>
                <td className="num !font-bold">{money(invoice.invoiceGrandTotal)}</td>
                <td colSpan={3}></td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {tab === 'history' && <HistoryTimeline items={invoice.approvalHistory} />}

      {previewModal}
    </div>
  );
}
