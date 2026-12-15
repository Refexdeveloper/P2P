import { Fragment, useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import RfqListExpandedRow from '../../../components/feature/RfqListExpandedRow';
import { rfqApi, type ScmRfqEntryItem } from '../../../services/api';
import { finalizeGoPo, rfqEntryPath } from '../../../utils/scmGoPo';
import { PM_PAGE_BG } from '../../../constants/pmTheme';
import '../../../styles/dashboard-fx.css';

const PAGE_SIZE = 10;

const formatCurrency = (amount: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(amount);

/** SCM RFQ pending list — detail uses the same UI as Requester RFQ Entry. */
export default function ScmRfqEntryListPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const prId = searchParams.get('prId');
  const taskId = searchParams.get('taskId');

  const [entryList, setEntryList] = useState<ScmRfqEntryItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [expandedPrId, setExpandedPrId] = useState<number | null>(null);
  const [goPoPrId, setGoPoPrId] = useState<number | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  const handleGoPo = async (item: ScmRfqEntryItem) => {
    if (!item.canGoPo) {
      navigate(rfqEntryPath(item.prId));
      return;
    }
    setGoPoPrId(item.prId);
    setListError('');
    try {
      const result = await finalizeGoPo(item);
      navigate(result.nextPath);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Go PO failed');
    } finally {
      setGoPoPrId(null);
    }
  };

  const loadEntryList = useCallback(async () => {
    setListLoading(true);
    try {
      const res = await rfqApi.listScmEntryPending();
      const checks = await Promise.all(
        res.data.map(async (item) => {
          try {
            const detail = await rfqApi.getByPr(item.prId);
            const pr = detail.data?.pr as { poStatus?: string; hasPurchaseOrder?: boolean } | undefined;
            const poStatus = String(pr?.poStatus || '').toLowerCase();
            const poStillActive =
              Boolean(pr?.hasPurchaseOrder) && poStatus !== 'cancelled' && poStatus !== 'rejected';
            return poStillActive ? null : item;
          } catch {
            return item;
          }
        })
      );
      setEntryList(checks.filter((item): item is ScmRfqEntryItem => Boolean(item)));
      setListError('');
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Failed to load RFQ list');
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    if (prId) return;
    loadEntryList();
  }, [prId, loadEntryList]);

  const filteredList = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return entryList;
    return entryList.filter((item) =>
      [item.prNumber, item.title, item.department, item.requester, item.vendorSelection]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q))
    );
  }, [entryList, searchTerm]);

  useEffect(() => {
    setPage(1);
    setExpandedPrId(null);
  }, [searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filteredList.length / PAGE_SIZE));
  const pageSafe = Math.min(page, totalPages);
  const pageRows = filteredList.slice((pageSafe - 1) * PAGE_SIZE, pageSafe * PAGE_SIZE);

  // Legacy ?prId= links → same detail page as requester
  if (prId) {
    const qs = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
    return <Navigate to={`/scm/rfq-entry/${prId}${qs}`} replace />;
  }

  const vendorLabel = (item: ScmRfqEntryItem) => {
    const isIt = item.vendorSelection === 'it';
    const isOwn = item.vendorSelection === 'own' || isIt;
    return isIt ? 'IT vendor' : isOwn ? 'Own vendor' : 'SCM vendor';
  };

  return (
    <DashboardLayout>
      <div className="min-h-full" style={{ background: PM_PAGE_BG }}>
        <div className="p-3 sm:p-4 lg:p-6">
          <div className="mb-4">
            <h1 className="text-xl font-bold text-slate-900">RFQ Management</h1>
            <p className="mt-1 text-sm text-slate-500">
              Purchase requests ready for vendor quotation — expand a row for PR details, vendor comparison, and approval history
            </p>
          </div>

          {listError && (
            <div className="mb-3 rounded-xl border border-rose-100 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">
              {listError}
            </div>
          )}

          <div className="tfx-panel relative overflow-hidden rounded-2xl border border-white/70 bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px]">
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  'radial-gradient(120% 90% at 100% 0%, rgba(23, 162, 180, 0.08) 0%, rgba(255,255,255,0) 55%)',
              }}
            />

            <div className="relative z-[1] border-b border-slate-100/80">
              <div className="flex flex-col gap-3 px-3 py-3 sm:px-4 sm:py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3.5">
                    <div className="tfx-panel-ic flex h-12 w-12 items-center justify-center rounded-xl">
                      <i className="ri-store-2-line text-lg sm:text-xl" aria-hidden />
                    </div>
                    <div>
                      <h2 className="tfx-panel-title text-lg font-semibold text-slate-900">Pending RFQ Entry</h2>
                      <p className="mt-1 text-sm text-slate-500">Purchase requests waiting for vendor quotation</p>
                    </div>
                  </div>
                  <span className="rounded-full bg-[#e6f6f8] px-3 py-1 text-xs font-semibold text-[#0f6b7a]">
                    {filteredList.length} PR{filteredList.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="relative max-w-md">
                  <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                  <input
                    type="text"
                    placeholder="Search PR number, title..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="tfx-input h-10 w-full rounded-xl border bg-white pl-10 pr-4 text-sm outline-none"
                  />
                </div>
              </div>
            </div>

            {listLoading ? (
              <p className="relative z-[1] px-5 py-10 text-sm text-slate-500">Loading...</p>
            ) : filteredList.length === 0 ? (
              <div className="relative z-[1] px-6 py-12 text-center">
                <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#e6f6f8] text-[#0f6b7a]">
                  <i className="ri-file-list-line text-2xl"></i>
                </div>
                <p className="font-medium text-slate-700">
                  {entryList.length === 0 ? 'No PRs pending RFQ entry' : 'No matching purchase requests'}
                </p>
                {entryList.length === 0 && (
                  <p className="mt-1 text-xs text-slate-500">
                    SCM vendor: after CFO. Own vendor: after HOD → L2 → CFO vendor approvals.
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className="relative z-[1] space-y-3 p-3 sm:space-y-4 sm:p-4 min-[992px]:hidden">
                  {pageRows.map((item, rowIndex) => {
                    const open = expandedPrId === item.prId;
                    const isIt = item.vendorSelection === 'it';
                    const isOwn = item.vendorSelection === 'own' || isIt;
                    const prDate = item.prDate || item.scmRfqEntryDate || '—';
                    return (
                      <div key={item.prId} className="space-y-2">
                        <div
                          style={{ '--r': rowIndex } as CSSProperties}
                          className={`relative overflow-hidden rounded-2xl border bg-white p-4 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px] ${
                            open ? 'border-[#a9dbe2]' : 'border-transparent hover:border-[#a9dbe2]'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="text-sm font-bold text-[#0f6b7a]">{item.prNumber}</p>
                              <p className="mt-1 text-sm font-semibold text-slate-800">{item.title}</p>
                              <p className="mt-1 text-xs text-slate-500">
                                {item.department} · {item.requester} · {prDate}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => setExpandedPrId(open ? null : item.prId)}
                              className={`rfx-act ${open ? 'solid' : ''}`}
                              aria-expanded={open}
                              aria-label={open ? 'Collapse details' : 'Expand details'}
                            >
                              <i className={`ri-arrow-${open ? 'down' : 'right'}-s-line`}></i>
                            </button>
                          </div>
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <span className="rfx-chip">{vendorLabel(item)}</span>
                            <span className="text-xs text-slate-500">{item.vendorCount} vendors</span>
                            <span className="text-sm font-bold tabular-nums text-slate-900">
                              {formatCurrency(item.totalAmount)}
                            </span>
                          </div>
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Link
                              to={`/scm/rfq-entry/${item.prId}`}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-[#e6f6f8] px-3 py-1.5 text-xs font-semibold text-[#0f6b7a]"
                            >
                              {isOwn ? 'SCM Verify' : 'Open RFQ'}
                            </Link>
                            <button
                              type="button"
                              onClick={() => void handleGoPo(item)}
                              disabled={goPoPrId === item.prId}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361] disabled:opacity-50"
                            >
                              {goPoPrId === item.prId ? 'Create PO…' : 'Create PO'}
                            </button>
                          </div>
                        </div>
                        {open && (
                          <div className="overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px]">
                            <table className="w-full">
                              <tbody>
                                <RfqListExpandedRow
                                  prId={item.prId}
                                  colSpan={1}
                                  statusLabel={isOwn ? 'SCM Verify' : item.status || 'RFQ Entry'}
                                  actionSlot={
                                    <div className="flex items-center gap-1.5">
                                      <Link
                                        to={`/scm/rfq-entry/${item.prId}`}
                                        className="rounded-xl bg-[#e6f6f8] px-3 py-1.5 text-xs font-semibold text-[#0f6b7a]"
                                      >
                                        {isOwn ? 'SCM Verify' : 'Open RFQ'}
                                      </Link>
                                      <button
                                        type="button"
                                        onClick={() => void handleGoPo(item)}
                                        disabled={goPoPrId === item.prId}
                                        className="rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361] disabled:opacity-50"
                                      >
                                        {goPoPrId === item.prId ? 'Create PO…' : 'Create PO'}
                                      </button>
                                    </div>
                                  }
                                />
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="relative z-[1] hidden overflow-x-auto px-4 pb-2 pt-1 min-[992px]:block" data-rfq-expand-scroll>
                  <table className="rfx-table w-full min-w-[1280px] border-separate border-spacing-x-0 border-spacing-y-2.5">
                    <colgroup>
                      <col style={{ width: '250px' }} />
                      <col />
                      <col style={{ width: '120px' }} />
                      <col style={{ width: '120px' }} />
                      <col style={{ width: '120px' }} />
                      <col style={{ width: '78px' }} />
                      <col style={{ width: '112px' }} />
                      <col style={{ width: '250px' }} />
                    </colgroup>
                    <thead>
                      <tr>
                        {['PR Number', 'Title', 'Department', 'Requester', 'Vendor Selection', 'Vendors', 'Amount', 'Actions'].map(
                          (label) => (
                            <th
                              key={label}
                              className={`tfx-th px-3 py-3 text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-500 first:pl-5 last:pr-5 ${
                                label === 'Amount' || label === 'Actions' || label === 'Vendors' ? 'text-right' : 'text-left'
                              }`}
                            >
                              {label}
                            </th>
                          )
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((item, rowIndex) => {
                        const open = expandedPrId === item.prId;
                        const isIt = item.vendorSelection === 'it';
                        const isOwn = item.vendorSelection === 'own' || isIt;
                        const prDate = item.prDate || item.scmRfqEntryDate || '—';
                        return (
                          <Fragment key={item.prId}>
                            <tr
                              className={`rfx-row tone-teal cursor-pointer${open ? ' is-open' : ''}`}
                              style={{ '--r': rowIndex } as CSSProperties}
                              onClick={() => setExpandedPrId(open ? null : item.prId)}
                            >
                              <td className="pl-5 pr-3">
                                <div className="flex min-w-0 items-center gap-3">
                                  <span className="rfx-ticon">
                                    <i className={open ? 'ri-arrow-down-s-line' : 'ri-file-text-line'} aria-hidden />
                                  </span>
                                  <div className="min-w-0">
                                    <p className="rfx-prno whitespace-nowrap" title={item.prNumber}>
                                      {item.prNumber}
                                    </p>
                                    <p className="mt-0.5 flex items-center gap-1 text-xs text-slate-500">
                                      <i className="ri-calendar-line" aria-hidden />
                                      {prDate}
                                    </p>
                                  </div>
                                </div>
                              </td>
                              <td className="px-3" title={item.title}>
                                <p className="truncate text-sm font-semibold text-slate-800">{item.title}</p>
                              </td>
                              <td className="px-3">
                                <span className="rfx-dept" title={item.department || undefined}>
                                  <i />
                                  <span className="truncate">{item.department || '—'}</span>
                                </span>
                              </td>
                              <td className="px-3">
                                <span className="truncate text-sm text-slate-700" title={item.requester}>
                                  {item.requester || '—'}
                                </span>
                              </td>
                              <td className="px-3">
                                <span className="rfx-chip">{vendorLabel(item)}</span>
                                {item.status && isOwn && (
                                  <p className="mt-0.5 text-[10px] leading-tight text-slate-500">
                                    {String(item.status).replace(/SCM Final RFQ/gi, 'SCM Verify')}
                                  </p>
                                )}
                              </td>
                              <td className="px-3 text-right text-sm tabular-nums text-slate-700">{item.vendorCount}</td>
                              <td className="px-3 text-right">
                                <span className="text-sm font-bold tabular-nums text-slate-900">
                                  {formatCurrency(item.totalAmount)}
                                </span>
                              </td>
                              <td className="pl-3 pr-5" onClick={(e) => e.stopPropagation()}>
                                <div className="flex flex-nowrap items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setExpandedPrId(open ? null : item.prId)}
                                    className={`rfx-act ${open ? 'solid' : ''}`}
                                    title={open ? 'Collapse details' : 'Expand full details'}
                                    aria-expanded={open}
                                  >
                                    <i className={`ri-arrow-${open ? 'down' : 'right'}-s-line`}></i>
                                  </button>
                                  <Link
                                    to={`/scm/rfq-entry/${item.prId}`}
                                    className="inline-flex h-[34px] cursor-pointer items-center rounded-[10px] bg-[#e6f6f8] px-2.5 text-xs font-semibold text-[#0f6b7a] hover:bg-[#0f6b7a] hover:text-white"
                                    title={isOwn ? 'SCM Verify' : 'Open RFQ'}
                                  >
                                    {isOwn ? 'SCM Verify' : 'Open RFQ'}
                                  </Link>
                                  <button
                                    type="button"
                                    onClick={() => void handleGoPo(item)}
                                    disabled={goPoPrId === item.prId}
                                    title={
                                      item.canGoPo
                                        ? 'Finalize RFQ and send to Create PO'
                                        : 'Open RFQ, pick a vendor and quote, then Create PO'
                                    }
                                    className="inline-flex h-[34px] cursor-pointer items-center rounded-[10px] bg-[#0f6b7a] px-2.5 text-xs font-semibold text-white hover:bg-[#0b5361] disabled:opacity-50"
                                  >
                                    {goPoPrId === item.prId ? 'Create PO…' : 'Create PO'}
                                  </button>
                                </div>
                              </td>
                            </tr>
                            {open && (
                              <RfqListExpandedRow
                                prId={item.prId}
                                colSpan={8}
                                statusLabel={isOwn ? 'SCM Verify' : item.status || 'RFQ Entry'}
                                actionSlot={
                                  <div className="flex items-center gap-1.5">
                                    <Link
                                      to={`/scm/rfq-entry/${item.prId}`}
                                      className="rounded-xl bg-[#e6f6f8] px-3 py-1.5 text-xs font-semibold text-[#0f6b7a]"
                                    >
                                      {isOwn ? 'SCM Verify' : 'Open RFQ'}
                                    </Link>
                                    <button
                                      type="button"
                                      onClick={() => void handleGoPo(item)}
                                      disabled={goPoPrId === item.prId}
                                      className="rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361] disabled:opacity-50"
                                    >
                                      {goPoPrId === item.prId ? 'Create PO…' : 'Create PO'}
                                    </button>
                                  </div>
                                }
                              />
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {filteredList.length > PAGE_SIZE && (
                  <div className="relative z-[1] flex flex-col gap-3 border-t border-slate-100/80 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-sm text-slate-500">
                      Showing {(pageSafe - 1) * PAGE_SIZE + 1}–{Math.min(pageSafe * PAGE_SIZE, filteredList.length)} of{' '}
                      {filteredList.length}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={pageSafe <= 1}
                        onClick={() => {
                          setExpandedPrId(null);
                          setPage((p) => Math.max(1, p - 1));
                        }}
                        className="cursor-pointer rounded-xl border border-transparent bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.10)] hover:border-[#a9dbe2] disabled:opacity-40"
                      >
                        Previous
                      </button>
                      {Array.from({ length: totalPages }, (_, i) => i + 1)
                        .filter((p) => p === 1 || p === totalPages || Math.abs(p - pageSafe) <= 1)
                        .reduce<(number | '…')[]>((items, p, index, pages) => {
                          if (index > 0 && p - pages[index - 1] > 1) items.push('…');
                          items.push(p);
                          return items;
                        }, [])
                        .map((p, index) =>
                          p === '…' ? (
                            <span key={`e-${index}`} className="px-2 text-xs text-slate-400" aria-hidden>
                              …
                            </span>
                          ) : (
                            <button
                              key={p}
                              type="button"
                              aria-label={`Page ${p}`}
                              aria-current={pageSafe === p ? 'page' : undefined}
                              onClick={() => {
                                setExpandedPrId(null);
                                setPage(p);
                              }}
                              className={`flex h-8 min-w-[2rem] cursor-pointer items-center justify-center rounded-xl px-2 text-xs font-semibold ${
                                pageSafe === p
                                  ? 'bg-[#0f6b7a] text-white shadow-sm hover:bg-[#0b5361]'
                                  : 'border border-transparent bg-white text-slate-700 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.10)] hover:border-[#a9dbe2]'
                              }`}
                            >
                              {p}
                            </button>
                          )
                        )}
                      <button
                        type="button"
                        disabled={pageSafe >= totalPages}
                        onClick={() => {
                          setExpandedPrId(null);
                          setPage((p) => Math.min(totalPages, p + 1));
                        }}
                        className="cursor-pointer rounded-xl border border-transparent bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.10)] hover:border-[#a9dbe2] disabled:opacity-40"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
