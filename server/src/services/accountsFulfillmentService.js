import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../config/db.js';
import { uploadToGcs, downloadFromGcs, gcsEnabled, awaitGcsUpload } from './gcsStorage.js';
import { formatDate, formatDateTime } from '../utils/constants.js';
import { sendVendorInvoiceRequestNotification } from './emailService.js';
import { getWhatsAppPublicBaseUrl } from './whatsappService.js';
import { listPrAttachments } from './prAttachmentService.js';
import { isSassPurchaseType } from './sassWorkflow.js';
import {
  NOTE_SQL,
  addDays,
  billedNet,
  notesOn,
  creditDays,
  expectedFor,
  gstIn,
  loadApSettings,
  loadPoLedger,
  loadPoLedgers,
  mapNote,
  round2,
  syncPoStatus,
} from './poLedger.js';
import { insertInvoice, openDueInvoices } from './paymentPlanService.js';
import { ownFulfillmentSql, userOwnsFulfillment } from '../utils/fulfillmentScope.js';

/** Roles that see every GRN / invoice. Everyone else (Requester, L1 Manager via menu permission, …) sees their own. */
const GRN_ALL_ROLES = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Functional Team', 'Accounts Payable', 'Accounts Manager'];
const INVOICE_ALL_ROLES = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Accounts Payable', 'Accounts Manager'];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_ROOT = path.resolve(__dirname, '../../uploads');
const INVOICE_DIR = path.join(UPLOAD_ROOT, 'invoices');
export const PAYMENT_DIR = path.join(UPLOAD_ROOT, 'payments');
const GRN_DIR = path.join(UPLOAD_ROOT, 'grn-attachments');
const MAX_GRN_LINE_ATTACHMENTS = 5;
const MAX_GRN_LINE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

for (const dir of [INVOICE_DIR, PAYMENT_DIR, GRN_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const INVOICE_STATUS_UI = {
  awaiting_upload: 'Pending Verification',
  pending_verification: 'Pending Verification',
  pending_manager_approval: 'Pending Manager Approval',
  approved_for_payment: 'Approved for Payment',
  on_hold: 'On Hold',
  discrepancy: 'Discrepancy',
  paid: 'Paid',
  rejected: 'Cancelled',
};

const GRN_STATUS_UI = {
  draft: 'Pending Receipt',
  submitted: 'Fully Received',
  fully_received: 'Fully Received',
  partially_received: 'Partially Received',
  rejected: 'Quality Rejected',
  cancelled: 'Cancelled',
};

function mapGrnAttachmentRow(row) {
  return {
    id: row.id,
    fileName: row.file_name,
    size: Number(row.file_size) || 0,
    mimeType: row.mime_type || null,
  };
}

async function loadAttachmentsByLineIds(lineIds) {
  const ids = [...new Set((lineIds || []).map(Number).filter((n) => n > 0))];
  if (!ids.length) return {};
  try {
    const [rows] = await pool.query(
      `SELECT id, grn_line_item_id, file_name, file_size, mime_type
       FROM grn_line_attachments
       WHERE grn_line_item_id IN (${ids.map(() => '?').join(',')})
       ORDER BY id ASC`,
      ids
    );
    const map = {};
    for (const row of rows) {
      const key = String(row.grn_line_item_id);
      if (!map[key]) map[key] = [];
      map[key].push(mapGrnAttachmentRow(row));
    }
    return map;
  } catch (err) {
    if (String(err?.code || '') === 'ER_NO_SUCH_TABLE') return {};
    throw err;
  }
}

async function saveGrnLineAttachments(conn, lineId, attachments) {
  const list = Array.isArray(attachments) ? attachments.slice(0, MAX_GRN_LINE_ATTACHMENTS) : [];
  for (const att of list) {
    const fileName = att?.fileName || att?.name;
    const fileData = att?.fileData || att?.data;
    if (!fileName || !fileData) continue;
    const raw = String(fileData).includes(',') ? String(fileData).split(',')[1] : String(fileData);
    const buffer = Buffer.from(raw, 'base64');
    if (buffer.length > MAX_GRN_LINE_ATTACHMENT_BYTES) {
      throw new Error(`Attachment ${fileName} exceeds 10 MB`);
    }
    const saved = await saveBase64File(
      GRN_DIR,
      `grn_line_${lineId}`,
      fileName,
      fileData,
      'grn-attachments'
    );
    if (!saved.filePath) continue;
    await conn.query(
      `INSERT INTO grn_line_attachments
       (grn_line_item_id, file_name, file_path, file_size, mime_type)
       VALUES (?, ?, ?, ?, ?)`,
      [lineId, saved.fileName || fileName, saved.filePath, buffer.length, att.mimeType || null]
    );
  }
}

export function parseHistory(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function saveBase64File(dir, prefix, fileName, fileData, gcsFolder) {
  if (!fileData || !fileName) return { fileName: null, filePath: null };
  const raw = String(fileData).includes(',') ? String(fileData).split(',')[1] : String(fileData);
  const buffer = Buffer.from(raw, 'base64');
  const safe = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const stored = `${prefix}_${Date.now()}_${safe}`;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, stored), buffer);
  if (gcsFolder) {
    await awaitGcsUpload(`${gcsFolder}/${stored}`, buffer);
  }
  return { fileName: safe, filePath: stored };
}

async function nextGrnNumber(db) {
  const prefix = `GRN-${new Date().getFullYear()}-`;
  const [[{ last }]] = await db.query(
    `SELECT MAX(CAST(SUBSTRING_INDEX(grn_number, '-', -1) AS UNSIGNED)) AS last FROM grn_headers WHERE grn_number LIKE ?`,
    [`${prefix}%`]
  );
  return `${prefix}${String((Number(last) || 0) + 1).padStart(4, '0')}`;
}

async function loadPoBundle(poId) {
  const [poRows] = await pool.query(
    `SELECT po.*,
            pr.pr_number, pr.title AS pr_title, pr.requester_id,
            d.name AS department_name,
            u.name AS requester_name
     FROM purchase_orders po
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE po.id = ?`,
    [poId]
  );
  if (!poRows.length) throw new Error('PO not found');
  const [lineItems] = await pool.query(
    `SELECT id, item_name, description, quantity, unit_price, total, tax_percentage
     FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
    [poId]
  );
  return { po: poRows[0], lineItems };
}

async function loadInvoiceRelatedFiles(prId) {
  const id = Number(prId) || 0;
  if (!id) return { prAttachments: [], quotationFiles: [] };

  let prAttachments = [];
  try {
    prAttachments = (await listPrAttachments(id)).map((f) => ({
      id: f.id,
      prId: f.prId,
      fileName: f.fileName,
      size: Number(f.size) || 0,
      mimeType: f.mimeType || '',
      uploadedAt: f.uploadedAt ? formatDateTime(f.uploadedAt) : '',
      kind: 'pr',
    }));
  } catch (err) {
    console.warn('Invoice PR attachments skipped:', err.message);
  }

  const quotationFiles = [];
  try {
    const [subs] = await pool.query(
      `SELECT vqs.id, vqs.round, vqs.quotation_file_name, ri.vendor_name
       FROM vendor_quotation_submissions vqs
       JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
       WHERE ri.pr_id = ?
       ORDER BY vqs.round ASC, vqs.id ASC`,
      [id]
    );
    for (const s of subs) {
      if (String(s.quotation_file_name || '').trim()) {
        quotationFiles.push({
          id: null,
          extraFileId: null,
          submissionId: s.id,
          fileName: s.quotation_file_name,
          vendorName: s.vendor_name || '',
          round: Number(s.round) || 1,
          kind: 'quotation',
        });
      }
    }
    const subIds = subs.map((s) => Number(s.id)).filter((n) => n > 0);
    if (subIds.length) {
      const [extras] = await pool.query(
        `SELECT vqf.id, vqf.submission_id, vqf.file_name, vqs.round, ri.vendor_name
         FROM vendor_quotation_files vqf
         JOIN vendor_quotation_submissions vqs ON vqs.id = vqf.submission_id
         JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
         WHERE vqf.submission_id IN (${subIds.map(() => '?').join(',')})
         ORDER BY vqf.sort_order ASC, vqf.id ASC`,
        subIds
      );
      for (const e of extras) {
        if (!String(e.file_name || '').trim()) continue;
        quotationFiles.push({
          id: e.id,
          extraFileId: e.id,
          submissionId: e.submission_id,
          fileName: e.file_name,
          vendorName: e.vendor_name || '',
          round: Number(e.round) || 1,
          kind: 'quotation',
        });
      }
    }
  } catch (err) {
    if (String(err?.code || '') !== 'ER_NO_SUCH_TABLE') {
      console.warn('Invoice quotation files skipped:', err.message);
    }
  }

  return { prAttachments, quotationFiles };
}

export const inr = (value) => {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
};

function mapInvoiceRow(row, lineItems, ledger, relatedFiles, settings, vendorNotes) {
  const history = parseHistory(row.approval_history);
  const isSass = isSassPurchaseType(row.purchase_type);
  const grnRejected = row.grn_status === 'rejected';
  const mine = ledger.invoices.find((i) => i.id === row.id);
  const grn = ledger.grns.find((g) => g.id === row.grn_id);
  const expected = expectedFor(ledger, row);
  const amount = mine.billed || row.status === 'discrepancy' ? mine.amount : Number(row.invoice_grand_total) || expected;
  const gross = billedNet(ledger, { id: row.id, amount });
  // A credit note corrects an invoice that was too high. One on a right invoice does not make it too low.
  const net = Math.max(Math.min(gross, expected), round2(gross - notesOn(ledger, row.id, false)));
  const billedOthers = round2(
    ledger.invoices.filter((i) => i.billed && i.id !== row.id).reduce((sum, i) => sum + billedNet(ledger, i) - notesOn(ledger, i.id, false), 0)
  );
  const overPo = round2(billedOthers + net - ledger.total);
  const gap = round2(net - expected);
  const allowed = Math.max(1, settings.toleranceAmount, (expected * settings.tolerancePercent) / 100);
  // Several invoices may share a PO: together they must stay within it, and each within its own GRN.
  const stage = ledger.plan.find((s) => s.id === row.stage_id);
  // Several invoices without a GRN may share an order too.
  const mayBePart = Boolean(grn) || (!isSass && !stage && !ledger.needsGrn);
  const poMatch = mayBePart ? overPo < allowed : Math.abs(gap) < allowed;
  const grnMatch = isSass || !grn || (!grnRejected && gap < allowed);
  const priceMatch = Math.abs(gap) < allowed;
  const invoiceDay = row.invoice_date ? formatDate(row.invoice_date) : '';
  const isMsme = Boolean(row.v_msme_type) || /^(yes|y|true)$/i.test(String(row.v_msme || '').trim());
  const duplicateOn = row.duplicate_invoice_po || null;
  const lastPayment = mine.payments.filter((p) => !p.reversed).at(-1);
  const prAttachments = relatedFiles?.prAttachments || [];
  const quotationFiles = relatedFiles?.quotationFiles || [];

  return {
    id: row.id,
    invoiceNumber: row.invoice_number || `DRAFT-${row.id}`,
    invoiceDate: row.invoice_date ? formatDate(row.invoice_date) : '',
    submittedDate: row.submitted_at ? formatDateTime(row.submitted_at) : formatDateTime(row.created_at),
    dueDate: row.due_date ? formatDate(row.due_date) : '',
    vendor: row.vendor_name || '',
    vendorEmail: row.vendor_email || '',
    vendorGSTIN: row.v_gst || '',
    vendorAddress: row.v_address || '',
    vendorPAN: row.v_pan || '',
    vendorMsme: isMsme ? row.v_msme_type || 'MSME' : '',
    /** Small vendors have to be paid by this day, whatever the terms say. */
    msmePayBy: isMsme && invoiceDay ? addDays(invoiceDay, settings.msmeDays) : '',
    vendorBank: row.v_account
      ? { account: `•••• ${String(row.v_account).slice(-4)}`, ifsc: row.v_ifsc || '', bank: row.v_bank || '' }
      : null,
    gstType: row.gst_type || '',
    creditDays: creditDays(row.payment_terms),
    /** Waiting in this payment run, so it is not paid on its own. */
    paymentRun: row.open_batch || '',
    poId: row.po_id,
    poNumber: row.po_number,
    grnId: row.grn_id,
    grnNumber: row.grn_number || '',
    prId: row.pr_number || '',
    prTitle: row.pr_title || '',
    department: row.department_name || '',
    requester: row.requester_name || '',
    paymentTerms: row.payment_terms || '',
    vendorInvoiceMode: row.vendor_invoice_mode || null,
    vendorNotifiedAt: row.vendor_notified_at ? formatDateTime(row.vendor_notified_at) : null,
    hasVendorToken: Boolean(row.vendor_invoice_token),
    canSendMail: ['awaiting_upload', 'on_hold', 'discrepancy'].includes(row.status),
    canManualEntry: ['awaiting_upload', 'pending_verification', 'on_hold', 'discrepancy'].includes(
      row.status
    ),
    lineItems,
    invoiceSubtotal: Number(row.invoice_subtotal) || 0,
    invoiceGST: Number(row.invoice_tax) || 0,
    invoiceGrandTotal: amount,
    poGrandTotal: ledger.total,
    poTax: ledger.tax,
    /** What this invoice should come to, with GST. */
    expectedAmount: expected,
    expectedTax: gstIn(ledger, expected),
    /** Goods on this invoice's GRN, with GST. */
    grnValue: grn ? grn.value : null,
    paidAmount: mine.paid,
    balance: mine.billed ? mine.balance : amount,
    deducted: mine.deducted,
    payments: mine.payments,
    tds: mine.tds,
    advanceUsed: mine.advanceUsed,
    retention: mine.retention,
    settlements: mine.settlements,
    /** Money already with the vendor that this invoice can use. */
    credits: [
      ...ledger.advances
        .filter((a) => a.left >= 0.01)
        .map((a) => ({ kind: 'advance', id: a.id, number: a.advanceNumber, left: a.left, poNumber: ledger.poNumber })),
      ...vendorNotes
        .filter((n) => n.vendor === row.vendor_name && n.left >= 0.01)
        .map((n) => ({ kind: 'note', id: n.id, number: n.noteNumber, left: n.left, poNumber: n.poNumber, noteType: n.noteType })),
    ],
    ledger,
    /** Payment of the plan that this invoice is for. */
    stage: stage
      ? { label: stage.label, percent: stage.percent, dueOn: stage.dueOn, dueDate: stage.dueDate, no: ledger.plan.indexOf(stage) + 1, count: ledger.plan.length }
      : null,
    needsGrn: !isSass && (stage ? ['after_grn', 'delivery', 'progress'].includes(stage.dueOn) : ledger.needsGrn),
    grnReceivedValue: Number(row.grn_received_value) || 0,
    matchStatus: {
      poMatch,
      grnMatch,
      priceMatch,
      overallMatch: poMatch && grnMatch && !duplicateOn,
    },
    discrepancies: [
      ...(!mayBePart && !poMatch ? [`Invoice is ${inr(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} than ${stage ? `${stage.label} in the payment plan` : 'the PO'}`] : []),
      ...(mayBePart && !poMatch
        ? [
            billedOthers > 0
              ? `Invoices on this PO add up to ${inr(billedOthers + net)}, which is ${inr(overPo)} more than the PO`
              : `Invoice is ${inr(overPo)} more than the PO`,
          ]
        : []),
      ...(grn && gap >= allowed && !grnRejected && Math.abs(gap - overPo) >= 1
        ? [`Invoice is ${inr(gap)} more than the goods on ${grn.grnNumber}, worth ${inr(expected)} with GST`]
        : []),
      ...(duplicateOn ? [`Same invoice number is already used on ${duplicateOn}`] : []),
      ...(grnRejected ? ['GRN is rejected. This invoice cannot be approved or paid'] : []),
    ],
    /** Good to know, not a reason to stop. */
    notes: [
      ...(grn && gap <= -1 && !grnRejected && mine.billed ? [`${inr(-gap)} of the goods on ${grn.grnNumber} is not billed yet`] : []),
      ...(stage?.dueOn === 'date' && !ledger.goodsComplete ? ['All goods on this PO are not received yet'] : []),
      ...(Math.abs(gap) >= 1 && priceMatch && gap > 0 && !grnRejected ? [`${inr(gap)} more than expected, which is within the allowed difference`] : []),
    ],
    grnRejected,
    status: INVOICE_STATUS_UI[row.status] || row.status,
    statusRaw: row.status,
    priority: 'medium',
    accountsRemarks: row.accounts_remarks || '',
    approvalHistory: history,
    invoiceFileName: row.invoice_file_name || null,
    hasInvoiceFile: Boolean(row.invoice_file_path),
    prRecordId: Number(row.pr_record_id || row.invoice_pr_id || row.po_pr_id || row.pr_id) || 0,
    purchaseType: row.purchase_type || '',
    isSass,
    prAttachments,
    quotationFiles,
    paymentStatus:
      row.status === 'paid'
        ? 'Paid'
        : row.status === 'approved_for_payment'
          ? 'Pending Payment'
          : undefined,
    paymentDetails: lastPayment,
    poStatus: row.po_status,
  };
}

export async function listPendingGrnPos(user = null) {
  const params = [];
  let sql = `
    SELECT po.id, po.po_number, po.pr_id, po.vendor_name, po.vendor_acceptance_status,
            po.vendor_accepted_at, po.vendor_acceptance_remarks, po.expected_delivery_date,
            po.delivery_address, po.payment_terms, po.gst_percentage, po.subtotal,
            po.tax_amount, po.grand_total, po.created_at, po.status, po.purchase_type,
            pr.pr_number, pr.title AS pr_title, pr.requester_id,
            d.name AS department_name, u.name AS requester_name
     FROM purchase_orders po
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE po.purchase_type = 'purchase_order'
       AND (po.status = 'awaiting_grn'
         OR (po.status NOT IN ('cancelled', 'paid') AND EXISTS (SELECT 1 FROM po_payment_stages s WHERE s.po_id = po.id)))
       AND NOT EXISTS (SELECT 1 FROM grn_headers g WHERE g.po_id = po.id AND g.status <> 'cancelled')`;

  if (user && !GRN_ALL_ROLES.includes(user.role)) {
    sql += ownFulfillmentSql('pr', 'po');
    params.push(user.id, user.id);
  }

  sql += ` ORDER BY po.updated_at DESC, po.id DESC`;

  const [rows] = await pool.query(sql, params);
  const ledgers = await loadPoLedgers(rows.map((r) => r.id));

  const result = [];
  for (const row of rows) {
    const [lineItems] = await pool.query(
      `SELECT id, item_name, description, quantity, unit_price, total
       FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
      [row.id]
    );
    result.push({
      poId: row.id,
      poNumber: row.po_number,
      prId: row.pr_number || '',
      prTitle: row.pr_title || '',
      vendor: row.vendor_name || '',
      department: row.department_name || '',
      requester: row.requester_name || '',
      poDate: row.created_at ? formatDate(row.created_at) : '',
      expectedDeliveryDate: row.expected_delivery_date ? formatDate(row.expected_delivery_date) : '',
      deliveryAddress: row.delivery_address || '',
      paymentTerms: row.payment_terms || '',
      gstPercentage: Number(row.gst_percentage) || 18,
      subtotal: Number(row.subtotal) || 0,
      taxAmount: Number(row.tax_amount) || 0,
      grandTotal: Number(row.grand_total) || 0,
      vendorAcceptanceStatus: row.vendor_acceptance_status,
      vendorAcceptedAt: row.vendor_accepted_at ? formatDateTime(row.vendor_accepted_at) : null,
      remarks: row.vendor_acceptance_remarks || '',
      status: 'Pending Receipt',
      /** The plan has an advance: goods are received after it is paid. */
      advanceDue: ledgers.get(row.id).advanceDue,
      awaitingEntry: true,
      lineItems: lineItems.map((li, idx) => {
        const qty = Number(li.quantity) || 0;
        const unitPrice = Number(li.unit_price) || 0;
        return {
          id: String(li.id || idx + 1),
          poLineItemId: li.id,
          description: String(li.item_name || li.description || `Item ${idx + 1}`),
          orderedQty: qty,
          receivedQty: 0,
          pendingQty: qty,
          unitPrice,
          total: Number(li.total) || qty * unitPrice,
          condition: 'Pending Inspection',
        };
      }),
    });
  }
  return result;
}

/** Active users for GRN "Received By" dropdown */
export async function listGrnReceiverUsers() {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.email, u.role, d.name AS department
     FROM users u
     LEFT JOIN departments d ON d.id = u.department_id
     WHERE u.is_active = 1
       AND u.role <> 'Super Admin'
     ORDER BY u.name ASC, u.email ASC`
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.role,
    department: r.department || '',
  }));
}

export async function listGrns(user = null) {
  const params = [];
  let sql = `
    SELECT g.*, po.po_number, po.vendor_name, po.grand_total, po.payment_terms,
            po.gst_percentage, po.subtotal, po.tax_amount, po.delivery_address,
            po.expected_delivery_date, po.created_at AS po_created_at,
            pr.pr_number, pr.title AS pr_title,
            d.name AS department_name, u.name AS requester_name,
            (SELECT i.status FROM invoices i WHERE i.grn_id = g.id ORDER BY i.id DESC LIMIT 1) AS invoice_status
     FROM grn_headers g
     JOIN purchase_orders po ON po.id = g.po_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE 1=1`;

  if (user && !GRN_ALL_ROLES.includes(user.role)) {
    sql += ownFulfillmentSql('pr', 'po');
    params.push(user.id, user.id);
  }

  sql += ` ORDER BY g.id DESC`;

  const [rows] = await pool.query(sql, params);
  const ledgers = await loadPoLedgers(rows.map((r) => r.po_id));
  const [returns] = await pool.query(
    `SELECT r.*, n.note_number,
            (SELECT GROUP_CONCAT(CONCAT(gl.description, ' × ', TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM rl.quantity))) SEPARATOR ', ')
             FROM grn_return_lines rl JOIN grn_line_items gl ON gl.id = rl.grn_line_item_id WHERE rl.return_id = r.id) AS items
     FROM grn_returns r LEFT JOIN vendor_notes n ON n.return_id = r.id ORDER BY r.id`
  );

  const result = [];
  for (const row of rows) {
    const ledger = ledgers.get(row.po_id);
    const mine = ledger.grns.find((g) => g.id === row.id);
    const unbilled = expectedFor(ledger, { id: null, grn_id: row.id });
    const invoiceOpen = ledger.invoices.some((i) => i.grnId === row.id && !i.billed && i.statusRaw !== 'rejected');
    const [lines] = await pool.query(
      `SELECT gl.*, pl.quantity AS po_quantity, pl.unit_price AS po_unit_price,
              (SELECT SUM(rl.quantity) FROM grn_return_lines rl WHERE rl.grn_line_item_id = gl.id) AS returned_qty
       FROM grn_line_items gl
       LEFT JOIN po_line_items pl ON pl.id = gl.po_line_item_id AND pl.po_id = ?
       WHERE gl.grn_id = ? ORDER BY gl.id ASC`,
      [row.po_id, row.id]
    );
    const attMap = await loadAttachmentsByLineIds(lines.map((li) => li.id));
    result.push({
      id: row.id,
      grnNumber: row.grn_number,
      poId: row.po_id,
      poNumber: row.po_number,
      prId: row.pr_number || '',
      prTitle: row.pr_title || '',
      vendor: row.vendor_name || '',
      department: row.department_name || '',
      requester: row.requester_name || '',
      expectedDeliveryDate: row.expected_delivery_date ? formatDate(row.expected_delivery_date) : '',
      poDate: row.po_created_at ? formatDate(row.po_created_at) : '',
      receivedDate: row.receipt_date ? formatDate(row.receipt_date) : null,
      deliveryAddress: row.delivery_address || '',
      paymentTerms: row.payment_terms || '',
      subtotal: Number(row.subtotal) || 0,
      gstPercentage: Number(row.gst_percentage) || 18,
      taxAmount: Number(row.tax_amount) || 0,
      grandTotal: Number(row.grand_total) || 0,
      receivedValue: Number(row.received_value) || 0,
      // A part delivery is done once later GRNs bring the rest.
      status:
        row.status === 'partially_received' && ledger.goodsComplete
          ? GRN_STATUS_UI.fully_received
          : GRN_STATUS_UI[row.status] || row.status,
      statusRaw: row.status,
      deliveryNo: mine.deliveryNo,
      deliveryCount: ledger.grns.filter((g) => !g.cancelled).length,
      /** Received goods on this GRN that still need an invoice, with GST. */
      unbilled: invoiceOpen || mine.rejected || mine.cancelled ? 0 : unbilled,
      challanNumber: row.challan_number || '',
      vehicleNumber: row.vehicle_number || '',
      ewayBillNumber: row.eway_bill_number || '',
      returns: returns
        .filter((x) => x.grn_id === row.id)
        .map((x) => ({
          returnNumber: x.return_number,
          date: formatDate(x.return_date),
          reason: x.reason,
          replacement: Boolean(x.replacement),
          amount: Number(x.amount) || 0,
          items: x.items,
          noteNumber: x.note_number || '',
        })),
      /** Entered by mistake and nothing depends on it yet. */
      canCancel:
        !mine.cancelled &&
        !ledger.invoices.some((i) => i.grnId === row.id && i.billed) &&
        !returns.some((x) => x.grn_id === row.id),
      ledger,
      reviewStatus: row.review_status || null,
      invoiceStatus: row.invoice_status || null,
      receivedBy: row.received_by,
      inspectedBy: row.inspected_by,
      remarks: row.remarks || '',
      awaitingEntry: false,
      lineItems: lines.map((li) => ({
        id: String(li.id),
        poLineItemId: li.po_line_item_id,
        description: li.description,
        orderedQty: Number(li.ordered_qty) || 0,
        receivedQty: Number(li.received_qty) || 0,
        pendingQty: Math.max(0, Number(li.ordered_qty) - Number(li.received_qty)),
        unitPrice: Number(li.unit_price) || 0,
        poQuantity: Number(li.po_quantity ?? li.ordered_qty) || 0,
        poUnitPrice: Number(li.po_unit_price ?? li.unit_price) || 0,
        total: Number(li.line_total) || 0,
        condition: li.condition_label || 'Good',
        rejectedQty: Number(li.rejected_qty) || 0,
        returnedQty: Number(li.returned_qty) || 0,
        batchNumber: li.batch_number || '',
        expiryDate: li.expiry_date ? formatDate(li.expiry_date) : '',
        remarks: li.remarks || '',
        attachments: attMap[String(li.id)] || [],
      })),
      receiptHistory: [
        {
          action: 'GRN Submitted',
          performedBy: row.received_by || 'Store',
          role: 'SCM / Store',
          date: formatDateTime(row.created_at),
          notes: row.remarks || 'Goods received',
        },
        ...parseHistory(row.review_history),
      ],
    });
  }
  return result;
}

/** Lock one GRN, let `change` update it, and log who did it — all in one transaction. */
async function changeGrn(user, grnId, remarks, change) {
  const notes = String(remarks || '').trim();
  if (!notes) throw new Error('Remarks are required');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(`SELECT * FROM grn_headers WHERE id = ? FOR UPDATE`, [grnId]);
    const grn = rows[0];
    if (!grn) throw new Error('GRN not found');
    if (!GRN_ALL_ROLES.includes(user?.role) && !(await userOwnsFulfillment(user, grn.po_id))) {
      throw new Error('This GRN is assigned to another person');
    }

    const action = await change(conn, grn);
    const history = [
      ...parseHistory(grn.review_history),
      { action, performedBy: user.name, role: user.role, date: formatDateTime(new Date()), notes },
    ];
    await conn.query(`UPDATE grn_headers SET review_history = ?, updated_at = NOW() WHERE id = ?`, [
      JSON.stringify(history),
      grn.id,
    ]);
    await conn.commit();
    return { id: grn.id, grnNumber: grn.grn_number };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** The replacement for rejected goods has arrived. The rest of a part delivery is a new GRN (submitGrn). */
export async function confirmGrnReceipt(user, grnId, { remarks } = {}) {
  return changeGrn(user, grnId, remarks, async (conn, grn) => {
    if (grn.status !== 'rejected') {
      throw new Error('Record the remaining goods as a new GRN on this PO');
    }
    await conn.query(`UPDATE grn_line_items SET condition_label = 'Good' WHERE grn_id = ?`, [grn.id]);
    const [[{ short }]] = await conn.query(
      `SELECT COALESCE(SUM(received_qty < ordered_qty), 0) AS short FROM grn_line_items WHERE grn_id = ?`,
      [grn.id]
    );
    await conn.query(`UPDATE grn_headers SET status = ?, review_status = NULL WHERE id = ?`, [
      Number(short) ? 'partially_received' : 'fully_received',
      grn.id,
    ]);
    return 'Replacement goods received';
  });
}

/** PO vs GRN check. Approval keeps the receipt status; rejection marks the GRN as rejected. */
export async function reviewGrn(user, grnId, { action, remarks } = {}) {
  if (!['approve', 'reject'].includes(action)) throw new Error('Invalid action');
  return changeGrn(user, grnId, remarks, async (conn, grn) => {
    if (grn.review_status || grn.status === 'rejected') {
      throw new Error(`This GRN is already ${grn.review_status || 'rejected'}`);
    }
    if (grn.status === 'draft') throw new Error('Nothing has been received on this GRN yet');
    if (action === 'approve') {
      await conn.query(
        `UPDATE grn_headers
         SET review_status = 'approved', inspected_by = COALESCE(NULLIF(inspected_by, ''), ?)
         WHERE id = ?`,
        [user.name, grn.id]
      );
      return 'GRN Approved';
    }
    await conn.query(`UPDATE grn_headers SET review_status = 'rejected', status = 'rejected' WHERE id = ?`, [
      grn.id,
    ]);
    return 'GRN Rejected';
  });
}

const openInvoice = (conn, user, po, ledger, grnId, grnReceivedValue) =>
  insertInvoice(conn, user, po, ledger, {
    grnId,
    grnReceivedValue,
    action: 'Invoice base created from GRN',
    notes: `GRN ${ledger.grns.find((g) => g.id === grnId).grnNumber}: waiting for the vendor invoice`,
  });

/** Another invoice for goods that are received but not fully billed. */
export async function addInvoiceForGrn(user, grnId) {
  const [rows] = await pool.query(`SELECT po_id, received_value FROM grn_headers WHERE id = ?`, [grnId]);
  if (!rows.length) throw new Error('GRN not found');
  const poId = rows[0].po_id;
  await assertInvoiceEntryAccess(user, poId);

  const conn = await pool.getConnection();
  let invoiceId;
  try {
    await conn.beginTransaction();
    const [[po]] = await conn.query(`SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE`, [poId]);
    if (po.status === 'cancelled') throw new Error('This PO is cancelled');
    const ledger = await loadPoLedger(poId, conn);
    const grn = ledger.grns.find((g) => g.id === grnId);
    if (grn.rejected) throw new Error(`${grn.grnNumber} is rejected. Record the replacement goods first`);
    if (ledger.invoices.some((i) => i.grnId === grnId && !i.billed && i.statusRaw !== 'rejected')) {
      throw new Error(`${grn.grnNumber} already has an invoice waiting to be added or corrected`);
    }
    if (grn.cancelled) throw new Error(`${grn.grnNumber} is cancelled`);
    if (expectedFor(ledger, { id: null, grn_id: grnId }) < 1) {
      throw new Error(`All goods on ${grn.grnNumber} are already billed`);
    }
    invoiceId = await openInvoice(conn, user, po, ledger, grnId, rows[0].received_value);
    await syncPoStatus(poId, conn);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return getInvoiceById(invoiceId);
}

/** Accounts view: every PO with a GRN or an invoice, with what is paid and what is left. */
export async function listPoAccounts() {
  const [rows] = await pool.query(
    `SELECT po_id FROM grn_headers UNION SELECT po_id FROM invoices UNION SELECT po_id FROM vendor_advances
     UNION SELECT id FROM purchase_orders
       WHERE status IN ('awaiting_grn', 'invoice_entry') AND vendor_acceptance_status IN ('accepted', 'partial')
     ORDER BY po_id DESC`
  );
  const ledgers = await loadPoLedgers(rows.map((r) => r.po_id));
  return rows.map((r) => ledgers.get(r.po_id)).filter((l) => l && l.statusRaw !== 'cancelled');
}

/**
 * Save one delivery. A PO can have many: each GRN holds what arrived that day and opens its own invoice.
 */
export async function submitGrn(user, body) {
  const poId = Number(body.poId);
  if (!poId) throw new Error('poId is required');

  const { po } = await loadPoBundle(poId);
  if (!GRN_ALL_ROLES.includes(user?.role) && !(await userOwnsFulfillment(user, poId))) {
    throw new Error('This GRN is assigned to another person');
  }
  const sent = Array.isArray(body.lineItems) ? body.lineItems : [];
  const receiptDate = body.receivedDate || new Date().toISOString().slice(0, 10);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // One GRN at a time per PO, so two people cannot receive the same goods.
    const [[locked]] = await conn.query(`SELECT status FROM purchase_orders WHERE id = ? FOR UPDATE`, [poId]);
    const before = await loadPoLedger(poId, conn);
    if (locked.status === 'cancelled') throw new Error('This PO is cancelled');
    if (!before.needsGrn) throw new Error('This order needs no GRN. Add its invoice on the Vendor Invoice page');
    if (before.goodsComplete) throw new Error('All goods on this PO are already received');
    if (before.advanceDue > 0) throw new Error(`Pay the advance of ${inr(before.advanceDue)} first. Then goods can be received`);
    if (!before.grns.some((g) => !g.cancelled)) {
      const accepted = ['accepted', 'partial'].includes(po.vendor_acceptance_status);
      if (locked.status !== 'awaiting_grn' && !(before.plan.length && accepted)) throw new Error('The vendor has to accept this PO first');
    }
    if (receiptDate > new Date(Date.now() + 14 * 3600e3).toISOString().slice(0, 10)) {
      throw new Error('Received date cannot be in the future');
    }

    // Prices and open quantities come from the PO, never from the browser.
    const items = [];
    for (const item of sent) {
      const line = before.lines.find((li) => Number(li.poLineItemId) === Number(item.poLineItemId || item.id));
      if (!line) throw new Error('An item does not belong to this PO. Refresh and try again');
      if (items.some((i) => i.line === line)) throw new Error(`${line.description} is entered twice`);
      const received = Number(item.receivedQty) || 0;
      /** Failed the check at the gate: not accepted, not billed, still to be supplied. */
      const refused = Number(item.rejectedQty) || 0;
      if (received < 0 || refused < 0) throw new Error('Quantity cannot be negative');
      if (received > line.pending + 0.0005) {
        throw new Error(`Only ${line.pending} of ${line.description} is still to come`);
      }
      if (refused > 0 && !String(item.remarks || '').trim()) {
        throw new Error(`Say why ${line.description} was rejected`);
      }
      if (line.pending > 0) items.push({ ...item, line, received, refused });
    }
    const receivedValue = round2(items.reduce((sum, i) => sum + i.received * i.line.unitPrice, 0));
    if (!items.some((i) => i.received > 0)) throw new Error('Enter the accepted quantity for at least one item');
    const complete = before.lines.every(
      (li) => li.pending - (items.find((i) => i.line === li)?.received || 0) < 0.001
    );
    const grnStatus = complete ? 'fully_received' : 'partially_received';
    const grnNumber = await nextGrnNumber(conn);

    const [grnResult] = await conn.query(
      `INSERT INTO grn_headers
       (grn_number, po_id, pr_id, status, receipt_date, received_by, inspected_by,
        location, challan_number, vehicle_number, eway_bill_number, remarks, received_value, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        grnNumber,
        poId,
        po.pr_id || null,
        grnStatus,
        receiptDate,
        body.receivedBy || user.name,
        body.inspectedBy || null,
        body.location || null,
        String(body.challanNumber || '').trim().slice(0, 100) || null,
        String(body.vehicleNumber || '').trim().slice(0, 40) || null,
        String(body.ewayBillNumber || '').trim().slice(0, 40) || null,
        body.remarks || null,
        receivedValue,
        user.id,
      ]
    );
    const grnId = grnResult.insertId;

    for (const item of items) {
      const [lineResult] = await conn.query(
        `INSERT INTO grn_line_items
         (grn_id, po_line_item_id, description, ordered_qty, received_qty, unit_price, line_total, condition_label,
          rejected_qty, batch_number, expiry_date, remarks)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          grnId,
          item.line.poLineItemId,
          item.line.description,
          item.line.pending,
          item.received,
          item.line.unitPrice,
          round2(item.received * item.line.unitPrice),
          item.condition || 'Good',
          item.refused,
          String(item.batchNumber || '').trim().slice(0, 100) || null,
          item.expiryDate || null,
          String(item.remarks || '').trim().slice(0, 500) || null,
        ]
      );
      await saveGrnLineAttachments(conn, lineResult.insertId, item.attachments);
    }

    // With a payment plan, the goods open the payments that waited for them.
    let invoiceId = null;
    if (before.plan.length) await openDueInvoices(poId, user, conn);
    else invoiceId = await openInvoice(conn, user, po, await loadPoLedger(poId, conn), grnId, receivedValue);
    const { statusRaw: poStatus } = await syncPoStatus(poId, conn);

    if (po.pr_id) {
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'GRN_SUBMITTED', ?, 'verified', ?)`,
        [po.pr_id, user.id, `GRN ${grnNumber} submitted${invoiceId ? ` — invoice base #${invoiceId} created` : ''}`]
      );
    }

    await conn.commit();

    // Next step after GRN: invoice entry
    try {
      const { queuePoWorkflowNotification } = await import('./emailService.js');
      const { getPurchaseOrderById } = await import('./poService.js');
      const updatedPo = await getPurchaseOrderById(poId);
      if (po.pr_id) {
        const [reqRows] = await pool.query(
          `SELECT u.email, u.name FROM users u
           JOIN purchase_requests pr ON pr.requester_id = u.id
           WHERE pr.id = ? LIMIT 1`,
          [po.pr_id]
        );
        const reqUser = reqRows[0];
        if (reqUser?.email) {
          const base = getWhatsAppPublicBaseUrl().replace(/\/$/, '');
          queuePoWorkflowNotification(updatedPo, {
            action: 'assign',
            stageLabel: 'Vendor Invoice',
            recipientEmails: [reqUser.email],
            recipientName: reqUser.name || updatedPo.requester || 'Requester',
            actorName: user.name,
            actorRole: user.role,
            remarks: `GRN ${grnNumber} submitted — proceed to invoice entry`,
            portalUrl: `${base}/requester/vendor-invoice`,
            ctaLabel: 'Open Invoice',
            bccOps: false,
            notifyWhatsApp: false,
          });
        }
      }
    } catch (err) {
      console.warn('Post-GRN invoice notify failed:', err.message);
    }

    return {
      grnId,
      grnNumber,
      invoiceId,
      poId,
      poNumber: po.po_number,
      poStatus,
      message: complete
        ? `${grnNumber} saved. All goods on this PO are received`
        : `${grnNumber} saved. Enter another GRN when the rest arrives`,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function listInvoices(user, { forPayment = false, invoiceId = null } = {}) {
  let statusFilter = '';
  const params = [];
  if (forPayment) {
    statusFilter = `AND i.status IN ('approved_for_payment', 'paid')`;
  } else if (user.role === 'Accounts Manager') {
    statusFilter = `AND i.status IN ('awaiting_upload', 'pending_verification', 'pending_manager_approval', 'approved_for_payment', 'on_hold', 'discrepancy', 'paid')`;
  }

  let requesterFilter = '';
  if (!INVOICE_ALL_ROLES.includes(user.role)) {
    requesterFilter = ownFulfillmentSql('pr', 'po');
    params.push(user.id, user.id);
  }
  if (invoiceId) {
    requesterFilter += ' AND i.id = ?';
    params.push(invoiceId);
  }

  const [rows] = await pool.query(
    `SELECT i.*, po.po_number, po.vendor_email, po.payment_terms, po.status AS po_status,
            po.purchase_type, po.pr_id AS po_pr_id,
            v.gst_number AS v_gst, v.pan_number AS v_pan, v.address AS v_address, v.msme AS v_msme, v.msme_type AS v_msme_type,
            v.account_number AS v_account, v.ifsc_code AS v_ifsc, v.bank_name AS v_bank,
            (SELECT b.batch_number FROM payment_batch_items bi JOIN payment_batches b ON b.id = bi.batch_id
             WHERE bi.invoice_id = i.id AND bi.status = 'open' AND b.status IN ('pending_approval', 'approved') LIMIT 1) AS open_batch,
            (SELECT po2.po_number FROM invoices i2 JOIN purchase_orders po2 ON po2.id = i2.po_id
             WHERE i2.invoice_number = i.invoice_number AND i2.vendor_name = i.vendor_name AND i2.id <> i.id AND i2.status <> 'rejected'
             LIMIT 1) AS duplicate_invoice_po,
            g.grn_number, g.status AS grn_status, pr.id AS pr_record_id, pr.pr_number, pr.title AS pr_title,
            d.name AS department_name, u.name AS requester_name
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN vendors v ON v.id = po.vendor_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE 1=1 ${statusFilter}${requesterFilter}
     ORDER BY i.id DESC`,
    params
  );
  const ledgers = await loadPoLedgers(rows.map((r) => r.po_id));

  const settings = await loadApSettings();
  const [noteRows] = await pool.query(`${NOTE_SQL} WHERE n.status = 'open'`);
  const vendorNotes = noteRows.map(mapNote);

  const result = [];
  for (const row of rows) {
    const ledger = ledgers.get(row.po_id);
    const [poLines] = await pool.query(
      `SELECT id, item_name, description, quantity, unit_price, total
       FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
      [row.po_id]
    );
    const [grnLines] = row.grn_id
      ? await pool.query(
          `SELECT po_line_item_id, received_qty
           FROM grn_line_items WHERE grn_id = ? ORDER BY id ASC`,
          [row.grn_id]
        )
      : [[]];

    const lineItems = poLines.map((li, idx) => {
      const grn = grnLines.find((g) => Number(g.po_line_item_id) === Number(li.id)) || (row.grn_id ? {} : null);
      const poQty = Number(li.quantity) || 0;
      const poUnit = Number(li.unit_price) || 0;
      // Invoices are entered as a total, so each one covers the quantities on its own GRN.
      const grnQty = grn ? Number(grn.received_qty) || 0 : 0;
      const billQty = grn ? grnQty : poQty;
      const receivedQty = ledger.lines[idx]?.received || 0;
      return {
        id: String(li.id),
        description: String(li.item_name || li.description || `Item ${idx + 1}`),
        invoicedQty: billQty,
        invoicedUnitPrice: poUnit,
        invoicedTotal: round2(billQty * poUnit),
        poQty,
        poUnitPrice: poUnit,
        poTotal: Number(li.total) || poQty * poUnit,
        grnQty,
        receivedQty,
        qtyMatch: !grn || receivedQty <= poQty + 0.001,
        priceMatch: true,
        grnMatch: !grn || row.grn_status !== 'rejected',
      };
    });

    const prRecordId = Number(row.pr_record_id || row.po_pr_id || row.pr_id) || 0;
    const relatedFiles = await loadInvoiceRelatedFiles(prRecordId);
    result.push(mapInvoiceRow(row, lineItems, ledger, relatedFiles, settings, vendorNotes));
  }
  return result;
}

/** `viaVendorLink`: the caller already matched the invoice by its secret emailed token. */
export async function uploadInvoiceDocument(user, invoiceId, body, { viaVendorLink = false } = {}) {
  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  if (!viaVendorLink) await assertInvoiceEntryAccess(user, inv.po_id);
  if (!['awaiting_upload', 'pending_verification', 'on_hold', 'discrepancy'].includes(inv.status)) {
    throw new Error('Invoice cannot be updated in current status');
  }

  const invoiceNumber = String(body.invoiceNumber || '').trim();
  if (!invoiceNumber) throw new Error('Invoice number is required');
  if (!body.fileName || !body.fileData) throw new Error('Invoice file is required');
  if (body.invoiceGrandTotal != null && !(Number(body.invoiceGrandTotal) > 0)) {
    throw new Error('Invoice amount must be more than zero');
  }
  if (body.invoiceTax != null && !(Number(body.invoiceTax) >= 0 && Number(body.invoiceTax) <= Number(body.invoiceGrandTotal ?? Infinity))) {
    throw new Error('GST cannot be more than the invoice amount');
  }

  const mode = body.mode === 'email' ? 'email' : 'manual';
  const { fileName, filePath } = await saveBase64File(INVOICE_DIR, `inv_${invoiceId}`, body.fileName, body.fileData, 'invoices');
  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: mode === 'manual' ? 'Manual invoice entry' : 'Invoice uploaded',
      performedBy: user?.name || 'Vendor',
      role: user?.role || 'Vendor',
      date: formatDateTime(new Date()),
      notes: body.remarks || `Uploaded ${fileName}`,
    },
  ];

  const subtotal = Number(body.invoiceSubtotal ?? inv.invoice_subtotal) || Number(inv.po_grand_total) || 0;
  const tax = Number(body.invoiceTax ?? inv.invoice_tax) || 0;
  const grand = Number(body.invoiceGrandTotal ?? inv.invoice_grand_total) || subtotal + tax;
  const invoiceDate = body.invoiceDate || new Date().toISOString().slice(0, 10);
  const [[{ payment_terms: terms }]] = await pool.query(`SELECT payment_terms FROM purchase_orders WHERE id = ?`, [inv.po_id]);
  const days = creditDays(terms);
  // A planned payment whose terms give no credit days (e.g. "30% advance") is due when the invoice comes.
  const termsDue = days == null ? (inv.stage_id ? invoiceDate : null) : addDays(invoiceDate, days);
  const dueDate = body.dueDate || (inv.stage_id && inv.due_date) || termsDue;

  await pool.query(
    `UPDATE invoices SET
       invoice_number = ?,
       invoice_date = ?,
       due_date = ?,
       invoice_subtotal = ?,
       invoice_tax = ?,
       invoice_grand_total = ?,
       invoice_file_name = ?,
       invoice_file_path = ?,
       vendor_invoice_mode = ?,
       gst_type = ?,
       status = 'pending_verification',
       submitted_at = NOW(),
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [
      invoiceNumber,
      invoiceDate,
      dueDate,
      subtotal,
      tax,
      grand,
      fileName,
      filePath,
      mode,
      ['intra', 'inter'].includes(body.gstType) ? body.gstType : null,
      JSON.stringify(history),
      invoiceId,
    ]
  );

  // The next payment of a monthly plan opens now.
  if (inv.stage_id) await openDueInvoices(inv.po_id, user);
  await syncPoStatus(inv.po_id);

  // Acceptance runs before GRN — do not reopen vendor acceptance after invoice upload.

  try {
    const {
      isSassPurchaseType,
      completeSassInvoiceUploadTask,
      resolveSassInvoiceUploadedRecipients,
    } = await import('./sassWorkflow.js');
    const [poRows] = await pool.query(`SELECT purchase_type, pr_id FROM purchase_orders WHERE id = ?`, [
      inv.po_id,
    ]);
    const poRow = poRows[0];
    if (poRow && isSassPurchaseType(poRow.purchase_type) && poRow.pr_id) {
      await completeSassInvoiceUploadTask(pool, poRow.pr_id);
      await pool.query(
        `UPDATE purchase_requests
         SET status = ?, current_stage = NULL, updated_at = NOW()
         WHERE id = ? AND status = ?`,
        ['APPROVED', poRow.pr_id, 'AWAITING_INVOICE']
      );
      await pool.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'SASS_INVOICE_UPLOAD', ?, 'submitted', ?)`,
        [poRow.pr_id, user?.id || null, 'Invoice uploaded — routed to Accounts (SCM skipped)']
      );

      // Notify L1 Manager + Srivaths + Mugesh that invoice file was uploaded
      try {
        const { queueSassInvoiceUploadedNotification } = await import('./emailService.js');
        const { pr: notifyPr, recipients, to, cc } = await resolveSassInvoiceUploadedRecipients(poRow.pr_id);
        const attachments = [];
        try {
          let buffer = null;
          if (gcsEnabled()) {
            buffer = await downloadFromGcs(`invoices/${filePath}`);
          } else {
            const full = path.join(INVOICE_DIR, filePath);
            if (fs.existsSync(full)) buffer = fs.readFileSync(full);
          }
          if (buffer?.length) {
            attachments.push({
              filename: fileName || 'invoice.pdf',
              content: buffer,
            });
          }
        } catch (attErr) {
          console.warn('Cloud Subscription invoice attachment skipped:', attErr.message);
        }
        if (notifyPr && (to?.email || recipients.length)) {
          queueSassInvoiceUploadedNotification({
            pr: notifyPr,
            invoice: {
              invoiceNumber,
              invoiceFileName: fileName,
              invoiceGrandTotal: grand,
            },
            to,
            cc,
            recipients,
            uploaderName: user?.name || 'Mugesh',
            requesterName: notifyPr.requesterName || notifyPr.requester_name,
            attachments,
          });
        }
      } catch (mailErr) {
        console.warn('Cloud Subscription invoice-uploaded mail failed:', mailErr.message);
      }
    }
  } catch (err) {
    console.warn('Cloud Subscription invoice upload follow-up failed:', err.message);
  }

  const saved = await getInvoiceById(invoiceId);
  const { matchStatus: match } = saved;
  if (!(await loadApSettings()).autoMatch || !match.overallMatch || !match.priceMatch) return saved;
  // Nothing to check by hand: a full match goes straight to the manager.
  await pool.query(
    `UPDATE invoices SET status = 'pending_manager_approval', verified_at = NOW(), approval_history = ? WHERE id = ? AND status = 'pending_verification'`,
    [
      JSON.stringify([
        ...history,
        { action: 'Matched automatically', performedBy: 'System', role: 'System', date: formatDateTime(new Date()), notes: 'PO, GRN and invoice agree. Sent to the manager' },
      ]),
      invoiceId,
    ]
  );
  await syncPoStatus(inv.po_id);
  return getInvoiceById(invoiceId);
}

/** Goods that failed the GRN check must not be approved or paid. Cloud invoices have no GRN and pass. */
export async function assertGrnNotRejected(grnId) {
  if (!grnId) return;
  const [rows] = await pool.query(`SELECT grn_number, status FROM grn_headers WHERE id = ?`, [grnId]);
  if (rows[0]?.status === 'rejected') {
    throw new Error(`${rows[0].grn_number} is rejected, so this invoice cannot be approved or paid`);
  }
}

export async function verifyInvoice(user, invoiceId, { action, remarks }) {
  const allowed = ['approve', 'hold', 'reject'];
  if (!allowed.includes(action)) throw new Error('Invalid action');

  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  if (!['awaiting_upload', 'pending_verification', 'on_hold'].includes(inv.status)) {
    throw new Error('Invoice is not pending verification');
  }
  if (inv.status === 'awaiting_upload' && !inv.invoice_file_path) {
    throw new Error('Upload invoice document before verification');
  }
  if (action === 'approve') await assertGrnNotRejected(inv.grn_id);

  let nextStatus = 'pending_manager_approval';
  let actionLabel = 'Sent to Manager';
  if (action === 'hold') {
    nextStatus = 'on_hold';
    actionLabel = 'Put On Hold';
  } else if (action === 'reject') {
    nextStatus = 'discrepancy';
    actionLabel = 'Discrepancy Raised';
  }

  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: actionLabel,
      performedBy: user.name,
      role: user.role,
      date: formatDateTime(new Date()),
      notes: remarks || '',
    },
  ];

  await pool.query(
    `UPDATE invoices SET
       status = ?,
       accounts_remarks = ?,
       verified_by = ?,
       verified_at = NOW(),
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [nextStatus, remarks || null, user.id, JSON.stringify(history), invoiceId]
  );
  await syncPoStatus(inv.po_id);

  return getInvoiceById(invoiceId);
}

export async function managerApproveInvoice(user, invoiceId, { action = 'approve', remarks }) {
  if (!['Accounts Manager', 'Super Admin', 'SCM Manager'].includes(user.role)) {
    throw new Error('Only Accounts Manager can approve for payment');
  }

  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  const approve = action !== 'reject';
  // An approved invoice can still be sent back until it is paid.
  const open = approve ? ['pending_manager_approval'] : ['pending_manager_approval', 'approved_for_payment'];
  if (!open.includes(inv.status)) {
    throw new Error(approve ? 'Invoice is not pending manager approval' : 'This invoice can no longer be sent back');
  }
  if (approve) {
    await assertGrnNotRejected(inv.grn_id);
    if (inv.verified_by === user.id && (await loadApSettings()).separateApproval) {
      throw new Error('You checked this invoice, so another person has to approve it');
    }
  }
  else if (inv.status === 'approved_for_payment') {
    const [[{ batch }]] = await pool.query(
      `SELECT (SELECT b.batch_number FROM payment_batch_items bi JOIN payment_batches b ON b.id = bi.batch_id
               WHERE bi.invoice_id = ? AND bi.status = 'open' AND b.status IN ('pending_approval', 'approved') LIMIT 1) AS batch`,
      [invoiceId]
    );
    if (batch) throw new Error(`This invoice is in payment run ${batch}. Cancel the run first`);
    const [[{ n }]] = await pool.query(`SELECT (SELECT COUNT(*) FROM payments WHERE invoice_id = ? AND reversed_at IS NULL)
            + (SELECT COUNT(*) FROM invoice_settlements WHERE invoice_id = ? AND kind <> 'note' AND reversed_at IS NULL) AS n`, [invoiceId, invoiceId]);
    if (n) throw new Error('Part of this invoice is already paid, so it cannot be sent back');
  }
  const nextStatus = approve ? 'approved_for_payment' : 'discrepancy';
  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: approve ? 'Manager Approved' : 'Manager Rejected',
      performedBy: user.name,
      role: user.role,
      date: formatDateTime(new Date()),
      notes: remarks || '',
    },
  ];

  const [saved] = await pool.query(
    `UPDATE invoices SET
       status = ?,
       accounts_remarks = ?,
       manager_approved_by = ?,
       manager_approved_at = NOW(),
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ? AND status = ?`,
    [nextStatus, remarks || null, user.id, JSON.stringify(history), invoiceId, inv.status]
  );
  if (!saved.affectedRows) throw new Error('This invoice was just changed by someone else. Refresh and try again');
  await syncPoStatus(inv.po_id);

  return getInvoiceById(invoiceId);
}

export async function getInvoiceById(invoiceId) {
  const [found] = await listInvoices({ role: 'Super Admin' }, { invoiceId: Number(invoiceId) || -1 });
  if (!found) throw new Error('Invoice not found');
  return found;
}

export async function getAccountsDashboard() {
  const [[poCounts]] = await pool.query(
    `SELECT
       SUM(CASE WHEN status IN ('sent_to_vendor', 'awaiting_grn') AND vendor_acceptance_status IN ('accepted','partial') THEN 1 ELSE 0 END) AS awaitingGrn,
       SUM(CASE WHEN status = 'invoice_entry' THEN 1 ELSE 0 END) AS invoiceEntry,
       SUM(CASE WHEN status = 'pending_accounts_approval' THEN 1 ELSE 0 END) AS pendingManager,
       SUM(CASE WHEN status = 'approved_for_payment' THEN 1 ELSE 0 END) AS approvedForPayment,
       SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid
     FROM purchase_orders`
  );
  const [[invCounts]] = await pool.query(
    `SELECT
       SUM(CASE WHEN status = 'awaiting_upload' THEN 1 ELSE 0 END) AS awaitingUpload,
       SUM(CASE WHEN status = 'pending_verification' THEN 1 ELSE 0 END) AS pendingVerification,
       SUM(CASE WHEN status = 'pending_manager_approval' THEN 1 ELSE 0 END) AS pendingManagerApproval,
       SUM(CASE WHEN status = 'approved_for_payment' THEN 1 ELSE 0 END) AS readyForPayment,
       SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paidInvoices,
       COALESCE(SUM(CASE WHEN status IN ('pending_verification', 'pending_manager_approval', 'approved_for_payment') THEN invoice_grand_total - COALESCE(p.paid, 0) ELSE 0 END), 0) AS pendingPaymentValue,
       COALESCE(SUM(COALESCE(p.paid, IF(status = 'paid', invoice_grand_total, 0))), 0) AS paidValue
     FROM invoices
     LEFT JOIN (SELECT invoice_id, SUM(amount_paid) AS paid FROM payments WHERE reversed_at IS NULL GROUP BY invoice_id) p ON p.invoice_id = invoices.id`
  );

  const [recent] = await pool.query(
    `SELECT i.id, i.invoice_number, i.status, i.invoice_grand_total, i.updated_at,
            po.po_number, po.vendor_name, po.status AS po_status, g.grn_number
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     ORDER BY i.updated_at DESC
     LIMIT 12`
  );

  return {
    po: {
      awaitingGrn: Number(poCounts?.awaitingGrn) || 0,
      invoiceEntry: Number(poCounts?.invoiceEntry) || 0,
      pendingManager: Number(poCounts?.pendingManager) || 0,
      approvedForPayment: Number(poCounts?.approvedForPayment) || 0,
      paid: Number(poCounts?.paid) || 0,
    },
    invoices: {
      awaitingUpload: Number(invCounts?.awaitingUpload) || 0,
      pendingVerification: Number(invCounts?.pendingVerification) || 0,
      pendingManagerApproval: Number(invCounts?.pendingManagerApproval) || 0,
      readyForPayment: Number(invCounts?.readyForPayment) || 0,
      paidInvoices: Number(invCounts?.paidInvoices) || 0,
      pendingPaymentValue: Number(invCounts?.pendingPaymentValue) || 0,
      paidValue: Number(invCounts?.paidValue) || 0,
    },
    recent: recent.map((r) => ({
      id: r.id,
      invoiceNumber: r.invoice_number || `DRAFT-${r.id}`,
      status: INVOICE_STATUS_UI[r.status] || r.status,
      statusRaw: r.status,
      amount: Number(r.invoice_grand_total) || 0,
      poNumber: r.po_number,
      grnNumber: r.grn_number || '',
      vendor: r.vendor_name || '',
      poStatus: r.po_status,
      updatedAt: formatDateTime(r.updated_at),
    })),
  };
}

function newVendorInvoiceToken() {
  return crypto.randomBytes(24).toString('hex');
}

export const INVOICE_ENTRY_PRIVILEGED_ROLES = [
  'SCM Buyer',
  'Super Admin',
  'Accounts Payable',
  'Accounts Manager',
];

export async function assertInvoiceEntryAccess(user, poId) {
  if (!user?.id) throw new Error('Unauthorized');
  if (INVOICE_ENTRY_PRIVILEGED_ROLES.includes(user.role)) return;
  if (await userOwnsFulfillment(user, poId)) return;
  throw new Error('This invoice is assigned to another person');
}

/** Email vendor a public invoice-submit link (Requester for own POs, or SCM/Accounts). */
export async function sendVendorInvoiceMail(user, invoiceId) {
  const [rows] = await pool.query(
    `SELECT i.*, po.po_number, po.vendor_name, po.vendor_email, po.payment_terms,
            po.grand_total, po.pr_id, po.entity, g.grn_number,
            pr.pr_number, pr.title AS pr_title
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE i.id = ?`,
    [invoiceId]
  );
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  await assertInvoiceEntryAccess(user, inv.po_id);
  if (!['awaiting_upload', 'on_hold', 'discrepancy'].includes(inv.status)) {
    throw new Error('Invoice mail can only be sent while awaiting vendor upload');
  }
  if (!inv.vendor_email) throw new Error('Vendor email is missing on this PO');

  const token = inv.vendor_invoice_token || newVendorInvoiceToken();
  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: 'Vendor invoice mail sent',
      performedBy: user.name,
      role: user.role,
      date: formatDateTime(new Date()),
      notes: `Mail to ${inv.vendor_email}`,
    },
  ];

  await pool.query(
    `UPDATE invoices SET
       vendor_invoice_token = ?,
       vendor_invoice_mode = 'email',
       vendor_notified_at = NOW(),
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [token, JSON.stringify(history), invoiceId]
  );

  const base = getWhatsAppPublicBaseUrl().replace(/\/$/, '');
  const portalUrl = `${base}/vendor/invoice-submit/${token}`;
  const po = {
    id: inv.po_id,
    poNumber: inv.po_number,
    vendorName: inv.vendor_name,
    vendorEmail: inv.vendor_email,
    paymentTerms: inv.payment_terms,
    grandTotal: inv.grand_total,
    prId: inv.pr_id,
    prNumber: inv.pr_number,
    prTitle: inv.pr_title,
    entity: inv.entity,
  };

  const mailResult = await sendVendorInvoiceRequestNotification(
    po,
    {
      id: inv.id,
      grnNumber: inv.grn_number,
      po_grand_total: inv.po_grand_total,
      vendor_name: inv.vendor_name,
    },
    { portalUrl }
  );

  if (inv.pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'VENDOR_INVOICE_MAIL', ?, 'notified', ?)`,
      [inv.pr_id, user.id, `Vendor invoice mail sent to ${inv.vendor_email}`]
    );
  }

  return {
    invoiceId,
    vendorEmail: inv.vendor_email,
    portalUrl,
    mailSkipped: Boolean(mailResult?.skipped),
    message: mailResult?.skipped
      ? `Invoice link ready (email send is disabled). Vendor: ${inv.vendor_email}`
      : `Invoice request mailed to ${inv.vendor_email}`,
  };
}

/** Public: load invoice shell by token */
export async function getInvoiceByToken(token) {
  const clean = String(token || '').trim();
  if (!clean) throw new Error('Invalid link');
  const [rows] = await pool.query(
    `SELECT i.*, po.po_number, po.vendor_name, po.vendor_email, po.payment_terms,
            po.grand_total, po.entity, g.grn_number, pr.pr_number, pr.title AS pr_title
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE i.vendor_invoice_token = ?
     LIMIT 1`,
    [clean]
  );
  if (!rows.length) throw new Error('Invalid or expired invoice link');
  const inv = rows[0];
  const canSubmit = ['awaiting_upload', 'on_hold', 'discrepancy'].includes(inv.status);
  const ledger = await loadPoLedger(inv.po_id);
  const expected = expectedFor(ledger, inv);
  return {
    invoiceId: inv.id,
    invoiceNumber: inv.invoice_number || '',
    poNumber: inv.po_number,
    grnNumber: inv.grn_number || '',
    prNumber: inv.pr_number || '',
    prTitle: inv.pr_title || '',
    vendorName: inv.vendor_name || '',
    vendorEmail: inv.vendor_email || '',
    paymentTerms: inv.payment_terms || '',
    amount: expected,
    taxAmount: gstIn(ledger, expected),
    creditDays: creditDays(inv.payment_terms),
    /** Part of the PO only: one of several deliveries or invoices. */
    partOfPo: expected < ledger.total - 1,
    stageLabel: ledger.plan.find((s) => s.id === inv.stage_id)?.label || '',
    dueDate: inv.due_date ? formatDate(inv.due_date) : '',
    status: INVOICE_STATUS_UI[inv.status] || inv.status,
    statusRaw: inv.status,
    canSubmit,
    alreadySubmitted: Boolean(inv.invoice_file_path) && inv.status !== 'awaiting_upload',
  };
}

/** Public: vendor submits invoice via emailed link */
export async function submitInvoiceByToken(token, body = {}) {
  const clean = String(token || '').trim();
  const [rows] = await pool.query(
    `SELECT * FROM invoices WHERE vendor_invoice_token = ? LIMIT 1`,
    [clean]
  );
  if (!rows.length) throw new Error('Invalid or expired invoice link');
  const inv = rows[0];
  if (!['awaiting_upload', 'on_hold', 'discrepancy'].includes(inv.status)) {
    throw new Error('Invoice already submitted or locked');
  }

  return uploadInvoiceDocument(
    { id: null, name: inv.vendor_name || 'Vendor', role: 'Vendor' },
    inv.id,
    { ...body, mode: 'email' },
    { viaVendorLink: true }
  );
}

export async function resolveGrnLineAttachmentFile(attachmentId) {
  const id = Number(attachmentId);
  if (!id) return null;
  let rows;
  try {
    [rows] = await pool.query(
      `SELECT file_name, file_path, mime_type FROM grn_line_attachments WHERE id = ?`,
      [id]
    );
  } catch (err) {
    if (String(err?.code || '') === 'ER_NO_SUCH_TABLE') return null;
    throw err;
  }
  if (!rows.length || !rows[0].file_path) return null;
  const fileName = rows[0].file_name || 'grn-attachment';
  const stored = String(rows[0].file_path).replace(/\\/g, '/');
  const base = path.basename(stored);
  const diskCandidates = [
    path.isAbsolute(stored) ? stored : null,
    path.join(GRN_DIR, stored),
    path.join(GRN_DIR, base),
  ].filter(Boolean);
  for (const fullPath of diskCandidates) {
    if (fs.existsSync(fullPath)) return { fullPath, fileName, buffer: null };
  }
  if (gcsEnabled()) {
    const keys = [...new Set([gcsFolderSafe(stored, 'grn-attachments'), `grn-attachments/${base}`, stored, base])];
    for (const key of keys) {
      const buf = await downloadFromGcs(key);
      if (buf?.length) return { fullPath: null, fileName, buffer: buf };
    }
  }
  return null;
}

export async function resolveInvoiceFile(invoiceId) {
  const [rows] = await pool.query(
    `SELECT invoice_file_name AS name, invoice_file_path AS path FROM invoices WHERE id = ?`,
    [invoiceId]
  );
  return resolveAccountsFile(rows[0], INVOICE_DIR, 'invoice.pdf');
}

/** Proof of one payment, or of the latest one on the invoice. */
export async function resolvePaymentReceiptFile(invoiceId, paymentId = null) {
  const [rows] = await pool.query(
    `SELECT receipt_file_name AS name, receipt_file_path AS path FROM payments
     WHERE invoice_id = ?${paymentId ? ' AND id = ?' : ''} ORDER BY id DESC LIMIT 1`,
    paymentId ? [invoiceId, paymentId] : [invoiceId]
  );
  return resolveAccountsFile(rows[0], PAYMENT_DIR, 'payment-receipt.pdf');
}

/** Find a stored file on disk, else in cloud storage (both kinds live in its `invoices` folder). */
export async function resolveAccountsFile(file, dir, fallbackName) {
  if (!file?.path) return null;
  const fileName = file.name || fallbackName;
  const stored = String(file.path).replace(/\\/g, '/');
  const base = path.basename(stored);
  const diskCandidates = [
    path.isAbsolute(stored) ? stored : null,
    path.join(dir, stored),
    path.join(dir, base),
  ].filter(Boolean);
  for (const fullPath of diskCandidates) {
    if (fs.existsSync(fullPath)) return { fullPath, fileName, buffer: null };
  }
  if (gcsEnabled()) {
    const keys = [
      ...new Set([
        gcsFolderSafe(stored, 'invoices'),
        `invoices/${base}`,
        stored.startsWith('invoices/') ? stored : null,
        stored,
        base,
      ].filter(Boolean)),
    ];
    for (const key of keys) {
      const buf = await downloadFromGcs(key);
      if (buf?.length) return { fullPath: null, fileName, buffer: buf };
    }
  }
  return null;
}

function gcsFolderSafe(stored, folder) {
  const cleaned = String(stored || '').replace(/^\/+/, '');
  if (cleaned.startsWith(`${folder}/`)) return cleaned;
  return `${folder}/${path.basename(cleaned)}`;
}

/** Compact GRN + invoice snapshot for Track PO expand (finished-flow tabs). */
export async function getPoFulfillmentSummary(poId) {
  const id = Number(poId);
  if (!id) return { grn: null, invoice: null, ledger: null };

  const [grnRows] = await pool.query(
    `SELECT g.*, po.po_number, po.vendor_name
     FROM grn_headers g
     JOIN purchase_orders po ON po.id = g.po_id
     WHERE g.po_id = ?
     ORDER BY g.status = 'cancelled', g.id DESC
     LIMIT 1`,
    [id]
  );

  let grn = null;
  if (grnRows.length) {
    const row = grnRows[0];
    const [lines] = await pool.query(
      `SELECT * FROM grn_line_items WHERE grn_id = ? ORDER BY id ASC`,
      [row.id]
    );
    const attMap = await loadAttachmentsByLineIds(lines.map((li) => li.id));
    const statusRaw = String(row.status || '');
    // Always expose a GRN header once it exists so PO/WO expand keeps the GRN tab
    // after the PO moves from GRN completed into invoice entry / accounts / paid.
    grn = {
      id: row.id,
      grnNumber: row.grn_number,
      poId: row.po_id,
      poNumber: row.po_number,
      vendor: row.vendor_name || '',
      status: GRN_STATUS_UI[statusRaw] || statusRaw,
      statusRaw,
      receivedDate: row.receipt_date ? formatDate(row.receipt_date) : null,
      receivedBy: row.received_by || '',
      inspectedBy: row.inspected_by || '',
      remarks: row.remarks || '',
      receivedValue: Number(row.received_value) || 0,
      lineItems: lines.map((li) => ({
        id: String(li.id),
        description: li.description,
        orderedQty: Number(li.ordered_qty) || 0,
        receivedQty: Number(li.received_qty) || 0,
        unitPrice: Number(li.unit_price) || 0,
        total: Number(li.line_total) || 0,
        condition: li.condition_label || 'Good',
        rejectedQty: Number(li.rejected_qty) || 0,
        returnedQty: Number(li.returned_qty) || 0,
        batchNumber: li.batch_number || '',
        expiryDate: li.expiry_date ? formatDate(li.expiry_date) : '',
        remarks: li.remarks || '',
        attachments: attMap[String(li.id)] || [],
      })),
    };
  }

  const [invRows] = await pool.query(
    `SELECT i.*, po.po_number, po.vendor_name, po.vendor_email, g.grn_number
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     WHERE i.po_id = ?
     ORDER BY i.id DESC
     LIMIT 1`,
    [id]
  );

  let invoice = null;
  if (invRows.length) {
    const row = invRows[0];
    const statusRaw = String(row.status || '');
    const hasFile = Boolean(row.invoice_file_path);
    // Include awaiting_upload so the Invoice tab appears as soon as GRN creates the base invoice.
    const finished =
      hasFile ||
      [
        'awaiting_upload',
        'pending_verification',
        'pending_manager_approval',
        'approved_for_payment',
        'on_hold',
        'discrepancy',
        'paid',
        'rejected',
      ].includes(statusRaw);
    if (finished) {
      invoice = {
        id: row.id,
        invoiceNumber: row.invoice_number || `DRAFT-${row.id}`,
        invoiceDate: row.invoice_date ? formatDate(row.invoice_date) : '',
        submittedDate: row.submitted_at ? formatDateTime(row.submitted_at) : formatDateTime(row.created_at),
        vendor: row.vendor_name || '',
        vendorEmail: row.vendor_email || '',
        poId: row.po_id,
        poNumber: row.po_number,
        grnNumber: row.grn_number || '',
        status: INVOICE_STATUS_UI[statusRaw] || statusRaw,
        statusRaw,
        invoiceSubtotal: Number(row.invoice_subtotal) || 0,
        invoiceGST: Number(row.invoice_tax) || 0,
        invoiceGrandTotal: Number(row.invoice_grand_total) || Number(row.po_grand_total) || 0,
        invoiceFileName: row.invoice_file_name || null,
        hasInvoiceFile: hasFile,
        vendorInvoiceMode: row.vendor_invoice_mode || null,
        accountsRemarks: row.accounts_remarks || '',
      };
    }
  }

  const ledger = (await loadPoLedgers([id])).get(id) || null;
  return { grn, invoice, ledger: ledger?.grns.length || ledger?.invoices.length || ledger?.plan.length ? ledger : null };
}
