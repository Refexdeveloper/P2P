import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import RfqListExpandedRow from '../../../components/feature/RfqListExpandedRow';
import { taskApi, rfqApi } from '../../../services/api';
import { formatMoney } from '../../../constants/currency';
import '../../../styles/dashboard-fx.css';
import '../../../styles/match-fx.css';
import '../../../styles/rfq-fx.css';

interface RequesterTask {
  id: string;
  taskId: number;
  prId: number;
  taskType: string;
  prNumber: string;
  title: string;
  requester?: string;
  department: string;
  totalAmount: number;
  currency?: string;
  requestType: string;
  purchaseType?: string;
  purchaseTypeLabel?: string;
  vendorSelection?: string;
  dueDate: string;
  label: string;
  actionPath: string;
}

function routeBadge(task: RequesterTask): { label: string; className: string } | null {
  const purchase = String(task.purchaseType || '').toLowerCase();
  const vendor = String(task.vendorSelection || '').toLowerCase();
  if (
    purchase === 'new_joiners_laptop' ||
    purchase === 'new_joiner_laptop' ||
    purchase.includes('new_joiner')
  ) {
    return {
      label: 'New Joiners',
      className: 'bg-violet-100 text-violet-800',
    };
  }
  if (vendor === 'it' || vendor === 'it_vendor' || vendor === 'it_vendor_selection') {
    return {
      label: 'IT Vendor Selection',
      className: 'bg-[#dff3f6] text-[#0b5361]',
    };
  }
  if (vendor === 'own') {
    return {
      label: 'Own Vendor',
      className: 'bg-emerald-100 text-emerald-800',
    };
  }
  return null;
}

const softWash = {
  background:
    'radial-gradient(120% 90% at 100% 0%, rgba(23, 162, 180, 0.10) 0%, rgba(255,255,255,0) 55%)',
} as const;

export default function RequesterRfqTaskListPage() {
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<RequesterTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedPrId, setExpandedPrId] = useState<number | null>(null);
  const [selectedPrIds, setSelectedPrIds] = useState<number[]>([]);
  const [combining, setCombining] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  const loadTasks = useCallback(async () => {
    const res = await taskApi.listRequester();
    const rfqTasks = (res.data as RequesterTask[]).filter((t) => t.taskType === 'RFQ_ENTRY');
    setTasks(rfqTasks);
  }, []);

  useEffect(() => {
    loadTasks()
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [loadTasks]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setPickerOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [pickerOpen]);

  const toggleSelect = (prId: number) => {
    setSelectedPrIds((prev) =>
      prev.includes(prId) ? prev.filter((id) => id !== prId) : [...prev, prId]
    );
  };

  const allSelected = tasks.length > 0 && selectedPrIds.length === tasks.length;
  const toggleSelectAll = () => {
    if (allSelected) setSelectedPrIds([]);
    else setSelectedPrIds(tasks.map((t) => t.prId));
  };

  const selectedTasks = useMemo(
    () => tasks.filter((t) => selectedPrIds.includes(t.prId)),
    [tasks, selectedPrIds]
  );

  const pickerLabel =
    selectedPrIds.length === 0
      ? 'Select RFQ Entry PRs to group…'
      : selectedPrIds.length === 1
        ? `1 PR selected — ${selectedTasks[0]?.prNumber || ''}`
        : `${selectedPrIds.length} RFQ Entry PRs selected`;

  const handleCombine = async () => {
    if (selectedPrIds.length < 2) {
      setError('Select at least two RFQ Entry tasks to group');
      setPickerOpen(true);
      return;
    }
    setCombining(true);
    setError('');
    try {
      const res = await rfqApi.createBundle(selectedPrIds);
      const { primaryPrId, primaryTaskId } = res.data;
      navigate(`/requester/rfq-entry/${primaryPrId}?taskId=${primaryTaskId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to group RFQs');
    } finally {
      setCombining(false);
    }
  };

  const amountLabel = (task: RequesterTask) =>
    formatMoney(Number(task.totalAmount) || 0, task.currency || 'INR', {
      maximumFractionDigits: 0,
      minimumFractionDigits: 0,
    });

  return (
    <DashboardLayout>
      <div className="tasks-fx min-h-full">
        <section className="tfx-hero tfx-hero--plain rfe-hero">
          <div className="tfx-bubbles" aria-hidden="true">
            <i /><i /><i /><i /><i /><i /><i />
          </div>
          <div className="tfx-hero-content">
            <div className="min-w-0">
              <h1>
                <span className="tfx-shimmer">Reginold RFQ Entry</span>
              </h1>
              <p>
                IT Vendor Selection and New Joiners land here. Open one PR, or group related PRs into one vendor quote.
              </p>
            </div>
          </div>
        </section>
        <div className="rfe-body relative z-[4] -mt-16">
          {error && (
            <div className="mb-4 rounded-xl border border-rose-100 bg-rose-50 px-3.5 py-3 text-sm text-rose-700">
              {error}
            </div>
          )}

          {/* Group bar — always visible inside RFQ Entry */}
          {!loading && tasks.length > 0 ? (
            <div className="mb-4 rounded-2xl border border-[#a9dbe2]/70 bg-white p-3.5 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
                <div className="min-w-0 flex-1" ref={pickerRef}>
                  <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                    All RFQ Entry routes
                  </label>
                  <button
                    type="button"
                    onClick={() => setPickerOpen((o) => !o)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 bg-[#F8FAFC] px-3.5 py-2.5 text-left text-sm font-medium text-slate-800 hover:border-[#a9dbe2]"
                    aria-expanded={pickerOpen}
                  >
                    <span className="min-w-0 truncate">
                      <i className="ri-route-line mr-1.5 text-[#0f6b7a]" />
                      {pickerLabel}
                    </span>
                    <i className={`ri-arrow-${pickerOpen ? 'up' : 'down'}-s-line shrink-0 text-lg text-slate-500`} />
                  </button>
                  {pickerOpen ? (
                    <div className="relative z-20">
                      <div className="absolute left-0 right-0 top-1.5 max-h-72 overflow-auto rounded-xl border border-slate-200 bg-white p-2 shadow-lg">
                        <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
                          <button
                            type="button"
                            onClick={toggleSelectAll}
                            className="text-xs font-semibold text-[#0f6b7a] hover:underline"
                          >
                            {allSelected ? 'Clear all' : 'Select all'}
                          </button>
                          <span className="text-[11px] text-slate-400">
                            {selectedPrIds.length}/{tasks.length}
                          </span>
                        </div>
                        {tasks.map((task) => {
                          const selected = selectedPrIds.includes(task.prId);
                          const badge = routeBadge(task);
                          return (
                            <label
                              key={task.id}
                              className={`flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 hover:bg-[#e6f6f8]/60 ${
                                selected ? 'bg-[#e6f6f8]/40' : ''
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={selected}
                                onChange={() => toggleSelect(task.prId)}
                                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-[#0f6b7a] focus:ring-[#0f6b7a]"
                              />
                              <span className="min-w-0">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-bold text-[#0f6b7a]">{task.prNumber}</span>
                                  {badge ? (
                                    <span
                                      className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${badge.className}`}
                                    >
                                      {badge.label}
                                    </span>
                                  ) : null}
                                </span>
                                <span className="block truncate text-sm font-medium text-slate-800">
                                  {task.title}
                                </span>
                                <span className="block text-[11px] text-slate-500">
                                  {[task.requester, task.department, task.requestType]
                                    .filter(Boolean)
                                    .join(' · ')}{' '}
                                  · {amountLabel(task)}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2 lg:pb-0.5">
                  {selectedPrIds.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setSelectedPrIds([])}
                      className="rounded-xl border border-slate-200 px-3 py-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                    >
                      Clear
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void handleCombine()}
                    disabled={combining || selectedPrIds.length < 2}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#0f6b7a] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#0b5361] disabled:cursor-not-allowed disabled:opacity-50"
                    title={
                      selectedPrIds.length < 2
                        ? 'Select at least 2 RFQ Entry PRs'
                        : 'Group selected PRs into one RFQ'
                    }
                  >
                    <i className="ri-stack-line text-base" />
                    {combining ? 'Grouping…' : 'Group RFQs'}
                  </button>
                </div>
              </div>
              {selectedPrIds.length > 0 && selectedPrIds.length < 2 ? (
                <p className="mt-2 text-xs text-amber-700">Select one more RFQ Entry PR to enable Group.</p>
              ) : null}
            </div>
          ) : null}

          <div className="relative overflow-hidden rounded-2xl border border-transparent bg-[#F8FAFC]/90 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px]">
            <div className="pointer-events-none absolute inset-0" style={softWash} />

            <div className="relative z-[1] flex flex-wrap items-center justify-between gap-3 border-b border-slate-100/80 bg-gradient-to-r from-white to-[#e6f6f8]/40 px-4 py-4 sm:px-5">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#e6f6f8] text-[#0f6b7a]">
                  <i className="ri-file-edit-line text-lg"></i>
                </div>
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                    Reginold RFQ Entry
                  </p>
                  <h2 className="text-sm font-semibold text-[#2C3E50] sm:text-base">Pending RFQ Tasks</h2>
                </div>
              </div>
              <span className="rounded-full bg-[#e6f6f8] px-3 py-1 text-xs font-semibold text-[#0f6b7a]">
                {tasks.length} task{tasks.length !== 1 ? 's' : ''}
              </span>
            </div>

            {loading ? (
              <div className="relative z-[1] p-8 text-center text-sm text-slate-500">Loading tasks...</div>
            ) : tasks.length === 0 ? (
              <div className="relative z-[1] px-6 py-12 text-center">
                <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#e6f6f8] text-[#0f6b7a]">
                  <i className="ri-file-edit-line text-2xl"></i>
                </div>
                <p className="text-sm font-medium text-slate-700">No RFQ entry tasks</p>
                <p className="mt-1 text-xs text-slate-500">
                  Tasks appear here after L1 Manager approves your purchase request
                </p>
              </div>
            ) : (
              <>
                {/* Mobile */}
                <div className="relative z-[1] space-y-3 p-3 sm:space-y-4 sm:p-4 md:hidden">
                  {tasks.map((task) => {
                    const open = expandedPrId === task.prId;
                    const selected = selectedPrIds.includes(task.prId);
                    const badge = routeBadge(task);
                    return (
                      <div key={task.id} className="space-y-2">
                        <div
                          className={`relative overflow-hidden rounded-2xl border bg-white p-4 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px] ${
                            selected || open ? 'border-[#a9dbe2]' : 'border-transparent hover:border-[#a9dbe2]'
                          }`}
                        >
                          <div className="pointer-events-none absolute inset-0" style={softWash} />
                          <div className="relative z-[1]">
                            <div className="flex items-start justify-between gap-3">
                              <label className="flex min-w-0 cursor-pointer items-start gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={selected}
                                  onChange={() => toggleSelect(task.prId)}
                                  className="mt-1 h-4 w-4 rounded border-slate-300 text-[#0f6b7a] focus:ring-[#0f6b7a]"
                                />
                                <span className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <p className="text-sm font-bold text-[#0f6b7a]">{task.prNumber}</p>
                                    {badge ? (
                                      <span
                                        className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${badge.className}`}
                                      >
                                        {badge.label}
                                      </span>
                                    ) : null}
                                  </div>
                                  <p className="mt-1 text-sm font-semibold text-[#2C3E50]">{task.title}</p>
                                  <p className="mt-1 text-xs text-slate-500">
                                    {[task.requester, task.department, task.requestType]
                                      .filter(Boolean)
                                      .join(' · ')}
                                    {task.dueDate ? ` · Due ${task.dueDate}` : ''}
                                  </p>
                                </span>
                              </label>
                              <button
                                type="button"
                                onClick={() => setExpandedPrId(open ? null : task.prId)}
                                className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl ${
                                  open ? 'bg-[#0f6b7a] text-white' : 'bg-[#e6f6f8] text-[#0f6b7a]'
                                }`}
                              >
                                <i className={`ri-arrow-${open ? 'down' : 'right'}-s-line text-lg`}></i>
                              </button>
                            </div>
                            <div className="mt-3 flex items-center justify-between gap-2">
                              <p className="text-sm font-bold tabular-nums text-[#2C3E50]">
                                {amountLabel(task)}
                              </p>
                              <Link
                                to={`/requester/rfq-entry/${task.prId}?taskId=${task.taskId}`}
                                className="inline-flex items-center gap-1 rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361]"
                              >
                                <i className="ri-pencil-line"></i>
                                Open RFQ
                              </Link>
                            </div>
                          </div>
                        </div>
                        {open && (
                          <div className="overflow-hidden rounded-2xl border border-transparent bg-white shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] sm:rounded-[18px]">
                            <table className="w-full">
                              <tbody>
                                <RfqListExpandedRow
                                  prId={task.prId}
                                  colSpan={1}
                                  statusLabel="RFQ Entry"
                                  actionSlot={
                                    <Link
                                      to={`/requester/rfq-entry/${task.prId}?taskId=${task.taskId}`}
                                      className="rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361]"
                                    >
                                      Open RFQ Entry
                                    </Link>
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

                {/* Desktop */}
                <div className="relative z-[1] hidden overflow-x-auto overscroll-x-contain px-2 pb-3 pt-1 md:block sm:px-3 sm:pb-4">
                  <table className="w-full min-w-0 border-separate border-spacing-x-0 border-spacing-y-3 text-sm">
                    <thead>
                      <tr>
                        <th className="w-10 px-2 pb-1">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            onChange={toggleSelectAll}
                            className="h-4 w-4 rounded border-slate-300 text-[#0f6b7a] focus:ring-[#0f6b7a]"
                            aria-label="Select all RFQ tasks"
                          />
                        </th>
                        <th className="w-10 px-2 pb-1"></th>
                        {['PR Number', 'Title', 'Requester', 'Department', 'Amount', 'Type', 'Due', 'Action'].map(
                          (h) => (
                            <th
                              key={h}
                              className={`whitespace-nowrap px-3 pb-1 text-left text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-400 ${
                                h === 'Action' ? 'text-right' : ''
                              }`}
                            >
                              {h}
                            </th>
                          )
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {tasks.map((task) => {
                        const open = expandedPrId === task.prId;
                        const selected = selectedPrIds.includes(task.prId);
                        const badge = routeBadge(task);
                        const rowBorder =
                          open || selected
                            ? 'border-[#a9dbe2]'
                            : 'border-transparent group-hover:border-[#a9dbe2]';
                        const rowShadow = open
                          ? 'shadow-[0_14px_32px_-14px_rgba(15,23,42,0.18)]'
                          : 'shadow-[0_8px_24px_-12px_rgba(15,23,42,0.12)] group-hover:shadow-[0_14px_32px_-14px_rgba(15,23,42,0.16)]';
                        return (
                          <Fragment key={task.id}>
                            <tr className="group">
                              <td
                                className={`rounded-l-2xl border border-r-0 bg-white px-2 py-4 sm:rounded-l-[18px] sm:py-5 ${rowBorder} ${rowShadow}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={selected}
                                  onChange={() => toggleSelect(task.prId)}
                                  className="h-4 w-4 rounded border-slate-300 text-[#0f6b7a] focus:ring-[#0f6b7a]"
                                  aria-label={`Select ${task.prNumber}`}
                                />
                              </td>
                              <td
                                className={`border border-x-0 bg-white px-2 py-4 sm:py-5 ${rowBorder}`}
                              >
                                <button
                                  type="button"
                                  onClick={() => setExpandedPrId(open ? null : task.prId)}
                                  className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl ${
                                    open ? 'bg-[#0f6b7a] text-white' : 'bg-[#e6f6f8] text-[#0f6b7a]'
                                  }`}
                                  aria-expanded={open}
                                >
                                  <i className={`ri-arrow-${open ? 'down' : 'right'}-s-line text-base`}></i>
                                </button>
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 font-bold text-[#0f6b7a] sm:py-5 ${rowBorder}`}
                              >
                                <div className="flex flex-col gap-1">
                                  <span>{task.prNumber}</span>
                                  {badge ? (
                                    <span
                                      className={`w-fit rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${badge.className}`}
                                    >
                                      {badge.label}
                                    </span>
                                  ) : null}
                                </div>
                              </td>
                              <td
                                className={`border border-x-0 bg-white px-3 py-4 font-semibold text-[#2C3E50] sm:py-5 ${rowBorder}`}
                              >
                                {task.title}
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 text-[#2C3E50] sm:py-5 ${rowBorder}`}
                              >
                                {task.requester || '—'}
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 text-[#2C3E50] sm:py-5 ${rowBorder}`}
                              >
                                {task.department}
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 font-bold tabular-nums text-[#2C3E50] sm:py-5 ${rowBorder}`}
                              >
                                {amountLabel(task)}
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 text-slate-600 sm:py-5 ${rowBorder}`}
                              >
                                {badge?.label || task.requestType}
                              </td>
                              <td
                                className={`whitespace-nowrap border border-x-0 bg-white px-3 py-4 text-slate-500 sm:py-5 ${rowBorder}`}
                              >
                                {task.dueDate || '—'}
                              </td>
                              <td
                                className={`rounded-r-2xl border border-l-0 bg-white px-3 py-4 sm:rounded-r-[18px] sm:py-5 ${rowBorder} ${rowShadow}`}
                              >
                                <div className="flex justify-end">
                                  <Link
                                    to={`/requester/rfq-entry/${task.prId}?taskId=${task.taskId}`}
                                    className="inline-flex whitespace-nowrap items-center gap-1.5 rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361]"
                                  >
                                    <i className="ri-pencil-line"></i>
                                    Open RFQ Entry
                                  </Link>
                                </div>
                              </td>
                            </tr>
                            {open && (
                              <RfqListExpandedRow
                                prId={task.prId}
                                colSpan={10}
                                statusLabel="RFQ Entry"
                                actionSlot={
                                  <Link
                                    to={`/requester/rfq-entry/${task.prId}?taskId=${task.taskId}`}
                                    className="rounded-xl bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361]"
                                  >
                                    Open RFQ Entry
                                  </Link>
                                }
                              />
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
    </DashboardLayout>
  );
}
