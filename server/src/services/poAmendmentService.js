import fs from 'fs';
import path from 'path';
import pool from '../config/db.js';
import { downloadFromGcs, gcsEnabled, awaitGcsUpload } from './gcsStorage.js';
import { PO_UPLOAD_DIR, resolvePoDocumentPath } from './poPdfService.js';
import { formatDateTime } from '../utils/constants.js';

const SIGNED_OFF_STATUSES = new Set([
  'pending_buyer_verify',
  'approved',
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
]);

const AMEND_ROLES = new Set(['SCM Buyer', 'SCM Manager', 'Super Admin']);

export function isPoSignedOff(row = {}) {
  if (row.signed_at || row.signedAt) return true;
  return SIGNED_OFF_STATUSES.has(String(row.status || row.statusRaw || '').toLowerCase());
}

export function poRevisionLabel(revisionNo) {
  const n = Number(revisionNo) || 0;
  return n > 0 ? `R${n}` : 'Original';
}

function safePoFilePart(poNumber) {
  return String(poNumber || 'PO')
    .replace(/[^\w.-]+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 80) || 'PO';
}

async function readStoredPdf(fileName) {
  if (!fileName) return null;
  const baseName = path.basename(String(fileName));
  const localPath = path.join(PO_UPLOAD_DIR, baseName);
  if (fs.existsSync(localPath)) return fs.readFileSync(localPath);
  if (gcsEnabled()) {
    try {
      const buf = await downloadFromGcs(`purchase-orders/${baseName}`);
      if (buf?.length) return buf;
    } catch {
      return null;
    }
  }
  return null;
}

async function preservePdfCopy(sourceName, destName) {
  const buf = await readStoredPdf(sourceName);
  if (!buf?.length) return null;
  if (!fs.existsSync(PO_UPLOAD_DIR)) fs.mkdirSync(PO_UPLOAD_DIR, { recursive: true });
  const destPath = path.join(PO_UPLOAD_DIR, destName);
  fs.writeFileSync(destPath, buf);
  if (gcsEnabled()) {
    await awaitGcsUpload(`purchase-orders/${destName}`, buf, 'application/pdf');
  }
  return destName;
}

async function loadPoLineItems(poId, conn = pool) {
  const [rows] = await conn.query(
    `SELECT id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total
     FROM po_line_items WHERE po_id = ? ORDER BY id ASC`,
    [poId]
  );
  return rows;
}

function mapRevisionRow(row) {
  return {
    id: row.id,
    poId: row.po_id,
    revisionNo: Number(row.revision_no) || 0,
    revisionLabel: row.revision_label || poRevisionLabel(row.revision_no),
    status: row.status || 'superseded',
    statusLabel: String(row.status || 'superseded') === 'superseded' ? 'Superseded' : row.status,
    poNumber: row.po_number,
    grandTotal: Number(row.grand_total) || 0,
    amendmentNotes: row.amendment_notes || '',
    signedPdfPath: row.signed_pdf_path || null,
    pdfPath: row.pdf_path || null,
    signatureName: row.signature_name || '',
    signedAt: row.signed_at ? formatDateTime(row.signed_at) : null,
    supersededAt: row.superseded_at ? formatDateTime(row.superseded_at) : null,
    createdAt: row.created_at ? formatDateTime(row.created_at) : null,
    snapshot: row.snapshot_json
      ? typeof row.snapshot_json === 'string'
        ? JSON.parse(row.snapshot_json)
        : row.snapshot_json
      : null,
  };
}

export async function snapshotCurrentPoRevision(existing, user, notes, conn = pool) {
  const revisionNo = Number(existing.revision_no) || 0;
  const revisionLabel = poRevisionLabel(revisionNo);
  const lineItems = await loadPoLineItems(existing.id, conn);
  const snapshot = {
    poNumber: existing.po_number,
    revisionNo,
    revisionLabel,
    status: existing.status,
    vendorName: existing.vendor_name,
    vendorEmail: existing.vendor_email,
    deliveryAddress: existing.delivery_address,
    expectedDeliveryDate: existing.expected_delivery_date,
    poDate: existing.po_date,
    paymentTerms: existing.payment_terms,
    incoterms: existing.incoterms,
    specialInstructions: existing.special_instructions,
    gstPercentage: existing.gst_percentage,
    currency: existing.currency,
    subtotal: existing.subtotal,
    taxAmount: existing.tax_amount,
    grandTotal: existing.grand_total,
    signedAt: existing.signed_at,
    signatureName: existing.signature_name,
    signedPdfPath: existing.signed_pdf_path,
    pdfPath: existing.pdf_path,
    lineItems,
  };

  const preservedSigned = existing.signed_pdf_path
    ? await preservePdfCopy(
        existing.signed_pdf_path,
        `${safePoFilePart(existing.po_number)}_${revisionLabel}_superseded.pdf`
      )
    : null;
  const preservedPdf =
    existing.pdf_path && existing.pdf_path !== existing.signed_pdf_path
      ? await preservePdfCopy(
          existing.pdf_path,
          `${safePoFilePart(existing.po_number)}_${revisionLabel}_superseded_draft.pdf`
        )
      : preservedSigned;

  const [result] = await conn.query(
    `INSERT INTO po_revisions (
       po_id, revision_no, revision_label, status, po_number, snapshot_json,
       signed_pdf_path, pdf_path, signature_name, signed_at, grand_total,
       amendment_notes, superseded_at, superseded_by
     ) VALUES (?, ?, ?, 'superseded', ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
    [
      existing.id,
      revisionNo,
      revisionLabel,
      existing.po_number,
      JSON.stringify(snapshot),
      preservedSigned || existing.signed_pdf_path || null,
      preservedPdf || existing.pdf_path || null,
      existing.signature_name || null,
      existing.signed_at || null,
      existing.grand_total || 0,
      notes || null,
      user?.id || null,
    ]
  );
  return result.insertId;
}

export async function listPoRevisions(poId) {
  const [rows] = await pool.query(
    `SELECT id, po_id, revision_no, revision_label, status, po_number, snapshot_json,
            signed_pdf_path, pdf_path, signature_name, signed_at, grand_total,
            amendment_notes, superseded_at, created_at
     FROM po_revisions
     WHERE po_id = ?
     ORDER BY revision_no ASC, id ASC`,
    [poId]
  );
  return rows.map(mapRevisionRow);
}

export async function getPoRevision(poId, revisionId) {
  const [rows] = await pool.query(
    `SELECT * FROM po_revisions WHERE po_id = ? AND id = ? LIMIT 1`,
    [poId, revisionId]
  );
  if (!rows.length) return null;
  return mapRevisionRow(rows[0]);
}

export async function resolvePoRevisionDocument(poId, revisionId) {
  const revision = await getPoRevision(poId, revisionId);
  if (!revision) throw new Error('PO revision not found');
  const fileName = revision.signedPdfPath || revision.pdfPath;
  if (!fileName) throw new Error('Revision document not found');
  return resolvePoDocumentPath({ signedPdfPath: fileName, pdfPath: fileName });
}

export async function amendPurchaseOrder(user, poId, body = {}) {
  if (!AMEND_ROLES.has(user?.role)) {
    throw new Error('Only SCM Buyer, SCM Manager, or Super Admin can amend a signed PO');
  }

  const notes = String(body.amendmentNotes || body.changeSummary || '').trim();
  if (!notes) throw new Error('Amendment notes are required for record');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const existing = rows[0];
  const status = String(existing.status || '').toLowerCase();
  if (status === 'cancelled' || status === 'rejected') {
    throw new Error('Cancelled or rejected POs cannot be amended');
  }
  if (!isPoSignedOff(existing)) {
    throw new Error('Amendment is available only after PO sign-off');
  }

  const snapshotId = await snapshotCurrentPoRevision(existing, user, notes);

  const { updatePurchaseOrder, getPurchaseOrderById } = await import('./poService.js');
  try {
    await updatePurchaseOrder(user, poId, {
      ...body,
      amendment: true,
      adminEdit: true,
      poNumber: existing.po_number,
      existingPoNumber: existing.po_number,
      changeSummary: notes,
      amendmentNotes: notes,
    });
  } catch (err) {
    await pool.query(`DELETE FROM po_revisions WHERE id = ?`, [snapshotId]);
    throw err;
  }

  const nextRevision = (Number(existing.revision_no) || 0) + 1;
  await pool.query(
    `UPDATE purchase_orders
     SET revision_no = ?,
         last_amendment_notes = ?,
         last_amended_at = NOW(),
         last_amended_by = ?,
         updated_at = NOW()
     WHERE id = ?`,
    [nextRevision, notes, user.id, poId]
  );

  const updated = await getPurchaseOrderById(poId);
  const revisions = await listPoRevisions(poId);
  return { po: updated, revisions, revisionLabel: poRevisionLabel(nextRevision) };
}
