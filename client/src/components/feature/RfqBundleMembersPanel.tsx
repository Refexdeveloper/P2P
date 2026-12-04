import { useState } from 'react';
import { formatMoney } from '../../constants/currency';
import type { RfqBundle, RfqBundleMember } from '../../services/api';
import ApprovalHistoryPanel, { type ApprovalHistoryEntry } from './ApprovalHistoryPanel';

type Props = {
  bundle: RfqBundle | null | undefined;
  /** Highlight the PR currently open (entry or approval). */
  currentPrId?: number | null;
  className?: string;
  /**
   * entry — quote lines only (same item once, e.g. Laptop ×3). No PR# inside line items.
   * approval — full per-PR details for L1 / L2 (each PR keeps its own lines).
   */
  variant?: 'entry' | 'approval';
};

type AggLine = {
  key: string;
  itemName: string;
  category: string;
  quantity: number;
  uom: string;
  total: number;
  currency: string;
};

function normalizeItemKey(name: string) {
  return String(name || 'Item')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Same product across PRs → one quote line (Laptop + Laptop → Laptop × total qty). */
export function aggregateBundleLineItems(members: RfqBundleMember[]): AggLine[] {
  const map = new Map<string, AggLine>();
  for (const member of members) {
    const lines = Array.isArray(member.lineItems) ? member.lineItems : [];
    const currency = member.currency || 'INR';
    for (const li of lines) {
      const itemName = String(li.itemName || li.description || 'Item').trim() || 'Item';
      const key = normalizeItemKey(itemName);
      const qty = Number(li.quantity) || 0;
      const total = Number(li.total) || 0;
      const existing = map.get(key);
      if (existing) {
        existing.quantity += qty;
        existing.total += total;
        if (!existing.category && li.category) existing.category = String(li.category);
      } else {
        map.set(key, {
          key,
          itemName,
          category: String(li.category || ''),
          quantity: qty,
          uom: String(li.uom || 'Nos'),
          total,
          currency,
        });
      }
    }
  }
  return [...map.values()];
}

function toHistoryEntries(
  history: RfqBundleMember['approvalHistory']
): ApprovalHistoryEntry[] {
  if (!Array.isArray(history)) return [];
  return history.map((h) => ({
    stage: String(h.stage || ''),
    user: String(h.user || 'System'),
    approver: String(h.user || 'System'),
    role: String(h.role || ''),
    status: String(h.status || ''),
    action: String(h.status || ''),
    date: String(h.date || ''),
    remarks: String(h.remarks || ''),
  }));
}

function money(amount: number, currency: string) {
  return formatMoney(Number(amount) || 0, currency || 'INR', {
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
  });
}

function MemberLineItems({ member }: { member: RfqBundleMember }) {
  const lines = Array.isArray(member.lineItems) ? member.lineItems : [];
  const currency = member.currency || 'INR';
  if (!lines.length) {
    return <p className="text-xs text-amber-700">No line items on this PR yet.</p>;
  }
  return (
    <>
      {/* Mobile: stacked rows */}
      <ul className="space-y-2 sm:hidden">
        {lines.map((li, idx) => (
          <li
            key={String(li.id ?? idx)}
            className="rounded-lg border border-slate-100 bg-white px-3 py-2.5"
          >
            <p className="text-sm font-medium leading-snug text-slate-800 break-words">
              {li.itemName || li.description || 'Item'}
              {li.category ? (
                <span className="ml-1 font-normal text-slate-400">· {li.category}</span>
              ) : null}
            </p>
            <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="tabular-nums text-slate-500">
                Qty {Number(li.quantity) || 0} {li.uom || 'Nos'}
              </span>
              <span className="font-semibold tabular-nums text-slate-900">
                {Number(li.total) > 0 ? money(Number(li.total), currency) : 'At quote'}
              </span>
            </div>
          </li>
        ))}
      </ul>
      {/* Desktop: table */}
      <div className="hidden overflow-x-auto rounded-lg border border-slate-100 sm:block">
        <table className="w-full min-w-0 text-left text-xs">
          <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-400">
            <tr>
              <th className="px-2.5 py-1.5 font-semibold">Item</th>
              <th className="px-2.5 py-1.5 font-semibold text-center whitespace-nowrap">Qty</th>
              <th className="px-2.5 py-1.5 font-semibold text-right whitespace-nowrap">Amount</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((li, idx) => (
              <tr key={String(li.id ?? idx)} className="border-t border-slate-100">
                <td className="px-2.5 py-1.5 text-slate-700">
                  <span className="font-medium break-words">{li.itemName || li.description || 'Item'}</span>
                  {li.category ? (
                    <span className="ml-1 text-slate-400">· {li.category}</span>
                  ) : null}
                </td>
                <td className="px-2.5 py-1.5 text-center tabular-nums text-slate-600 whitespace-nowrap">
                  {Number(li.quantity) || 0} {li.uom || 'Nos'}
                </td>
                <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-slate-800 whitespace-nowrap">
                  {Number(li.total) > 0 ? money(Number(li.total), currency) : 'At quote'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AggQuoteLines({ lines }: { lines: AggLine[] }) {
  return (
    <div className="mb-4 overflow-hidden rounded-xl border border-[#90CAF9]/60 bg-[#F8FBFF]">
      <div className="border-b border-[#BBDEFB] px-3 py-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#1565C0]">
          Quote line items ({lines.length}) — same item once
        </p>
      </div>
      {/* Mobile cards */}
      <ul className="divide-y divide-slate-100 sm:hidden">
        {lines.map((line, idx) => (
          <li key={line.key} className="bg-white/90 px-3 py-2.5">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#E3F2FD] text-[10px] font-bold text-[#1565C0]">
                {idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium leading-snug text-slate-800 break-words">
                  {line.itemName}
                  {line.category ? (
                    <span className="ml-1 font-normal text-slate-400">· {line.category}</span>
                  ) : null}
                </p>
                <div className="mt-1 flex items-center justify-between gap-2 text-xs">
                  <span className="tabular-nums text-slate-500">
                    Qty {line.quantity} {line.uom}
                  </span>
                  <span className="font-semibold tabular-nums text-slate-900">
                    {line.total > 0 ? money(line.total, line.currency) : 'At quote'}
                  </span>
                </div>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {/* Desktop table */}
      <div className="hidden sm:block">
        <table className="w-full min-w-0 text-left text-xs">
          <thead className="bg-white/70 text-[10px] uppercase tracking-wide text-slate-400">
            <tr>
              <th className="px-3 py-2 font-semibold w-8">#</th>
              <th className="px-3 py-2 font-semibold">Item</th>
              <th className="px-3 py-2 font-semibold text-center whitespace-nowrap">Qty</th>
              <th className="px-3 py-2 font-semibold text-right whitespace-nowrap">Amount</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, idx) => (
              <tr key={line.key} className="border-t border-slate-100 bg-white/80">
                <td className="px-3 py-2 text-slate-400">{idx + 1}</td>
                <td className="px-3 py-2 font-medium text-slate-800">
                  {line.itemName}
                  {line.category ? (
                    <span className="ml-1 font-normal text-slate-400">· {line.category}</span>
                  ) : null}
                </td>
                <td className="px-3 py-2 text-center tabular-nums text-slate-700 whitespace-nowrap">
                  {line.quantity} {line.uom}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                  {line.total > 0 ? money(line.total, line.currency) : 'At quote'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MemberCard({
  member,
  current,
  expandable,
}: {
  member: RfqBundleMember;
  current?: boolean;
  expandable?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(current));
  const history = toHistoryEntries(member.approvalHistory);
  const currency = member.currency || 'INR';
  const shellClass = `rounded-xl border px-3 py-2.5 sm:px-3.5 sm:py-3 ${
    current
      ? 'border-[#90CAF9] bg-[#E3F2FD]/50'
      : member.isPrimary
        ? 'border-emerald-200 bg-emerald-50/40'
        : 'border-slate-200 bg-white'
  }`;

  const headerBody = (
    <>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="text-[13px] font-bold leading-snug text-[#1E88E5] break-all sm:text-sm">
            {member.prNumber}
          </p>
          {member.isPrimary ? (
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-emerald-800 sm:text-[10px]">
              RFQ primary
            </span>
          ) : null}
          {current ? (
            <span className="rounded-full bg-[#1E88E5] px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white sm:text-[10px]">
              This PR
            </span>
          ) : null}
          {member.statusUI || member.status ? (
            <span className="max-w-full truncate rounded-full bg-slate-100 px-2 py-0.5 text-[9px] font-semibold text-slate-600 sm:text-[10px]">
              {member.statusUI || member.status}
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-[13px] font-semibold leading-snug text-slate-800 break-words sm:text-sm">
          {member.title}
        </p>
        <p className="mt-0.5 text-[11px] text-slate-500 break-words sm:text-xs">
          {[member.requester, member.department].filter(Boolean).join(' · ') || '—'}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 self-start pt-0.5">
        <p className="text-[13px] font-bold tabular-nums text-slate-900 sm:text-sm">
          {money(Number(member.totalAmount) || 0, currency)}
        </p>
        {expandable ? (
          <span
            className={`flex h-8 w-8 items-center justify-center rounded-lg bg-white/90 text-slate-500 shadow-sm transition-transform sm:h-7 sm:w-7 ${
              open ? 'rotate-180' : ''
            }`}
            aria-hidden
          >
            <i className="ri-arrow-down-s-line text-lg" />
          </span>
        ) : null}
      </div>
    </>
  );

  if (!expandable) {
    return (
      <div className={shellClass}>
        <div className="flex items-start gap-2">{headerBody}</div>
        <div className="mt-2.5">
          <MemberLineItems member={member} />
        </div>
      </div>
    );
  }

  return (
    <div className={shellClass}>
      <button
        type="button"
        className="flex w-full items-start gap-2 text-left touch-manipulation [-webkit-tap-highlight-color:transparent]"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {headerBody}
      </button>
      {open ? (
        <div className="mt-2.5 space-y-3 border-t border-slate-100/80 pt-2.5 sm:mt-3 sm:space-y-3.5 sm:pt-3">
          <div className="min-w-0">
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
              Line items
            </p>
            <MemberLineItems member={member} />
          </div>
          <div className="min-w-0 overflow-hidden">
            <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
              <i className="ri-history-line text-sm text-[#0f6b7a]" aria-hidden />
              Approval history
            </p>
            <ApprovalHistoryPanel history={history} />
          </div>
        </div>
      ) : (
        <p className="mt-2 text-[11px] leading-snug text-slate-400">
          Tap to view line items and approval history
          {history.length ? ` (${history.length} steps)` : ''}.
        </p>
      )}
    </div>
  );
}

export default function RfqBundleMembersPanel({
  bundle,
  currentPrId,
  className = '',
  variant = 'entry',
}: Props) {
  if (!bundle?.members || bundle.members.length < 2) return null;
  const combinedTotal = bundle.members.reduce((sum, m) => sum + (Number(m.totalAmount) || 0), 0);
  const currency = bundle.members[0]?.currency || 'INR';
  const aggLines = aggregateBundleLineItems(bundle.members);
  const showPrDetails = variant === 'approval';
  const showAggQuoteLines = variant === 'entry' || variant === 'approval';

  return (
    <section
      className={`min-w-0 overflow-hidden rounded-2xl border border-[#90CAF9]/80 bg-white p-3 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:p-5 ${className}`}
    >
      <div className="mb-3 flex flex-col gap-2.5 sm:mb-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
            Combined RFQ
          </p>
          <h3 className="text-sm font-bold leading-snug text-slate-900 sm:text-base">
            {bundle.members.length} purchase requests in this RFQ
          </h3>
          <p className="mt-0.5 text-[11px] leading-snug text-slate-500 sm:text-xs">
            {showPrDetails
              ? 'Expand each PR for its line items and related approval history.'
              : 'Same items (e.g. Laptop) are shown once for vendor quotes. Full PR details appear on L1 / L2 approval.'}
          </p>
        </div>
        <div className="flex w-full items-center justify-between rounded-xl bg-[#E3F2FD] px-3 py-2 sm:w-auto sm:flex-col sm:items-end sm:justify-center">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-[#1565C0]">
            Combined total
          </p>
          <p className="text-sm font-bold tabular-nums text-[#0D47A1] sm:mt-0.5">
            {money(combinedTotal, currency)}
          </p>
        </div>
      </div>

      {showAggQuoteLines && aggLines.length > 0 ? <AggQuoteLines lines={aggLines} /> : null}

      {showPrDetails ? (
        <div className="space-y-2 sm:space-y-2.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
            PR details (L1 / L2) — expand for approval history
          </p>
          {bundle.members.map((member) => (
            <MemberCard
              key={member.prId}
              member={member}
              current={currentPrId != null && Number(currentPrId) === Number(member.prId)}
              expandable
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
