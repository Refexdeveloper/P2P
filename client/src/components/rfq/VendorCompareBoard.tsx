import type { ReactNode } from 'react';
import '../../styles/rfq-flow.css';

export interface CompareBoardVendor {
  id: number;
  name: string;
  roundLabel: string;
  total: number;
  gst: number;
  /** Same order as `items`. */
  lines: Array<{ rate: number; amount: number }>;
  /** Same order as `charges`. */
  charges: string[];
  /** Same order as `terms`. */
  terms: string[];
  files: ReactNode;
}

interface Props {
  vendors: CompareBoardVendor[];
  /** Vendors added to the RFQ whose quotation has not arrived. */
  waiting: string[];
  items: Array<{ id: string; description: string; quantity: number; uom: string }>;
  /** Extra costs that are part of the total, e.g. freight. */
  charges: string[];
  terms: string[];
  gstLabel: string;
  winnerId?: number | null;
  onSelectWinner?: (id: number, vendorName: string) => void;
}

const money = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  }).format(n || 0);

const minOf = (list: number[]) => {
  const real = list.filter((n) => n > 0);
  return real.length > 1 ? Math.min(...real) : 0;
};

/** One column per vendor, cheapest first, every row lined up so prices read straight across. */
export default function VendorCompareBoard({
  vendors,
  waiting,
  items,
  charges,
  terms,
  gstLabel,
  winnerId,
  onSelectWinner,
}: Props) {
  const sorted = [...vendors].sort((a, b) => (a.total || Infinity) - (b.total || Infinity));
  const lowest = minOf(sorted.map((v) => v.total));
  const highest = Math.max(0, ...sorted.map((v) => v.total));
  const isWinner = (id: number) => winnerId != null && Number(winnerId) === Number(id);
  const col = (id: number) => (isWinner(id) ? 'win' : '');

  return (
    <div className="rff-board-wrap">
      <div className="rff-board-scroll" tabIndex={0} role="region" aria-label="Vendor comparison">
        <table className="rff-board">
          <thead>
            <tr>
              <th scope="col" className="lab">
                <b>
                  {sorted.length} vendor{sorted.length === 1 ? '' : 's'}
                </b>
                <small>Cheapest first</small>
              </th>
              {sorted.map((v, i) => {
                const more = Math.round((v.total - lowest) * 100) / 100;
                return (
                  <th key={v.id} scope="col" className={col(v.id)}>
                    <div className="rff-col">
                      <span className={`rff-rank ${i === 0 && lowest ? 'first' : ''}`}>
                        {isWinner(v.id) ? (
                          <>
                            <i className="ri-trophy-fill" aria-hidden /> Winner
                          </>
                        ) : i === 0 && lowest ? (
                          'Lowest price'
                        ) : (
                          `Price rank ${i + 1}`
                        )}
                      </span>
                      <span className="rff-col-name">{v.name}</span>
                      <span className="rff-col-total">{money(v.total)}</span>
                      <span className="rff-col-note">
                        {lowest === 0
                          ? 'Total with GST'
                          : more > 0
                            ? `${money(more)} more (${((more / lowest) * 100).toFixed(1)}%)`
                            : 'Lowest of all prices received'}
                      </span>
                      <span className="rfe-level" aria-hidden>
                        <span
                          className={v.total === lowest ? 'low' : ''}
                          style={{ width: `${highest ? (v.total / highest) * 100 : 0}%` }}
                        />
                      </span>
                      {onSelectWinner && (
                        <button
                          type="button"
                          className={`tfx-btn sm ${isWinner(v.id) ? 'rff-won' : i === 0 && !winnerId ? 'primary' : 'secondary'}`}
                          onClick={() => onSelectWinner(v.id, v.name)}
                        >
                          <i className={isWinner(v.id) ? 'ri-edit-line' : 'ri-trophy-line'} aria-hidden />
                          {isWinner(v.id) ? 'Change reason' : 'Select winner'}
                        </button>
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            <tr className="grp">
              <th scope="colgroup" colSpan={sorted.length + 1}>
                <span>Item prices, before GST</span>
              </th>
            </tr>
            {items.map((item, idx) => {
              const best = minOf(sorted.map((v) => v.lines[idx]?.amount || 0));
              return (
                <tr key={item.id}>
                  <th scope="row" className="lab">
                    <b>{item.description}</b>
                    <small>
                      {item.quantity} {item.uom}
                    </small>
                  </th>
                  {sorted.map((v) => {
                    const line = v.lines[idx];
                    const isBest = best > 0 && line?.amount === best;
                    return (
                      <td key={v.id} className={col(v.id)}>
                        {line && line.amount > 0 ? (
                          <span className={`rff-cell ${isBest ? 'best' : ''}`}>
                            <b>{money(line.amount)}</b>
                            <small>{money(line.rate)} each</small>
                          </span>
                        ) : (
                          <span className="rfe-none">Not quoted</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            <tr>
              <th scope="row" className="lab">
                <b>{gstLabel}</b>
              </th>
              {sorted.map((v) => (
                <td key={v.id} className={col(v.id)}>
                  {money(v.gst)}
                </td>
              ))}
            </tr>
            {charges.map((label, idx) => (
              <tr key={label}>
                <th scope="row" className="lab">
                  <b>{label}</b>
                </th>
                {sorted.map((v) => (
                  <td key={v.id} className={col(v.id)}>
                    {v.charges[idx] || <span className="rfe-none">Not given</span>}
                  </td>
                ))}
              </tr>
            ))}
            <tr className="tot">
              <th scope="row" className="lab">
                <b>Total with GST{charges.length ? ` and ${charges.join(', ')}` : ''}</b>
              </th>
              {sorted.map((v) => (
                <td key={v.id} className={col(v.id)}>
                  <b>{money(v.total)}</b>
                </td>
              ))}
            </tr>
            <tr className="grp">
              <th scope="colgroup" colSpan={sorted.length + 1}>
                <span>Terms and files</span>
              </th>
            </tr>
            {terms.map((label, idx) => (
              <tr key={label}>
                <th scope="row" className="lab">
                  <b>{label}</b>
                </th>
                {sorted.map((v) => (
                  <td key={v.id} className={col(v.id)}>
                    {v.terms[idx] || <span className="rfe-none">Not given</span>}
                  </td>
                ))}
              </tr>
            ))}
            <tr>
              <th scope="row" className="lab">
                <b>Quote round</b>
              </th>
              {sorted.map((v) => (
                <td key={v.id} className={col(v.id)}>
                  {v.roundLabel}
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row" className="lab">
                <b>Quotation file</b>
              </th>
              {sorted.map((v) => (
                <td key={v.id} className={`rff-td-files ${col(v.id)}`}>
                  {v.files}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {waiting.length > 0 && (
        <p className="rff-waiting">
          <i className="ri-time-line" aria-hidden />
          <span>
            No quotation to compare yet from <b>{waiting.join(', ')}</b>
          </span>
        </p>
      )}
    </div>
  );
}
