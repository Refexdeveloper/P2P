import pool from '../config/db.js';
import { formatDate } from '../utils/constants.js';
import { isSassPurchaseType } from './sassWorkflow.js';

/**
 * One PO can have many GRNs, many invoices, and many payments per invoice.
 * This is the single place that adds them up.
 */

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** Calendar day in the server's own zone, as YYYY-MM-DD. */
export const dayOf = (v = new Date()) => {
  if (!v) return '';
  if (v instanceof Date) return v.toLocaleDateString('en-CA');
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
};

/** Add whole months to a YYYY-MM-DD, keeping the day when the month has it. */
export const addMonths = (day, n) => {
  const [y, m, d] = String(day).split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};

/**
 * A payment stays closed until its event. Advance, a date and a running bill are never closed here:
 * a date opens in order, and a running bill is entered by hand.
 */
export function stageLocked(stage, ctx) {
  const due = stage.due_on;
  const trigger = Number(stage.trigger_value) || 0;
  if (due === 'after_grn') return !ctx.goodsComplete;
  if (due === 'delivery') return ctx.deliveryCount < Math.max(1, trigger);
  if (due === 'progress') {
    const reached = ctx.needsGrn ? ctx.progressPct : ctx.certifiedPct;
    return reached + 0.001 < (trigger || 100);
  }
  if (due === 'milestone') return !stage.done_at;
  if (due === 'retention') {
    const anchor = ctx.needsGrn ? (ctx.goodsComplete ? ctx.lastReceipt : '') : dayOf(stage.done_at);
    if (!anchor) return true;
    return ctx.today < addMonths(anchor, Math.max(0, trigger));
  }
  return false;
}

/** Split `left` across unpaid stages by their percentages. The last one takes the odd paise. */
export function splitUnbilled(left, stages) {
  let rest = round2(left);
  const pool = rest;
  const pct = stages.reduce((t, s) => t + (Number(s.percent) || 0), 0);
  if (!(pct > 0)) return stages.map(() => 0);
  return stages.map((s, i) => {
    const amount = i === stages.length - 1 ? rest : round2((pool * (Number(s.percent) || 0)) / pct);
    rest = round2(rest - amount);
    return amount;
  });
}

/** Raw invoice statuses whose amount is not (or no longer) a claim on the PO. */
const NOT_BILLED = ['discrepancy', 'rejected'];
const isBilled = (inv) =>
  !NOT_BILLED.includes(inv.status) && (inv.status !== 'awaiting_upload' || Boolean(inv.invoice_file_path));

const groupBy = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key], []);
    map.get(row[key]).push(row);
  }
  return map;
};

function buildLedger(po, poLines, grns, grnLines, invoices, payments, settlements, advances, notes, stages) {
  const total = round2(po.grand_total);
  const lines = poLines.map((li, idx) => ({
    poLineItemId: li.id,
    description: String(li.item_name || li.description || `Item ${idx + 1}`),
    unitPrice: Number(li.unit_price) || 0,
    ordered: Number(li.quantity) || 0,
    received: 0,
    pending: 0,
    /** Will not come: returned without replacement, or the PO was closed short. */
    closed: 0,
  }));
  const orderedValue = lines.reduce((sum, li) => sum + li.ordered * li.unitPrice, 0);
  /** Goods value before GST → the same share of the PO total, GST included. */
  const withGst = (value) => (orderedValue > 0 ? round2((total * value) / orderedValue) : total);
  const lineById = new Map(lines.map((li) => [Number(li.poLineItemId), li]));

  let deliveryNo = 0;
  const grnList = grns.map((g) => {
    const cancelled = g.status === 'cancelled';
    if (!cancelled) deliveryNo += 1;
    let value = 0;
    let returned = 0;
    (grnLines.get(g.id) || []).forEach((gl, idx) => {
      const line = lineById.get(Number(gl.po_line_item_id)) || lines[idx];
      if (cancelled) return;
      const back = Number(gl.returned_qty) || 0;
      const qty = (Number(gl.received_qty) || 0) - back;
      returned += back;
      if (line) {
        line.received += qty;
        line.closed += Number(gl.closed_qty) || 0;
      }
      value += qty * (line ? line.unitPrice : Number(gl.unit_price) || 0);
    });
    return {
      id: g.id,
      grnNumber: g.grn_number,
      deliveryNo: cancelled ? 0 : deliveryNo,
      receivedDate: g.receipt_date ? formatDate(g.receipt_date) : '',
      receivedOn: dayOf(g.receipt_date),
      statusRaw: g.status,
      rejected: g.status === 'rejected',
      cancelled,
      returnedQty: round3(returned),
      value: cancelled ? 0 : withGst(value),
    };
  });
  for (const line of lines) {
    line.received = round3(line.received);
    const open = Math.max(0, round3(line.ordered - line.received));
    line.closed = po.short_closed_at ? open : Math.min(open, round3(line.closed));
    line.pending = round3(open - line.closed);
  }
  const closedValue = lines.some((li) => li.closed > 0) ? withGst(lines.reduce((sum, li) => sum + li.closed * li.unitPrice, 0)) : 0;
  const activeGrns = grnList.filter((g) => !g.cancelled);
  const isSass = isSassPurchaseType(po.purchase_type);
  /** Services and work orders are billed without a GRN. Old work orders that have one keep it. */
  const needsGrn = !isSass && (po.purchase_type !== 'work_order' || activeGrns.length > 0);
  const goodsComplete = !needsGrn || (!activeGrns.length && invoices.some((i) => !i.grn_id && !i.stage_id)) || lines.every((li) => li.pending < 0.001);

  const invoiceList = invoices.map((inv) => {
    const all = payments.get(inv.id) || [];
    const rows = all.filter((p) => !p.reversed_at);
    const settled = (settlements.get(inv.id) || []).map((x) => ({
      id: x.id,
      kind: x.kind,
      amount: round2(x.amount),
      refId: x.ref_id,
      paymentId: x.payment_id,
      section: x.section || '',
      rate: Number(x.rate) || 0,
      baseAmount: round2(x.base_amount),
      remarks: x.remarks || '',
      date: x.created_at ? formatDate(x.created_at) : '',
    }));
    const took = (...kinds) => round2(settled.filter((x) => kinds.includes(x.kind)).reduce((t, x) => t + x.amount, 0));
    const cash = (purpose) => round2(rows.filter((p) => (p.purpose || 'invoice') === purpose).reduce((t, p) => t + Number(p.amount_paid), 0));
    const amount = round2(Number(inv.invoice_grand_total) || (inv.status === 'awaiting_upload' ? 0 : inv.po_grand_total));
    const closed = inv.status === 'paid';
    // Old paid invoices without a payment row were paid in full.
    const onInvoice = closed && !all.length && !settled.length ? amount : cash('invoice');
    const released = cash('retention');
    const gap = Math.max(0, round2(amount - onInvoice - took('tds', 'retention', 'discount', 'advance', 'note')));
    const paid = round2(onInvoice + released);
    const grn = grnList.find((g) => g.id === inv.grn_id);
    return {
      id: inv.id,
      invoiceNumber: inv.invoice_number || '',
      invoiceDate: inv.invoice_date ? formatDate(inv.invoice_date) : '',
      dueDate: inv.due_date ? formatDate(inv.due_date) : '',
      grnId: inv.grn_id,
      stageId: inv.stage_id || null,
      grnNumber: grn?.grnNumber || '',
      statusRaw: inv.status,
      billed: isBilled(inv),
      amount,
      paid,
      /** Still owed on this invoice. */
      balance: closed ? 0 : gap,
      /** Will never be paid in cash: TDS, discount, credit notes, or closed short. */
      deducted: round2(took('tds', 'discount', 'note') + (closed && gap >= 1 ? gap : 0)),
      returnNotes: round2((settlements.get(inv.id) || []).filter((x) => x.own_return).reduce((t, x) => t + Number(x.amount), 0)),
      tds: took('tds'),
      advanceUsed: took('advance'),
      /** Kept back until the work is proven, still owed. */
      retention: Math.max(0, round2(took('retention') - released)),
      settlements: settled,
      payments: all.map((p) => ({
        id: p.id,
        paymentDate: p.payment_date ? formatDate(p.payment_date) : '',
        paymentMode: p.payment_mode,
        bankAccount: p.bank_account || '',
        utrReference: p.utr_reference || '',
        amountPaid: round2(p.amount_paid),
        remarks: p.remarks || '',
        receiptFileName: p.receipt_file_name || '',
        uploadedBy: p.uploaded_by_name || '',
        purpose: p.purpose || 'invoice',
        reversed: Boolean(p.reversed_at),
        reversalReason: p.reversal_reason || '',
        adviceSentAt: p.advice_sent_at ? formatDate(p.advice_sent_at) : '',
      })),
    };
  });

  const sum = (rows, pick) => round2(rows.reduce((s, r) => s + pick(r), 0));
  const billed = invoiceList.filter((i) => i.billed);
  const advanceList = advances.map((a) => {
    const used = round2(a.used);
    return {
      id: a.id,
      advanceNumber: a.advance_number,
      poId: a.po_id,
      amount: round2(a.amount),
      reason: a.reason,
      statusRaw: a.status,
      used,
      left: a.status === 'paid' ? Math.max(0, round2(a.amount - used)) : 0,
      requestedById: a.requested_by,
      requestedBy: a.requested_by_name || '',
      requestedOn: a.created_at ? formatDate(a.created_at) : '',
      decidedBy: a.decided_by_name || '',
      decisionRemarks: a.decision_remarks || '',
      paymentDate: a.payment_date ? formatDate(a.payment_date) : '',
      paymentMode: a.payment_mode || '',
      bankAccount: a.bank_account || '',
      utrReference: a.utr_reference || '',
      receiptFileName: a.receipt_file_name || '',
    };
  });
  const noteList = notes.map(mapNote);
  const activeCount = activeGrns.length;
  const progressPct = lines.reduce((t, li) => t + li.ordered, 0) > 0
    ? (lines.reduce((t, li) => t + li.received, 0) / lines.reduce((t, li) => t + li.ordered, 0)) * 100
    : 0;
  const lastReceipt = activeGrns.reduce((day, g) => (g.receivedOn > day ? g.receivedOn : day), '');
  const lockCtx = {
    goodsComplete,
    needsGrn,
    deliveryCount: activeCount,
    progressPct,
    certifiedPct: Number(po.certified_percent) || 0,
    lastReceipt,
    today: dayOf(new Date()),
  };
  const plan = stages.map((s) => {
    const inv = invoiceList.find((i) => i.stageId === s.id && i.statusRaw !== 'rejected');
    return {
      id: s.id,
      label: s.label,
      percent: Number(s.percent),
      amount: round2(s.amount),
      dueOn: s.due_on,
      dueDate: s.due_date ? formatDate(s.due_date) : '',
      triggerValue: s.trigger_value == null ? null : Number(s.trigger_value),
      doneAt: s.done_at ? formatDate(s.done_at) : '',
      /** Waits for its event: all the goods, one delivery, a quantity, retention or a milestone. */
      locked: stageLocked(s, lockCtx),
      invoiceId: inv?.id || null,
      invoiceNumber: inv?.invoiceNumber || '',
      statusRaw: inv?.statusRaw || '',
      /** An invoice is entered, so this payment can no longer change. */
      billed: Boolean(inv) && (inv.billed || inv.statusRaw !== 'awaiting_upload'),
      paid: inv?.paid || 0,
      done: inv?.statusRaw === 'paid',
    };
  });
  const advancePaid = sum(advanceList.filter((a) => a.statusRaw === 'paid'), (a) => a.amount);
  const paid = round2(sum(invoiceList, (i) => i.paid) + advancePaid);
  // A debit note for goods returned on this PO is not a saving on it: they are replaced, or already in closedValue.
  const deducted = sum(invoiceList, (i) => i.deducted - i.returnNotes);
  const left = round2(total - closedValue - paid - deducted);
  /** Never less than what is still open on the invoices, e.g. a replacement that is billed again. */
  const remaining = Math.max(left, sum(invoiceList.filter((i) => i.billed), (i) => i.balance + i.retention));
  return {
    poId: po.id,
    poNumber: po.po_number,
    vendor: po.vendor_name || '',
    prTitle: po.pr_title || '',
    statusRaw: po.status,
    needsGrn,
    isWork: po.purchase_type === 'work_order',
    /** fixed: the percentages are agreed up front. running: each period is certified when measured. */
    paymentMode: po.payment_mode === 'running' ? 'running' : 'fixed',
    certifiedPercent: Number(po.certified_percent) || 0,
    plan,
    /** Advance that has to be paid before goods are received. */
    advanceDue: round2(plan.filter((s) => s.dueOn === 'advance' && !s.done).reduce((t, s) => t + s.amount, 0)),
    total,
    tax: round2(po.tax_amount),
    received: sum(grnList, (g) => g.value),
    /** Part of the total that will never be delivered. */
    closedValue,
    shortClosed: Boolean(po.short_closed_at),
    shortCloseReason: po.short_close_reason || '',
    invoiced: sum(billed, (i) => i.amount),
    paid,
    deducted,
    /** Approved by the manager and not paid yet. */
    dueNow: sum(invoiceList.filter((i) => i.statusRaw === 'approved_for_payment'), (i) => i.balance),
    /** Left to pay on the whole PO. */
    remaining: remaining < 1 ? 0 : remaining,
    retention: sum(invoiceList, (i) => i.retention),
    advancePaid,
    /** Advance paid and not yet set against an invoice. */
    advanceLeft: sum(advanceList, (a) => a.left),
    advances: advanceList,
    notes: noteList,
    goodsComplete,
    orderedQty: round3(lines.reduce((s, li) => s + li.ordered, 0)),
    receivedQty: round3(lines.reduce((s, li) => s + li.received, 0)),
    pendingQty: round3(lines.reduce((s, li) => s + li.pending, 0)),
    lines,
    grns: grnList,
    invoices: invoiceList,
  };
}

/** One credit or debit note with what is still usable on it. */
export function mapNote(n) {
  const used = round2(n.used);
  return {
    id: n.id,
    noteNumber: n.note_number,
    noteType: n.note_type,
    poId: n.po_id,
    poNumber: n.po_number || '',
    invoiceId: n.invoice_id,
    forReturn: Boolean(n.return_id),
    vendor: n.vendor_name,
    date: n.note_date ? formatDate(n.note_date) : '',
    amount: round2(n.amount),
    reason: n.reason,
    vendorReference: n.vendor_reference || '',
    statusRaw: n.status,
    used,
    left: n.status === 'open' ? Math.max(0, round2(n.amount - used)) : 0,
    refundAmount: round2(n.refund_amount),
    refundDate: n.refund_date ? formatDate(n.refund_date) : '',
    refundReference: n.refund_reference || '',
  };
}

export const NOTE_SQL = `SELECT n.*, po.po_number,
    (SELECT COALESCE(SUM(s.amount), 0) FROM invoice_settlements s WHERE s.kind = 'note' AND s.ref_id = n.id AND s.reversed_at IS NULL) AS used
  FROM vendor_notes n JOIN purchase_orders po ON po.id = n.po_id`;

/** Map of poId → ledger. Pass a connection to read inside its transaction. */
export async function loadPoLedgers(poIds, db = pool) {
  const ids = [...new Set(poIds.map(Number).filter(Boolean))];
  if (!ids.length) return new Map();
  const [pos] = await db.query(
    `SELECT po.id, po.po_number, po.vendor_name, po.status, po.purchase_type, po.grand_total, po.tax_amount, po.short_closed_at, po.short_close_reason,
            po.payment_mode, po.certified_percent, pr.title AS pr_title
     FROM purchase_orders po LEFT JOIN purchase_requests pr ON pr.id = po.pr_id WHERE po.id IN (?)`,
    [ids]
  );
  const [poLines] = await db.query(
    `SELECT id, po_id, item_name, description, quantity, unit_price FROM po_line_items WHERE po_id IN (?) ORDER BY id`,
    [ids]
  );
  const [grns] = await db.query(
    `SELECT id, po_id, grn_number, status, receipt_date FROM grn_headers WHERE po_id IN (?) ORDER BY id`,
    [ids]
  );
  const [grnLines] = await db.query(
    `SELECT l.grn_id, l.po_line_item_id, l.received_qty, l.unit_price,
            (SELECT SUM(rl.quantity) FROM grn_return_lines rl WHERE rl.grn_line_item_id = l.id) AS returned_qty,
            (SELECT SUM(rl.quantity) FROM grn_return_lines rl JOIN grn_returns r ON r.id = rl.return_id
             WHERE rl.grn_line_item_id = l.id AND r.replacement = 0) AS closed_qty
     FROM grn_line_items l JOIN grn_headers g ON g.id = l.grn_id WHERE g.po_id IN (?) ORDER BY l.id`,
    [ids]
  );
  const [invoices] = await db.query(
    `SELECT id, po_id, grn_id, stage_id, invoice_number, invoice_date, due_date, status, invoice_grand_total, po_grand_total, invoice_file_path
     FROM invoices WHERE po_id IN (?) ORDER BY id`,
    [ids]
  );
  const [payments] = await db.query(
    `SELECT p.*, u.name AS uploaded_by_name FROM payments p LEFT JOIN users u ON u.id = p.uploaded_by
     WHERE p.invoice_id IN (SELECT id FROM invoices WHERE po_id IN (?)) ORDER BY p.payment_date, p.id`,
    [ids]
  );
  const [settlements] = await db.query(
    `SELECT s.*, (n.return_id IS NOT NULL AND n.po_id = i.po_id) AS own_return
     FROM invoice_settlements s JOIN invoices i ON i.id = s.invoice_id
     LEFT JOIN vendor_notes n ON s.kind = 'note' AND n.id = s.ref_id
     WHERE i.po_id IN (?) AND s.reversed_at IS NULL ORDER BY s.id`,
    [ids]
  );
  const [advances] = await db.query(
    `SELECT a.*, ru.name AS requested_by_name, du.name AS decided_by_name,
            (SELECT COALESCE(SUM(s.amount), 0) FROM invoice_settlements s
             WHERE s.kind = 'advance' AND s.ref_id = a.id AND s.reversed_at IS NULL) AS used
     FROM vendor_advances a LEFT JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by
     WHERE a.po_id IN (?) ORDER BY a.id`,
    [ids]
  );
  const [stages] = await db.query(`SELECT * FROM po_payment_stages WHERE po_id IN (?) ORDER BY position, id`, [ids]);
  const [notes] = await db.query(`${NOTE_SQL} WHERE n.po_id IN (?) ORDER BY n.id`, [ids]);
  const by = {
    settlements: groupBy(settlements, 'invoice_id'),
    advances: groupBy(advances, 'po_id'),
    notes: groupBy(notes, 'po_id'),
    stages: groupBy(stages, 'po_id'),
    poLines: groupBy(poLines, 'po_id'),
    grns: groupBy(grns, 'po_id'),
    grnLines: groupBy(grnLines, 'grn_id'),
    invoices: groupBy(invoices, 'po_id'),
    payments: groupBy(payments, 'invoice_id'),
  };
  return new Map(
    pos.map((po) => [
      po.id,
      buildLedger(po, by.poLines.get(po.id) || [], by.grns.get(po.id) || [], by.grnLines, by.invoices.get(po.id) || [], by.payments,
        by.settlements, by.advances.get(po.id) || [], by.notes.get(po.id) || [], by.stages.get(po.id) || []),
    ])
  );
}

export async function loadPoLedger(poId, db = pool) {
  const ledger = (await loadPoLedgers([poId], db)).get(Number(poId));
  if (!ledger) throw new Error('PO not found');
  return ledger;
}

/** Credit and debit notes on an invoice: for returned goods, or any other reason such as the price. */
export const notesOn = (ledger, invoiceId, forReturn) =>
  round2(
    ledger.notes
      .filter((n) => n.invoiceId === invoiceId && n.statusRaw !== 'cancelled' && n.forReturn === forReturn)
      .reduce((s, n) => s + n.amount, 0)
  );

/** Invoice amount less the goods on it that went back. */
export const billedNet = (ledger, { id, amount }) => round2(amount - notesOn(ledger, id, true));

/** What this invoice may bill: its payment stage, its GRN's goods or the PO total, less the other invoices on it. */
export function expectedFor(ledger, { id, grn_id: grnId, stage_id: stageId }) {
  const stage = ledger.plan.find((s) => s.id === stageId);
  if (stage) return stage.amount;
  // With a plan the stages are billed, not the single GRNs.
  if (ledger.plan.length) return 0;
  const grn = ledger.grns.find((g) => g.id === grnId);
  const others = ledger.invoices.filter((i) => i.billed && i.id !== id && (!grn || i.grnId === grnId));
  const left = round2((grn ? grn.value : ledger.total - ledger.closedValue) - others.reduce((s, i) => s + billedNet(ledger, i), 0));
  return Math.max(0, left);
}

/** GST inside `amount`, in the PO's own ratio. */
export const gstIn = (ledger, amount) => (ledger.total > 0 ? round2((amount * ledger.tax) / ledger.total) : 0);

/** PO status follows its least finished invoice; it is paid only when all goods came and every invoice is closed. */
export async function syncPoStatus(poId, db = pool) {
  const ledger = await loadPoLedger(poId, db);
  if (ledger.statusRaw === 'cancelled') return ledger;
  const open = ledger.invoices.filter((i) => !['paid', 'rejected'].includes(i.statusRaw)).map((i) => i.statusRaw);
  let next;
  if (open.some((s) => !['pending_manager_approval', 'approved_for_payment'].includes(s))) next = 'invoice_entry';
  else if (open.includes('pending_manager_approval')) next = 'pending_accounts_approval';
  else if (open.length) next = 'approved_for_payment';
  else if (!ledger.goodsComplete) next = 'awaiting_grn';
  // More invoices are still to come: next payment of the plan, or the rest of an order without GRN.
  else if (
    ledger.plan.some((s) => !s.done)
    || (ledger.paymentMode === 'running' && ledger.plan.reduce((t, s) => t + s.percent, 0) < 99.9)
    || (ledger.isWork && !ledger.needsGrn && ledger.remaining - ledger.retention >= 1)
  ) next = 'invoice_entry';
  // Money held back still has to be released.
  else if (ledger.invoices.length) next = ledger.retention >= 1 ? 'approved_for_payment' : 'paid';
  if (next) {
    await db.query(`UPDATE purchase_orders SET status = ?, updated_at = NOW() WHERE id = ?`, [next, poId]);
    ledger.statusRaw = next;
  }
  return ledger;
}

/** Rules Accounts can change: how much an invoice may differ, and who may approve. */
export async function loadApSettings(db = pool) {
  const [[row]] = await db.query(`SELECT * FROM ap_settings WHERE id = 1`);
  return {
    tolerancePercent: Number(row?.tolerance_percent) || 0,
    toleranceAmount: row ? Number(row.tolerance_amount) : 1,
    autoMatch: Boolean(row?.auto_match),
    separateApproval: Boolean(row?.separate_approval),
    msmeDays: Number(row?.msme_days) || 45,
  };
}

/** Credit days written in the payment terms, e.g. "30 days from invoice". */
export function creditDays(terms) {
  const text = String(terms || '').replace(/<[^>]+>/g, ' ');
  const found = text.match(/(\d{1,3})\s*(?:calendar\s+|working\s+)?days?\b/i);
  if (found) return Number(found[1]);
  return /immediate|on receipt/i.test(text) ? 0 : null;
}

export function addDays(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
