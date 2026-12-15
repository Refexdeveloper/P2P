import pool from '../config/db.js';
import { formatDateTime } from '../utils/constants.js';
import { ownFulfillmentSql } from '../utils/fulfillmentScope.js';
import { expectedFor, gstIn, loadPoLedger, loadPoLedgers, round2, splitUnbilled, syncPoStatus } from './poLedger.js';

/**
 * Payment plan of a PO: an advance and the balance in any percentage, or one invoice per month.
 * Each stage gets its own invoice, which is checked, approved and paid like every other invoice.
 */

const inr = (n) => `₹${round2(n).toLocaleString('en-IN')}`;
const MAX_STAGES = 60;
const DUE = ['advance', 'after_grn', 'date', 'delivery', 'progress', 'retention', 'milestone'];

/** A plan can be set once the PO is signed, even before the vendor accepts it. */
export function poCanTakePlan(po) {
  if (!po || ['cancelled', 'rejected', 'draft'].includes(po.status)) return false;
  if (['accepted', 'partial'].includes(po.vendor_acceptance_status)) return true;
  return po.po_sign_step === 'signed';
}

/** Empty invoice that waits for the vendor's bill. */
export async function insertInvoice(conn, user, po, ledger, { grnId = null, grnReceivedValue = 0, stage = null, action, notes }) {
  const amount = expectedFor(ledger, { id: null, grn_id: grnId, stage_id: stage?.id });
  const tax = gstIn(ledger, amount);
  const history = [{ action, performedBy: user?.name || 'System', role: user?.role || 'System', date: formatDateTime(new Date()), notes }];
  const [result] = await conn.query(
    `INSERT INTO invoices
     (invoice_number, po_id, grn_id, stage_id, due_date, pr_id, status, vendor_name,
      invoice_subtotal, invoice_tax, invoice_grand_total, po_grand_total, grn_received_value,
      approval_history, created_by)
     VALUES (NULL, ?, ?, ?, ?, ?, 'awaiting_upload', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [po.id, grnId, stage?.id || null, stage?.dueDate || null, po.pr_id || null, po.vendor_name, round2(amount - tax), tax, amount, ledger.total, grnReceivedValue, JSON.stringify(history), user?.id || null]
  );
  return result.insertId;
}

const openStage = (conn, user, po, ledger, stage) =>
  insertInvoice(conn, user, po, ledger, {
    stage,
    action: 'Invoice opened from payment plan',
    notes: `${stage.label}: waiting for the vendor invoice`,
  });

/**
 * Opens every invoice that is due now and removes empty ones that are not. Advance: at once. After GRN: when all
 * goods are in. By date: the next one. A PO that needs no GRN and has no plan gets one invoice for its total.
 */
export async function openDueInvoices(poId, user = null, conn = pool) {
  const [[po]] = await conn.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!poCanTakePlan(po)) return;
  const accepted = ['accepted', 'partial'].includes(po.vendor_acceptance_status);
  let ledger = await loadPoLedger(poId, conn);
  if (!ledger.plan.length) {
    // One invoice for the whole order only after the vendor accepts. An advance still needs a plan.
    if (accepted && !ledger.needsGrn && !ledger.invoices.some((i) => i.statusRaw !== 'rejected')) {
      await insertInvoice(conn, user, po, ledger, { action: 'Invoice opened', notes: 'No GRN needed: waiting for the vendor invoice' });
    }
    return;
  }
  const stale = ledger.invoices.filter((i) => i.statusRaw === 'awaiting_upload' && !i.billed && ledger.plan.find((s) => s.id === i.stageId)?.locked === true);
  if (stale.length) {
    await conn.query(`DELETE FROM invoices WHERE id IN (?)`, [stale.map((i) => i.id)]);
    ledger = await loadPoLedger(poId, conn);
  }
  const nextByDate = ledger.plan.find((s) => s.dueOn === 'date' && !s.billed);
  for (const stage of ledger.plan) {
    if (stage.invoiceId || stage.locked || stage.dueOn === 'running') continue;
    // Before the vendor accepts, only the advance is released.
    if (!accepted && stage.dueOn !== 'advance') continue;
    if (stage.dueOn === 'date' && stage !== nextByDate) continue;
    await openStage(conn, user, po, ledger, stage);
  }
}

async function onPo(poId, work) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[po]] = await conn.query(`SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE`, [poId]);
    if (!po) throw new Error('PO not found');
    if (po.status === 'cancelled') throw new Error('This PO is cancelled');
    const result = await work(conn, po, await loadPoLedger(poId, conn));
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

const cleanStage = (s) => ({
  label: String(s.label || '').trim().slice(0, 120),
  percent: Number(s.percent),
  dueOn: s.dueOn,
  dueDate: s.dueDate ? String(s.dueDate).slice(0, 10) : null,
  trigger: s.triggerValue == null || s.triggerValue === '' ? null : Number(s.triggerValue),
});

function checkStage(s, needsGrn) {
  if (!s.label) return 'Give every payment a name';
  if (!(s.percent > 0)) return `Enter a percentage for ${s.label}`;
  if (!DUE.includes(s.dueOn)) return `Choose when ${s.label} is paid`;
  if (['after_grn', 'delivery'].includes(s.dueOn) && !needsGrn) return 'This order needs no GRN. Choose a date, a milestone or retention';
  if (s.dueOn === 'date' && !isDay(s.dueDate || '')) return `Choose the date for ${s.label}`;
  if (s.dueOn === 'delivery' && !(Number.isInteger(s.trigger) && s.trigger >= 1)) return `Enter the delivery number for ${s.label}`;
  if (s.dueOn === 'progress' && !(s.trigger > 0 && s.trigger <= 100)) return `Enter the quantity percent for ${s.label}`;
  if (s.dueOn === 'retention' && !(s.trigger >= 0 && s.trigger <= 120)) return `Enter how many months ${s.label} is held`;
  return '';
}

/** Save the plan. Stages that already have an invoice stay as they are; only the open ones are replaced. */
export async function savePaymentPlan(user, poId, { stages: sent, mode } = {}) {
  return onPo(poId, async (conn, po, ledger) => {
    if (!poCanTakePlan(po)) throw new Error('Sign the PO first. Then you can set the payment plan');
    const isBusy = (i) => i.billed || !['awaiting_upload', 'rejected'].includes(i.statusRaw);
    if (ledger.invoices.some((i) => !i.stageId && isBusy(i))) {
      throw new Error('An invoice is already added on this PO. A payment plan has to be set before the first invoice');
    }
    if (ledger.advances.some((a) => !['rejected', 'cancelled'].includes(a.statusRaw))) {
      throw new Error('An advance is already requested on this PO, so a payment plan is not possible');
    }
    const running = mode === 'running';
    const kept = ledger.plan.filter((s) => s.billed);
    const stages = running ? [] : (Array.isArray(sent) ? sent : []).map(cleanStage);
    if (stages.length + kept.length > MAX_STAGES) throw new Error(`A plan can have up to ${MAX_STAGES} payments`);
    for (const s of stages) {
      const problem = checkStage(s, ledger.needsGrn);
      if (problem) throw new Error(problem);
    }
    const percent = stages.reduce((t, s) => t + s.percent, 0);
    const keptPercent = kept.reduce((t, s) => t + s.percent, 0);
    const remove = !running && !stages.length && !kept.length;
    if (!running && !remove && Math.abs(percent + keptPercent - 100) > 0.1) {
      throw new Error(`The percentages add up to ${round2(percent + keptPercent)}%. They have to make 100%`);
    }
    await conn.query(`UPDATE purchase_orders SET payment_mode = ? WHERE id = ?`, [running ? 'running' : 'fixed', poId]);
    if (kept.length) await conn.query(`DELETE FROM po_payment_stages WHERE po_id = ? AND id NOT IN (?)`, [poId, kept.map((s) => s.id)]);
    else await conn.query(`DELETE FROM po_payment_stages WHERE po_id = ?`, [poId]);
    await conn.query(`DELETE FROM invoices WHERE po_id = ? AND status = 'awaiting_upload' AND invoice_file_path IS NULL`, [poId]);

    const amounts = splitUnbilled(round2(ledger.total - ledger.closedValue - kept.reduce((t, s) => t + s.amount, 0)), stages);
    for (const [i, s] of stages.entries()) {
      if (amounts[i] < 1) throw new Error(`${s.label} comes to less than ₹1`);
      await conn.query(
        `INSERT INTO po_payment_stages (po_id, position, label, percent, amount, due_on, due_date, trigger_value, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [poId, kept.length + i + 1, s.label, s.percent, amounts[i], s.dueOn, s.dueDate, s.trigger, user.id]
      );
    }
    if (remove && ledger.needsGrn) {
      // Back to one invoice per GRN.
      const [grns] = await conn.query(`SELECT id, received_value FROM grn_headers WHERE po_id = ? AND status NOT IN ('cancelled', 'rejected')`, [poId]);
      for (const g of grns) {
        await insertInvoice(conn, user, po, await loadPoLedger(poId, conn), { grnId: g.id, grnReceivedValue: g.received_value, action: 'Invoice opened', notes: 'Payment plan removed' });
      }
    }
    await openDueInvoices(poId, user, conn);
    if (po.pr_id) {
      const text = running
        ? 'Payment plan: running bills, certified each period'
        : remove ? 'Payment plan removed' : `Payment plan: ${stages.map((s) => `${s.label} ${round2(s.percent)}%`).join(', ')}`;
      await conn.query(`INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, 'PAYMENT_PLAN', ?, 'submitted', ?)`, [
        po.pr_id, user.id, text.slice(0, 500),
      ]);
    }
    await syncPoStatus(poId, conn);
    const message = running
      ? `Running bills saved for ${po.po_number}. Enter each period when the work is measured`
      : remove ? 'Payment plan removed' : `Payment plan saved for ${po.po_number}`;
    return { message };
  });
}

/** The PO total changed: unpaid rows are recalculated. Rows that already have an invoice stay. */
export async function rescalePlan(conn, poId) {
  const ledger = await loadPoLedger(poId, conn);
  const open = ledger.plan.filter((s) => !s.billed);
  if (!open.length) return;
  const billed = round2(ledger.plan.filter((s) => s.billed).reduce((t, s) => t + s.amount, 0));
  const amounts = splitUnbilled(round2(ledger.total - ledger.closedValue - billed), open);
  for (const [i, s] of open.entries()) {
    if (amounts[i] < 1) {
      await conn.query(`DELETE FROM invoices WHERE stage_id = ? AND status = 'awaiting_upload' AND invoice_file_path IS NULL`, [s.id]);
      await conn.query(`DELETE FROM po_payment_stages WHERE id = ?`, [s.id]);
      continue;
    }
    if (Math.abs(amounts[i] - s.amount) < 0.01) continue;
    await conn.query(`UPDATE po_payment_stages SET amount = ? WHERE id = ?`, [amounts[i], s.id]);
    const tax = gstIn(ledger, amounts[i]);
    await conn.query(
      `UPDATE invoices SET invoice_grand_total = ?, invoice_subtotal = ?, invoice_tax = ?, po_grand_total = ?
       WHERE stage_id = ? AND status = 'awaiting_upload' AND invoice_file_path IS NULL`,
      [amounts[i], round2(amounts[i] - tax), tax, ledger.total, s.id]
    );
  }
}

/** Open the invoice of a chosen payment early, or another one for the rest of an order without GRN. */
export async function openNextInvoice(user, poId, stageId = null) {
  return onPo(poId, async (conn, po, ledger) => {
    let invoiceId;
    if (ledger.plan.length) {
      const stage = ledger.plan.find((s) => s.id === Number(stageId));
      if (!stage) throw new Error('Payment not found. Refresh and try again');
      if (stage.billed) throw new Error(`${stage.label} already has an invoice`);
      if (stage.locked) throw new Error(`${stage.label} is not due yet`);
      invoiceId = stage.invoiceId || (await openStage(conn, user, po, ledger, stage));
    } else {
      if (ledger.needsGrn) throw new Error('Enter a GRN first. Its invoice opens by itself');
      const waiting = ledger.invoices.find((i) => i.statusRaw === 'awaiting_upload' && !i.billed);
      if (!waiting && expectedFor(ledger, { id: null }) < 1) throw new Error('This order is already billed in full');
      invoiceId = waiting?.id || (await insertInvoice(conn, user, po, ledger, { action: 'Invoice opened', notes: 'Another invoice for the rest of the order' }));
    }
    await syncPoStatus(poId, conn);
    return { invoiceId, message: 'Invoice opened' };
  });
}

/** Less will be delivered: take it off the payments without an invoice, last one first. Returns what is already billed. */
export async function reducePlan(conn, ledger, value) {
  let left = value;
  for (const stage of [...ledger.plan].reverse()) {
    if (stage.billed || left <= 0) continue;
    const cut = round2(Math.min(stage.amount, left));
    left = round2(left - cut);
    if (stage.amount - cut >= 1) {
      await conn.query(`UPDATE po_payment_stages SET amount = amount - ? WHERE id = ?`, [cut, stage.id]);
    } else {
      await conn.query(`DELETE FROM po_payment_stages WHERE id = ?`, [stage.id]);
    }
    // Opened again with the new amount.
    await conn.query(`DELETE FROM invoices WHERE stage_id = ? AND status = 'awaiting_upload' AND invoice_file_path IS NULL`, [stage.id]);
  }
  return left;
}

/** One measured period of a running bill. The percentages of all periods cannot pass 100. */
export async function certifyRunningBill(user, poId, { label, percent, date } = {}) {
  return onPo(poId, async (conn, po, ledger) => {
    if (ledger.paymentMode !== 'running') throw new Error('Set this order to running bills first');
    const pct = Number(percent);
    const name = String(label || '').trim().slice(0, 120);
    if (!name) throw new Error('Name this period, for example March 2026');
    if (!(pct > 0)) throw new Error('Enter the percentage certified this period');
    if (!isDay(String(date || '').slice(0, 10))) throw new Error('Choose the date of this bill');
    const used = round2(ledger.plan.reduce((t, s) => t + s.percent, 0));
    if (used + pct > 100.1) throw new Error(`Only ${round2(Math.max(0, 100 - used))}% is left to certify`);
    const openPool = round2(ledger.total - ledger.closedValue - ledger.plan.reduce((t, s) => t + s.amount, 0));
    const amount = used + pct >= 99.9 ? openPool : round2(Math.min(openPool, ((ledger.total - ledger.closedValue) * pct) / 100));
    if (amount < 1) throw new Error('Nothing left to certify');
    const [result] = await conn.query(
      `INSERT INTO po_payment_stages (po_id, position, label, percent, amount, due_on, due_date, created_by) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
      [poId, ledger.plan.length + 1, name, pct, amount, String(date).slice(0, 10), user.id]
    );
    const fresh = await loadPoLedger(poId, conn);
    const stage = fresh.plan.find((s) => s.id === result.insertId);
    await openStage(conn, user, po, fresh, stage);
    await syncPoStatus(poId, conn);
    return { message: `${name} certified for ${inr(amount)}` };
  });
}

/** Mark a milestone done, or start the retention clock on a work order. */
export async function markStageDone(user, poId, stageId) {
  return onPo(poId, async (conn, po, ledger) => {
    const stage = ledger.plan.find((s) => s.id === Number(stageId));
    if (!stage) throw new Error('Payment not found. Refresh and try again');
    if (stage.dueOn === 'milestone') {
      await conn.query(`UPDATE po_payment_stages SET done_at = NOW() WHERE id = ?`, [stage.id]);
    } else if (stage.dueOn === 'retention' && !ledger.needsGrn) {
      await conn.query(`UPDATE po_payment_stages SET done_at = NOW() WHERE id = ? AND done_at IS NULL`, [stage.id]);
    } else {
      throw new Error('This payment follows the goods. It does not need a completion mark');
    }
    await openDueInvoices(poId, user, conn);
    await syncPoStatus(poId, conn);
    const now = (await loadPoLedger(poId, conn)).plan.find((s) => s.id === stage.id);
    return { message: now?.invoiceId ? `${stage.label} is done. Its invoice is open` : `${stage.label} is marked. The invoice opens when it is due` };
  });
}

/** Work order progress, when there is no GRN quantity to follow. */
export async function recordProgress(user, poId, percent) {
  const pct = Number(percent);
  if (!(pct >= 0 && pct <= 100)) throw new Error('Enter a percentage from 0 to 100');
  return onPo(poId, async (conn, po, ledger) => {
    if (ledger.needsGrn) throw new Error('Progress follows the GRN quantity on this order');
    await conn.query(`UPDATE purchase_orders SET certified_percent = ? WHERE id = ?`, [pct, poId]);
    await openDueInvoices(poId, user, conn);
    await syncPoStatus(poId, conn);
    return { message: `Work certified at ${round2(pct)}%` };
  });
}

/** Signed or accepted POs with a plan, and those that can still get one. `user` is null for people who see every PO. */
export async function listPlanPos(user) {
  const [rows] = await pool.query(
    `SELECT po.id, po.payment_terms FROM purchase_orders po LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE po.status NOT IN ('cancelled', 'paid', 'draft', 'rejected')
       AND po.purchase_type IN ('purchase_order', 'work_order')
       AND (po.vendor_acceptance_status IN ('accepted', 'partial') OR po.po_sign_step = 'signed')
       AND (EXISTS (SELECT 1 FROM po_payment_stages s WHERE s.po_id = po.id)
         OR po.payment_mode = 'running'
         OR NOT EXISTS (SELECT 1 FROM invoices i WHERE i.po_id = po.id AND (i.status NOT IN ('awaiting_upload', 'rejected') OR (i.status = 'awaiting_upload' AND i.invoice_file_path IS NOT NULL))))
       ${user ? ownFulfillmentSql('pr', 'po') : ''} ORDER BY po.id DESC`,
    user ? [user.id, user.id] : []
  );
  const ids = rows.map((r) => r.id);
  let ledgers = await loadPoLedgers(ids);
  const due = ids.filter((id) => ledgers.get(id)?.plan.some((s) => !s.invoiceId && !s.locked && s.dueOn !== 'running'));
  for (const id of due) await openDueInvoices(id);
  if (due.length) ledgers = await loadPoLedgers(ids);
  return rows.map((r) => ({ ...ledgers.get(r.id), paymentTerms: r.payment_terms || '' }));
}
