import { Fragment, useState, type CSSProperties } from 'react';
import PoLedgerPanel, { LedgerBar, type LedgerActions, type PoLedger } from '../../../../components/feature/PoLedger';
import { money } from '../paymentStatus';

export type PoFilter = 'all' | 'left' | 'part' | 'done';

export const PO_TABS: Array<[PoFilter, string]> = [
  ['all', 'All'],
  ['left', 'Not paid yet'],
  ['part', 'Part paid'],
  ['done', 'Fully paid'],
];

const stateOf = (po: PoLedger): Exclude<PoFilter, 'all'> => (po.remaining === 0 ? 'done' : po.paid > 0 ? 'part' : 'left');
export const matchesPoFilter = (po: PoLedger, filter: PoFilter) => filter === 'all' || stateOf(po) === filter;

const BADGE = { left: ['Not paid yet', 'orange'], part: ['Part paid', 'teal'], done: ['Fully paid', 'green'] } as const;

const counts = (po: PoLedger) =>
  [
    po.plan.length && `${po.plan.filter((s) => s.done).length} of ${po.plan.length} payments done`,
    po.grns.length && `${po.grns.length} GRN${po.grns.length > 1 ? 's' : ''}`,
    `${po.invoices.length} invoice${po.invoices.length === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ');

/** One row per PO, with all its GRNs, invoices and payments inside. */
export default function PoAccountsTable({ pos, actions }: { pos: PoLedger[]; actions: LedgerActions }) {
  const [openId, setOpenId] = useState<number | null>(pos.length === 1 ? pos[0].poId : null);
  const toggle = (id: number) => setOpenId((prev) => (prev === id ? null : id));
  const badge = (po: PoLedger) => {
    const [label, tone] = BADGE[stateOf(po)];
    return <span className={`mfx-badge ${tone}`}>{label}</span>;
  };

  return (
    <>
      <div className="space-y-3 p-3 min-[992px]:hidden">
        {pos.map((po) => {
          const open = openId === po.poId;
          return (
            <div key={po.poId} className={`mfx-card ${open ? 'is-open' : ''}`}>
              <button type="button" aria-expanded={open} onClick={() => toggle(po.poId)} className="block w-full cursor-pointer text-left">
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words text-sm font-bold text-[#0f6b7a]">{po.poNumber}</span>
                  <i className={`text-xl leading-none text-[#0f6b7a] ${open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'}`} aria-hidden></i>
                </span>
                <span className="mt-1 block text-sm font-semibold text-[#16222f]">{po.vendor}</span>
                <span className="mt-0.5 block text-[13px] text-slate-500">{counts(po)} · PO total {money(po.total)}</span>
                <span className="mt-3 flex justify-between gap-3 text-[13px] text-slate-600">
                  <span>Paid <b className="block text-[15px] text-[#08764d]">{money(po.paid)}</b></span>
                  <span className="text-right">Left to pay <b className="block text-[15px] text-[#0e1726]">{money(po.remaining)}</b></span>
                </span>
              </button>
              <div className="mt-3 space-y-3"><LedgerBar ledger={po} />{po.dueNow > 0 && <p className="text-[13px] font-medium text-[#0f6b7a]">{money(po.dueNow)} to pay now</p>}{badge(po)}</div>
              {open && <div className="mt-4 border-t border-[#e6eff2] pt-4"><PoLedgerPanel ledger={po} canOpenProof actions={actions} /></div>}
            </div>
          );
        })}
      </div>

      <div className="hidden px-4 pb-4 pt-1 min-[992px]:block">
        <table className="rfx-table mfx-table w-full border-separate border-spacing-x-0 border-spacing-y-2.5">
          <colgroup>
            <col className="w-[21%]" />
            <col className="w-[17%]" />
            <col className="w-[14%]" />
            <col className="w-[14%]" />
            <col className="w-[20%]" />
            <col className="w-[14%]" />
          </colgroup>
          <thead>
            <tr>
              {['PO', 'Vendor', 'PO total', 'Invoiced', 'Already paid', 'Left to pay'].map((label, i) => (
                <th key={label} className={`tfx-th text-[12.5px] font-semibold text-slate-600 ${[2, 3, 5].includes(i) ? 'text-right' : 'text-left'}`}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pos.map((po, i) => {
              const open = openId === po.poId;
              return (
                <Fragment key={po.poId}>
                  <tr
                    className={`rfx-row tone-${BADGE[stateOf(po)][1]} cursor-pointer ${open ? 'is-open' : ''}`}
                    style={{ '--r': Math.min(i, 8) } as CSSProperties}
                    onClick={() => toggle(po.poId)}
                  >
                    <td>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <button type="button" className="mfx-toggle" aria-expanded={open} aria-label={`Payments on ${po.poNumber}`}>
                          <i className="ri-arrow-right-s-line" aria-hidden></i>
                        </button>
                        <div className="min-w-0">
                          <p className="rfx-prno break-words leading-snug">{po.poNumber}</p>
                          <p className="mt-0.5 text-xs text-slate-500">{counts(po)}</p>
                        </div>
                      </div>
                    </td>
                    <td title={po.prTitle}>
                      <p className="line-clamp-2 text-sm font-semibold leading-snug text-slate-800">{po.vendor || '—'}</p>
                    </td>
                    <td className="text-right"><span className="text-sm font-semibold tabular-nums text-slate-800">{money(po.total)}</span></td>
                    <td className="text-right"><span className="text-sm tabular-nums text-slate-700">{money(po.invoiced)}</span></td>
                    <td>
                      <p className="mb-1.5 text-sm font-bold tabular-nums text-[#08764d]">{money(po.paid)}</p>
                      <LedgerBar ledger={po} />
                      {po.dueNow > 0 && <p className="mt-1 text-xs font-medium text-[#0f6b7a]">{money(po.dueNow)} to pay now</p>}
                    </td>
                    <td className="text-right">
                      <p className="mb-1 text-sm font-bold tabular-nums text-slate-900">{money(po.remaining)}</p>
                      {badge(po)}
                    </td>
                  </tr>
                  {open && (
                    <tr><td colSpan={6} className="p-0"><div className="mfx-detail"><PoLedgerPanel ledger={po} canOpenProof actions={actions} /></div></td></tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
