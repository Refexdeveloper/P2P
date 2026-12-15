import pool from '../config/db.js';
import { formatDate, formatDateTime } from '../utils/constants.js';
import { userOwnsFulfillment } from '../utils/fulfillmentScope.js';
import { sendMailToRecipients } from './emailService.js';
import {
  PAYMENT_DIR,
  assertGrnNotRejected,
  assertInvoiceEntryAccess,

  inr,
  parseHistory,
  saveBase64File,
} from './accountsFulfillmentService.js';
import { NOTE_SQL, billedNet, expectedFor, loadApSettings, loadPoLedger, loadPoLedgers, mapNote, notesOn, round2, syncPoStatus } from './poLedger.js';
import { openDueInvoices, reducePlan } from './paymentPlanService.js';

/**
 * Everything after the goods arrive apart from the plain GRN and invoice: returns, credit notes, advances,
 * payments with deductions, payment runs, vendor balances. All sums come from poLedger.js.
 */

const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const MODES = ['NEFT', 'RTGS', 'IMPS', 'Cheque', 'DD', 'Other'];
const ALL_PO_ROLES = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Functional Team', 'Accounts Payable', 'Accounts Manager'];

const text = (value, label, max = 500) => {
  const clean = String(value || '').trim();
  if (!clean) throw new Error(`${label} is required`);
  return clean.slice(0, max);
};
const money = (value, label) => {
  const n = round2(value);
  if (!(n > 0)) throw new Error(`${label} must be more than zero`);
  return n;
};
const day = (value, label, { future = false } = {}) => {
  const clean = String(value || '').slice(0, 10) || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean) || Number.isNaN(Date.parse(clean))) throw new Error(`${label} is not a valid date`);
  if (!future && clean > today()) throw new Error(`${label} cannot be in the future`);
  return clean;
};

async function transaction(work) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Next number such as ADV-2026-0007. The settings row keeps two people from getting the same one. */
async function nextNumber(conn, prefix, table, column) {
  await conn.query(`SELECT id FROM ap_settings WHERE id = 1 FOR UPDATE`);
  const start = `${prefix}-${new Date().getFullYear()}-`;
  const [[{ last }]] = await conn.query(
    `SELECT MAX(CAST(SUBSTRING_INDEX(${column}, '-', -1) AS UNSIGNED)) AS last FROM ${table} WHERE ${column} LIKE ?`,
    [`${start}%`]
  );
  return `${start}${String((Number(last) || 0) + 1).padStart(4, '0')}`;
}

const lockPo = async (conn, poId) => {
  const [[po]] = await conn.query(`SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE`, [poId]);
  if (!po) throw new Error('PO not found');
  return po;
};

async function logInvoice(conn, invoiceId, user, action, notes) {
  const [[row]] = await conn.query(`SELECT approval_history FROM invoices WHERE id = ?`, [invoiceId]);
  const history = [
    ...parseHistory(row.approval_history),
    { action, performedBy: user.name, role: user.role, date: formatDateTime(new Date()), notes },
  ];
  await conn.query(`UPDATE invoices SET approval_history = ?, updated_at = NOW() WHERE id = ?`, [JSON.stringify(history), invoiceId]);
}

async function logGrn(conn, grnId, user, action, notes) {
  const [[row]] = await conn.query(`SELECT review_history FROM grn_headers WHERE id = ?`, [grnId]);
  const history = [
    ...parseHistory(row.review_history),
    { action, performedBy: user.name, role: user.role, date: formatDateTime(new Date()), notes },
  ];
  await conn.query(`UPDATE grn_headers SET review_history = ?, updated_at = NOW() WHERE id = ?`, [JSON.stringify(history), grnId]);
}

async function assertPoAccess(user, poId) {
  if (ALL_PO_ROLES.includes(user?.role) || (await userOwnsFulfillment(user, poId))) return;
  throw new Error('This PO is assigned to another person');
}

/* ------------------------------------------------------------------ goods */

async function loadGrn(conn, grnId) {
  const [[grn]] = await conn.query(`SELECT * FROM grn_headers WHERE id = ? FOR UPDATE`, [grnId]);
  if (!grn) throw new Error('GRN not found');
  return grn;
}

/**
 * Goods go back to the vendor after they were accepted. When they were already billed, a debit note
 * takes the value off that invoice, or stays as money the vendor owes.
 */
export async function returnGoods(user, grnId, body = {}) {
  const reason = text(body.reason, 'Reason');
  const returnDate = day(body.returnDate, 'Return date');
  const replacement = body.replacement !== false;
  const [[found]] = await pool.query(`SELECT po_id FROM grn_headers WHERE id = ?`, [grnId]);
  if (!found) throw new Error('GRN not found');
  await assertPoAccess(user, found.po_id);

  return transaction(async (conn) => {
    const po = await lockPo(conn, found.po_id);
    const grn = await loadGrn(conn, grnId);
    if (grn.status === 'cancelled') throw new Error('This GRN is cancelled');
    const before = await loadPoLedger(po.id, conn);
    const [lines] = await conn.query(
      `SELECT gl.id, gl.description, gl.received_qty,
              (SELECT COALESCE(SUM(rl.quantity), 0) FROM grn_return_lines rl WHERE rl.grn_line_item_id = gl.id) AS returned
       FROM grn_line_items gl WHERE gl.grn_id = ?`,
      [grnId]
    );
    const items = (Array.isArray(body.items) ? body.items : [])
      .map((item) => ({ line: lines.find((l) => l.id === Number(item.id)), quantity: Number(item.quantity) || 0 }))
      .filter((item) => item.quantity !== 0);
    if (!items.length) throw new Error('Enter the quantity that goes back');
    for (const { line, quantity } of items) {
      if (!line) throw new Error('An item does not belong to this GRN. Refresh and try again');
      const left = Math.round((Number(line.received_qty) - Number(line.returned)) * 1000) / 1000;
      if (quantity < 0 || quantity > left + 0.0005) throw new Error(`Only ${left} of ${line.description} can be returned`);
    }

    const returnNumber = await nextNumber(conn, 'RTN', 'grn_returns', 'return_number');
    const [saved] = await conn.query(
      `INSERT INTO grn_returns (return_number, grn_id, po_id, return_date, reason, replacement, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [returnNumber, grnId, po.id, returnDate, reason, replacement ? 1 : 0, user.id]
    );
    for (const { line, quantity } of items) {
      await conn.query(`INSERT INTO grn_return_lines (return_id, grn_line_item_id, quantity) VALUES (?, ?, ?)`, [saved.insertId, line.id, quantity]);
    }
    const after = await loadPoLedger(po.id, conn);
    const value = round2(before.grns.find((g) => g.id === grnId).value - after.grns.find((g) => g.id === grnId).value);
    await conn.query(`UPDATE grn_returns SET amount = ? WHERE id = ?`, [value, saved.insertId]);

    // The part of the return that the vendor already billed.
    const billed = after.invoices.filter((i) => i.grnId === grnId && i.billed);
    const grnValue = after.grns.find((g) => g.id === grnId).value;
    const charged = billed.reduce((s, i) => s + billedNet(after, i), 0);
    const credited = billed.reduce((s, i) => s + notesOn(after, i.id, false), 0);
    // Earlier credit notes count only as far as they corrected an invoice that was too high.
    const corrected = Math.min(credited, Math.max(0, charged - before.grns.find((g) => g.id === grnId).value));
    const over = round2(charged - corrected - grnValue);
    let note = null;
    if (billed.length && Math.min(over, value) >= 0.01) {
      const target = billed.findLast((i) => i.balance > 0) || billed.at(-1);
      note = await insertNote(conn, user, po, {
        type: 'debit',
        invoiceId: target.id,
        returnId: saved.insertId,
        date: returnDate,
        amount: Math.min(over, value),
        reason: `Goods returned on ${returnNumber}: ${reason}`.slice(0, 500),
      });
    }
    if (before.plan.length) {
      // A replacement is paid by the same plan. Without one, the plan gets smaller, or the vendor owes the difference.
      const owed = replacement ? 0 : await reducePlan(conn, before, value);
      if (owed >= 0.01) {
        note = await insertNote(conn, user, po, { type: 'debit', returnId: saved.insertId, date: returnDate, amount: owed, reason: `Goods returned on ${returnNumber}: ${reason}`.slice(0, 500) });
      }
      await openDueInvoices(po.id, user, conn);
    }
    // An invoice that is still empty follows the goods that stayed.
    for (const shell of after.invoices.filter((i) => i.grnId === grnId && i.statusRaw === 'awaiting_upload' && !i.billed)) {
      const amount = expectedFor(after, { id: shell.id, grn_id: grnId });
      const tax = after.total > 0 ? round2((amount * after.tax) / after.total) : 0;
      await conn.query(`UPDATE invoices SET invoice_grand_total = ?, invoice_tax = ?, invoice_subtotal = ? WHERE id = ?`, [
        amount,
        tax,
        round2(amount - tax),
        shell.id,
      ]);
    }
    await logGrn(conn, grnId, user, 'Goods returned to vendor', [
      `${returnNumber}: ${items.map((i) => `${i.quantity} of ${i.line.description}`).join(', ')}`,
      reason,
      replacement ? 'Replacement expected' : 'No replacement',
      note && `Debit note ${note.number} of ${inr(note.amount)}`,
    ].filter(Boolean).join('. '));
    await syncPoStatus(po.id, conn);
    return {
      returnNumber,
      message: `${returnNumber} saved. ${note ? `Debit note ${note.number} of ${inr(note.amount)} is raised on the vendor` : 'No debit note is needed'}`,
    };
  });
}

/** Undo a GRN that was entered by mistake, while nothing is billed on it. */
export async function cancelGrn(user, grnId, { reason } = {}) {
  const why = text(reason, 'Reason');
  const [[found]] = await pool.query(`SELECT po_id FROM grn_headers WHERE id = ?`, [grnId]);
  if (!found) throw new Error('GRN not found');
  await assertPoAccess(user, found.po_id);
  return transaction(async (conn) => {
    await lockPo(conn, found.po_id);
    const grn = await loadGrn(conn, grnId);
    if (grn.status === 'cancelled') throw new Error('This GRN is already cancelled');
    const ledger = await loadPoLedger(found.po_id, conn);
    const mine = ledger.invoices.filter((i) => i.grnId === grnId);
    if (mine.some((i) => i.billed || i.statusRaw === 'discrepancy')) {
      throw new Error('This GRN has an invoice. Cancel the invoice first, or return the goods');
    }
    if (ledger.plan.some((s) => s.dueOn === 'after_grn' && s.billed)) throw new Error('The payment after GRN already has an invoice. Cancel the invoice first');
    const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM grn_returns WHERE grn_id = ?`, [grnId]);
    if (n) throw new Error('Goods on this GRN were returned, so it cannot be cancelled');
    // Empty invoices only existed for this GRN.
    await conn.query(`DELETE FROM invoices WHERE grn_id = ? AND status = 'awaiting_upload' AND invoice_file_path IS NULL`, [grnId]);
    await conn.query(`UPDATE grn_headers SET status = 'cancelled' WHERE id = ?`, [grnId]);
    await logGrn(conn, grnId, user, 'GRN cancelled', why);
    await openDueInvoices(found.po_id, user, conn);
    await syncPoStatus(found.po_id, conn);
    return { message: `${grn.grn_number} cancelled. Its goods are open again on the PO` };
  });
}

/** The rest will never come: stop waiting for it and take it off what is left to pay. */
export async function closePoShort(user, poId, { reason } = {}) {
  const why = text(reason, 'Reason');
  await assertPoAccess(user, poId);
  return transaction(async (conn) => {
    const po = await lockPo(conn, poId);
    if (po.status === 'cancelled') throw new Error('This PO is cancelled');
    if (po.short_closed_at) throw new Error('This PO is already closed');
    const before = await loadPoLedger(poId, conn);
    if (!before.grns.some((g) => !g.cancelled)) throw new Error('Nothing is received on this PO yet. Cancel the PO instead');
    if (before.pendingQty <= 0) throw new Error('Nothing is open on this PO');
    await conn.query(`UPDATE purchase_orders SET short_closed_at = NOW(), short_closed_by = ?, short_close_reason = ? WHERE id = ?`, [user.id, why, poId]);
    const { closedValue } = await loadPoLedger(poId, conn);
    if (before.plan.length) {
      const owed = await reducePlan(conn, before, round2(closedValue - before.closedValue));
      if (owed >= 1) await insertNote(conn, user, po, { type: 'debit', date: today(), amount: owed, reason: `Not delivered: ${why}`.slice(0, 500) });
      await openDueInvoices(poId, user, conn);
    }
    const after = await syncPoStatus(poId, conn);
    const last = before.grns.filter((g) => !g.cancelled).at(-1);
    await logGrn(conn, last.id, user, 'PO closed short', `${inr(after.closedValue)} will not be delivered. ${why}`);
    return { message: `${po.po_number} closed. ${inr(after.closedValue)} is taken off the amount to pay` };
  });
}

/* ----------------------------------------------------- credit / debit notes */

async function insertNote(conn, user, po, { type, invoiceId = null, returnId = null, date, amount, reason, vendorReference = null }) {
  const number = await nextNumber(conn, type === 'debit' ? 'DN' : 'CN', 'vendor_notes', 'note_number');
  const [saved] = await conn.query(
    `INSERT INTO vendor_notes (note_number, note_type, po_id, invoice_id, return_id, vendor_name, note_date, amount, reason, vendor_reference, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [number, type, po.id, invoiceId, returnId, po.vendor_name, date, amount, reason, vendorReference, user.id]
  );
  if (invoiceId) {
    // Use it on its own invoice straight away, as far as something is still owed there.
    const { balance, billed, statusRaw } = (await loadPoLedger(po.id, conn)).invoices.find((i) => i.id === invoiceId);
    const use = billed && statusRaw !== 'paid' ? round2(Math.min(balance, amount)) : 0;
    if (use > 0) await settle(conn, user, invoiceId, { kind: 'note', amount: use, refId: saved.insertId });
    await logInvoice(conn, invoiceId, user, type === 'debit' ? 'Debit note raised' : 'Credit note added', `${number} of ${inr(amount)}. ${reason}`);
    await closeIfCovered(conn, invoiceId);
  }
  return { id: saved.insertId, number, amount };
}

/** Credit note from the vendor, or our own debit note, e.g. for a price difference or damage. */
export async function addNote(user, body = {}) {
  const type = body.noteType === 'debit' ? 'debit' : 'credit';
  const amount = money(body.amount, 'Amount');
  const reason = text(body.reason, 'Reason');
  const date = day(body.date, 'Date');
  const reference = type === 'credit' ? text(body.vendorReference, "Vendor's credit note number", 100) : null;
  const poId = Number(body.poId);
  return transaction(async (conn) => {
    const po = await lockPo(conn, poId);
    const ledger = await loadPoLedger(poId, conn);
    const invoiceId = Number(body.invoiceId) || null;
    const invoice = ledger.invoices.find((i) => i.id === invoiceId);
    if (invoiceId && !invoice?.billed) throw new Error('Choose an invoice that is already entered');
    if (reference) {
      const [[{ n }]] = await conn.query(
        `SELECT COUNT(*) AS n FROM vendor_notes WHERE vendor_name = ? AND vendor_reference = ? AND status <> 'cancelled'`,
        [po.vendor_name, reference]
      );
      if (n) throw new Error(`Credit note ${reference} is already entered for this vendor`);
    }
    const earlier = ledger.notes.filter((n) => n.statusRaw !== 'cancelled' && (!invoiceId || n.invoiceId === invoiceId)).reduce((s, n) => s + n.amount, 0);
    const limit = round2((invoice ? invoice.amount : ledger.invoiced) - earlier);
    if (amount > limit + 0.5) throw new Error(`Notes cannot be more than what was billed. ${inr(Math.max(0, limit))} is left`);
    const note = await insertNote(conn, user, po, { type, invoiceId, date, amount, reason, vendorReference: reference });
    await syncPoStatus(poId, conn);
    return { ...note, message: `${note.number} of ${inr(amount)} saved` };
  });
}

const loadNote = async (conn, id) => {
  const [rows] = await conn.query(`${NOTE_SQL} WHERE n.id = ? FOR UPDATE`, [id]);
  if (!rows.length) throw new Error('Note not found');
  return mapNote(rows[0]);
};

export async function cancelNote(user, noteId, { reason } = {}) {
  const why = text(reason, 'Reason');
  return transaction(async (conn) => {
    const [[ref]] = await conn.query(`SELECT po_id, return_id FROM vendor_notes WHERE id = ?`, [noteId]);
    if (!ref) throw new Error('Note not found');
    await lockPo(conn, ref.po_id);
    const note = await loadNote(conn, noteId);
    if (note.statusRaw !== 'open') throw new Error('This note is already closed');
    if (ref.return_id) throw new Error('This debit note belongs to returned goods, so it stays');
    const [used] = await conn.query(
      `SELECT s.id, s.invoice_id, i.status FROM invoice_settlements s JOIN invoices i ON i.id = s.invoice_id
       WHERE s.kind = 'note' AND s.ref_id = ? AND s.reversed_at IS NULL`,
      [noteId]
    );
    if (used.some((u) => u.status === 'paid')) throw new Error('This note is used on a paid invoice, so it cannot be cancelled');
    await conn.query(`UPDATE invoice_settlements SET reversed_at = NOW() WHERE kind = 'note' AND ref_id = ? AND reversed_at IS NULL`, [noteId]);
    await conn.query(`UPDATE vendor_notes SET status = 'cancelled' WHERE id = ?`, [noteId]);
    if (note.invoiceId) await logInvoice(conn, note.invoiceId, user, 'Note cancelled', `${note.noteNumber}. ${why}`);
    await syncPoStatus(ref.po_id, conn);
    return { message: `${note.noteNumber} cancelled` };
  });
}

/** The vendor sent the money back instead of us taking it off the next invoice. */
export async function refundNote(user, noteId, body = {}) {
  const reference = text(body.reference, 'Bank reference', 120);
  const date = day(body.date, 'Refund date');
  return transaction(async (conn) => {
    const note = await loadNote(conn, noteId);
    if (note.left < 0.01) throw new Error('Nothing is left on this note');
    await conn.query(
      `UPDATE vendor_notes SET status = 'refunded', refund_date = ?, refund_reference = ?, refund_amount = ? WHERE id = ?`,
      [date, reference, note.left, noteId]
    );
    return { message: `${inr(note.left)} received back from ${note.vendor}` };
  });
}

/* --------------------------------------------------------------- advances */

export async function requestAdvance(user, body = {}) {
  const poId = Number(body.poId);
  const amount = money(body.amount, 'Amount');
  const reason = text(body.reason, 'Reason');
  await assertInvoiceEntryAccess(user, poId);
  return transaction(async (conn) => {
    const po = await lockPo(conn, poId);
    if (['cancelled', 'rejected', 'draft', 'paid'].includes(po.status)) throw new Error('An advance is not possible on this PO');
    if (!['accepted', 'partial'].includes(po.vendor_acceptance_status)) throw new Error('The vendor has to accept this PO first');
    const ledger = await loadPoLedger(poId, conn);
    if (ledger.plan.length) throw new Error('This PO has a payment plan. Set the advance there');
    const waiting = ledger.advances.filter((a) => ['requested', 'approved'].includes(a.statusRaw)).reduce((s, a) => s + a.amount, 0);
    const limit = round2(ledger.remaining - waiting);
    if (amount > limit + 0.5) throw new Error(`Only ${inr(Math.max(0, limit))} is left to pay on this PO`);
    const number = await nextNumber(conn, 'ADV', 'vendor_advances', 'advance_number');
    await conn.query(
      `INSERT INTO vendor_advances (advance_number, po_id, vendor_name, amount, reason, requested_by) VALUES (?, ?, ?, ?, ?, ?)`,
      [number, poId, po.vendor_name, amount, reason, user.id]
    );
    return { message: `${number} of ${inr(amount)} sent to the Accounts Manager` };
  });
}

const lockAdvance = async (conn, id) => {
  const [[adv]] = await conn.query(`SELECT * FROM vendor_advances WHERE id = ? FOR UPDATE`, [id]);
  if (!adv) throw new Error('Advance not found');
  return adv;
};

const assertOtherPerson = (user, creatorId) => {
  if (user.role !== 'Super Admin' && Number(creatorId) === Number(user.id)) {
    throw new Error('You created this, so another person has to approve it');
  }
};

export async function decideAdvance(user, id, { action, remarks } = {}) {
  if (!['approve', 'reject', 'cancel'].includes(action)) throw new Error('Invalid action');
  const why = action === 'approve' ? String(remarks || '').trim().slice(0, 500) : text(remarks, 'Reason');
  return transaction(async (conn) => {
    const adv = await lockAdvance(conn, id);
    const open = action === 'cancel' ? ['requested', 'approved'] : ['requested'];
    if (!open.includes(adv.status)) throw new Error(`This advance is already ${adv.status}`);
    if (action === 'approve') assertOtherPerson(user, adv.requested_by);
    const status = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' }[action];
    await conn.query(`UPDATE vendor_advances SET status = ?, decided_by = ?, decided_at = NOW(), decision_remarks = ? WHERE id = ?`, [status, user.id, why || null, id]);
    return { message: `${adv.advance_number} ${status}` };
  });
}

function paymentFields(body) {
  const mode = body.paymentMode || 'NEFT';
  if (!MODES.includes(mode)) throw new Error('Choose how it was paid');
  return {
    date: day(body.paymentDate, 'Payment date'),
    mode,
    bank: String(body.bankAccount || '').trim().slice(0, 150) || null,
    utr: text(body.utrReference, 'UTR / reference', 120),
  };
}

export async function payAdvance(user, id, body = {}) {
  const pay = paymentFields(body);
  const [[current]] = await pool.query(`SELECT status FROM vendor_advances WHERE id = ?`, [id]);
  if (current?.status !== 'approved') throw new Error('This advance is not approved');
  const file = await saveBase64File(PAYMENT_DIR, `adv_${id}`, body.fileName, body.fileData, 'invoices');
  return transaction(async (conn) => {
    const adv = await lockAdvance(conn, id);
    if (adv.status !== 'approved') throw new Error('This advance was just changed by someone else. Refresh and try again');
    await assertNewReference(conn, pay.utr, pay.mode);
    await conn.query(
      `UPDATE vendor_advances SET status = 'paid', payment_date = ?, payment_mode = ?, bank_account = ?, utr_reference = ?,
         receipt_file_name = ?, receipt_file_path = ?, paid_by = ? WHERE id = ?`,
      [pay.date, pay.mode, pay.bank, pay.utr, file.fileName, file.filePath, user.id, id]
    );
    return { message: `${adv.advance_number} paid. It can now be used on this PO's invoices` };
  });
}

export async function resolveAdvanceReceipt(id) {
  const [[row]] = await pool.query(`SELECT receipt_file_name AS name, receipt_file_path AS path FROM vendor_advances WHERE id = ?`, [id]);
  return row;
}

/* --------------------------------------------------------------- payments */

async function settle(conn, user, invoiceId, { kind, amount, refId = null, paymentId = null, section = null, rate = null, base = null, remarks = null }) {
  await conn.query(
    `INSERT INTO invoice_settlements (invoice_id, payment_id, kind, amount, ref_id, section, rate, base_amount, remarks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [invoiceId, paymentId, kind, amount, refId, section, rate, base, remarks, user.id]
  );
}

/** An approved invoice with nothing left to pay is done. */
async function closeIfCovered(conn, invoiceId) {
  const [[inv]] = await conn.query(`SELECT po_id, status FROM invoices WHERE id = ?`, [invoiceId]);
  if (inv.status !== 'approved_for_payment') return;
  const { balance } = (await loadPoLedger(inv.po_id, conn)).invoices.find((i) => i.id === invoiceId);
  if (balance < 1) await conn.query(`UPDATE invoices SET status = 'paid', updated_at = NOW() WHERE id = ?`, [invoiceId]);
}

/** One bank reference is one transfer. A cheque or a run may cover several invoices of the same vendor. */
async function assertNewReference(conn, utr, mode, vendorName = null) {
  const [[hit]] = await conn.query(
    `SELECT i.invoice_number AS label, i.vendor_name FROM payments p JOIN invoices i ON i.id = p.invoice_id
       WHERE p.utr_reference = ? AND p.payment_mode = ? AND p.reversed_at IS NULL AND (? IS NULL OR i.vendor_name <> ?)
     UNION ALL SELECT advance_number, vendor_name FROM vendor_advances
       WHERE utr_reference = ? AND payment_mode = ? AND status = 'paid' AND (? IS NULL OR vendor_name <> ?) LIMIT 1`,
    [utr, mode, vendorName, vendorName, utr, mode, vendorName, vendorName]
  );
  if (hit) throw new Error(`Reference ${utr} is already used for ${hit.label} of ${hit.vendor_name}`);
}

/**
 * Pay an invoice: cash, plus what is taken off it (TDS, money kept back, discount) and credits used
 * (an advance or a credit note). May cover only a part. `closeInvoice` ends it with less, with a reason.
 */
export async function recordPayment(user, invoiceId, body = {}, { batchId = null } = {}) {
  const [[inv]] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!inv) throw new Error('Invoice not found');
  if (inv.status === 'paid') throw new Error('Payment is already recorded for this invoice');
  if (inv.status !== 'approved_for_payment') throw new Error('Invoice must be approved for payment first');
  await assertGrnNotRejected(inv.grn_id);

  const part = (value, label) => {
    const n = round2(value);
    if (n < 0) throw new Error(`${label} cannot be negative`);
    return n;
  };
  const cash = part(body.amountPaid, 'Amount');
  const tds = part(body.tds?.amount, 'TDS');
  const retention = part(body.retention, 'Amount kept back');
  const discount = part(body.discount, 'Discount');
  const credits = (Array.isArray(body.credits) ? body.credits : [])
    .map((c) => ({ kind: c.kind, id: Number(c.id), amount: part(c.amount, 'Credit') }))
    .filter((c) => c.amount > 0);
  if (credits.some((c) => !['advance', 'note'].includes(c.kind))) throw new Error('Unknown credit');
  if (new Set(credits.map((c) => `${c.kind}${c.id}`)).size !== credits.length) throw new Error('A credit is used twice');
  const covered = round2(cash + tds + retention + discount + credits.reduce((s, c) => s + c.amount, 0));
  if (covered <= 0) throw new Error('Payment amount is required');
  const pay = cash > 0 ? paymentFields(body) : null;
  const closeInvoice = body.closeInvoice === true;
  const remarks = String(body.remarks || '').trim().slice(0, 500) || null;

  /** Checked before the file is stored and again under the lock. */
  const check = (ledger) => {
    const { balance, paid, tds: earlierTds } = ledger.invoices.find((i) => i.id === inv.id);
    const left = round2(balance - covered);
    if (left <= -1) {
      throw new Error(
        paid > 0 || covered > cash ? `Only ${inr(balance)} is left to pay on this invoice` : `Amount is more than the invoice total of ${inr(balance)}`
      );
    }
    if (tds > 0 && round2(tds + earlierTds) > (Number(inv.invoice_subtotal) || Number(inv.invoice_grand_total)) * 0.3) {
      throw new Error('TDS looks too high. Check the rate');
    }
    if (left >= 1 && closeInvoice && !remarks) throw new Error('Say why less is paid');
    return { left: Math.max(0, left), closes: left < 1 || closeInvoice };
  };
  check(await loadPoLedger(inv.po_id));
  const file = cash > 0 && !batchId ? await saveBase64File(PAYMENT_DIR, `pay_${invoiceId}`, body.fileName, body.fileData, 'invoices') : {};

  const outcome = await transaction(async (conn) => {
    // Two people saving at once must not create two payments.
    await lockPo(conn, inv.po_id);
    const [[locked]] = await conn.query(`SELECT status FROM invoices WHERE id = ? FOR UPDATE`, [invoiceId]);
    if (locked?.status !== 'approved_for_payment') {
      throw new Error('This invoice was just changed by someone else. Refresh and try again');
    }
    if (!batchId) {
      const [[run]] = await conn.query(
        `SELECT b.batch_number FROM payment_batch_items bi JOIN payment_batches b ON b.id = bi.batch_id
         WHERE bi.invoice_id = ? AND bi.status = 'open' AND b.status IN ('pending_approval', 'approved') LIMIT 1`,
        [invoiceId]
      );
      if (run) throw new Error(`This invoice is in payment run ${run.batch_number}. Pay it there, or cancel the run`);
    }
    const result = check(await loadPoLedger(inv.po_id, conn));
    for (const credit of credits) {
      const left = await creditLeft(conn, credit, inv);
      if (credit.amount > left + 0.005) throw new Error(`Only ${inr(left)} is left on this ${credit.kind === 'advance' ? 'advance' : 'credit note'}`);
    }

    let paymentId = null;
    if (pay) {
      await assertNewReference(conn, pay.utr, pay.mode, inv.vendor_name);
      const [saved] = await conn.query(
        `INSERT INTO payments
         (invoice_id, po_id, payment_date, payment_mode, bank_account, utr_reference,
          amount_paid, remarks, receipt_file_name, receipt_file_path, uploaded_by, batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [invoiceId, inv.po_id, pay.date, pay.mode, pay.bank, pay.utr, cash, remarks, file.fileName || null, file.filePath || null, user.id, batchId]
      );
      paymentId = saved.insertId;
    }
    if (tds > 0) {
      await settle(conn, user, invoiceId, {
        kind: 'tds',
        amount: tds,
        paymentId,
        section: String(body.tds.section || '').trim().slice(0, 80) || null,
        rate: Number(body.tds.rate) || null,
        base: round2(body.tds.base) || null,
      });
    }
    if (retention > 0) await settle(conn, user, invoiceId, { kind: 'retention', amount: retention, paymentId });
    if (discount > 0) await settle(conn, user, invoiceId, { kind: 'discount', amount: discount, paymentId });
    for (const c of credits) await settle(conn, user, invoiceId, { kind: c.kind, amount: c.amount, refId: c.id, paymentId });

    await conn.query(`UPDATE invoices SET status = ?, updated_at = NOW() WHERE id = ?`, [result.closes ? 'paid' : 'approved_for_payment', invoiceId]);
    await logInvoice(
      conn,
      invoiceId,
      user,
      !result.closes ? 'Part payment uploaded' : cash > 0 ? 'Payment uploaded' : 'Settled without a transfer',
      [
        cash > 0 && `${inr(cash)} paid, UTR ${pay.utr}`,
        tds > 0 && `TDS ${inr(tds)}`,
        retention > 0 && `${inr(retention)} kept back`,
        discount > 0 && `Discount ${inr(discount)}`,
        ...credits.map((c) => `${inr(c.amount)} from ${c.kind === 'advance' ? 'advance' : 'credit note'}`),
        result.left >= 1 && (result.closes ? `${inr(result.left)} not paid` : `${inr(result.left)} left to pay`),
        remarks,
      ].filter(Boolean).join('. ')
    );
    const { statusRaw: poStatus, remaining } = await syncPoStatus(inv.po_id, conn);
    if (inv.pr_id) {
      await conn.query(`INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, 'approve', ?)`, [
        inv.pr_id,
        poStatus === 'paid' ? 'PAYMENT_COMPLETED' : 'PAYMENT_PART',
        user.id,
        cash > 0 ? `Payment ${pay.utr} of ${inr(cash)} recorded` : `${inr(covered)} settled without a transfer`,
      ]);
    }
    return { ...result, remaining, paymentId };
  });

  const message = !outcome.closes
    ? `${inr(covered)} saved. ${inr(outcome.left)} is left to pay on this invoice`
    : outcome.remaining < 1
      ? 'Payment saved. The PO is fully paid'
      : `Payment saved. ${inr(outcome.remaining)} is left to pay on the PO`;
  return { paymentId: outcome.paymentId, message };
}

/** Usable amount on an advance of the same PO, or on a note of the same vendor. Locks the row. */
async function creditLeft(conn, { kind, id }, inv) {
  if (kind === 'advance') {
    const adv = await lockAdvance(conn, id);
    if (adv.po_id !== inv.po_id || adv.status !== 'paid') throw new Error('This advance cannot be used on this invoice');
    const [[{ used }]] = await conn.query(
      `SELECT COALESCE(SUM(amount), 0) AS used FROM invoice_settlements WHERE kind = 'advance' AND ref_id = ? AND reversed_at IS NULL`,
      [id]
    );
    return round2(adv.amount - used);
  }
  const note = await loadNote(conn, id);
  if (note.vendor !== inv.vendor_name) throw new Error('This credit note is from another vendor');
  return note.left;
}

/** Pay out money that was kept back. */
export async function releaseRetention(user, invoiceId, body = {}) {
  const amount = money(body.amountPaid, 'Amount');
  const pay = paymentFields(body);
  const [[inv]] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!inv) throw new Error('Invoice not found');
  const check = (ledger) => {
    const { retention } = ledger.invoices.find((i) => i.id === inv.id);
    if (amount > retention + 0.005) throw new Error(`Only ${inr(retention)} is kept back on this invoice`);
  };
  check(await loadPoLedger(inv.po_id));
  const file = await saveBase64File(PAYMENT_DIR, `pay_${invoiceId}`, body.fileName, body.fileData, 'invoices');
  return transaction(async (conn) => {
    await lockPo(conn, inv.po_id);
    check(await loadPoLedger(inv.po_id, conn));
    await assertNewReference(conn, pay.utr, pay.mode, inv.vendor_name);
    await conn.query(
      `INSERT INTO payments (invoice_id, po_id, payment_date, payment_mode, bank_account, utr_reference, amount_paid, remarks,
         receipt_file_name, receipt_file_path, uploaded_by, purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'retention')`,
      [invoiceId, inv.po_id, pay.date, pay.mode, pay.bank, pay.utr, amount, String(body.remarks || '').trim().slice(0, 500) || null, file.fileName, file.filePath, user.id]
    );
    await logInvoice(conn, invoiceId, user, 'Kept-back money paid', `${inr(amount)}, UTR ${pay.utr}`);
    await syncPoStatus(inv.po_id, conn);
    return { message: `${inr(amount)} released to the vendor` };
  });
}

/** The bank returned it, or it was entered wrongly: the payment stays visible and no longer counts. */
export async function reversePayment(user, paymentId, { reason } = {}) {
  const why = text(reason, 'Reason');
  const [[ref]] = await pool.query(`SELECT po_id, invoice_id FROM payments WHERE id = ?`, [paymentId]);
  if (!ref) throw new Error('Payment not found');
  return transaction(async (conn) => {
    await lockPo(conn, ref.po_id);
    const [[pay]] = await conn.query(`SELECT * FROM payments WHERE id = ? FOR UPDATE`, [paymentId]);
    if (pay.reversed_at) throw new Error('This payment is already reversed');
    await conn.query(`UPDATE payments SET reversed_at = NOW(), reversed_by = ?, reversal_reason = ? WHERE id = ?`, [user.id, why, paymentId]);
    await conn.query(`UPDATE invoice_settlements SET reversed_at = NOW() WHERE payment_id = ? AND reversed_at IS NULL`, [paymentId]);
    const [[sums]] = await conn.query(
      `SELECT (SELECT COALESCE(SUM(amount), 0) FROM invoice_settlements WHERE invoice_id = ? AND kind = 'retention' AND reversed_at IS NULL) AS held,
              (SELECT COALESCE(SUM(amount_paid), 0) FROM payments WHERE invoice_id = ? AND purpose = 'retention' AND reversed_at IS NULL) AS released`,
      [ref.invoice_id, ref.invoice_id]
    );
    if (Number(sums.released) > Number(sums.held) + 0.005) {
      throw new Error('Money kept back with this payment is already released. Reverse that release first');
    }
    if (pay.purpose === 'invoice') await conn.query(`UPDATE invoices SET status = 'approved_for_payment' WHERE id = ? AND status = 'paid'`, [ref.invoice_id]);
    await logInvoice(conn, ref.invoice_id, user, 'Payment reversed', `${inr(pay.amount_paid)}, UTR ${pay.utr_reference || 'none'}. ${why}`);
    await syncPoStatus(ref.po_id, conn);
    return { message: `${inr(pay.amount_paid)} reversed. The invoice is open to pay again` };
  });
}

/** Take back a deduction or credit that was saved without a transfer. */
export async function undoSettlement(user, id) {
  const [[ref]] = await pool.query(`SELECT s.*, i.po_id FROM invoice_settlements s JOIN invoices i ON i.id = s.invoice_id WHERE s.id = ?`, [id]);
  if (!ref) throw new Error('Entry not found');
  if (ref.payment_id) throw new Error('This belongs to a payment. Reverse the payment instead');
  return transaction(async (conn) => {
    await lockPo(conn, ref.po_id);
    const [done] = await conn.query(`UPDATE invoice_settlements SET reversed_at = NOW() WHERE id = ? AND reversed_at IS NULL`, [id]);
    if (!done.affectedRows) throw new Error('This entry is already removed');
    await conn.query(`UPDATE invoices SET status = 'approved_for_payment' WHERE id = ? AND status = 'paid'`, [ref.invoice_id]);
    await logInvoice(conn, ref.invoice_id, user, 'Deduction removed', inr(ref.amount));
    await syncPoStatus(ref.po_id, conn);
    return { message: `${inr(ref.amount)} removed. The invoice is open to pay again` };
  });
}

/** A wrong invoice: keep the record, free the goods for the right one. */
export async function voidInvoice(user, invoiceId, { reason } = {}) {
  const why = text(reason, 'Reason');
  const [[ref]] = await pool.query(`SELECT po_id, grn_id FROM invoices WHERE id = ?`, [invoiceId]);
  if (!ref) throw new Error('Invoice not found');
  return transaction(async (conn) => {
    await lockPo(conn, ref.po_id);
    const ledger = await loadPoLedger(ref.po_id, conn);
    const inv = ledger.invoices.find((i) => i.id === invoiceId);
    if (inv.statusRaw === 'rejected') throw new Error('This invoice is already cancelled');
    if (inv.statusRaw === 'awaiting_upload' && !inv.billed) throw new Error('No invoice is entered yet');
    if (ledger.notes.some((n) => n.invoiceId === invoiceId && n.statusRaw !== 'cancelled')) throw new Error('This invoice has a credit or debit note. Cancel the note first');
    if (inv.statusRaw === 'paid' || inv.paid > 0 || inv.settlements.length) {
      throw new Error('Money is already recorded on this invoice. Reverse it first');
    }
    const [[run]] = await conn.query(
      `SELECT b.batch_number FROM payment_batch_items bi JOIN payment_batches b ON b.id = bi.batch_id
       WHERE bi.invoice_id = ? AND bi.status = 'open' AND b.status IN ('pending_approval', 'approved') LIMIT 1`,
      [invoiceId]
    );
    if (run) throw new Error(`This invoice is in payment run ${run.batch_number}. Cancel the run first`);
    await conn.query(`UPDATE invoices SET status = 'rejected' WHERE id = ?`, [invoiceId]);
    await logInvoice(conn, invoiceId, user, 'Invoice cancelled', why);
    // Opens the place for the right invoice again, when it does not depend on a GRN.
    await openDueInvoices(ref.po_id, user, conn);
    await syncPoStatus(ref.po_id, conn);
    return { message: `${inv.invoiceNumber} cancelled. The right invoice can be added now` };
  });
}

/** Tell the vendor what was paid and what was taken off. */
export async function sendPaymentAdvice(user, paymentId) {
  const [[pay]] = await pool.query(
    `SELECT p.*, po.po_number, po.vendor_email, i.vendor_name, i.invoice_number FROM payments p
     JOIN invoices i ON i.id = p.invoice_id JOIN purchase_orders po ON po.id = p.po_id WHERE p.id = ?`,
    [paymentId]
  );
  if (!pay) throw new Error('Payment not found');
  if (pay.reversed_at) throw new Error('This payment is reversed');
  if (!pay.vendor_email) throw new Error('Vendor email is missing on this PO');
  const [took] = await pool.query(`SELECT kind, section, amount FROM invoice_settlements WHERE payment_id = ? AND reversed_at IS NULL`, [paymentId]);
  const label = { tds: 'TDS', retention: 'Kept back', discount: 'Discount', advance: 'From advance', note: 'Credit note' };
  const rows = [
    ['PO', pay.po_number],
    ['Invoice', pay.invoice_number],
    ['Amount paid', inr(pay.amount_paid)],
    ...took.map((t) => [label[t.kind] + (t.section ? ` (${t.section})` : ''), inr(t.amount)]),
    ['Payment date', formatDate(pay.payment_date)],
    ['Mode', pay.payment_mode],
    ['Bank reference', pay.utr_reference],
  ];
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const subject = `Payment advice: ${inr(pay.amount_paid)} for invoice ${pay.invoice_number}`;
  await sendMailToRecipients(
    [pay.vendor_email],
    subject,
    `<p>Dear ${esc(pay.vendor_name)},</p><p>We have made this payment.</p><table cellpadding="6">${rows
      .map(([k, v]) => `<tr><td>${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`)
      .join('')}</table>`,
    rows.map(([k, v]) => `${k}: ${v}`).join('\n'),
    [],
    { emailType: 'payment_advice', poId: pay.po_id, poNumber: pay.po_number, relatedId: paymentId }
  );
  await pool.query(`UPDATE payments SET advice_sent_at = NOW() WHERE id = ?`, [paymentId]);
  return { message: `Payment advice emailed to ${pay.vendor_email}` };
}

/* ----------------------------------------------------------- payment runs */

const OPEN_RUN = ['pending_approval', 'approved'];

export async function createRun(user, body = {}) {
  const payDate = day(body.payDate, 'Payment date', { future: true });
  const bank = text(body.bankAccount, 'Bank account', 150);
  const mode = MODES.includes(body.paymentMode) ? body.paymentMode : 'NEFT';
  const ids = [...new Set((Array.isArray(body.invoiceIds) ? body.invoiceIds : []).map(Number).filter(Boolean))];
  if (!ids.length) throw new Error('Choose at least one invoice');
  return transaction(async (conn) => {
    const number = await nextNumber(conn, 'RUN', 'payment_batches', 'batch_number');
    const [rows] = await conn.query(
      `SELECT i.id, i.po_id, i.status, i.invoice_number, g.status AS grn_status,
              EXISTS(SELECT 1 FROM payment_batch_items bi JOIN payment_batches b ON b.id = bi.batch_id
                     WHERE bi.invoice_id = i.id AND bi.status = 'open' AND b.status IN ('pending_approval', 'approved')) AS busy
       FROM invoices i LEFT JOIN grn_headers g ON g.id = i.grn_id WHERE i.id IN (?) FOR UPDATE`,
      [ids]
    );
    if (rows.length !== ids.length) throw new Error('An invoice was not found. Refresh and try again');
    const ledgers = await loadPoLedgers(rows.map((r) => r.po_id), conn);
    const [run] = await conn.query(
      `INSERT INTO payment_batches (batch_number, pay_date, bank_account, payment_mode, remarks, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
      [number, payDate, bank, mode, String(body.remarks || '').trim().slice(0, 500) || null, user.id]
    );
    let total = 0;
    for (const row of rows) {
      const { balance } = ledgers.get(row.po_id).invoices.find((i) => i.id === row.id);
      if (row.status !== 'approved_for_payment' || balance < 0.01) throw new Error(`${row.invoice_number} is not approved for payment`);
      if (row.grn_status === 'rejected') throw new Error(`The goods for ${row.invoice_number} are rejected`);
      if (row.busy) throw new Error(`${row.invoice_number} is already in another payment run`);
      total += balance;
      await conn.query(`INSERT INTO payment_batch_items (batch_id, invoice_id, amount) VALUES (?, ?, ?)`, [run.insertId, row.id, balance]);
    }
    return { id: run.insertId, message: `${number} with ${rows.length} invoice${rows.length > 1 ? 's' : ''}, ${inr(total)}, sent for approval` };
  });
}

const lockRun = async (conn, id) => {
  const [[run]] = await conn.query(`SELECT * FROM payment_batches WHERE id = ? FOR UPDATE`, [id]);
  if (!run) throw new Error('Payment run not found');
  return run;
};

export async function decideRun(user, id, { action, remarks } = {}) {
  if (!['approve', 'reject', 'cancel'].includes(action)) throw new Error('Invalid action');
  if (action !== 'cancel' && !['Accounts Manager', 'Super Admin'].includes(user.role)) throw new Error('Only the Accounts Manager can decide on a payment run');
  const why = action === 'approve' ? String(remarks || '').trim().slice(0, 500) : text(remarks, 'Reason');
  return transaction(async (conn) => {
    const run = await lockRun(conn, id);
    if (!(action === 'cancel' ? OPEN_RUN : ['pending_approval']).includes(run.status)) throw new Error('This payment run is already closed');
    if (action === 'approve') assertOtherPerson(user, run.created_by);
    const status = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' }[action];
    if (action === 'cancel') {
      const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM payment_batch_items WHERE batch_id = ? AND status = 'paid'`, [id]);
      if (n) throw new Error('Some invoices in this run are already paid. Take out the others one by one');
    }
    await conn.query(`UPDATE payment_batches SET status = ?, decided_by = ?, decided_at = NOW(), decision_remarks = ? WHERE id = ?`, [status, user.id, why || null, id]);
    return { message: `${run.batch_number} ${status}` };
  });
}

async function closeRunIfDone(conn, id) {
  const [[{ open, paid }]] = await conn.query(
    `SELECT COALESCE(SUM(status = 'open'), 0) AS open, COALESCE(SUM(status = 'paid'), 0) AS paid FROM payment_batch_items WHERE batch_id = ?`,
    [id]
  );
  if (!Number(open)) await conn.query(`UPDATE payment_batches SET status = ? WHERE id = ?`, [Number(paid) ? 'paid' : 'cancelled', id]);
}

/** The bank has paid: save the reference of each invoice. One bad line does not stop the others. */
export async function payRun(user, id, body = {}) {
  const [[run]] = await pool.query(`SELECT * FROM payment_batches WHERE id = ?`, [id]);
  if (run?.status !== 'approved') throw new Error('This payment run is not approved');
  const [items] = await pool.query(
    `SELECT bi.*, i.invoice_number FROM payment_batch_items bi JOIN invoices i ON i.id = bi.invoice_id WHERE bi.batch_id = ? AND bi.status = 'open'`,
    [id]
  );
  const sent = (Array.isArray(body.items) ? body.items : []).filter((x) => String(x.utrReference || '').trim());
  if (!sent.length) throw new Error('Enter the bank reference of at least one invoice');
  const failed = [];
  let done = 0;
  for (const entry of sent) {
    const item = items.find((x) => x.id === Number(entry.id));
    if (!item) continue;
    try {
      const { paymentId } = await recordPayment(
        user,
        item.invoice_id,
        {
          amountPaid: item.amount,
          paymentDate: body.paymentDate,
          paymentMode: run.payment_mode,
          bankAccount: run.bank_account,
          utrReference: entry.utrReference,
          remarks: `Payment run ${run.batch_number}`,
        },
        { batchId: id }
      );
      await pool.query(`UPDATE payment_batch_items SET status = 'paid', payment_id = ? WHERE id = ?`, [paymentId, item.id]);
      done += 1;
    } catch (err) {
      failed.push(`${item.invoice_number}: ${err.message}`);
    }
  }
  await closeRunIfDone(pool, id);
  if (!done) throw new Error(failed.join('. '));
  return { message: `${done} payment${done > 1 ? 's' : ''} saved${failed.length ? `. Not saved: ${failed.join('. ')}` : ''}` };
}

export async function removeFromRun(user, itemId) {
  return transaction(async (conn) => {
    const [[item]] = await conn.query(
      `SELECT bi.*, i.invoice_number FROM payment_batch_items bi JOIN invoices i ON i.id = bi.invoice_id WHERE bi.id = ?`,
      [itemId]
    );
    if (!item) throw new Error('Invoice not found in this run');
    const run = await lockRun(conn, item.batch_id);
    if (!OPEN_RUN.includes(run.status) || item.status !== 'open') throw new Error('This can no longer be taken out');
    await conn.query(`UPDATE payment_batch_items SET status = 'removed' WHERE id = ?`, [itemId]);
    await closeRunIfDone(conn, item.batch_id);
    return { message: `${item.invoice_number} taken out of ${run.batch_number}` };
  });
}

/** Rows for the bank's upload sheet. */
export async function runBankFile(id) {
  const [[run]] = await pool.query(`SELECT * FROM payment_batches WHERE id = ?`, [id]);
  if (!run) throw new Error('Payment run not found');
  if (!['approved', 'paid'].includes(run.status)) throw new Error('The payment run has to be approved first');
  const [rows] = await pool.query(
    `SELECT i.vendor_name, i.invoice_number, v.account_number, v.ifsc_code, v.bank_name, bi.amount
     FROM payment_batch_items bi JOIN invoices i ON i.id = bi.invoice_id JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN vendors v ON v.id = po.vendor_id WHERE bi.batch_id = ? AND bi.status <> 'removed' ORDER BY i.vendor_name`,
    [id]
  );
  const missing = [...new Set(rows.filter((r) => !r.account_number || !r.ifsc_code).map((r) => r.vendor_name))];
  return {
    fileName: `${run.batch_number}.csv`,
    missing,
    header: ['Beneficiary name', 'Account number', 'IFSC', 'Bank', 'Amount', 'Mode', 'Pay date', 'Debit account', 'Remarks'],
    rows: rows.map((r) => [
      r.vendor_name, r.account_number || '', r.ifsc_code || '', r.bank_name || '', Number(r.amount).toFixed(2),
      run.payment_mode, formatDate(run.pay_date), run.bank_account, r.invoice_number,
    ]),
  };
}

/* ------------------------------------------------------ overview for Accounts */

async function listRuns() {
  const [runs] = await pool.query(
    `SELECT b.*, cu.name AS created_by_name, du.name AS decided_by_name FROM payment_batches b
     LEFT JOIN users cu ON cu.id = b.created_by LEFT JOIN users du ON du.id = b.decided_by ORDER BY b.id DESC`
  );
  const [items] = await pool.query(
    `SELECT bi.*, i.invoice_number, i.vendor_name, po.po_number, p.utr_reference, p.reversed_at
     FROM payment_batch_items bi JOIN invoices i ON i.id = bi.invoice_id JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN payments p ON p.id = bi.payment_id ORDER BY bi.id`
  );
  return runs.map((b) => ({
    id: b.id,
    batchNumber: b.batch_number,
    payDate: formatDate(b.pay_date),
    bankAccount: b.bank_account,
    paymentMode: b.payment_mode,
    statusRaw: b.status,
    remarks: b.remarks || '',
    createdById: b.created_by,
    createdBy: b.created_by_name || '',
    decidedBy: b.decided_by_name || '',
    decisionRemarks: b.decision_remarks || '',
    items: items
      .filter((x) => x.batch_id === b.id)
      .map((x) => ({
        id: x.id,
        invoiceId: x.invoice_id,
        invoiceNumber: x.invoice_number,
        vendor: x.vendor_name,
        poNumber: x.po_number,
        amount: Number(x.amount),
        statusRaw: x.reversed_at ? 'reversed' : x.status,
        utrReference: x.utr_reference || '',
      })),
  }));
}

/** Balance and statement per vendor: what they billed, what we paid or took off, what is left. */
function buildVendors(ledgers, details) {
  const now = today();
  const vendors = new Map();
  for (const po of ledgers) {
    if (!vendors.has(po.vendor)) {
      vendors.set(po.vendor, {
        vendor: po.vendor, ...details.get(po.vendor), billed: 0, paid: 0, deducted: 0, owed: 0, overdue: 0, retention: 0,
        advanceLeft: 0, creditLeft: 0, ageing: [0, 0, 0, 0, 0], openInvoices: 0, entries: [],
      });
    }
    const v = vendors.get(po.vendor);
    const add = (date, type, number, poNumber, amount) => v.entries.push({ date, type, number, poNumber, amount: round2(amount) });
    for (const inv of po.invoices) {
      if (!inv.billed) continue;
      v.billed += inv.amount;
      v.owed += inv.balance;
      v.retention += inv.retention;
      add(inv.invoiceDate, 'Invoice', inv.invoiceNumber, po.poNumber, inv.amount);
      const live = inv.payments.filter((p) => !p.reversed);
      for (const p of live) add(p.paymentDate, p.purpose === 'retention' ? 'Kept-back money paid' : 'Payment', p.utrReference, po.poNumber, -p.amountPaid);
      // Old invoices marked paid without a payment entry.
      const recorded = live.reduce((s, p) => s + p.amountPaid, 0);
      if (inv.paid - recorded >= 0.01) add(inv.dueDate || inv.invoiceDate, 'Payment', 'No reference', po.poNumber, recorded - inv.paid);
      let named = 0;
      for (const s of inv.settlements) {
        if (s.kind === 'tds' || s.kind === 'discount') add(s.date, s.kind === 'tds' ? 'TDS' : 'Discount', inv.invoiceNumber, po.poNumber, -s.amount);
        if (['tds', 'discount', 'note'].includes(s.kind)) named += s.amount;
      }
      const rest = round2(inv.deducted - named);
      if (rest >= 0.01) add(live.at(-1)?.paymentDate || inv.invoiceDate, 'Closed without paying', inv.invoiceNumber, po.poNumber, -rest);
      v.paid += inv.paid;
      v.deducted += inv.deducted;
      if (inv.balance >= 1) {
        v.openInvoices += 1;
        const late = inv.dueDate && inv.dueDate < now ? Math.round((Date.parse(now) - Date.parse(inv.dueDate)) / 864e5) : 0;
        if (late) v.overdue += inv.balance;
        v.ageing[late === 0 ? 0 : late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4] += inv.balance;
      }
    }
    for (const a of po.advances) {
      if (a.statusRaw !== 'paid') continue;
      v.paid += a.amount;
      v.advanceLeft += a.left;
      add(a.paymentDate, 'Advance', a.utrReference, po.poNumber, -a.amount);
    }
    for (const n of po.notes) {
      if (n.statusRaw === 'cancelled') continue;
      v.creditLeft += n.left;
      add(n.date, n.noteType === 'debit' ? 'Debit note' : 'Credit note', n.noteNumber, po.poNumber, -n.amount);
      if (n.refundAmount) add(n.refundDate, 'Refund received', n.refundReference, po.poNumber, n.refundAmount);
    }
  }
  return [...vendors.values()].map((v) => {
    const sum = { ...v, ageing: v.ageing.map(round2) };
    for (const key of ['billed', 'paid', 'deducted', 'owed', 'overdue', 'retention', 'advanceLeft', 'creditLeft']) sum[key] = round2(sum[key]);
    sum.entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.amount - a.amount));
    let balance = 0;
    for (const entry of sum.entries) entry.balance = balance = round2(balance + entry.amount);
    /** Net: invoices, less everything already given. Below zero means the vendor owes us. */
    sum.balance = balance;
    return sum;
  }).sort((a, b) => b.owed - a.owed);
}

export async function getPayables() {
  const [pos] = await pool.query(
    `SELECT po_id AS id FROM grn_headers UNION SELECT po_id FROM invoices UNION SELECT po_id FROM vendor_advances`
  );
  const ledgers = [...(await loadPoLedgers(pos.map((p) => p.id))).values()];
  const [vendorRows] = await pool.query(`SELECT name, gst_number, pan_number, msme, msme_type FROM vendors`);
  const details = new Map(
    vendorRows.map((v) => [v.name, {
      gstin: v.gst_number || '',
      pan: v.pan_number || '',
      msme: v.msme_type || (/^(yes|y|true)$/i.test(String(v.msme || '').trim()) ? 'MSME' : ''),
    }])
  );
  const withPo = (po) => ({ poId: po.poId, poNumber: po.poNumber, vendor: po.vendor });
  return {
    settings: await loadApSettings(),
    vendors: buildVendors(ledgers, details),
    advances: ledgers.flatMap((po) => po.advances.map((a) => ({ ...a, ...withPo(po) }))).sort((a, b) => b.id - a.id),
    notes: ledgers.flatMap((po) => po.notes.map((n) => ({ ...n, ...withPo(po) }))).sort((a, b) => b.id - a.id),
    runs: await listRuns(),
    /** Goods we have but no bill for: a cost that is not in the books yet. */
    unbilled: ledgers.flatMap((po) =>
      po.grns
        .filter((g) => !g.cancelled && !g.rejected)
        .map((g) => ({ ...withPo(po), grnNumber: g.grnNumber, receivedDate: g.receivedDate, amount: expectedFor(po, { id: null, grn_id: g.id }) }))
        .filter((g) => g.amount >= 1)
    ),
    tds: ledgers.flatMap((po) =>
      po.invoices.flatMap((i) =>
        i.settlements
          .filter((s) => s.kind === 'tds')
          .map((s) => ({ ...withPo(po), pan: details.get(po.vendor)?.pan || '', invoiceNumber: i.invoiceNumber, date: s.date, section: s.section, rate: s.rate, base: s.baseAmount, amount: s.amount }))
      )
    ),
    payments: ledgers
      .flatMap((po) => po.invoices.flatMap((i) => i.payments.map((p) => ({ ...p, ...withPo(po), invoiceId: i.id, invoiceNumber: i.invoiceNumber }))))
      .sort((a, b) => (a.paymentDate < b.paymentDate ? 1 : -1)),
  };
}

export async function saveApSettings(user, body = {}) {
  const num = (value, label, max) => {
    const n = Number(value);
    if (!(n >= 0 && n <= max)) throw new Error(`${label} must be between 0 and ${max}`);
    return n;
  };
  await pool.query(
    `INSERT INTO ap_settings (id, tolerance_percent, tolerance_amount, auto_match, separate_approval, msme_days, updated_by)
     VALUES (1, ?, ?, ?, ?, ?, ?) AS v
     ON DUPLICATE KEY UPDATE tolerance_percent = v.tolerance_percent, tolerance_amount = v.tolerance_amount, auto_match = v.auto_match,
       separate_approval = v.separate_approval, msme_days = v.msme_days, updated_by = v.updated_by`,
    [
      num(body.tolerancePercent, 'Allowed difference in %', 10),
      num(body.toleranceAmount, 'Allowed difference in rupees', 100000),
      body.autoMatch ? 1 : 0,
      body.separateApproval ? 1 : 0,
      Math.round(num(body.msmeDays, 'Days for small vendors', 365)),
      user.id,
    ]
  );
  return { message: 'Rules saved' };
}

