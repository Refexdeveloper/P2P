import { Fragment, useState } from 'react';
import { poApi, vendorApi } from '../../../services/api';
import { formatCompactInr } from '../cfoFormat';

type Board = Awaited<ReturnType<typeof poApi.cfoVendorBoard>>['data'];
type VendorGroup = Board['vendors'][number];

const DOC_LABELS: Record<string, string> = {
  gst: 'GST Certificate',
  pan: 'PAN Card',
  cheque: 'Cancelled Cheque',
  msme: 'MSME Certificate',
  kyc: 'KYC Form',
  msme_declaration: 'MSME Declaration Form',
};

function docLabel(docType: string, fileName?: string) {
  if (DOC_LABELS[docType]) return DOC_LABELS[docType];
  if (String(docType).startsWith('other__')) return fileName || 'Other document';
  return docType || 'Document';
}

export default function ReleasedVendorBoard({
  vendors,
  loading,
}: {
  vendors: VendorGroup[];
  loading?: boolean;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [busy, setBusy] = useState('');

  const download = async (vendorId: number, docType: string, fileName: string) => {
    const key = `${vendorId}-${docType}`;
    setBusy(key);
    try {
      const blob = await vendorApi.fetchDocumentBlob(vendorId, docType);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || 'vendor-document';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-white/80 bg-white/95 shadow-lg shadow-slate-200/40 lg:rounded-3xl">
      <div className="border-b border-slate-100 bg-gradient-to-r from-white to-violet-50/40 px-4 py-3 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-800 sm:text-base">Released PO vendors</h3>
        <p className="text-[11px] text-slate-500 sm:text-xs">
          Expand a vendor to see documents, released POs, and invoices received.
        </p>
      </div>
      <div className="space-y-2 bg-[#F8FAFC]/70 px-2 py-3 sm:px-3">
        {loading ? (
          <p className="px-3 py-8 text-center text-sm text-slate-400">Loading vendors…</p>
        ) : vendors.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-slate-400">No released POs for these filters.</p>
        ) : (
          vendors.map((group) => {
            const key = `${group.vendorId || 0}-${group.vendorName}`;
            const open = openKey === key;
            return (
              <div key={key} className="overflow-hidden rounded-2xl border border-slate-100 bg-white">
                <button
                  type="button"
                  onClick={() => setOpenKey(open ? null : key)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-slate-800">{group.vendorName}</p>
                    <p className="text-xs text-slate-500">
                      {group.poCount} PO · {formatCompactInr(group.poAmount)} · {group.invoices.length} invoice
                      {group.documents.length ? ` · ${group.documents.length} document` : ' · no document'}
                    </p>
                  </div>
                  <i className={`ri-arrow-${open ? 'up' : 'down'}-s-line text-lg text-slate-400`} />
                </button>
                {open ? (
                  <div className="space-y-4 border-t border-slate-100 px-4 py-3">
                    {group.vendor ? (
                      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                        <p><span className="text-slate-500">GSTIN</span><br />{group.vendor.gstNumber || '—'}</p>
                        <p><span className="text-slate-500">PAN</span><br />{group.vendor.panNumber || '—'}</p>
                        <p><span className="text-slate-500">Email</span><br />{group.vendor.email || '—'}</p>
                        <p><span className="text-slate-500">Category</span><br />{group.vendor.category || '—'}</p>
                      </div>
                    ) : (
                      <p className="text-xs text-amber-700">This vendor name is not linked in Vendor Master.</p>
                    )}
                    <div>
                      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Documents</p>
                      {!group.documents.length || !group.vendorId ? (
                        <p className="text-xs text-rose-700">No documents on file.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {group.documents.map((doc) => (
                            <li key={`${group.vendorId}-${doc.docType}`} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-2">
                              <span className="truncate text-xs font-medium text-slate-800">
                                {docLabel(doc.docType, doc.fileName)} · {doc.fileName}
                              </span>
                              <button
                                type="button"
                                disabled={busy === `${group.vendorId}-${doc.docType}`}
                                onClick={() => void download(group.vendorId!, doc.docType, doc.fileName)}
                                className="shrink-0 rounded-md bg-[#1E88E5] px-2 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                              >
                                Download
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div>
                      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Released POs</p>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-left text-slate-400">
                              <th className="py-1 pr-2">PO</th>
                              <th className="py-1 pr-2">Date</th>
                              <th className="py-1 pr-2">Status</th>
                              <th className="py-1 text-right">Amount</th>
                            </tr>
                          </thead>
                          <tbody>
                            {group.purchaseOrders.map((po) => (
                              <tr key={po.poId} className="border-t border-slate-100">
                                <td className="py-1.5 pr-2 font-semibold text-[#1E88E5]">{po.poNumber}</td>
                                <td className="py-1.5 pr-2 text-slate-600">{po.poDate}</td>
                                <td className="py-1.5 pr-2 text-slate-600">{po.status}</td>
                                <td className="py-1.5 text-right font-semibold">{formatCompactInr(po.amount)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                    <div>
                      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Invoices received</p>
                      {!group.invoices.length ? (
                        <p className="text-xs text-slate-500">No invoice received yet.</p>
                      ) : (
                        <ul className="space-y-1">
                          {group.invoices.map((inv) => (
                            <li key={inv.id} className="flex items-center justify-between gap-2 text-xs">
                              <span>
                                {inv.invoiceNumber} · {inv.status}
                                {inv.invoiceDate ? ` · ${inv.invoiceDate}` : ''}
                              </span>
                              <span className="font-semibold">{formatCompactInr(inv.amount)}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
