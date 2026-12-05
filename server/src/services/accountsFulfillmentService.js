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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_ROOT = path.resolve(__dirname, '../../uploads');
const INVOICE_DIR = path.join(UPLOAD_ROOT, 'invoices');
const PAYMENT_DIR = path.join(UPLOAD_ROOT, 'payments');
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
  rejected: 'Discrepancy',
};

const GRN_STATUS_UI = {
  draft: 'Pending Receipt',
  submitted: 'Fully Received',
  fully_received: 'Fully Received',
  partially_received: 'Partially Received',
  rejected: 'Quality Rejected',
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

function parseHistory(raw) {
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

async function saveBase64File(dir, prefix, fileName, fileData, gcsFolder) {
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

async function nextDocNumber(prefix, table, column) {
  const year = new Date().getFullYear();
  const like = `${prefix}-${year}-%`;
  const [rows] = await pool.query(
    `SELECT ${column} AS num FROM ${table} WHERE ${column} LIKE ? ORDER BY id DESC LIMIT 1`,
    [like]
  );
  let seq = 1;
  if (rows[0]?.num) {
    const parts = String(rows[0].num).split('-');
    const last = Number(parts[parts.length - 1]) || 0;
    seq = last + 1;
  }
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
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

function roundQty(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** Statuses where more goods can still be receipted against open quantity. */
const GRN_RECEIPT_STATUSES = new Set([
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
]);

/** Statuses where more invoices can be added until the PO amount is fully billed. */
const INVOICE_OPEN_STATUSES = new Set([
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
]);

async function receivedQtyByPoLine(poId, db = pool) {
  const [rows] = await db.query(
    `SELECT gli.po_line_item_id, COALESCE(SUM(gli.received_qty), 0) AS received
     FROM grn_line_items gli
     JOIN grn_headers g ON g.id = gli.grn_id
     WHERE g.po_id = ? AND g.status <> 'rejected' AND gli.po_line_item_id IS NOT NULL
     GROUP BY gli.po_line_item_id`,
    [poId]
  );
  const map = new Map();
  for (const row of rows) map.set(Number(row.po_line_item_id), roundQty(row.received));
  return map;
}

async function billedInvoiceTotal(poId, excludeInvoiceId = null, db = pool) {
  const params = [poId];
  let extra = '';
  if (excludeInvoiceId) {
    extra = ' AND id <> ?';
    params.push(excludeInvoiceId);
  }
  const [rows] = await db.query(
    `SELECT COALESCE(SUM(invoice_grand_total), 0) AS billed
     FROM invoices
     WHERE po_id = ?
       AND status NOT IN ('rejected', 'awaiting_upload')${extra}`,
    params
  );
  return roundMoney(rows[0]?.billed);
}

/**
 * Invoiceable amount tracks GRN progress: partial receipts unlock proportional PO grand total;
 * only when every line qty is fully received (or WO) can the full PO amount be invoiced.
 */
async function invoiceBillableCap(poId, po, db = pool) {
  const poTotal = roundMoney(po.grand_total ?? po.po_grand_total);
  if (String(po.purchase_type || '') === 'work_order') return poTotal;
  const [lines] = await db.query(
    `SELECT id, quantity, unit_price FROM po_line_items WHERE po_id = ?`,
    [poId]
  );
  if (!lines.length) return 0;
  const receivedMap = await receivedQtyByPoLine(poId, db);
  let orderedVal = 0;
  let receivedVal = 0;
  let qtyOpen = false;
  for (const li of lines) {
    const ordered = roundQty(li.quantity);
    const price = Number(li.unit_price) || 0;
    const got = Math.min(ordered, receivedMap.get(Number(li.id)) || 0);
    if (ordered - got > 0.0001) qtyOpen = true;
    orderedVal += ordered * price;
    receivedVal += got * price;
  }
  if (!qtyOpen) return poTotal;
  if (orderedVal <= 0) return 0;
  if (receivedVal <= 0) return 0;
  return roundMoney(Math.min(poTotal, poTotal * (receivedVal / orderedVal)));
}

async function paidAgainstInvoice(invoiceId, db = pool) {
  const [rows] = await db.query(
    `SELECT COALESCE(SUM(amount_paid), 0) AS paid FROM payments WHERE invoice_id = ?`,
    [invoiceId]
  );
  return roundMoney(rows[0]?.paid);
}

/** Drop legacy no-file shells so they never block multi-invoice or clutter the list. */
async function purgePlaceholderInvoices(poId, db = pool) {
  await db.query(
    `DELETE FROM invoices
     WHERE po_id = ?
       AND status = 'awaiting_upload'
       AND (invoice_file_path IS NULL OR invoice_file_path = '')`,
    [poId]
  );
}

function assertInvoiceWithinCap(billableCap, billed, incoming, { poTotal = null, receivedHint = null } = {}) {
  const amount = roundMoney(incoming);
  if (!(amount > 0)) throw new Error('Invoice amount must be greater than 0');
  const cap = roundMoney(billableCap);
  const used = roundMoney(billed);
  const remaining = roundMoney(cap - used);
  if (amount - remaining > 0.5) {
    const poPart =
      poTotal != null
        ? ` PO ₹${roundMoney(poTotal).toFixed(2)}.`
        : '';
    const grnPart =
      receivedHint != null
        ? ` Goods received so far unlock ₹${roundMoney(receivedHint).toFixed(2)}.`
        : '';
    throw new Error(
      `Invoice ₹${amount.toFixed(2)} exceeds the open invoiceable amount ₹${Math.max(0, remaining).toFixed(2)} (unlocked ₹${cap.toFixed(2)}, already invoiced ₹${used.toFixed(2)}).${grnPart}${poPart} Raise more GRN to unlock the rest.`
    );
  }
  return { amount, remaining: roundMoney(remaining - amount), cap, used };
}

function assertInvoiceWithinPo(poTotal, billed, incoming) {
  return assertInvoiceWithinCap(poTotal, billed, incoming, { poTotal });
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

function mapInvoiceRow(row, lineItems = [], payment = null, relatedFiles = null, paymentMeta = null) {
  const history = parseHistory(row.approval_history);
  const isSass = isSassPurchaseType(row.purchase_type);
  const invoiceGrand = Number(row.invoice_grand_total) || Number(row.po_grand_total) || 0;
  const totalPaid = roundMoney(paymentMeta?.totalPaid ?? (payment ? Number(payment.amount_paid) || 0 : 0));
  const amountDue = roundMoney(Math.max(0, invoiceGrand - totalPaid));
  const poMatch = invoiceGrand > 0
    ? Math.abs(invoiceGrand - Number(row.po_grand_total)) < 1
    : true;
  const grnMatch = isSass
    ? true
    : Number(row.grn_received_value) > 0
      ? Number(row.grn_received_value) <= Number(row.po_grand_total) + 1
      : true;
  const prAttachments = relatedFiles?.prAttachments || [];
  const quotationFiles = relatedFiles?.quotationFiles || [];
  const paymentStatus =
    row.status === 'paid' || amountDue <= 0.5
      ? 'Paid'
      : row.status === 'approved_for_payment'
        ? totalPaid > 0
          ? 'Pending Payment'
          : 'Pending Payment'
        : undefined;

  return {
    id: row.id,
    invoiceNumber: row.invoice_number || `DRAFT-${row.id}`,
    invoiceDate: row.invoice_date ? formatDate(row.invoice_date) : '',
    submittedDate: row.submitted_at ? formatDateTime(row.submitted_at) : formatDateTime(row.created_at),
    dueDate: row.due_date ? formatDate(row.due_date) : '',
    vendor: row.vendor_name || '',
    vendorEmail: row.vendor_email || '',
    vendorGSTIN: '',
    vendorAddress: '',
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
    invoiceGrandTotal: invoiceGrand,
    poGrandTotal: Number(row.po_grand_total) || 0,
    grnReceivedValue: Number(row.grn_received_value) || 0,
    totalPaid,
    amountDue,
    payments: paymentMeta?.payments || [],
    matchStatus: {
      poMatch,
      grnMatch,
      priceMatch: poMatch,
      overallMatch: poMatch && grnMatch,
    },
    discrepancies: poMatch ? [] : ['Invoice amount differs from PO total'],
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
    paymentStatus,
    paymentDetails: payment
      ? {
          paymentDate: payment.payment_date ? formatDate(payment.payment_date) : '',
          paymentMode: payment.payment_mode,
          bankAccount: payment.bank_account || '',
          utrReference: payment.utr_reference || '',
          amountPaid: Number(payment.amount_paid) || 0,
          remarks: payment.remarks || '',
          receiptFileName: payment.receipt_file_name || '',
          uploadedBy: payment.uploaded_by_name || '',
          uploadedDate: payment.created_at ? formatDateTime(payment.created_at) : '',
        }
      : undefined,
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
       AND po.status IN ('awaiting_grn', 'grn_completed', 'invoice_entry', 'pending_accounts_approval', 'approved_for_payment')`;

  if (user?.role === 'Requester') {
    sql += ` AND pr.requester_id = ?`;
    params.push(user.id);
  }

  sql += ` ORDER BY po.updated_at DESC, po.id DESC`;

  const [rows] = await pool.query(sql, params);

  const result = [];
  for (const row of rows) {
    const [lineItems] = await pool.query(
      `SELECT id, item_name, description, quantity, unit, unit_price, total
       FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
      [row.id]
    );
    const receivedMap = await receivedQtyByPoLine(row.id);
    const mappedLines = lineItems.map((li, idx) => {
      const qty = roundQty(li.quantity);
      const already = receivedMap.get(Number(li.id)) || 0;
      const pendingQty = roundQty(Math.max(0, qty - already));
      const unitPrice = Number(li.unit_price) || 0;
      return {
        id: String(li.id || idx + 1),
        poLineItemId: li.id,
        description: String(li.item_name || li.description || `Item ${idx + 1}`),
        unit: li.unit || 'Nos',
        orderedQty: qty,
        receivedQty: already,
        pendingQty,
        unitPrice,
        total: Number(li.total) || qty * unitPrice,
        condition: 'Pending Inspection',
      };
    });
    if (!mappedLines.some((li) => li.pendingQty > 0.0001)) continue;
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
      awaitingEntry: true,
      lineItems: mappedLines,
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
            po.expected_delivery_date, pr.pr_number, pr.title AS pr_title,
            d.name AS department_name, u.name AS requester_name
     FROM grn_headers g
     JOIN purchase_orders po ON po.id = g.po_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE 1=1`;

  if (user?.role === 'Requester') {
    sql += ` AND pr.requester_id = ?`;
    params.push(user.id);
  }

  sql += ` ORDER BY g.id DESC`;

  const [rows] = await pool.query(sql, params);

  const result = [];
  for (const row of rows) {
    const [lines] = await pool.query(
      `SELECT * FROM grn_line_items WHERE grn_id = ? ORDER BY id ASC`,
      [row.id]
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
      receivedDate: row.receipt_date ? formatDate(row.receipt_date) : null,
      deliveryAddress: row.delivery_address || '',
      paymentTerms: row.payment_terms || '',
      subtotal: Number(row.subtotal) || 0,
      gstPercentage: Number(row.gst_percentage) || 18,
      taxAmount: Number(row.tax_amount) || 0,
      grandTotal: Number(row.grand_total) || 0,
      receivedValue: Number(row.received_value) || 0,
      status: GRN_STATUS_UI[row.status] || row.status,
      statusRaw: row.status,
      receivedBy: row.received_by,
      inspectedBy: row.inspected_by,
      remarks: row.remarks || '',
      awaitingEntry: false,
      lineItems: lines.map((li) => ({
        id: String(li.id),
        description: li.description,
        orderedQty: Number(li.ordered_qty) || 0,
        receivedQty: Number(li.received_qty) || 0,
        pendingQty: Math.max(0, Number(li.ordered_qty) - Number(li.received_qty)),
        unitPrice: Number(li.unit_price) || 0,
        total: Number(li.line_total) || 0,
        condition: li.condition_label || 'Good',
        attachments: attMap[String(li.id)] || [],
      })),
      receiptHistory: [
        {
          action: 'GRN Submitted',
          performedBy: row.received_by || 'Store',
          role: 'SCM / Store',
          date: formatDateTime(row.created_at),
          notes: row.remarks || 'Goods received — invoice base entry created',
        },
      ],
    });
  }
  return result;
}

/**
 * Record one goods receipt. A PO stays open for more GRNs until every line's received qty matches the ordered qty.
 */
export async function submitGrn(user, body) {
  const poId = Number(body.poId);
  if (!poId) throw new Error('poId is required');

  const { po, lineItems } = await loadPoBundle(poId);
  if (po.purchase_type === 'work_order') {
    throw new Error('GRN applies to Purchase Orders only — Work Orders skip GRN');
  }
  if (!GRN_RECEIPT_STATUSES.has(String(po.status || ''))) {
    throw new Error('PO is not open for GRN');
  }

  const items = Array.isArray(body.lineItems) ? body.lineItems : [];
  if (!items.length) throw new Error('At least one line item is required');

  const poLineById = new Map(lineItems.map((li) => [Number(li.id), li]));
  const alreadyReceived = await receivedQtyByPoLine(poId);
  let receivedValue = 0;
  let totalReceived = 0;
  const byLine = new Map();
  for (const item of items) {
    const poLineId = Number(item.poLineItemId || item.id) || 0;
    const poLine = poLineById.get(poLineId);
    if (!poLine) throw new Error('GRN line does not match a PO line');
    const ordered = roundQty(poLine.quantity);
    const already = alreadyReceived.get(poLineId) || 0;
    const openQty = roundQty(Math.max(0, ordered - already));
    const received = roundQty(item.receivedQty);
    if (received < 0) throw new Error('Received qty cannot be negative');
    const prev = byLine.get(poLineId);
    const nextReceived = roundQty((prev?.received || 0) + received);
    if (nextReceived - openQty > 0.0001) {
      const label = String(poLine.item_name || poLine.description || 'line').slice(0, 80);
      throw new Error(
        `Received qty for "${label}" exceeds open qty (${nextReceived} > ${openQty}). Already received ${already} of ${ordered}.`
      );
    }
    const unitPrice = Number(poLine.unit_price) || Number(item.unitPrice) || 0;
    if (prev) {
      prev.received = nextReceived;
      if (Array.isArray(item.attachments) && item.attachments.length) {
        prev.attachments = [...(prev.attachments || []), ...item.attachments];
      }
    } else {
      byLine.set(poLineId, {
        poLineId,
        description: String(poLine.item_name || poLine.description || item.description || 'Item'),
        ordered,
        received,
        unitPrice,
        condition: item.condition || 'Good',
        attachments: item.attachments,
      });
    }
  }
  const normalized = [...byLine.values()];
  for (const item of normalized) {
    totalReceived += item.received;
    receivedValue += item.received * item.unitPrice;
  }
  if (totalReceived <= 0) throw new Error('Enter a received quantity on at least one line');
  receivedValue = roundMoney(receivedValue);

  let stillOpen = false;
  for (const li of lineItems) {
    const ordered = roundQty(li.quantity);
    const already = alreadyReceived.get(Number(li.id)) || 0;
    const thisReceipt = normalized.find((n) => n.poLineId === Number(li.id));
    const next = roundQty(already + (thisReceipt?.received || 0));
    if (ordered - next > 0.0001) stillOpen = true;
  }
  const grnStatus = stillOpen ? 'partially_received' : 'fully_received';

  const grnNumber = body.grnNumber?.trim() || (await nextDocNumber('GRN', 'grn_headers', 'grn_number'));
  const receiptDate = body.receivedDate || new Date().toISOString().slice(0, 10);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [grnResult] = await conn.query(
      `INSERT INTO grn_headers
       (grn_number, po_id, pr_id, status, receipt_date, received_by, inspected_by,
        location, challan_number, remarks, received_value, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        grnNumber,
        poId,
        po.pr_id || null,
        grnStatus === 'draft' ? 'submitted' : grnStatus,
        receiptDate,
        body.receivedBy || user.name,
        body.inspectedBy || null,
        body.location || null,
        body.challanNumber || null,
        body.remarks || null,
        receivedValue,
        user.id,
      ]
    );
    const grnId = grnResult.insertId;

    for (const item of normalized) {
      if (item.received <= 0) continue;
      const [lineResult] = await conn.query(
        `INSERT INTO grn_line_items
         (grn_id, po_line_item_id, description, ordered_qty, received_qty, unit_price, line_total, condition_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          grnId,
          item.poLineId,
          item.description,
          item.ordered,
          item.received,
          item.unitPrice,
          roundMoney(item.received * item.unitPrice),
          item.condition || 'Good',
        ]
      );
      await saveGrnLineAttachments(conn, lineResult.insertId, item.attachments);
    }

    const earlyReceipt = po.status === 'awaiting_grn' || po.status === 'grn_completed';
    let poStatus = po.status;
    if (!stillOpen && earlyReceipt) {
      poStatus = 'invoice_entry';
      await conn.query(
        `UPDATE purchase_orders SET status = 'invoice_entry', updated_at = NOW() WHERE id = ?`,
        [poId]
      );
    } else if (stillOpen && po.status === 'grn_completed') {
      poStatus = 'awaiting_grn';
      await conn.query(
        `UPDATE purchase_orders SET status = 'awaiting_grn', updated_at = NOW() WHERE id = ?`,
        [poId]
      );
    }

    if (po.pr_id) {
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'GRN_SUBMITTED', ?, 'verified', ?)`,
        [
          po.pr_id,
          user.id,
          stillOpen
            ? `GRN ${grnNumber} partial receipt — open quantity remains`
            : `GRN ${grnNumber} completed the PO quantity — open for invoices`,
        ]
      );
    }

    await conn.commit();

    return {
      grnId,
      grnNumber,
      poId,
      poNumber: po.po_number,
      poStatus,
      fullyReceived: !stillOpen,
      message: stillOpen
        ? `GRN ${grnNumber} saved. Open quantity remains — raise another GRN until the PO quantity is complete.`
        : `GRN ${grnNumber} saved. PO quantity is complete — invoices can be uploaded until the PO amount is complete.`,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function listOpenInvoicePos(user = null) {
  const params = [];
  let sql = `
    SELECT po.id, po.po_number, po.vendor_name, po.grand_total, po.status, po.purchase_type,
           pr.pr_number, pr.requester_id
     FROM purchase_orders po
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE po.status IN ('awaiting_grn', 'grn_completed', 'invoice_entry', 'pending_accounts_approval', 'approved_for_payment')
       AND COALESCE(po.purchase_type, 'purchase_order') <> 'sass'`;
  if (user?.role === 'Requester') {
    sql += ` AND pr.requester_id = ?`;
    params.push(user.id);
  }
  sql += ` ORDER BY po.updated_at DESC, po.id DESC LIMIT 200`;
  const [rows] = await pool.query(sql, params);
  const result = [];
  for (const row of rows) {
    await purgePlaceholderInvoices(row.id);
    const billed = await billedInvoiceTotal(row.id);
    const poTotal = roundMoney(row.grand_total);
    const unlocked = await invoiceBillableCap(row.id, row);
    const remaining = roundMoney(unlocked - billed);
    if (remaining <= 0.5) continue;
    result.push({
      poId: row.id,
      poNumber: row.po_number,
      prNumber: row.pr_number || '',
      vendorName: row.vendor_name || '',
      status: row.status,
      purchaseType: row.purchase_type || 'purchase_order',
      poGrandTotal: poTotal,
      unlockedAmount: unlocked,
      invoicedAmount: billed,
      remainingAmount: remaining,
    });
  }
  return result;
}

export async function createPoInvoice(user, body = {}) {
  const poId = Number(body.poId);
  if (!poId) throw new Error('poId is required');
  const { po } = await loadPoBundle(poId);
  await assertInvoiceEntryAccess(user, poId);
  if (isSassPurchaseType(po.purchase_type)) {
    throw new Error('Cloud subscription invoices use the subscription invoice step');
  }
  if (!INVOICE_OPEN_STATUSES.has(String(po.status || ''))) {
    throw new Error('This PO is not open for another invoice');
  }
  const invoiceNumber = String(body.invoiceNumber || '').trim();
  if (!invoiceNumber) throw new Error('Invoice number is required');
  if (!body.fileName || !body.fileData) throw new Error('Invoice file is required');

  await purgePlaceholderInvoices(poId);
  const subtotal = roundMoney(body.invoiceSubtotal);
  const tax = roundMoney(body.invoiceTax);
  const grand = roundMoney(body.invoiceGrandTotal) || roundMoney(subtotal + tax);
  const billed = await billedInvoiceTotal(poId);
  const unlocked = await invoiceBillableCap(poId, po);
  const checked = assertInvoiceWithinCap(unlocked, billed, grand, {
    poTotal: po.grand_total,
    receivedHint: unlocked,
  });

  const history = [
    {
      action: 'Invoice uploaded',
      performedBy: user?.name || 'User',
      role: user?.grantedFromRole || user?.role || '',
      date: formatDateTime(new Date()),
      notes: body.remarks || `Invoice ${invoiceNumber}`,
    },
  ];

  const [result] = await pool.query(
    `INSERT INTO invoices
     (invoice_number, po_id, grn_id, pr_id, status, vendor_name, invoice_date, due_date,
      invoice_subtotal, invoice_tax, invoice_grand_total, po_grand_total, grn_received_value,
      approval_history, created_by, submitted_at, vendor_invoice_mode)
     VALUES (?, ?, NULL, ?, 'pending_verification', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NOW(), 'manual')`,
    [
      invoiceNumber,
      poId,
      po.pr_id || null,
      po.vendor_name,
      body.invoiceDate || new Date().toISOString().slice(0, 10),
      body.dueDate || null,
      subtotal || grand,
      tax,
      checked.amount,
      roundMoney(po.grand_total),
      JSON.stringify(history),
      user?.id || null,
    ]
  );
  const invoiceId = result.insertId;
  let fileName = '';
  let filePath = '';
  try {
    const saved = await saveBase64File(
      INVOICE_DIR,
      `inv_${invoiceId}`,
      body.fileName,
      body.fileData,
      'invoices'
    );
    fileName = saved.fileName;
    filePath = saved.filePath;
    await pool.query(
      `UPDATE invoices SET invoice_file_name = ?, invoice_file_path = ?, updated_at = NOW() WHERE id = ?`,
      [fileName, filePath, invoiceId]
    );
  } catch (err) {
    await pool.query(`DELETE FROM invoices WHERE id = ?`, [invoiceId]);
    throw err;
  }

  if (['awaiting_grn', 'grn_completed'].includes(String(po.status || ''))) {
    await pool.query(
      `UPDATE purchase_orders SET status = 'invoice_entry', updated_at = NOW() WHERE id = ?`,
      [poId]
    );
  }

  const invoice = await getInvoiceById(invoiceId);
  const remaining = checked.remaining;
  return {
    ...invoice,
    remainingAmount: remaining,
    message:
      remaining <= 0.5
        ? `Invoice ${invoiceNumber} saved. Unlocked GRN value is fully invoiced — raise more GRN to unlock the rest of the PO.`
        : `Invoice ${invoiceNumber} saved. ₹${remaining.toFixed(2)} still open against goods received so far.`,
  };
}

export async function listInvoices(user, { forPayment = false } = {}) {
  let statusFilter = '';
  const params = [];
  if (forPayment) {
    statusFilter = `AND i.status IN ('approved_for_payment', 'paid')`;
  } else if (user.role === 'Accounts Manager') {
    statusFilter = `AND i.status IN ('pending_verification', 'pending_manager_approval', 'approved_for_payment', 'on_hold', 'discrepancy', 'paid')`;
  }

  let requesterFilter = '';
  if (user.role === 'Requester') {
    requesterFilter = ` AND pr.requester_id = ?`;
    params.push(user.id);
  }

  // Hide legacy awaiting_upload shells with no file (purged on next invoice create too).
  const placeholderFilter = ` AND NOT (i.status = 'awaiting_upload' AND (i.invoice_file_path IS NULL OR i.invoice_file_path = ''))`;

  const [rows] = await pool.query(
    `SELECT i.*, po.po_number, po.vendor_email, po.payment_terms, po.status AS po_status,
            po.purchase_type, po.pr_id AS po_pr_id,
            g.grn_number, pr.id AS pr_record_id, pr.pr_number, pr.title AS pr_title,
            d.name AS department_name, u.name AS requester_name
     FROM invoices i
     JOIN purchase_orders po ON po.id = i.po_id
     LEFT JOIN grn_headers g ON g.id = i.grn_id
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     LEFT JOIN departments d ON d.id = pr.department_id
     LEFT JOIN users u ON u.id = pr.requester_id
     WHERE 1=1 ${statusFilter}${requesterFilter}${placeholderFilter}
     ORDER BY i.id DESC`,
    params
  );

  const result = [];
  for (const row of rows) {
    const [poLines] = await pool.query(
      `SELECT id, item_name, description, quantity, unit_price, total
       FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
      [row.po_id]
    );
    const [grnLines] = row.grn_id
      ? await pool.query(
          `SELECT description, ordered_qty, received_qty, unit_price, line_total
           FROM grn_line_items WHERE grn_id = ? ORDER BY id ASC`,
          [row.grn_id]
        )
      : [[]];

    const lineItems = poLines.map((li, idx) => {
      const grn = grnLines[idx] || {};
      const poQty = Number(li.quantity) || 0;
      const poUnit = Number(li.unit_price) || 0;
      const poTotal = Number(li.total) || poQty * poUnit;
      const grnQty = Number(grn.received_qty) || 0;
      return {
        id: String(li.id),
        description: String(li.item_name || li.description || `Item ${idx + 1}`),
        invoicedQty: poQty,
        invoicedUnitPrice: poUnit,
        invoicedTotal: poTotal,
        poQty,
        poUnitPrice: poUnit,
        poTotal,
        grnQty,
        qtyMatch: grnQty >= poQty || grnQty > 0,
        priceMatch: true,
        grnMatch: grnQty > 0,
      };
    });

    let payment = null;
    let paymentMeta = { totalPaid: 0, payments: [] };
    if (row.status === 'paid' || row.status === 'approved_for_payment') {
      const [payRows] = await pool.query(
        `SELECT p.*, u.name AS uploaded_by_name
         FROM payments p
         LEFT JOIN users u ON u.id = p.uploaded_by
         WHERE p.invoice_id = ?
         ORDER BY p.id ASC`,
        [row.id]
      );
      payment = payRows.length ? payRows[payRows.length - 1] : null;
      const totalPaid = roundMoney(
        payRows.reduce((sum, p) => sum + (Number(p.amount_paid) || 0), 0)
      );
      paymentMeta = {
        totalPaid,
        payments: payRows.map((p) => ({
          id: p.id,
          paymentDate: p.payment_date ? formatDate(p.payment_date) : '',
          paymentMode: p.payment_mode,
          utrReference: p.utr_reference || '',
          amountPaid: Number(p.amount_paid) || 0,
          remarks: p.remarks || '',
          uploadedBy: p.uploaded_by_name || '',
        })),
      };
    }

    const prRecordId = Number(row.pr_record_id || row.po_pr_id || row.pr_id) || 0;
    const relatedFiles = await loadInvoiceRelatedFiles(prRecordId);
    result.push(mapInvoiceRow(row, lineItems, payment, relatedFiles, paymentMeta));
  }
  return result;
}

export async function uploadInvoiceDocument(user, invoiceId, body) {
  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  await assertInvoiceEntryAccess(user, inv.po_id);
  if (!['awaiting_upload', 'pending_verification', 'on_hold', 'discrepancy'].includes(inv.status)) {
    throw new Error('Invoice cannot be updated in current status');
  }

  const invoiceNumber = String(body.invoiceNumber || '').trim();
  if (!invoiceNumber) throw new Error('Invoice number is required');
  if (!body.fileName || !body.fileData) throw new Error('Invoice file is required');

  const mode = body.mode === 'email' ? 'email' : 'manual';
  const { fileName, filePath } = await saveBase64File(INVOICE_DIR, `inv_${invoiceId}`, body.fileName, body.fileData, 'invoices');
  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: mode === 'manual' ? 'Manual invoice entry' : 'Invoice uploaded',
      performedBy: user?.name || 'Vendor',
      role: user?.grantedFromRole || user?.role || 'Vendor',
      date: formatDateTime(new Date()),
      notes: body.remarks || `Uploaded ${fileName}`,
    },
  ];

  const subtotal = Number(body.invoiceSubtotal ?? inv.invoice_subtotal) || 0;
  const tax = Number(body.invoiceTax ?? inv.invoice_tax) || 0;
  const grand = Number(body.invoiceGrandTotal) > 0
    ? Number(body.invoiceGrandTotal)
    : subtotal + tax || Number(inv.invoice_grand_total) || 0;
  const [poAmtRows] = await pool.query(
    `SELECT grand_total, purchase_type, subtotal FROM purchase_orders WHERE id = ?`,
    [inv.po_id]
  );
  const poRow = poAmtRows[0] || {};
  const poTotal = Number(poRow.grand_total) || Number(inv.po_grand_total) || 0;
  const billedOthers = await billedInvoiceTotal(inv.po_id, inv.id);
  const unlocked = await invoiceBillableCap(inv.po_id, { ...poRow, grand_total: poTotal });
  assertInvoiceWithinCap(unlocked, billedOthers, grand, {
    poTotal,
    receivedHint: unlocked,
  });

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
       status = 'pending_verification',
       submitted_at = NOW(),
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [
      invoiceNumber,
      body.invoiceDate || new Date().toISOString().slice(0, 10),
      body.dueDate || null,
      subtotal,
      tax,
      grand,
      fileName,
      filePath,
      mode,
      JSON.stringify(history),
      invoiceId,
    ]
  );

  await pool.query(
    `UPDATE purchase_orders SET status = 'invoice_entry', updated_at = NOW() WHERE id = ?`,
    [inv.po_id]
  );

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

  return getInvoiceById(invoiceId);
}

export async function verifyInvoice(user, invoiceId, { action, remarks }) {
  // hold / send_back / return are the same “send back for rework” path
  const normalized =
    action === 'send_back' || action === 'return' ? 'hold' : action;
  const allowed = ['approve', 'hold', 'reject'];
  if (!allowed.includes(normalized)) throw new Error('Invalid action');

  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  if (!['awaiting_upload', 'pending_verification', 'on_hold'].includes(inv.status)) {
    throw new Error('Invoice is not pending verification');
  }
  if (inv.status === 'awaiting_upload' && !inv.invoice_file_path) {
    throw new Error('Upload invoice document before verification');
  }

  let nextStatus = 'pending_manager_approval';
  let poStatus = 'pending_accounts_approval';
  let actionLabel = 'Approved';
  if (normalized === 'hold') {
    nextStatus = 'on_hold';
    poStatus = 'invoice_entry';
    actionLabel = 'Sent Back';
  } else if (normalized === 'reject') {
    nextStatus = 'discrepancy';
    poStatus = 'invoice_entry';
    actionLabel = 'Rejected';
  }

  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: actionLabel,
      performedBy: user.name,
      role: user.grantedFromRole || user.role,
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
  await pool.query(`UPDATE purchase_orders SET status = ?, updated_at = NOW() WHERE id = ?`, [
    poStatus,
    inv.po_id,
  ]);

  return getInvoiceById(invoiceId);
}

export async function managerApproveInvoice(user, invoiceId, { action = 'approve', remarks }) {
  if (!['Accounts Manager', 'Super Admin', 'SCM Manager'].includes(user.role)) {
    throw new Error('Only Accounts Manager can approve for payment');
  }

  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  if (inv.status !== 'pending_manager_approval') {
    throw new Error('Invoice is not pending manager approval');
  }

  const normalized =
    action === 'send_back' || action === 'return' || action === 'hold' ? 'send_back' : action;

  let nextStatus;
  let poStatus;
  let actionLabel;
  let stampManager = false;
  if (normalized === 'approve') {
    nextStatus = 'approved_for_payment';
    poStatus = 'approved_for_payment';
    actionLabel = 'Approved';
    stampManager = true;
  } else if (normalized === 'send_back') {
    nextStatus = 'pending_verification';
    poStatus = 'pending_accounts_approval';
    actionLabel = 'Sent Back';
  } else if (normalized === 'reject') {
    nextStatus = 'discrepancy';
    poStatus = 'invoice_entry';
    actionLabel = 'Rejected';
  } else {
    throw new Error('Invalid action');
  }

  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: actionLabel,
      performedBy: user.name,
      role: user.grantedFromRole || user.role,
      date: formatDateTime(new Date()),
      notes: remarks || '',
    },
  ];

  await pool.query(
    `UPDATE invoices SET
       status = ?,
       accounts_remarks = ?,
       manager_approved_by = CASE WHEN ? = 1 THEN ? ELSE manager_approved_by END,
       manager_approved_at = CASE WHEN ? = 1 THEN NOW() ELSE manager_approved_at END,
       approval_history = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [
      nextStatus,
      remarks || null,
      stampManager ? 1 : 0,
      user.id,
      stampManager ? 1 : 0,
      JSON.stringify(history),
      invoiceId,
    ]
  );
  await pool.query(`UPDATE purchase_orders SET status = ?, updated_at = NOW() WHERE id = ?`, [
    poStatus,
    inv.po_id,
  ]);

  return getInvoiceById(invoiceId);
}

export async function uploadPayment(user, invoiceId, body) {
  const [rows] = await pool.query(`SELECT * FROM invoices WHERE id = ?`, [invoiceId]);
  if (!rows.length) throw new Error('Invoice not found');
  const inv = rows[0];
  if (!['approved_for_payment', 'paid'].includes(String(inv.status || ''))) {
    throw new Error('Invoice must be approved for payment first');
  }

  const amount = roundMoney(body.amountPaid);
  if (!(amount > 0)) throw new Error('Payment amount is required');
  if (!body.utrReference?.trim()) throw new Error('UTR / reference is required');

  const alreadyPaid = await paidAgainstInvoice(invoiceId);
  const invoiceTotal = roundMoney(inv.invoice_grand_total);
  const openOnInvoice = roundMoney(invoiceTotal - alreadyPaid);
  if (openOnInvoice <= 0.5) {
    throw new Error('This invoice is already fully paid');
  }
  if (amount - openOnInvoice > 0.5) {
    throw new Error(
      `Payment ₹${amount.toFixed(2)} exceeds the open invoice balance ₹${openOnInvoice.toFixed(2)} (invoice ₹${invoiceTotal.toFixed(2)}, already paid ₹${alreadyPaid.toFixed(2)}).`
    );
  }
  const invoiceFullyPaid = roundMoney(openOnInvoice - amount) <= 0.5;

  const { fileName, filePath } = body.fileName && body.fileData
    ? await saveBase64File(PAYMENT_DIR, `pay_${invoiceId}`, body.fileName, body.fileData, 'invoices')
    : { fileName: null, filePath: null };

  const history = [
    ...parseHistory(inv.approval_history),
    {
      action: invoiceFullyPaid ? 'Payment completed' : 'Partial payment uploaded',
      performedBy: user.name,
      role: user.grantedFromRole || user.role,
      date: formatDateTime(new Date()),
      notes:
        body.remarks ||
        `UTR ${body.utrReference} · ₹${amount.toFixed(2)}${invoiceFullyPaid ? '' : ` · remaining ₹${roundMoney(openOnInvoice - amount).toFixed(2)}`}`,
    },
  ];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO payments
       (invoice_id, po_id, payment_date, payment_mode, bank_account, utr_reference,
        amount_paid, remarks, receipt_file_name, receipt_file_path, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceId,
        inv.po_id,
        body.paymentDate || new Date().toISOString().slice(0, 10),
        body.paymentMode || 'NEFT',
        body.bankAccount || null,
        body.utrReference.trim(),
        amount,
        body.remarks || null,
        fileName,
        filePath,
        user.id,
      ]
    );
    await conn.query(
      `UPDATE invoices SET status = ?, approval_history = ?, updated_at = NOW() WHERE id = ?`,
      [invoiceFullyPaid ? 'paid' : 'approved_for_payment', JSON.stringify(history), invoiceId]
    );

    const [paySumRows] = await conn.query(
      `SELECT COALESCE(SUM(p.amount_paid), 0) AS paid
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       WHERE i.po_id = ? AND i.status NOT IN ('rejected', 'awaiting_upload')`,
      [inv.po_id]
    );
    const [poAmt] = await conn.query(
      `SELECT grand_total, purchase_type FROM purchase_orders WHERE id = ?`,
      [inv.po_id]
    );
    const [poLines] = await conn.query(
      `SELECT id, quantity FROM po_line_items WHERE po_id = ?`,
      [inv.po_id]
    );
    const receivedMap = await receivedQtyByPoLine(inv.po_id, conn);
    const skipGrn = String(poAmt[0]?.purchase_type || '') === 'work_order';
    const qtyOpen =
      !skipGrn &&
      poLines.some((li) => {
        const ordered = roundQty(li.quantity);
        const got = receivedMap.get(Number(li.id)) || 0;
        return ordered - got > 0.0001;
      });
    const amountDone = roundMoney(paySumRows[0]?.paid) + 0.5 >= roundMoney(poAmt[0]?.grand_total);
    const nextPoStatus = amountDone && !qtyOpen ? 'paid' : qtyOpen ? 'awaiting_grn' : 'invoice_entry';
    await conn.query(`UPDATE purchase_orders SET status = ?, updated_at = NOW() WHERE id = ?`, [
      nextPoStatus,
      inv.po_id,
    ]);
    if (inv.pr_id) {
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, ?, ?, 'approve', ?)`,
        [
          inv.pr_id,
          invoiceFullyPaid ? 'PAYMENT_COMPLETED' : 'PAYMENT_PARTIAL',
          user.id,
          `Payment ${body.utrReference.trim()} · ₹${amount.toFixed(2)}`,
        ]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const invoice = await getInvoiceById(invoiceId);
  return {
    ...invoice,
    remainingAmount: invoiceFullyPaid ? 0 : roundMoney(openOnInvoice - amount),
    message: invoiceFullyPaid
      ? 'Payment recorded — invoice fully paid'
      : `Partial payment recorded — ₹${roundMoney(openOnInvoice - amount).toFixed(2)} still open on this invoice`,
  };
}

export async function getInvoiceById(invoiceId) {
  const list = await listInvoices({ role: 'Accounts Manager' }, { forPayment: false });
  const found = list.find((i) => Number(i.id) === Number(invoiceId));
  if (!found) {
    const payList = await listInvoices({ role: 'Accounts Manager' }, { forPayment: true });
    const again = payList.find((i) => Number(i.id) === Number(invoiceId));
    if (!again) throw new Error('Invoice not found');
    return again;
  }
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
       COALESCE(SUM(CASE WHEN status = 'approved_for_payment' THEN invoice_grand_total ELSE 0 END), 0) AS pendingPaymentValue,
       COALESCE(SUM(CASE WHEN status = 'paid' THEN invoice_grand_total ELSE 0 END), 0) AS paidValue
     FROM invoices`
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

const INVOICE_ENTRY_PRIVILEGED_ROLES = [
  'SCM Buyer',
  'Super Admin',
  'Accounts Payable',
  'Accounts Manager',
];

async function assertInvoiceEntryAccess(user, poId) {
  if (!user?.id) throw new Error('Unauthorized');
  if (INVOICE_ENTRY_PRIVILEGED_ROLES.includes(user.role)) return;
  if (user.role === 'Requester') {
    const [own] = await pool.query(
      `SELECT pr.requester_id FROM purchase_orders po
       JOIN purchase_requests pr ON pr.id = po.pr_id
       WHERE po.id = ? LIMIT 1`,
      [poId]
    );
    if (Number(own[0]?.requester_id) !== Number(user.id)) {
      throw new Error('This invoice is assigned to another requester');
    }
    return;
  }
  throw new Error('Not allowed');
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
      role: user.grantedFromRole || user.role,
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
    amount: Number(inv.po_grand_total) || Number(inv.grand_total) || 0,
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
    { ...body, mode: 'email' }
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
    `SELECT invoice_file_name, invoice_file_path FROM invoices WHERE id = ?`,
    [invoiceId]
  );
  if (!rows.length || !rows[0].invoice_file_path) return null;
  const fileName = rows[0].invoice_file_name || 'invoice.pdf';
  const stored = String(rows[0].invoice_file_path).replace(/\\/g, '/');
  const base = path.basename(stored);
  const diskCandidates = [
    path.isAbsolute(stored) ? stored : null,
    path.join(INVOICE_DIR, stored),
    path.join(INVOICE_DIR, base),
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
  if (!id) return { grn: null, invoice: null };

  const [grnRows] = await pool.query(
    `SELECT g.*, po.po_number, po.vendor_name
     FROM grn_headers g
     JOIN purchase_orders po ON po.id = g.po_id
     WHERE g.po_id = ?
     ORDER BY g.id DESC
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
    const finished = ['submitted', 'fully_received', 'partially_received'].includes(statusRaw);
    if (finished) {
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
          attachments: attMap[String(li.id)] || [],
        })),
      };
    }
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
    const finished =
      hasFile ||
      [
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

  const [allGrnRows] = await pool.query(
    `SELECT id, grn_number, status, receipt_date, received_value
     FROM grn_headers WHERE po_id = ? AND status <> 'rejected' ORDER BY id ASC`,
    [id]
  );
  const [allInvRows] = await pool.query(
    `SELECT id, invoice_number, status, invoice_grand_total, invoice_date
     FROM invoices WHERE po_id = ? AND status <> 'rejected' ORDER BY id ASC`,
    [id]
  );

  return {
    grn,
    invoice,
    grns: allGrnRows.map((row) => ({
      id: row.id,
      grnNumber: row.grn_number,
      status: GRN_STATUS_UI[row.status] || row.status,
      statusRaw: row.status,
      receivedDate: row.receipt_date ? formatDate(row.receipt_date) : '',
      receivedValue: Number(row.received_value) || 0,
    })),
    invoices: allInvRows.map((row) => ({
      id: row.id,
      invoiceNumber: row.invoice_number || `DRAFT-${row.id}`,
      status: INVOICE_STATUS_UI[row.status] || row.status,
      statusRaw: row.status,
      invoiceGrandTotal: Number(row.invoice_grand_total) || 0,
      invoiceDate: row.invoice_date ? formatDate(row.invoice_date) : '',
    })),
  };
}
