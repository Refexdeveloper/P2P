import { useEffect, useState, type DragEvent } from 'react';
import { formatMoney, normalizeCurrency } from '../../../../constants/currency';
import {
  fileMetaForRow,
  filesForRow,
  isImageFileName,
  isPdfFileName,
  roundPrice,
  usedRoundCount,
  vendorInitials,
  type RfqQuoteTableFile,
  type RfqQuoteTableRow,
} from './RfqVendorQuoteTable';
import '../../../../styles/rfq-flow.css';

export const QUOTE_FILE_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx';

interface Props {
  rows: RfqQuoteTableRow[];
  winnerId: number | null;
  currency?: string | null;
  isFinalized?: boolean;
  /** Super Admin can still edit saved quotes after the RFQ is finalized. */
  allowEditWhenFinalized?: boolean;
  maxRounds?: number | null;
  preferredRound?: number | null;
  removingId?: number | null;
  resendingId?: number | null;
  onEdit: (row: RfqQuoteTableRow, round?: number) => void;
  onUpload: (row: RfqQuoteTableRow, round: number, files: File[]) => void;
  onSelectWinner: (row: RfqQuoteTableRow) => void;
  onRemove: (row: RfqQuoteTableRow) => void;
  onResend: (row: RfqQuoteTableRow) => void;
  onRequote: (row: RfqQuoteTableRow) => void;
  onViewFile: (row: RfqQuoteTableRow) => void;
  onNextRound: (round: number) => void;
  onRemoveRound: (round: number) => void;
  onAddVendor: () => void;
}

const MAX_ROUNDS = 20;

function DropZone({ onFiles, label }: { onFiles: (files: File[]) => void; label: string }) {
  const [over, setOver] = useState(false);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) onFiles(files);
  };
  return (
    <label
      className={`rff-drop ${over ? 'over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <i className="ri-upload-cloud-2-line" aria-hidden />
      <b>{label}</b>
      <small>Drop the file here, or click to browse. PDF, photo, Word or Excel.</small>
      <input
        type="file"
        multiple
        accept={QUOTE_FILE_ACCEPT}
        className="sr-only"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </label>
  );
}

/** Step 2 of RFQ Entry: one card per vendor — upload the quotation, see the price, pick the winner. */
export default function RfqQuoteCards({
  rows,
  winnerId,
  currency,
  isFinalized = false,
  allowEditWhenFinalized = false,
  maxRounds,
  preferredRound,
  removingId,
  resendingId,
  onEdit,
  onUpload,
  onSelectWinner,
  onRemove,
  onResend,
  onRequote,
  onViewFile,
  onNextRound,
  onRemoveRound,
  onAddVendor,
}: Props) {
  const code = normalizeCurrency(currency);
  const money = (n: number) => formatMoney(n, code, { maximumFractionDigits: 0, minimumFractionDigits: 0 });
  const canEdit = !isFinalized || allowEditWhenFinalized;
  const roundCount = Math.max(1, usedRoundCount(rows), isFinalized ? 0 : Number(maxRounds) || 0);
  const [round, setRound] = useState(() => usedRoundCount(rows));

  useEffect(() => {
    const wanted = Number(preferredRound);
    if (wanted >= 1) setRound(wanted);
  }, [preferredRound]);

  const active = Math.min(round, roundCount);
  const priced = rows.map((row) => roundPrice(row, active)).filter((p): p is number => p != null && p > 0);
  const lowest = priced.length > 1 ? Math.min(...priced) : 0;

  return (
    <>
      {(roundCount > 1 || (!isFinalized && priced.length > 0)) && (
        <div className="rff-rounds">
          <span>Quote round</span>
          {Array.from({ length: roundCount }, (_, i) => i + 1).map((r) => (
            <div key={r} className={`rfe-round ${active === r ? 'on' : ''}`}>
              <button type="button" aria-pressed={active === r} onClick={() => setRound(r)}>
                Round {r}
                <small>
                  {rows.filter((row) => roundPrice(row, r) != null).length}/{rows.length}
                </small>
              </button>
              {r > 1 && !isFinalized && (
                <button
                  type="button"
                  className="x"
                  title={`Delete round ${r} only (vendors stay)`}
                  aria-label={`Delete round ${r}`}
                  onClick={() => {
                    onRemoveRound(r);
                    setRound(Math.max(1, r - 1));
                  }}
                >
                  <i className="ri-close-line" />
                </button>
              )}
            </div>
          ))}
          {!isFinalized && roundCount < MAX_ROUNDS && (
            <div className="rfe-round add">
              <button
                type="button"
                title="Ask vendors for a better price"
                onClick={() => {
                  setRound(roundCount + 1);
                  onNextRound(roundCount + 1);
                }}
              >
                <i className="ri-add-line" />
                Next round
              </button>
            </div>
          )}
        </div>
      )}

      <div className="rff-cards">
        {rows.map((row) => {
          const price = roundPrice(row, active);
          const previous = active > 1 ? roundPrice(row, active - 1) : null;
          const change = price != null && previous ? previous - price : 0;
          const isWinner = Number(winnerId) === Number(row.invitationId);
          const isLowest = lowest > 0 && price === lowest;
          const waitingEmail =
            row.inviteMode !== 'manual' &&
            !row.hasActiveQuote &&
            (row.status === 'invited' || row.status === 'sent_back');
          /** Earlier round is saved and this round is empty: the server has to open the round first. */
          const needsNewRound = price == null && Boolean(row.hasActiveQuote);
          const files = price != null ? filesForRow(row, active) : [];
          const meta = fileMetaForRow(row, active);
          const canPreview = (file: RfqQuoteTableFile) =>
            Boolean(meta.submissionId || file.extraFileId || file.storedName);

          return (
            <article key={row.id} className={`rff-card ${isWinner ? 'win' : ''}`}>
              <header>
                <span className="rfe-av" aria-hidden>
                  {isWinner ? <i className="ri-trophy-fill" /> : vendorInitials(row.vendorName)}
                </span>
                <div className="min-w-0 flex-1">
                  <h3>{row.vendorName}</h3>
                  <div className="rfe-q-tags">
                    {isWinner && <span className="mfx-badge teal">Winner</span>}
                    {isLowest && <span className="mfx-badge green">Lowest price</span>}
                    {price != null && !isWinner && !isLowest && (
                      <span className="mfx-badge">Quotation received</span>
                    )}
                    {price == null && waitingEmail && (
                      <span className="mfx-badge orange">Waiting for vendor reply</span>
                    )}
                    {price == null && !waitingEmail && (
                      <span className="mfx-badge orange">Quotation needed</span>
                    )}
                  </div>
                </div>
                {!isFinalized && (
                  <button
                    type="button"
                    className="rff-x"
                    disabled={removingId === row.invitationId}
                    onClick={() => onRemove(row)}
                    title="Remove this vendor and all of their quotes"
                    aria-label={`Remove ${row.vendorName}`}
                  >
                    <i className={removingId === row.invitationId ? 'ri-loader-4-line animate-spin' : 'ri-delete-bin-line'} />
                  </button>
                )}
              </header>

              {price != null ? (
                <div className="rff-price">
                  <div>
                    <b>{money(price)}</b>
                    <small>Quoted price with GST</small>
                  </div>
                  {change !== 0 && (
                    <span className={`mfx-badge ${change > 0 ? 'green' : 'red'}`}>
                      {change > 0 ? 'Saved ' : 'Up by '}
                      {money(Math.abs(change))}
                    </span>
                  )}
                </div>
              ) : canEdit && !isFinalized && !needsNewRound ? (
                <DropZone label="Upload quotation" onFiles={(list) => onUpload(row, active, list)} />
              ) : (
                <p className="rff-none">
                  {needsNewRound
                    ? `No round ${active} price yet. Earlier rounds are saved.`
                    : 'No quotation was received.'}
                </p>
              )}

              {files.length > 0 && (
                <ul className="rff-files">
                  {files.map((file, i) => (
                    <li key={`${file.extraFileId || file.fileName}-${i}`}>
                      <i
                        aria-hidden
                        className={
                          isPdfFileName(file.fileName)
                            ? 'ri-file-pdf-2-line'
                            : isImageFileName(file.fileName)
                              ? 'ri-image-line'
                              : 'ri-attachment-2'
                        }
                      />
                      <span title={file.fileName}>{file.fileName}</span>
                      {canPreview(file) && (
                        <button
                          type="button"
                          aria-label={`View ${file.fileName}`}
                          onClick={() =>
                            onViewFile({
                              ...row,
                              quotationFileName: file.fileName,
                              quotationExtraFileId: file.extraFileId ?? null,
                              quotationSubmissionId: meta.submissionId,
                              submissionId: meta.submissionId,
                            })
                          }
                        >
                          View
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              <footer>
                {canEdit && (price != null || !isFinalized) && (
                  <button type="button" className="tfx-btn sm secondary" onClick={() => onEdit(row, active)}>
                    <i className="ri-edit-line" aria-hidden />
                    {price != null ? 'Edit quote' : needsNewRound ? `Fill round ${active}` : 'Type the price'}
                  </button>
                )}
                {price == null && waitingEmail && !isFinalized && (
                  <button
                    type="button"
                    className="tfx-btn sm mfx-warn"
                    disabled={resendingId === row.invitationId}
                    onClick={() => onResend(row)}
                  >
                    <i className="ri-mail-send-line" aria-hidden />
                    {resendingId === row.invitationId ? 'Sending…' : 'Send mail again'}
                  </button>
                )}
                {price != null && row.canSendBack && !isFinalized && (
                  <button
                    type="button"
                    className="tfx-btn sm mfx-warn"
                    title="Ask this vendor for a new price"
                    onClick={() => onRequote(row)}
                  >
                    <i className="ri-refresh-line" aria-hidden />
                    Re-quote
                  </button>
                )}
                {price != null && !isFinalized && row.hasActiveQuote && !isWinner && (
                  <button type="button" className="tfx-btn sm primary" onClick={() => onSelectWinner(row)}>
                    <i className="ri-trophy-line" aria-hidden />
                    Select winner
                  </button>
                )}
              </footer>
            </article>
          );
        })}
        {!isFinalized && (
          <button type="button" className="rff-add" onClick={onAddVendor}>
            <i className="ri-add-line" aria-hidden />
            <b>Add another vendor</b>
            <small>More quotations give a better comparison</small>
          </button>
        )}
      </div>
    </>
  );
}
