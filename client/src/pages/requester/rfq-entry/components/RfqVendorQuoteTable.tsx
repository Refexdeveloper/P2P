import { useEffect, useMemo, useState } from 'react';
import { currencySymbol, formatMoney, normalizeCurrency } from '../../../../constants/currency';
import '../../../../styles/dashboard-fx.css';
import '../../../../styles/match-fx.css';
import '../../../../styles/rfq-fx.css';

export function vendorInitials(name: string) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] || '?') + (words[1]?.[0] || '')).toUpperCase();
}

export interface RfqQuoteTableFile {
  fileName: string;
  extraFileId?: number | null;
  isLocal?: boolean;
  isPrimary?: boolean;
  /** Manual Create PO — stored on disk/GCS after Save Draft */
  storedName?: string | null;
}

export interface RfqQuoteTableRow {
  id: string;
  invitationId: number;
  vendorName: string;
  inviteMode?: 'email' | 'manual';
  status: string;
  round: number;
  hasActiveQuote?: boolean;
  isRecommended?: boolean;
  canSendBack?: boolean;
  quotationFileName?: string;
  /** All quotation files for the focused round (local + saved). */
  quotationFiles?: RfqQuoteTableFile[];
  /** Extra-file id when previewing a specific saved attachment (not the primary blob). */
  quotationExtraFileId?: number | null;
  /** Server submission id for Open / View of saved quotation file */
  quotationSubmissionId?: number | null;
  /** Alias used by RFQ detail API table rows */
  submissionId?: number | null;
  /** True when a local File is still in browser memory (not yet uploaded) */
  hasLocalQuotationFile?: boolean;
  /** Manual Create PO — GCS/disk storedName for Preview after Save */
  quotationStoredName?: string | null;
  quotes?: Array<{
    round: number;
    quotedPrice: number;
    status?: string;
    submissionId?: number | null;
    quotationFileName?: string;
    quotationFiles?: RfqQuoteTableFile[];
  }>;
  fieldValues?: Record<string, unknown>;
}

interface Props {
  rows: RfqQuoteTableRow[];
  recommendedId: number | null;
  quotedCount: number;
  isFinalized?: boolean;
  /** Super Admin: allow Edit on existing quotes after RFQ finalize / PO sign */
  allowEditWhenFinalized?: boolean;
  maxRounds?: number | null;
  /** Hard ceiling for “Next round” (Create PR uses 4). Defaults to 20. */
  roundCeiling?: number | null;
  /** PR currency for price / reduction display (INR | USD | EUR). */
  currency?: string | null;
  onEdit: (row: RfqQuoteTableRow, targetRound?: number) => void;
  onChoose: (row: RfqQuoteTableRow) => void;
  onRemove: (row: RfqQuoteTableRow) => void;
  onResend?: (row: RfqQuoteTableRow) => void;
  onSendBack?: (row: RfqQuoteTableRow) => void;
  onViewFile?: (row: RfqQuoteTableRow) => void;
  onNextRound?: (nextRound: number) => void;
  /** Delete a quotation round (Q2+) for all vendors — does NOT remove the vendor */
  onRemoveRound?: (round: number) => void;
  /** One price per vendor. Hides round tabs, Next round, Re-quote, and reduction columns. */
  singleQuote?: boolean;
  removingId?: number | null;
  resendingId?: number | null;
  preferredTab?: number | null;
}

export function roundQuote(row: RfqQuoteTableRow, roundNum: number) {
  const quotes = Array.isArray(row.quotes) ? row.quotes : [];
  return (
    quotes.find((q) => Number(q.round) === roundNum && q.status === 'submitted') ||
    quotes.find((q) => Number(q.round) === roundNum && Number(q.quotedPrice) > 0) ||
    quotes.find((q) => Number(q.round) === roundNum) ||
    null
  );
}

export function fileMetaForRow(row: RfqQuoteTableRow, focusRound: number) {
  const quote = roundQuote(row, focusRound);
  const fileName =
    (quote?.quotationFileName && String(quote.quotationFileName)) ||
    (row.quotationFileName && String(row.quotationFileName)) ||
    '';
  const submissionId =
    (quote?.submissionId != null && Number(quote.submissionId)) ||
    (row.quotationSubmissionId != null && Number(row.quotationSubmissionId)) ||
    (row.submissionId != null && Number(row.submissionId)) ||
    null;
  return {
    fileName,
    submissionId: submissionId && Number.isFinite(submissionId) && submissionId > 0 ? submissionId : null,
  };
}

function normalizeQuoteFiles(
  files?: Array<{
    fileName?: string;
    extraFileId?: number | null;
    id?: number | null;
    isLocal?: boolean;
    isPrimary?: boolean;
    storedName?: string | null;
  }>
): RfqQuoteTableFile[] {
  if (!Array.isArray(files)) return [];
  return files
    .map((f) => ({
      fileName: String(f.fileName || ''),
      extraFileId: f.extraFileId ?? f.id ?? null,
      isLocal: Boolean(f.isLocal),
      isPrimary: Boolean(f.isPrimary),
      storedName: f.storedName ? String(f.storedName) : null,
    }))
    .filter((f) => f.fileName);
}

export function filesForRow(row: RfqQuoteTableRow, focusRound: number): RfqQuoteTableFile[] {
  const quote = roundQuote(row, focusRound);
  const fromQuote = dedupeQuoteFiles(normalizeQuoteFiles(quote?.quotationFiles));
  if (fromQuote.length) return fromQuote;
  const fromRow = dedupeQuoteFiles(normalizeQuoteFiles(row.quotationFiles));
  if (fromRow.length) return fromRow;
  const meta = fileMetaForRow(row, focusRound);
  if (meta.fileName || row.hasLocalQuotationFile) {
    return [
      {
        fileName: meta.fileName || 'Attached',
        extraFileId: null,
        isLocal: Boolean(row.hasLocalQuotationFile) && !meta.submissionId,
        isPrimary: true,
      },
    ];
  }
  return [];
}

function dedupeQuoteFiles(files: RfqQuoteTableFile[]): RfqQuoteTableFile[] {
  const seen = new Set<string>();
  const out: RfqQuoteTableFile[] = [];
  for (const file of files) {
    const key = file.fileName.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

export function isImageFileName(name: string) {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name || '');
}

export function isPdfFileName(name: string) {
  return /\.pdf$/i.test(name || '');
}

export function roundPrice(row: RfqQuoteTableRow, roundNum: number): number | null {
  const hit = roundQuote(row, roundNum);
  if (hit && Number(hit.quotedPrice) > 0) return Number(hit.quotedPrice) || 0;
  if (hit && hit.status === 'submitted') return Number(hit.quotedPrice) || 0;
  // Do not fall back to another round's price — Q1/Q2 must stay independent
  return null;
}

export function usedRoundCount(rows: RfqQuoteTableRow[]) {
  let max = 1;
  for (const row of rows) {
    max = Math.max(max, Number(row.round) || 1);
    for (const q of row.quotes || []) {
      max = Math.max(max, Number(q.round) || 0);
    }
  }
  return Math.max(1, max);
}

type RoundTab = 'all' | number;

export default function RfqVendorQuoteTable({
  rows,
  recommendedId,
  quotedCount,
  isFinalized,
  allowEditWhenFinalized = false,
  maxRounds = null,
  roundCeiling = null,
  onEdit,
  onChoose,
  onRemove,
  onResend,
  onSendBack,
  onViewFile,
  onNextRound,
  onRemoveRound,
  singleQuote = false,
  removingId,
  resendingId,
  preferredTab,
  currency,
}: Props) {
  const quoteEditLocked = Boolean(isFinalized) && !allowEditWhenFinalized;
  const moneyCode = normalizeCurrency(currency);
  const moneySym = currencySymbol(moneyCode);
  const formatCurrency = (n: number) =>
    formatMoney(n, moneyCode, { maximumFractionDigits: 0, minimumFractionDigits: 0 });
  const dataRounds = usedRoundCount(rows);
  const ceiling =
    roundCeiling != null && Number(roundCeiling) > 0
      ? Math.min(20, Math.max(1, Number(roundCeiling)))
      : 20;
  /** Current open rounds from parent (after delete). Fall back to data/added tabs. */
  const currentMax =
    maxRounds != null && Number(maxRounds) > 0 ? Math.min(ceiling, Math.max(1, Number(maxRounds))) : null;
  const [addedTabs, setAddedTabs] = useState(0);
  const roundCount = Math.max(
    1,
    Math.min(ceiling, currentMax != null ? currentMax : Math.max(dataRounds, addedTabs, 1))
  );
  const [activeTab, setActiveTab] = useState<RoundTab>(dataRounds);

  useEffect(() => {
    if (currentMax != null) {
      setAddedTabs(currentMax);
      setActiveTab((tab) => {
        if (tab === 'all') return tab;
        const n = Number(tab);
        return n > currentMax ? currentMax : tab;
      });
      return;
    }
    setAddedTabs((prev) => Math.min(ceiling, Math.max(prev, dataRounds)));
  }, [dataRounds, currentMax, ceiling]);

  useEffect(() => {
    const tab = Number(preferredTab);
    if (tab >= 1 && tab <= roundCount) setActiveTab(tab);
  }, [preferredTab, roundCount]);

  const visibleRounds = useMemo(() => {
    if (activeTab === 'all') return Array.from({ length: roundCount }, (_, i) => i + 1);
    return Array.from({ length: Number(activeTab) }, (_, i) => i + 1);
  }, [activeTab, roundCount]);

  const addNextRound = () => {
    const next = roundCount + 1;
    if (next > ceiling) return;
    setAddedTabs(next);
    setActiveTab(next);
    onNextRound?.(next);
  };

  const deleteRoundTab = (round: number) => {
    if (round <= 1 || !onRemoveRound) return;
    onRemoveRound(round);
    const nextCount = Math.max(1, roundCount - 1);
    setAddedTabs(nextCount);
    setActiveTab((tab) => {
      if (tab === 'all') return 'all';
      const n = Number(tab);
      if (n === round) return Math.max(1, round - 1);
      if (n > round) return Math.max(1, n - 1);
      return tab;
    });
  };

  const stats = rows.map((row) => {
    const prices = Array.from({ length: roundCount }, (_, i) => roundPrice(row, i + 1));
    const filled = prices.filter((p) => p != null) as number[];
    const q1 = prices[0] ?? filled[0] ?? 0;
    const latest = filled.length ? filled[filled.length - 1] : 0;
    const latestRound = prices.reduce((acc, p, i) => (p != null ? i + 1 : acc), filled.length ? 1 : 0);
    const focusRound = activeTab === 'all' ? latestRound : Number(activeTab);
    const focusPrice = prices[focusRound - 1];
    const prevPrice = focusRound > 1 ? prices[focusRound - 2] : null;
    const reduction =
      activeTab === 'all'
        ? filled.length >= 2
          ? q1 - latest
          : 0
        : prevPrice != null && focusPrice != null
          ? prevPrice - focusPrice
          : 0;
    const reductionBase = activeTab === 'all' ? q1 : prevPrice ?? 0;
    const reductionPct =
      reductionBase > 0 && (activeTab === 'all' ? latestRound >= 2 : focusRound >= 2 && focusPrice != null)
        ? (reduction / reductionBase) * 100
        : 0;
    return { row, prices, q1, latest, latestRound, focusRound, focusPrice, reduction, reductionPct };
  });
  const highest = stats.reduce((max, s) => Math.max(max, s.q1, s.latest, s.focusPrice ?? 0), 0);
  const quotedInTab =
    activeTab === 'all' ? quotedCount : stats.filter((s) => s.prices[Number(activeTab) - 1] != null).length;

  /** With one round there is nothing to save against yet, so the column stays hidden. */
  const showSaving = !singleQuote && visibleRounds.length > 1;
  const lowest = stats.reduce((min, s) => {
    const p = singleQuote || activeTab === 'all' ? s.latest : s.focusPrice ?? 0;
    return p > 0 && (min === 0 || p < min) ? p : min;
  }, 0);

  const tabLabel = singleQuote
    ? 'Tap Edit quote to fill the price, then Choose a vendor.'
    : activeTab === 'all'
      ? 'All rounds — first price against the latest price.'
      : `Round Q${activeTab} — tap Edit quote to fill this round, then Choose a vendor.`;

  return (
    <div className="rfe-sec">
      <div className="rfe-sec-h">
        <div className="rfe-sec-t">
          <span className="rfe-sec-ic">
            <i className="ri-price-tag-3-line" />
          </span>
          <div>
            <h2>Vendor quotes</h2>
            <p>{tabLabel}</p>
          </div>
        </div>
        <span className="mfx-badge teal">
          {singleQuote
            ? `${quotedCount} of ${rows.length} quoted`
            : `${quotedInTab} of ${rows.length} ${activeTab === 'all' ? 'quoted' : `quoted in Q${activeTab}`}`}
        </span>
      </div>

      {!singleQuote && (
        <div className="rfe-rounds" role="group" aria-label="Quote rounds">
          {Array.from({ length: roundCount }, (_, i) => i + 1).map((r) => {
            const selected = activeTab === r;
            const count = stats.filter((s) => s.prices[r - 1] != null).length;
            return (
              <div key={r} className={`rfe-round ${selected ? 'on' : ''}`}>
                <button type="button" aria-pressed={selected} onClick={() => setActiveTab(r)}>
                  Round Q{r}
                  <small>
                    {count}/{rows.length}
                  </small>
                </button>
                {r > 1 && onRemoveRound && !isFinalized && (
                  <button
                    type="button"
                    className="x"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteRoundTab(r);
                    }}
                    title={`Delete round Q${r} only (vendors stay)`}
                    aria-label={`Delete round Q${r}`}
                  >
                    <i className="ri-close-line" />
                  </button>
                )}
              </div>
            );
          })}
          {roundCount > 1 && (
            <div className={`rfe-round ${activeTab === 'all' ? 'on' : ''}`}>
              <button type="button" aria-pressed={activeTab === 'all'} onClick={() => setActiveTab('all')}>
                All rounds
              </button>
            </div>
          )}
          {!isFinalized && roundCount < ceiling && (
            <div className="rfe-round add">
              <button type="button" onClick={addNextRound}>
                <i className="ri-add-line" />
                Next round
              </button>
            </div>
          )}
        </div>
      )}

      <div className="overflow-x-auto px-3 pb-3 pt-2 sm:px-5">
        <table className="rfe-q">
          <thead>
            <tr>
              <th>Vendor</th>
              {singleQuote ? (
                <th className="num">Price</th>
              ) : (
                visibleRounds.map((r) => (
                  <th key={r} className="num">
                    Q{r} price
                  </th>
                ))
              )}
              {showSaving && <th className="num">Saving ({moneySym})</th>}
              <th className="rfe-col-level">Price level</th>
              <th>Quotation files</th>
              <th className="num">Action</th>
            </tr>
          </thead>
          <tbody>
            {stats.map(({ row, prices, latest, latestRound, focusPrice, reduction, reductionPct }) => {
              const isRecommended = Number(recommendedId) === Number(row.invitationId) || Boolean(row.isRecommended);
              const awaitingManual = row.inviteMode === 'manual' && !row.hasActiveQuote;
              const awaitingEmail =
                row.inviteMode !== 'manual' &&
                !row.hasActiveQuote &&
                (row.status === 'invited' || row.status === 'sent_back');
              const tabRound = singleQuote ? null : activeTab === 'all' ? null : Number(activeTab);
              const hasTabQuote = tabRound ? prices[tabRound - 1] != null : row.hasActiveQuote;
              const shownPrice = singleQuote ? (latest > 0 ? latest : null) : tabRound ? focusPrice : latest;
              const barValue = shownPrice ?? 0;
              const isLowest = rows.length > 1 && lowest > 0 && barValue === lowest;
              const fileFocusRound = singleQuote
                ? latestRound || Number(row.round) || 1
                : tabRound || latestRound || Number(row.round) || 1;
              const fileMeta = fileMetaForRow(row, fileFocusRound);
              const quoteFiles = filesForRow(row, fileFocusRound);
              const canPreviewFile = (file: RfqQuoteTableFile) =>
                Boolean(onViewFile) &&
                (Boolean(fileMeta.submissionId) ||
                  Boolean(file.extraFileId) ||
                  Boolean(file.isLocal) ||
                  Boolean(file.storedName) ||
                  Boolean(row.hasLocalQuotationFile));
              const hasSaving =
                (activeTab === 'all' ? latestRound >= 2 : Number(activeTab) >= 2 && focusPrice != null) &&
                reduction !== 0;
              return (
                <tr key={row.id} className={isRecommended ? 'on' : ''}>
                  <td>
                    <div className="rfe-q-v">
                      <span className="rfe-av" aria-hidden="true">
                        {isRecommended ? <i className="ri-check-line" /> : vendorInitials(row.vendorName)}
                      </span>
                      <div className="min-w-0">
                        <b>{row.vendorName}</b>
                        <div className="rfe-q-tags">
                          {isRecommended && <span className="mfx-badge green">Your choice</span>}
                          {isLowest && (
                            <span className="mfx-badge teal">
                              <i className="ri-arrow-down-line" />
                              Lowest price
                            </span>
                          )}
                          {awaitingManual && <span className="mfx-badge orange">Your turn to fill</span>}
                          {awaitingEmail && <span className="mfx-badge orange">Waiting for vendor</span>}
                          {tabRound && !hasTabQuote && row.hasActiveQuote && (
                            <span className="mfx-badge">No Q{tabRound} yet</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </td>
                  {singleQuote ? (
                    <td className="num" data-label="Price">
                      {latest > 0 ? (
                        <span className="rfe-price">{formatCurrency(latest)}</span>
                      ) : (
                        <span className="rfe-none">No price yet</span>
                      )}
                    </td>
                  ) : (
                    visibleRounds.map((r) => {
                      const p = prices[r - 1];
                      const isFocus = activeTab === 'all' ? r === latestRound : activeTab === r;
                      return (
                        <td key={r} className="num" data-label={`Q${r} price`}>
                          {p != null ? (
                            <span className={`rfe-price ${isFocus ? '' : 'old'}`}>{formatCurrency(p)}</span>
                          ) : (
                            <span className="rfe-none">No price yet</span>
                          )}
                        </td>
                      );
                    })
                  )}
                  {showSaving && (
                    <td className="num" data-label={`Saving (${moneySym})`}>
                      {hasSaving ? (
                        <span className={`mfx-badge ${reduction > 0 ? 'green' : 'red'}`}>
                          {reduction > 0 ? '−' : '+'}
                          {formatCurrency(Math.abs(reduction))} ({Math.abs(reductionPct).toFixed(1)}%)
                        </span>
                      ) : (
                        <span className="rfe-none">
                          {(activeTab === 'all' ? latestRound >= 2 : focusPrice != null) ? 'No change' : '—'}
                        </span>
                      )}
                    </td>
                  )}
                  <td data-label="Price level" className="rfe-col-level">
                    <div
                      className="rfe-level"
                      title={
                        highest > 0 && barValue > 0
                          ? `${Math.round((barValue / highest) * 100)}% of the highest quote`
                          : 'No price yet'
                      }
                    >
                      <span
                        className={isLowest ? 'low' : ''}
                        style={{
                          width: `${highest > 0 && barValue > 0 ? Math.min(100, (barValue / highest) * 100) : 0}%`,
                        }}
                      />
                    </div>
                  </td>
                  <td data-label="Quotation files">
                    {quoteFiles.length > 0 ? (
                      <div className="rfe-q-files">
                        {quoteFiles.map((file, idx) => (
                          <div key={`${file.extraFileId || file.fileName}-${idx}`} className="rfe-q-file">
                            <i
                              className={
                                isPdfFileName(file.fileName)
                                  ? 'ri-file-pdf-2-line'
                                  : isImageFileName(file.fileName)
                                    ? 'ri-image-line'
                                    : 'ri-attachment-2'
                              }
                            />
                            <span title={file.fileName}>{file.fileName}</span>
                            {canPreviewFile(file) ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onViewFile?.({
                                    ...row,
                                    quotationFileName: file.fileName,
                                    quotationExtraFileId: file.extraFileId ?? null,
                                    quotationSubmissionId: fileMeta.submissionId,
                                    submissionId: fileMeta.submissionId,
                                    hasLocalQuotationFile: Boolean(file.isLocal),
                                    quotationStoredName: file.storedName ?? null,
                                  })
                                }
                              >
                                View
                              </button>
                            ) : (
                              <em className="text-xs not-italic text-[#9a4a08]">Open Edit to preview</em>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <span className="rfe-none">No file</span>
                    )}
                  </td>
                  <td>
                    <div className="rfe-q-acts">
                      <button
                        type="button"
                        onClick={() => {
                          if (quoteEditLocked) return;
                          const editRound = singleQuote
                            ? latestRound || Number(row.round) || 1
                            : activeTab === 'all'
                              ? undefined
                              : Number(activeTab);
                          onEdit(row, editRound);
                        }}
                        disabled={quoteEditLocked}
                        title={
                          quoteEditLocked
                            ? 'RFQ is approved — editing is locked'
                            : allowEditWhenFinalized && isFinalized
                              ? 'Admin: update quote amount or files'
                              : 'Fill quote fields'
                        }
                        className={`tfx-btn sm ${row.hasActiveQuote ? 'secondary' : 'primary'}`}
                      >
                        <i className="ri-edit-line" />
                        {row.hasActiveQuote ? 'Edit quote' : 'Fill quote'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(isFinalized) || !row.hasActiveQuote}
                        onClick={() => onChoose(row)}
                        title={row.hasActiveQuote ? undefined : 'Fill this vendor’s quote first'}
                        className={`tfx-btn sm ${
                          isRecommended ? 'rfe-chosen' : row.hasActiveQuote ? 'primary' : 'secondary'
                        }`}
                      >
                        {isRecommended && <i className="ri-check-line" />}
                        {isRecommended ? 'Selected' : 'Choose'}
                      </button>
                      {awaitingEmail && onResend && (
                        <button
                          type="button"
                          disabled={resendingId === row.invitationId}
                          onClick={() => onResend(row)}
                          className="tfx-btn sm mfx-warn"
                        >
                          <i className="ri-mail-send-line" />
                          {resendingId === row.invitationId ? 'Sending…' : 'Resend'}
                        </button>
                      )}
                      {row.canSendBack && onSendBack && !isFinalized && !singleQuote && (
                        <button
                          type="button"
                          onClick={() => onSendBack(row)}
                          className="tfx-btn sm mfx-warn"
                          title="Request vendor re-quote for next round"
                        >
                          <i className="ri-refresh-line" />
                          Re-quote
                        </button>
                      )}
                      {!isFinalized && (
                        <button
                          type="button"
                          disabled={removingId === row.invitationId}
                          onClick={() => onRemove(row)}
                          className="tfx-btn sm mfx-danger"
                          title="Remove this vendor and all of their quotation rounds"
                          aria-label={`Remove ${row.vendorName}`}
                        >
                          <i
                            className={
                              removingId === row.invitationId ? 'ri-loader-4-line animate-spin' : 'ri-delete-bin-line'
                            }
                          />
                          <span className="md:hidden">Remove</span>
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
