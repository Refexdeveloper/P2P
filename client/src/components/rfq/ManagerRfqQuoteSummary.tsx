import { useCallback, useState } from 'react';
import { rfqApi, type VendorComparisonData } from '../../services/api';
import { formatDisplayDateTime } from '../../utils/formatDate';
import {
  allQuotationFilesForRound,
  allQuotationFilesForVendor,
  type QuotationFileView,
} from '../../utils/quotationFiles';

type QuoteLine = {
  lineItemId?: string | number;
  description?: string;
  quantity?: number;
  quotedUnitPrice?: number;
  gstPercent?: number;
  quotedTotal?: number;
};

interface Props {
  data: VendorComparisonData;
  onPreviewFile?: (submissionId: number, vendorName: string, fileName: string) => void;
}

const money = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  }).format(Number(n) || 0);

function asQuoteLines(raw: unknown): QuoteLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const row = (item || {}) as QuoteLine;
      return {
        lineItemId: row.lineItemId,
        description: String(row.description || '').trim(),
        quantity: Number(row.quantity) || 0,
        quotedUnitPrice: Number(row.quotedUnitPrice) || 0,
        gstPercent: row.gstPercent != null && String(row.gstPercent) !== '' ? Number(row.gstPercent) : undefined,
        quotedTotal: Number(row.quotedTotal) || 0,
      };
    })
    .filter((row) => row.description || row.quotedUnitPrice > 0 || row.quotedTotal > 0 || row.quantity > 0);
}

function linesFromValues(values?: Record<string, unknown> | null): QuoteLine[] {
  return asQuoteLines(values?.quoteLineItems);
}

function roundQuotedPrice(round: VendorComparisonData['vendors'][number]['rounds'][number]): number {
  return Number(round.values?.quotedPrice ?? 0) || 0;
}

function vendorLatestPrice(vendor: VendorComparisonData['vendors'][number]): number {
  const rounds = [...(vendor.rounds || [])].sort((a, b) => a.round - b.round);
  const last = rounds[rounds.length - 1];
  return Number(last ? roundQuotedPrice(last) : vendor.latest?.quotedPrice) || 0;
}

function quoteLinesForVendor(vendor: VendorComparisonData['vendors'][number]): QuoteLine[] {
  const fromVendor = asQuoteLines(vendor.quoteLineItems);
  if (fromVendor.length) return fromVendor;
  const fromLatest = linesFromValues(vendor.latest);
  if (fromLatest.length) return fromLatest;
  const rounds = [...(vendor.rounds || [])].sort((a, b) => a.round - b.round);
  const last = rounds[rounds.length - 1];
  if (last) {
    const fromRound = asQuoteLines(last.quoteLineItems);
    if (fromRound.length) return fromRound;
    return linesFromValues(last.values);
  }
  return [];
}

function lineTotal(line: QuoteLine): number {
  if (Number(line.quotedTotal) > 0) return Number(line.quotedTotal);
  const qty = Number(line.quantity) || 0;
  const unit = Number(line.quotedUnitPrice) || 0;
  const gst = Number(line.gstPercent) || 0;
  return Math.round(qty * unit * (1 + gst / 100) * 100) / 100;
}

export function resolveSelectedVendorQuote(data: VendorComparisonData) {
  const vendors = data.vendors || [];
  const recommended =
    vendors.find((v) => v.isRecommended) ||
    vendors.find((v) => Number(v.id) === Number(data.recommendedVendorId)) ||
    vendors[0] ||
    null;
  const fromApi = asQuoteLines(data.recommendedQuoteLineItems);
  const recLines = fromApi.length ? fromApi : recommended ? quoteLinesForVendor(recommended) : [];
  const recommendedQuotedTotal = recommended
    ? Number(recommended.latest?.quotedPrice) ||
      vendorLatestPrice(recommended) ||
      recLines.reduce((sum, line) => sum + lineTotal(line), 0)
    : recLines.reduce((sum, line) => sum + lineTotal(line), 0);
  return {
    vendors,
    recommended,
    recLines,
    recommendedQuotedTotal,
    vendorName: data.recommendedVendorName || recommended?.name || 'Selected vendor',
    vendorEmail: String(recommended?.email || ''),
  };
}

/** Selected/recommended vendor quotation lines — used under Line Items on Standard flow. */
export function SelectedVendorQuoteLines({ data }: { data: VendorComparisonData }) {
  const { recLines, recommendedQuotedTotal, vendorName } = resolveSelectedVendorQuote(data);
  const prLines = data.pr?.lineItems || [];
  const lines =
    recLines.length > 0
      ? recLines
      : recommendedQuotedTotal > 0
        ? [
            {
              description:
                prLines.length === 1
                  ? String(prLines[0]?.description || 'Quoted amount')
                  : 'Quoted amount',
              quantity: 1,
              quotedUnitPrice: recommendedQuotedTotal,
              quotedTotal: recommendedQuotedTotal,
            } as QuoteLine,
          ]
        : [];
  if (!lines.length) return null;
  const quotedTotal =
    recommendedQuotedTotal || lines.reduce((sum, line) => sum + lineTotal(line), 0);
  return (
    <section className="overflow-hidden rounded-2xl border border-[#c5e6eb] bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]">
      <div className="bg-[#0f6b7a] px-4 py-3 text-white">
        <p className="text-[11px] font-bold uppercase tracking-wider">Selected vendor — quotation line items</p>
        <p className="mt-0.5 text-sm font-semibold opacity-95">{vendorName}</p>
      </div>
      <div className="bg-white">
        <ul className="divide-y divide-slate-100 sm:hidden">
          {lines.map((line, idx) => (
            <li key={`sel-ql-m-${idx}`} className="px-3 py-2.5">
              <p className="text-sm font-medium leading-snug text-slate-900 break-words">
                {line.description || '—'}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                <span>
                  Qty <b className="tabular-nums text-slate-700">{line.quantity || '—'}</b>
                  {line.gstPercent != null ? ` · GST ${line.gstPercent}%` : ''}
                </span>
                <span className="font-bold tabular-nums text-[#0f6b7a]">{money(lineTotal(line))}</span>
              </div>
            </li>
          ))}
          <li className="flex items-center justify-between gap-2 border-t border-[#c5e6eb] bg-[#f4fbfc] px-3 py-2.5">
            <span className="text-sm font-bold text-[#0b5361]">Quoted total</span>
            <span className="text-base font-extrabold tabular-nums text-[#0f6b7a]">{money(quotedTotal)}</span>
          </li>
        </ul>
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full min-w-0 text-sm">
            <thead>
              <tr className="bg-[#e6f6f8] text-[#0f6b7a]">
                <th className="w-10 px-3 py-2 text-center text-[11px] font-bold">#</th>
                <th className="px-3 py-2 text-left text-[11px] font-bold">Description</th>
                <th className="px-3 py-2 text-center text-[11px] font-bold whitespace-nowrap">Qty</th>
                <th className="px-3 py-2 text-right text-[11px] font-bold whitespace-nowrap">Unit</th>
                <th className="px-3 py-2 text-center text-[11px] font-bold whitespace-nowrap">GST</th>
                <th className="px-3 py-2 text-right text-[11px] font-bold whitespace-nowrap">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, idx) => (
                <tr key={`sel-ql-${idx}`} className="border-t border-gray-100">
                  <td className="px-3 py-2 text-center text-slate-500">{idx + 1}</td>
                  <td className="px-3 py-2 text-slate-900 break-words">{line.description || '—'}</td>
                  <td className="px-3 py-2 text-center tabular-nums whitespace-nowrap">{line.quantity || '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                    {money(line.quotedUnitPrice || 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-slate-500 whitespace-nowrap">
                    {line.gstPercent != null ? `${line.gstPercent}%` : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-bold tabular-nums text-[#0f6b7a] whitespace-nowrap">
                    {money(lineTotal(line))}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-[#c5e6eb] bg-[#f4fbfc]">
                <td colSpan={5} className="px-3 py-2.5 text-right text-sm font-bold text-[#0b5361]">
                  Quoted total
                </td>
                <td className="px-3 py-2.5 text-right text-base font-extrabold tabular-nums text-[#0f6b7a]">
                  {money(quotedTotal)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </section>
  );
}

export default function ManagerRfqQuoteSummary({ data, onPreviewFile }: Props) {
  const [fileBusy, setFileBusy] = useState<string | null>(null);
  const [fileError, setFileError] = useState('');

  const { vendors, recommended, recLines, recommendedQuotedTotal } = resolveSelectedVendorQuote(data);
  const recommendedRound =
    Number(data.recommendedRound) ||
    Math.max(0, ...(recommended?.rounds || []).map((r) => Number(r.round) || 0)) ||
    1;

  const totalRounds = Math.max(
    Number(data.totalRounds) || 1,
    ...vendors.map((v) => Math.max(0, ...(v.rounds || []).map((r) => Number(r.round) || 0))),
    1
  );
  const maxRoundsCap = Number(data.maxRounds) || 0;
  const roundsLabel = maxRoundsCap > 0 ? `${totalRounds} of ${maxRoundsCap}` : String(totalRounds);

  const openQuoteFile = useCallback(
    async (
      file: QuotationFileView,
      vendorName: string,
      mode: 'view' | 'download'
    ) => {
      const submissionId = Number(file.submissionId) || 0;
      const extraId = Number(file.extraFileId) || 0;
      const busyKey = `${submissionId}-${extraId}-${mode}`;
      setFileError('');
      setFileBusy(busyKey);
      try {
        if (mode === 'view' && onPreviewFile && submissionId && !extraId) {
          onPreviewFile(submissionId, vendorName, file.fileName);
          return;
        }
        const token = localStorage.getItem('p2p_token');
        const url = extraId
          ? rfqApi.quotationExtraFileUrl(extraId)
          : rfqApi.quotationFileUrl(submissionId);
        const res = await fetch(url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error('Could not load quotation file');
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        if (mode === 'download') {
          const a = document.createElement('a');
          a.href = blobUrl;
          a.download = file.fileName || 'quotation.pdf';
          a.click();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
        } else {
          window.open(blobUrl, '_blank', 'noopener,noreferrer');
          setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        }
      } catch (err) {
        setFileError(err instanceof Error ? err.message : `Could not ${mode} quotation file`);
      } finally {
        setFileBusy(null);
      }
    },
    [onPreviewFile]
  );

  const fileActions = (files: QuotationFileView[], vendorName: string) => {
    if (!files.length) {
      return <span className="text-slate-400 text-sm">—</span>;
    }
    return (
      <div className="flex min-w-0 max-w-full flex-col gap-2 sm:max-w-[200px]">
        {files.map((file, idx) => {
          const busyBase = `${Number(file.submissionId) || 0}-${Number(file.extraFileId) || 0}`;
          return (
            <div key={`${file.fileName}-${idx}`} className="inline-flex min-w-0 flex-col items-start gap-1 sm:items-center">
              <p className="w-full truncate text-left text-[11px] text-slate-600 sm:text-center" title={file.fileName}>
                {file.fileName}
              </p>
              <div className="flex flex-wrap items-center justify-start gap-1 sm:justify-center">
                <button
                  type="button"
                  disabled={fileBusy === `${busyBase}-view`}
                  onClick={() => void openQuoteFile(file, vendorName, 'view')}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#90CAF9] text-[#1565C0] text-[11px] font-semibold hover:bg-[#E3F2FD] disabled:opacity-50 cursor-pointer"
                >
                  <i className="ri-eye-line" />
                  View
                </button>
                <button
                  type="button"
                  disabled={fileBusy === `${busyBase}-download`}
                  onClick={() => void openQuoteFile(file, vendorName, 'download')}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 text-slate-700 text-[11px] font-semibold hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <i className="ri-download-line" />
                  Download
                </button>
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const justification = String(data.recommendationJustification || '').trim();
  const businessJustification = String(data.pr?.justification || '').trim();

  const renderQuoteLinesTable = (lines: QuoteLine[], quotedTotal: number, recommendedTable: boolean) => {
    const headCls = recommendedTable ? 'bg-[#e6f6f8] text-[#0f6b7a]' : 'bg-slate-50 text-slate-700';
    const footCls = recommendedTable ? 'border-[#c5e6eb] bg-[#f4fbfc]' : 'border-slate-100 bg-slate-50';
    const totalCls = recommendedTable ? 'text-[#0f6b7a]' : 'text-slate-900';
    const total = quotedTotal || lines.reduce((sum, line) => sum + lineTotal(line), 0);
    return (
      <div className="bg-white">
        {/* Mobile stacked lines */}
        <ul className="divide-y divide-slate-100 sm:hidden">
          {lines.map((line, idx) => (
            <li key={`ql-m-${idx}`} className="px-3 py-2.5">
              <div className="flex items-start gap-2">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-slate-100 text-[10px] font-bold text-slate-500">
                  {idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium leading-snug text-slate-900 break-words">
                    {line.description || '—'}
                  </p>
                  <div className="mt-1.5 grid grid-cols-3 gap-2 text-[11px] text-slate-500">
                    <span>
                      Qty <b className="tabular-nums text-slate-700">{line.quantity || '—'}</b>
                    </span>
                    <span className="text-center">
                      GST{' '}
                      <b className="tabular-nums text-slate-700">
                        {line.gstPercent != null ? `${line.gstPercent}%` : '—'}
                      </b>
                    </span>
                    <span className="text-right">
                      Unit <b className="tabular-nums text-slate-700">{money(line.quotedUnitPrice || 0)}</b>
                    </span>
                  </div>
                  <p className={`mt-1.5 text-right text-sm font-bold tabular-nums ${totalCls}`}>
                    {money(lineTotal(line))}
                  </p>
                </div>
              </div>
            </li>
          ))}
          <li className={`flex items-center justify-between gap-2 px-3 py-2.5 ${footCls}`}>
            <span className={`text-sm font-bold ${recommendedTable ? 'text-[#0b5361]' : 'text-slate-700'}`}>
              Quoted total
            </span>
            <span className={`text-base font-extrabold tabular-nums ${totalCls}`}>{money(total)}</span>
          </li>
        </ul>
        {/* Desktop table */}
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full min-w-0 text-sm">
            <thead>
              <tr className={headCls}>
                <th className="w-10 px-3 py-2 text-center text-[11px] font-bold">#</th>
                <th className="px-3 py-2 text-left text-[11px] font-bold">Description</th>
                <th className="px-3 py-2 text-center text-[11px] font-bold whitespace-nowrap">Qty</th>
                <th className="px-3 py-2 text-right text-[11px] font-bold whitespace-nowrap">Unit</th>
                <th className="px-3 py-2 text-center text-[11px] font-bold whitespace-nowrap">GST</th>
                <th className="px-3 py-2 text-right text-[11px] font-bold whitespace-nowrap">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, idx) => (
                <tr key={`ql-${idx}`} className="border-t border-gray-100">
                  <td className="px-3 py-2 text-center text-slate-500">{idx + 1}</td>
                  <td className="px-3 py-2 text-slate-900 break-words">{line.description || '—'}</td>
                  <td className="px-3 py-2 text-center tabular-nums whitespace-nowrap">{line.quantity || '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                    {money(line.quotedUnitPrice || 0)}
                  </td>
                  <td className="px-3 py-2 text-center text-slate-500 whitespace-nowrap">
                    {line.gstPercent != null ? `${line.gstPercent}%` : '—'}
                  </td>
                  <td className={`px-3 py-2 text-right font-bold tabular-nums whitespace-nowrap ${totalCls}`}>
                    {money(lineTotal(line))}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className={`border-t ${footCls}`}>
                <td
                  colSpan={5}
                  className={`px-3 py-2.5 text-right text-sm font-bold ${
                    recommendedTable ? 'text-[#0b5361]' : 'text-slate-700'
                  }`}
                >
                  Quoted total
                </td>
                <td className={`px-3 py-2.5 text-right text-base font-extrabold tabular-nums ${totalCls}`}>
                  {money(total)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {fileError ? (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{fileError}</div>
      ) : null}

      <section
        className="overflow-hidden rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50 to-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
        style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) both' }}
      >
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-100/80 px-4 py-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500 text-white">
            <i className="ri-lightbulb-flash-line" aria-hidden />
          </span>
          <div>
            <p className="text-[11px] font-extrabold uppercase tracking-wide text-amber-900">
              Business Justification
            </p>
            <p className="mt-0.5 text-xs text-amber-800/90">Requester rationale for this purchase</p>
          </div>
        </div>
        {businessJustification ? (
          <p className="whitespace-pre-wrap px-4 py-3.5 text-sm font-medium leading-relaxed text-amber-950">
            {businessJustification}
          </p>
        ) : (
          <p className="px-4 py-3.5 text-sm italic text-amber-800/80">No business justification provided.</p>
        )}
      </section>

      {justification || data.recommendedVendorName ? (
        <section
          className="overflow-hidden rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50 to-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
          style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) .06s both' }}
        >
          <div className="flex items-center gap-2 border-b border-emerald-200 bg-emerald-100/90 px-4 py-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0c9f68] text-white">
              <i className="ri-award-fill" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-extrabold uppercase tracking-wide text-emerald-950">
                Vendor Recommendation Justification
              </p>
              <p className="mt-0.5 truncate text-base font-bold text-emerald-950">
                {data.recommendedVendorName || recommended?.name || 'Recommended vendor'}
                {recommendedQuotedTotal > 0 ? (
                  <span className="ml-2 text-sm font-semibold text-emerald-800">{money(recommendedQuotedTotal)}</span>
                ) : null}
              </p>
            </div>
          </div>
          {justification ? (
            <p className="whitespace-pre-wrap px-4 py-3.5 text-sm font-medium leading-relaxed text-emerald-950">
              {justification}
            </p>
          ) : (
            <p className="px-4 py-3.5 text-sm italic text-emerald-800">
              No justification was provided with this recommendation.
            </p>
          )}
        </section>
      ) : null}

      {recLines.length > 0 ? (
        <section
          className="overflow-hidden rounded-2xl border border-[#c5e6eb] bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
          style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) .12s both' }}
        >
          <div className="bg-[#0f6b7a] px-4 py-3 text-white">
            <p className="text-[11px] font-bold uppercase tracking-wider">Recommended quotation — line items</p>
            <p className="mt-0.5 text-sm font-semibold opacity-95">
              {data.recommendedVendorName || recommended?.name || 'Recommended vendor'}
            </p>
          </div>
          {renderQuoteLinesTable(recLines, recommendedQuotedTotal, true)}
        </section>
      ) : null}

      {vendors
        .filter((vendor) => !vendor.isRecommended)
        .map((vendor) => {
          const lines = quoteLinesForVendor(vendor);
          if (!lines.length) return null;
          return (
            <section
              key={`vendor-lines-${vendor.id}`}
              className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
              style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) .16s both' }}
            >
              <div className="bg-slate-700 px-4 py-3 text-white">
                <p className="text-[11px] font-bold uppercase tracking-wider">Vendor quotation — line items</p>
                <p className="mt-0.5 text-sm font-semibold opacity-95">{vendor.name}</p>
              </div>
              {renderQuoteLinesTable(lines, vendorLatestPrice(vendor), false)}
            </section>
          );
        })}

      {vendors.length > 0 ? (
        <section
          className="overflow-hidden rounded-2xl border border-[#c5e6eb] bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
          style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) .2s both' }}
        >
          <div className="border-b border-[#c5e6eb] bg-[#f4fbfc] px-4 py-3">
            <h2 className="text-[15px] font-extrabold text-slate-900">Vendor Comparison</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {data.vendorCount || vendors.length} vendors · Recommended:{' '}
              <strong className="text-emerald-700">{data.recommendedVendorName || recommended?.name || '—'}</strong>
            </p>
          </div>
          {/* Mobile: vendor cards */}
          <div className="space-y-2.5 p-3 sm:hidden">
            {vendors.map((vendor) => {
              const price = vendorLatestPrice(vendor);
              return (
                <div
                  key={`cmp-m-${vendor.id}`}
                  className={`rounded-xl border p-3 ${
                    vendor.isRecommended
                      ? 'border-emerald-200 bg-emerald-50/50'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900 break-words">{vendor.name}</p>
                      {vendor.isRecommended ? (
                        <p className="mt-0.5 text-[10px] font-bold text-emerald-700">★ Recommended</p>
                      ) : null}
                    </div>
                    <p
                      className={`shrink-0 text-sm font-bold tabular-nums ${
                        vendor.isRecommended ? 'text-emerald-800' : 'text-slate-800'
                      }`}
                    >
                      {price ? money(price) : '—'}
                    </p>
                  </div>
                  <div className="mt-2.5 border-t border-slate-100 pt-2.5">
                    <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Quotation file
                    </p>
                    {fileActions(allQuotationFilesForVendor(vendor), vendor.name)}
                  </div>
                </div>
              );
            })}
          </div>
          {/* Desktop table */}
          <div className="hidden overflow-x-auto bg-white sm:block">
            <table className="w-full min-w-0 text-sm">
              <thead>
                <tr>
                  <th className="bg-slate-50 px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-wide text-slate-500">
                    Parameter
                  </th>
                  {vendors.map((vendor) => (
                    <th
                      key={`cmp-h-${vendor.id}`}
                      className={`px-3 py-2.5 text-center text-sm font-bold ${
                        vendor.isRecommended ? 'bg-emerald-50 text-emerald-950' : 'bg-slate-50 text-slate-900'
                      }`}
                    >
                      {vendor.name}
                      {vendor.isRecommended ? (
                        <div className="mt-1 text-[10px] font-bold text-emerald-700">★ Recommended</div>
                      ) : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-slate-100">
                  <td className="px-3 py-2.5 text-sm font-semibold text-slate-600">Quoted Price (₹)</td>
                  {vendors.map((vendor) => {
                    const price = vendorLatestPrice(vendor);
                    return (
                      <td
                        key={`cmp-price-${vendor.id}`}
                        className={`px-3 py-2.5 text-center font-bold tabular-nums ${
                          vendor.isRecommended ? 'bg-emerald-50/70 text-emerald-800' : 'text-slate-800'
                        }`}
                      >
                        {price ? money(price) : '—'}
                      </td>
                    );
                  })}
                </tr>
                <tr className="border-t border-slate-100">
                  <td className="px-3 py-2.5 text-sm font-semibold text-slate-600">Quotation File</td>
                  {vendors.map((vendor) => (
                    <td
                      key={`cmp-file-${vendor.id}`}
                      className={`px-3 py-2.5 text-center ${vendor.isRecommended ? 'bg-emerald-50/70' : ''}`}
                    >
                      {fileActions(allQuotationFilesForVendor(vendor), vendor.name)}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {vendors.some((v) =>
        (v.rounds || []).some((r) => r.quotationFileName || r.hasQuotationFile || (r.quotationFiles?.length ?? 0) > 0)
      ) ? (
        <section
          className="overflow-hidden rounded-2xl border border-[#c5e6eb] bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)]"
          style={{ animation: 'tfx-fadeUp .55s cubic-bezier(.2,.8,.2,1) .24s both' }}
        >
          <div className="border-b border-[#c5e6eb] bg-[#e6f6f8] px-4 py-3">
            <h2 className="text-[15px] font-extrabold text-[#0b5361]">Quotation Files</h2>
            <p className="mt-0.5 text-xs text-[#0f6b7a]">Quotation file for each vendor</p>
          </div>
          <div className="p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 bg-white">
            {vendors.flatMap((vendor) => {
              const rounds = [...(vendor.rounds || [])].sort((a, b) => a.round - b.round);
              const latest = rounds[rounds.length - 1];
              if (
                !latest ||
                !(
                  latest.quotationFileName ||
                  latest.hasQuotationFile ||
                  (latest.quotationFiles?.length ?? 0) > 0
                )
              ) {
                return [];
              }
              return [
                <div
                  key={`file-${vendor.id}`}
                  className={`rounded-xl border p-3 ${
                    vendor.isRecommended ? 'border-emerald-200 bg-emerald-50/40' : 'border-slate-200 bg-white'
                  }`}
                >
                  <p className="text-xs font-bold text-slate-800 truncate mb-2" title={vendor.name}>
                    {vendor.name}
                    {vendor.isRecommended ? (
                      <span className="ml-1 text-[10px] font-semibold text-emerald-700">Recommended</span>
                    ) : null}
                  </p>
                  {fileActions(allQuotationFilesForRound(latest), vendor.name)}
                </div>,
              ];
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
