import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../config/db.js';
import { uploadToGcs, downloadStoredUpload, gcsEnabled, useGcsForNewUploads, awaitGcsUpload } from './gcsStorage.js';
import {
  getPurchaseRequestById,
  completeRequesterTask,
  getRecommendedQuotedAmounts,
} from './prService.js';
import { queueRfqVendorEmail, queueRfqSendBackEmail, queueRfqSubmittedNotifyRequester, sendRfqVendorEmail, queuePrApprovalPendingNotification, queuePostRfqActionNotification, queueRequesterStepProgressNotification, queueApproverActionConfirmationForUser } from './emailService.js';
import {
  formatDateTime,
  formatDate,
  PR_STATUS,
  STAGE,
  getPostRfqRoleConfig,
  POST_RFQ_ROLE_MAP,
  mapStatusToManagerUI,
  isItVendorSelection,
  normalizeVendorSelection,
} from '../utils/constants.js';
import {
  getL1ManagerForEmail,
  getL2ManagerForEmail,
  ensureApproverUser,
} from './refexOneService.js';
import { resolveScmBuyerUser, getScmBuyerNotifyEmails, resolveScmManagerUser } from '../utils/scmAssignee.js';
import { applySendBackToTarget, queueSendBackNotifications } from './sendBackService.js';
import { canUseAdminSendBackCatalog } from '../utils/sendBackTargets.js';
import { formatCurrency, normalizeEmailCurrency } from '../templates/emailUtils.js';
import {
  isSassPurchaseType,
  SASS_MUGESH_EMAIL,
  SASS_MUGESH_NAME,
  SASS_L2_EMAIL,
  SASS_L2_NAME,
} from './sassWorkflow.js';
import {
  isNewJoinersLaptopPr,
  NEW_JOINERS_RFQ_EMAIL,
  lineItemsFromJoiners,
  lineItemsFromNewPurchaseJoiners,
} from './newJoinersLaptopWorkflow.js';

function currencySymbolForCode(currency) {
  const code = normalizeEmailCurrency(currency);
  if (code === 'USD') return '$';
  if (code === 'EUR') return '€';
  return '₹';
}

function quotedPriceFieldLabel(currency) {
  return `Quoted Price (${currencySymbolForCode(currency)})`;
}

/** Default RFQ fields: vendor sees only Quoted Price (+ file upload). Other vendor fields appear after requester adds them. */
export const DEFAULT_FIELD_DEFINITIONS = [
  { id: 'quotedPrice', label: 'Quoted Price', type: 'number', filledBy: 'vendor', required: true, core: true, showIn: 'commercial' },
  { id: 'technicalScore', label: 'Technical Score', type: 'number', filledBy: 'requester', showIn: 'technical' },
  { id: 'commercialScore', label: 'Commercial Score', type: 'number', filledBy: 'requester', showIn: 'technical' },
  { id: 'overallScore', label: 'Overall Score', type: 'number', filledBy: 'requester', showIn: 'technical' },
];

/** Known vendor column fields — stored in dedicated DB columns when present in fieldDefinitions */
const VENDOR_COLUMN_FIELD_IDS = new Set([
  'quotedPrice',
  'leadTime',
  'paymentTerms',
  'warranty',
  'deliveryTerms',
  'compliance',
  'vendorNotes',
]);

function slugifyFieldId(label) {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40) || `field_${Date.now()}`;
}

function parseJsonArray(value) {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

const REQUESTER_SCORE_FIELD_IDS = new Set(['technicalScore', 'commercialScore', 'overallScore']);
const COMMERCIAL_DEFAULT_FIELD_IDS = new Set(['make', 'brand', 'hdg', 'hdg3', 'freight', 'freightCharges']);

function defaultShowIn(id, label = '') {
  if (id === 'quotedPrice') return 'commercial';
  if (REQUESTER_SCORE_FIELD_IDS.has(id)) return 'technical';
  if (COMMERCIAL_DEFAULT_FIELD_IDS.has(id)) return 'commercial';
  if (/make|brand|hdg|freight/i.test(String(id)) || /make|brand|^hdg\b|freight/i.test(String(label))) {
    return 'commercial';
  }
  return 'technical';
}

function normalizeFieldDefinitions(defs) {
  if (!Array.isArray(defs) || !defs.length) return [...DEFAULT_FIELD_DEFINITIONS];
  const normalized = defs.map((f) => {
    if (!f || typeof f !== 'object') return null;
    const id = String(f.id || '').trim();
    if (!id) return null;
    const filledBy =
      f.filledBy === 'requester' || f.filledBy === 'vendor'
        ? f.filledBy
        : REQUESTER_SCORE_FIELD_IDS.has(id)
          ? 'requester'
          : 'vendor';
    const label = f.label || id;
    const showIn =
      f.showIn === 'commercial' || f.showIn === 'technical'
        ? f.showIn
        : defaultShowIn(id, label);
    return {
      ...f,
      id,
      label,
      type: f.type || 'text',
      filledBy,
      showIn,
      required: Boolean(f.required),
      core: Boolean(f.core) || id === 'quotedPrice',
    };
  }).filter(Boolean);

  // Always keep Quoted Price as a vendor field
  if (!normalized.some((f) => f.id === 'quotedPrice')) {
    normalized.unshift({ ...DEFAULT_FIELD_DEFINITIONS[0], showIn: 'commercial' });
  }
  return normalized.length ? normalized : [...DEFAULT_FIELD_DEFINITIONS];
}

function parseJsonFieldDefinitions(value) {
  if (Array.isArray(value) && value.length) return normalizeFieldDefinitions(value);
  if (typeof value === 'string') {
    try {
      const obj = JSON.parse(value);
      return Array.isArray(obj) && obj.length
        ? normalizeFieldDefinitions(obj)
        : [...DEFAULT_FIELD_DEFINITIONS];
    } catch {
      return [...DEFAULT_FIELD_DEFINITIONS];
    }
  }
  return [...DEFAULT_FIELD_DEFINITIONS];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '../../uploads/quotations');

function ensureUploadDir() {
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
}

/**
 * Save quotation file — GCS for new uploads; legacy disk + MySQL blob when GCS is off.
 */
async function saveQuotationFile(invitationId, round, fileName, base64Data) {
  if (!base64Data || !fileName) return { fileName: null, filePath: null, buffer: null };
  const raw = String(base64Data).includes(',')
    ? String(base64Data).split(',').pop()
    : String(base64Data);
  const safeName =
    path.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_') || 'quotation.pdf';
  const storedName = `${invitationId}_r${round}_${Date.now()}_${safeName}`;
  const buffer = Buffer.from(raw.replace(/\s/g, ''), 'base64');
  if (!buffer.length) {
    throw new Error('Quotation file data is empty or invalid');
  }
  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error('Quotation file must be under 10MB');
  }

  try {
    ensureUploadDir();
    fs.writeFileSync(path.join(UPLOAD_DIR, storedName), buffer);
  } catch (err) {
    console.warn('Quotation disk write skipped (will keep DB copy):', err.message);
  }
  const gcsPath = `rfq-attachments/${storedName}`;
  let gcsOk = false;
  if (useGcsForNewUploads()) {
    await awaitGcsUpload(gcsPath, buffer);
    gcsOk = true;
  }
  return { fileName: safeName, filePath: gcsOk ? gcsPath : storedName, buffer, gcsOk };
}

function bufferFromDiskPath(filePath) {
  if (!filePath) return null;
  try {
    const full = path.isAbsolute(String(filePath))
      ? String(filePath)
      : path.join(UPLOAD_DIR, String(filePath));
    if (!fs.existsSync(full)) return null;
    const buf = fs.readFileSync(full);
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

async function bufferFromGcs(filePath) {
  if (!filePath || !gcsEnabled()) return null;
  try {
    return await downloadStoredUpload(filePath, ['rfq-attachments']);
  } catch {
    return null;
  }
}

/** mysql2 may return LONGBLOB as Buffer, Uint8Array, or a JSON-style { type:'Buffer', data:[] }. */
function mysqlBlobToBuffer(value) {
  if (value == null || value === '') return null;
  if (Buffer.isBuffer(value)) return value.length ? value : null;
  if (value instanceof Uint8Array) return value.byteLength ? Buffer.from(value) : null;
  if (Array.isArray(value) && value.length) return Buffer.from(value);
  if (typeof value === 'object' && Array.isArray(value.data) && value.data.length) {
    return Buffer.from(value.data);
  }
  if (typeof value === 'string' && value.length) {
    const raw = value.includes(',') ? value.split(',').pop() : value;
    try {
      const buf = Buffer.from(String(raw).replace(/\s/g, ''), 'base64');
      if (buf.length) return buf;
    } catch {
      /* fall through */
    }
    const latin = Buffer.from(value, 'binary');
    return latin.length ? latin : null;
  }
  if (typeof value === 'object' && typeof value.length === 'number' && value.length > 0) {
    try {
      return Buffer.from(value);
    } catch {
      return null;
    }
  }
  return null;
}

function hasStoredQuotationBlob(row) {
  if (Number(row?.quotation_file_bytes) > 0) return true;
  return Boolean(mysqlBlobToBuffer(row?.quotation_file_data || row?.file_data));
}

function hasStoredQuotationFile(row) {
  if (hasStoredQuotationBlob(row)) return true;
  return Boolean(String(row?.quotation_file_path || row?.file_path || '').trim());
}

function quotationBlobForDb(buffer, gcsOk = undefined) {
  if (useGcsForNewUploads() && gcsOk !== false) return null;
  return buffer;
}

async function persistPrimaryQuotationBlob(submissionId, buffer) {
  if (useGcsForNewUploads()) return;
  if (!submissionId) throw new Error('Quotation submission is missing');
  const blob = mysqlBlobToBuffer(buffer);
  if (!blob?.length) throw new Error('Quotation file data is empty or invalid');
  await pool.query(
    `UPDATE vendor_quotation_submissions SET quotation_file_data = ? WHERE id = ?`,
    [blob, submissionId]
  );
  const [rows] = await pool.query(
    `SELECT LENGTH(quotation_file_data) AS n FROM vendor_quotation_submissions WHERE id = ?`,
    [submissionId]
  );
  if (!(Number(rows[0]?.n) > 0)) {
    throw new Error(
      'Quotation file did not save to the database. Upload a PDF under 5MB and save again.'
    );
  }
}

function normQuoteFileName(name) {
  return String(name || '').trim().toLowerCase();
}

function dedupeNamedFiles(primaryName, extras = []) {
  const seen = new Set();
  const primary = normQuoteFileName(primaryName);
  if (primary) seen.add(primary);
  const keep = [];
  const dropIds = [];
  for (const file of extras || []) {
    const key = normQuoteFileName(file.fileName);
    if (!key || seen.has(key)) {
      if (Number(file.id) > 0) dropIds.push(Number(file.id));
      continue;
    }
    seen.add(key);
    keep.push(file);
  }
  return { keep, dropIds };
}

function collectIncomingQuoteFiles(quote = {}) {
  const files = [];
  const push = (fileName, fileData) => {
    const name = String(fileName || '').trim();
    if (!name || !fileData) return;
    if (files.some((f) => f.fileName === name && f.fileData === fileData)) return;
    files.push({ fileName: name, fileData });
  };
  push(quote.quotationFileName, quote.quotationFileData);
  const extra = Array.isArray(quote.quotationFiles) ? quote.quotationFiles : [];
  for (const f of extra) {
    push(f?.fileName || f?.quotationFileName, f?.fileData || f?.quotationFileData);
  }
  return files;
}

async function insertExtraQuotationFiles(submissionId, invitationId, round, files) {
  if (!files?.length || !submissionId) return;
  try {
    const seen = new Set();
    const [primaryRows] = await pool.query(
      `SELECT quotation_file_name FROM vendor_quotation_submissions WHERE id = ?`,
      [submissionId]
    );
    const primaryName = normQuoteFileName(primaryRows[0]?.quotation_file_name);
    if (primaryName) seen.add(primaryName);
    try {
      const [existing] = await pool.query(
        `SELECT file_name FROM vendor_quotation_files WHERE submission_id = ?`,
        [submissionId]
      );
      for (const row of existing) {
        const key = normQuoteFileName(row.file_name);
        if (key) seen.add(key);
      }
    } catch (err) {
      if (String(err?.code || '') !== 'ER_NO_SUCH_TABLE') throw err;
    }
    const unique = [];
    for (const file of files) {
      const key = normQuoteFileName(file.fileName);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(file);
    }
    for (let i = 0; i < unique.length; i++) {
      const info = await saveQuotationFile(invitationId, round, unique[i].fileName, unique[i].fileData);
      if (!info.filePath && !info.buffer) {
        throw new Error(`Failed to save quotation file ${unique[i].fileName}`);
      }
      await pool.query(
        `INSERT INTO vendor_quotation_files (submission_id, file_name, file_path, file_data, sort_order)
         VALUES (?, ?, ?, ?, ?)`,
        [submissionId, info.fileName, info.filePath, quotationBlobForDb(info.buffer, info.gcsOk), i]
      );
      if (!useGcsForNewUploads()) {
        const [check] = await pool.query(
          `SELECT LENGTH(file_data) AS n FROM vendor_quotation_files
           WHERE submission_id = ? AND file_name = ? ORDER BY id DESC LIMIT 1`,
          [submissionId, info.fileName]
        );
        if (!(Number(check[0]?.n) > 0)) {
          throw new Error(`Quotation file ${unique[i].fileName} did not save to the database`);
        }
      }
    }
  } catch (err) {
    if (String(err?.code || '') === 'ER_NO_SUCH_TABLE') {
      console.warn('vendor_quotation_files table missing — extra quotation files skipped until migrate');
      return;
    }
    throw err;
  }
}

async function persistQuoteFileSet({
  submissionId,
  invitationId,
  round,
  quote,
  existingPrimaryName = null,
}) {
  if (!submissionId) return;
  const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: quote.quotationFiles });
  const primaryIncoming =
    quote.quotationFileName && quote.quotationFileData
      ? [{ fileName: quote.quotationFileName, fileData: quote.quotationFileData }]
      : [];
  const extrasArray = Array.isArray(quote.quotationFiles);
  const keepIds =
    quote.keepExtraFileIds !== undefined
      ? (Array.isArray(quote.keepExtraFileIds)
          ? quote.keepExtraFileIds.map(Number).filter((n) => n > 0)
          : [])
      : null;
  const clearPrimary = Boolean(quote.clearPrimary);
  let primaryName = existingPrimaryName || null;

  const writePrimary = async (file) => {
    const info = await saveQuotationFile(invitationId, round, file.fileName, file.fileData);
    if (!info.filePath && !info.buffer) throw new Error('Failed to save quotation file');
    await pool.query(
      `UPDATE vendor_quotation_submissions
       SET quotation_file_name = ?, quotation_file_path = ?, quotation_file_data = ?
       WHERE id = ?`,
      [info.fileName, info.filePath, useGcsForNewUploads() ? null : info.buffer, submissionId]
    );
    if (!useGcsForNewUploads()) await persistPrimaryQuotationBlob(submissionId, info.buffer);
  };

  const finish = async () => {
    if (useGcsForNewUploads()) return;
    try {
      const [rows] = await pool.query(
        `SELECT LENGTH(quotation_file_data) AS n, quotation_file_path
         FROM vendor_quotation_submissions WHERE id = ?`,
        [submissionId]
      );
      if (Number(rows[0]?.n) > 0) return;
      const disk = bufferFromDiskPath(rows[0]?.quotation_file_path);
      if (disk) await persistPrimaryQuotationBlob(submissionId, disk);
    } catch (err) {
      console.warn('Quotation blob backfill skipped:', err.message);
    }
  };

  // Legacy single-file replace (no extras payload)
  if (
    primaryIncoming.length &&
    existingPrimaryName &&
    !extrasArray &&
    keepIds === null &&
    !quote.replacePrimary
  ) {
    await writePrimary(primaryIncoming[0]);
    await finish();
    return;
  }

  if (quote.replacePrimary) {
    const first = primaryIncoming[0] || extraIncoming[0];
    if (first) await writePrimary(first);
    await pool.query(`DELETE FROM vendor_quotation_files WHERE submission_id = ?`, [submissionId]);
    const rest = primaryIncoming.length ? extraIncoming : extraIncoming.slice(1);
    await insertExtraQuotationFiles(submissionId, invitationId, round, rest);
    await finish();
    return;
  }

  if (keepIds) {
    if (keepIds.length) {
      await pool.query(
        `DELETE FROM vendor_quotation_files WHERE submission_id = ? AND id NOT IN (${keepIds
          .map(() => '?')
          .join(',')})`,
        [submissionId, ...keepIds]
      );
    } else {
      await pool.query(`DELETE FROM vendor_quotation_files WHERE submission_id = ?`, [submissionId]);
    }
  }

  if (clearPrimary && !primaryIncoming.length) {
    await pool.query(
      `UPDATE vendor_quotation_submissions
       SET quotation_file_name = NULL, quotation_file_path = NULL, quotation_file_data = NULL
       WHERE id = ?`,
      [submissionId]
    );
    primaryName = null;
  }

  if (!primaryName) {
    const first = primaryIncoming[0] || extraIncoming[0];
    if (first) {
      await writePrimary(first);
      const rest = primaryIncoming.length ? extraIncoming : extraIncoming.slice(1);
      await insertExtraQuotationFiles(submissionId, invitationId, round, rest);
      await finish();
      return;
    }
    if (keepIds?.length) {
      const [promoteRows] = await pool.query(
        `SELECT id, file_name, file_path, file_data
         FROM vendor_quotation_files
         WHERE submission_id = ? AND id IN (${keepIds.map(() => '?').join(',')})
         ORDER BY sort_order ASC, id ASC
         LIMIT 1`,
        [submissionId, ...keepIds]
      );
      const promoted = promoteRows[0];
      if (promoted) {
        await pool.query(
          `UPDATE vendor_quotation_submissions
           SET quotation_file_name = ?, quotation_file_path = ?, quotation_file_data = ?
           WHERE id = ?`,
          [promoted.file_name, promoted.file_path, promoted.file_data, submissionId]
        );
        await pool.query(`DELETE FROM vendor_quotation_files WHERE id = ?`, [promoted.id]);
        primaryName = promoted.file_name;
      }
    }
    await finish();
    return;
  }

  if (primaryIncoming.length) await writePrimary(primaryIncoming[0]);
  await insertExtraQuotationFiles(submissionId, invitationId, round, extraIncoming);
  await finish();
}

async function listExtraFilesBySubmissionIds(submissionIds) {
  const ids = [...new Set((submissionIds || []).map(Number).filter((n) => n > 0))];
  if (!ids.length) return new Map();
  try {
    const [rows] = await pool.query(
      `SELECT id, submission_id, file_name FROM vendor_quotation_files
       WHERE submission_id IN (${ids.map(() => '?').join(',')})
       ORDER BY sort_order ASC, id ASC`,
      ids
    );
    const map = new Map();
    for (const row of rows) {
      const key = Number(row.submission_id);
      const list = map.get(key) || [];
      list.push({ id: row.id, fileName: row.file_name, isPrimary: false });
      map.set(key, list);
    }
    return map;
  } catch (err) {
    if (String(err?.code || '') === 'ER_NO_SUCH_TABLE') return new Map();
    throw err;
  }
}

function withQuotationFiles(submission, extras = []) {
  const primary = submission.quotationFileName
    ? [
        {
          id: null,
          submissionId: submission.id,
          fileName: submission.quotationFileName,
          isPrimary: true,
        },
      ]
    : [];
  const quotationFiles = [
    ...primary,
    ...extras.map((e) => ({
      id: e.id,
      submissionId: submission.id,
      fileName: e.fileName,
      isPrimary: false,
    })),
  ];
  return {
    ...submission,
    quotationFiles,
    hasQuotationFile: Boolean(submission.hasQuotationFile || quotationFiles.length),
  };
}

/** Primary + extra quotation files for a submission (mail, summary, UI). */
export function listQuotationFilesFromSubmission(submission) {
  if (!submission) return [];
  const fromArray = Array.isArray(submission.quotationFiles) ? submission.quotationFiles : [];
  if (fromArray.length) {
    return fromArray
      .map((f) => ({
        fileName: String(f.fileName || '').trim(),
        id: f.id ?? null,
        isPrimary: Boolean(f.isPrimary),
        submissionId: submission.id,
      }))
      .filter((f) => f.fileName);
  }
  const primary = String(submission.quotationFileName || '').trim();
  if (!primary) return [];
  return [{ fileName: primary, id: null, isPrimary: true, submissionId: submission.id }];
}

async function attachQuotationFilesToSubmissions(submissions) {
  const extras = await listExtraFilesBySubmissionIds((submissions || []).map((s) => s.id));
  const dropIds = [];
  const next = (submissions || []).map((s) => {
    const { keep, dropIds: extraDrops } = dedupeNamedFiles(
      s.quotationFileName,
      extras.get(Number(s.id)) || []
    );
    dropIds.push(...extraDrops);
    return withQuotationFiles(s, keep);
  });
  if (dropIds.length) {
    try {
      await pool.query(
        `DELETE FROM vendor_quotation_files WHERE id IN (${dropIds.map(() => '?').join(',')})`,
        dropIds
      );
    } catch (err) {
      console.warn('Duplicate quotation file cleanup skipped:', err.message);
    }
  }
  return next;
}

function normalizeQuoteLineItems(rawLines, prLineItems = []) {
  const prLines = Array.isArray(prLineItems) ? prLineItems : [];
  const byId = new Map(prLines.map((li) => [String(li.id), li]));
  const incoming = Array.isArray(rawLines) ? rawLines : [];

  // Prefer explicit payload; otherwise build empty shells from PR lines
  const source =
    incoming.length > 0
      ? incoming
      : prLines.map((li) => ({
          lineItemId: li.id,
          description: li.description,
          quantity: li.quantity,
          quotedUnitPrice: 0,
        }));

  const lines = [];
  for (const raw of source) {
    const id = String(raw.lineItemId ?? raw.id ?? '');
    const prLine = byId.get(id) || null;
    const qty = Number(raw.quantity ?? prLine?.quantity) || 0;
    const unitPrice = Number(raw.quotedUnitPrice ?? raw.unitPrice ?? 0);
    if (Number.isNaN(qty) || qty <= 0) {
      throw new Error('Each line item quantity must be greater than 0');
    }
    if (Number.isNaN(unitPrice) || unitPrice < 0) {
      throw new Error('Quoted unit price must be a non-negative number');
    }
    const gstPercent = Math.max(0, Number(raw.gstPercent ?? raw.gst ?? 0) || 0);
    const computed = unitPrice * qty * (1 + gstPercent / 100);
    const lineTotal =
      unitPrice === 0
        ? 0
        : Number(raw.quotedTotal ?? raw.lineTotal) > 0
          ? Number(raw.quotedTotal ?? raw.lineTotal)
          : computed;
    lines.push({
      lineItemId: prLine?.id ?? (id || null),
      description: String(prLine?.description || raw.description || '').trim(),
      category: prLine?.category || raw.category || '',
      quantity: qty,
      orderedQuantity: Number(prLine?.quantity) || qty,
      estimatedUnitCost: Number(
        raw.estimatedUnitCost ?? raw.unitCost ?? prLine?.unitCost ?? prLine?.unitPrice ?? 0
      ) || 0,
      quotedUnitPrice: unitPrice,
      gstPercent,
      quotedTotal: Math.round(lineTotal * 100) / 100,
      extra: Boolean(raw.extra) || !prLine,
    });
  }

  const total = lines.reduce((sum, l) => sum + (Number(l.quotedTotal) || 0), 0);
  return { lines, total };
}

/** Merge line-item quotes into body; keep a manually entered quotedPrice when provided. */
function applyQuoteLineItemsToSubmissionBody(body, pr) {
  const hasLines =
    Array.isArray(body?.quoteLineItems) && body.quoteLineItems.length > 0;
  if (!hasLines) return { lines: [], total: Number(body?.quotedPrice) || 0 };

  const prLines = pr?.lineItems || [];
  const { lines, total } = normalizeQuoteLineItems(body.quoteLineItems, prLines);

  if (lines.some((l) => !l.quantity || l.quantity <= 0)) {
    throw new Error('Each line item must have quantity greater than 0');
  }
  if (lines.some((l) => Number(l.quotedUnitPrice) < 0 || Number.isNaN(Number(l.quotedUnitPrice)))) {
    throw new Error('Each line item must have a quoted unit price of 0 or more');
  }
  if (Number(total) < 0) {
    throw new Error('Total quoted amount cannot be negative');
  }

  const manualPrice = Number(body?.quotedPrice);
  const useManual =
    Number.isFinite(manualPrice) &&
    manualPrice >= 0 &&
    Math.abs(manualPrice - total) > 0.009;
  body.quotedPrice = useManual ? Math.round(manualPrice * 100) / 100 : total;
  body.customFields = {
    ...(body.customFields || {}),
    quoteLineItems: lines,
    ...(useManual ? { quotedPriceManual: true } : {}),
  };
  return { lines, total: body.quotedPrice };
}

function mapSubmissionRow(s) {
  const customFields = parseJsonObject(s.custom_fields);
  const requesterFields = parseJsonObject(s.requester_fields);
  const quoteLineItems = Array.isArray(customFields.quoteLineItems)
    ? customFields.quoteLineItems
    : [];
  return {
    id: s.id,
    round: s.round,
    quotedPrice: Number(s.quoted_price),
    leadTime: s.lead_time_days,
    paymentTerms: s.payment_terms,
    compliance: Boolean(s.compliance),
    vendorNotes: s.vendor_notes,
    warranty: s.warranty || '',
    deliveryTerms: s.delivery_terms || '',
    quotationFileName: s.quotation_file_name || '',
    quotationFilePath: s.quotation_file_path || '',
    hasQuotationFile: hasStoredQuotationFile(s),
    quoteLineItems,
    customFields,
    requesterFields,
    status: s.status,
    submittedAt: formatDateTime(s.submitted_at),
  };
}

async function getOrCreateRfqConfig(prId) {
  const [rows] = await pool.query(`SELECT * FROM rfq_configs WHERE pr_id = ?`, [prId]);
  if (rows.length) {
    return {
      prId,
      fieldDefinitions: parseJsonFieldDefinitions(rows[0].field_definitions),
      recommendedInvitationId: rows[0].recommended_invitation_id,
      recommendationJustification: rows[0].recommendation_justification || '',
      sendBackRemarks: rows[0].send_back_remarks || '',
      maxRounds: rows[0].max_rounds,
      requesterSubmittedAt: rows[0].requester_submitted_at || null,
      finalizedAt: rows[0].finalized_at,
      requireCfoApproval:
        rows[0].require_cfo_approval === null || rows[0].require_cfo_approval === undefined
          ? null
          : Boolean(rows[0].require_cfo_approval),
    };
  }
  await pool.query(
    `INSERT INTO rfq_configs (pr_id, field_definitions) VALUES (?, ?)`,
    [prId, JSON.stringify(DEFAULT_FIELD_DEFINITIONS)]
  );
  return {
    prId,
    fieldDefinitions: [...DEFAULT_FIELD_DEFINITIONS],
    recommendedInvitationId: null,
    recommendationJustification: '',
    sendBackRemarks: '',
    maxRounds: null,
    requesterSubmittedAt: null,
    finalizedAt: null,
    requireCfoApproval: null,
  };
}

async function applyFunctionalOwnRecommendation(prId, options = {}) {
  const recommendedEmail = String(
    options.recommendedVendorEmail || options.rfqRecommendedVendorEmail || ''
  )
    .trim()
    .toLowerCase();
  const recommendedName = String(
    options.recommendedVendorName || options.rfqRecommendedVendorName || ''
  ).trim();
  const recommendationJustification = String(
    options.recommendationJustification || options.rfqRecommendationJustification || ''
  ).trim();
  if (!recommendedEmail && !recommendedName) return;

  const [invRows] = await pool.query(
    `SELECT id, vendor_name, vendor_email FROM rfq_invitations WHERE pr_id = ?`,
    [prId]
  );
  const hit = invRows.find(
    (r) =>
      (recommendedEmail && String(r.vendor_email || '').toLowerCase() === recommendedEmail) ||
      (recommendedName &&
        String(r.vendor_name || '').toLowerCase() === recommendedName.toLowerCase())
  );
  if (hit) {
    await pool.query(
      `UPDATE rfq_configs
       SET recommended_invitation_id = ?, recommendation_justification = ?, updated_at = NOW()
       WHERE pr_id = ?`,
      [hit.id, recommendationJustification || null, prId]
    );
  }
}

async function resolveVendorIdentity(vendor) {
  let name = String(vendor.name || vendor.vendorName || '').trim();
  let email = String(vendor.email || vendor.vendorEmail || '').trim().toLowerCase();
  const vendorId = Number(vendor.vendorId || vendor.id) || null;
  if (vendorId) {
    const [vRows] = await pool.query(`SELECT name, email FROM vendors WHERE id = ? LIMIT 1`, [
      vendorId,
    ]);
    if (vRows[0]) {
      name = name || vRows[0].name;
      email = email || String(vRows[0].email || '').toLowerCase();
    }
  }
  return { name, email, vendorId };
}

/**
 * Create PR Functional Own: persist vendors + quotation rounds/files, then mark requester RFQ submitted.
 */
export async function seedFunctionalOwnRfq(user, prId, rfqVendors = [], options = {}) {
  const markSubmitted = options.markSubmitted !== false;
  const maxRounds = Math.min(20, Math.max(1, Number(options.maxRounds) || 1));
  const vendors = Array.isArray(rfqVendors) ? rfqVendors : [];
  if (!vendors.length) {
    throw new Error('Add at least one vendor with a round-1 quotation and file');
  }

  // Light auth — avoid enrichPR / line-item load on every draft save & submit.
  const [prAuth] = await pool.query(
    `SELECT id, requester_id AS requesterId FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  if (!prAuth.length) throw new Error('PR not found');
  const pr = prAuth[0];
  if (
    Number(pr.requesterId) !== Number(user.id) &&
    user.role !== 'Super Admin' &&
    user.role !== 'SCM Manager'
  ) {
    throw new Error('Unauthorized');
  }

  await getOrCreateRfqConfig(prId);
  await pool.query(`UPDATE rfq_configs SET max_rounds = ?, updated_at = NOW() WHERE pr_id = ?`, [
    maxRounds,
    prId,
  ]);

  // Metadata only — never SELECT quotation_file_data (multi‑MB) up front.
  const [existing] = await pool.query(
    `SELECT ri.id AS invitation_id, ri.vendor_email, ri.vendor_name,
            vqs.id AS submission_id, vqs.round, vqs.quotation_file_name, vqs.quotation_file_path
     FROM rfq_invitations ri
     LEFT JOIN vendor_quotation_submissions vqs ON vqs.rfq_invitation_id = ri.id
     WHERE ri.pr_id = ?`,
    [prId]
  );

  const previousFiles = new Map();
  const submissionsByEmailRound = new Map();
  const invitationsByEmail = new Map();
  const invitationsByName = new Map();
  const rememberQuoteFile = (key, meta) => {
    if (!key || previousFiles.has(key)) return;
    previousFiles.set(key, meta);
  };
  for (const row of existing) {
    const email = String(row.vendor_email || '').toLowerCase();
    const vendorName = String(row.vendor_name || '').trim().toLowerCase();
    if (email && !invitationsByEmail.has(email)) {
      invitationsByEmail.set(email, {
        id: row.invitation_id,
        name: row.vendor_name,
        email,
      });
    }
    if (vendorName && !invitationsByName.has(vendorName)) {
      invitationsByName.set(vendorName, {
        id: row.invitation_id,
        name: row.vendor_name,
        email,
      });
    }
    if (!row.quotation_file_name && !row.submission_id) continue;
    const round = Number(row.round) || 1;
    const meta = row.quotation_file_name
      ? {
          fileName: row.quotation_file_name,
          filePath: row.quotation_file_path || null,
          submissionId: row.submission_id || null,
        }
      : null;
    if (meta) {
      rememberQuoteFile(`${email}::${round}`, meta);
      if (vendorName) rememberQuoteFile(`name:${vendorName}::${round}`, meta);
    }
    if (row.submission_id) {
      submissionsByEmailRound.set(`${email}::${round}`, row);
      if (vendorName) submissionsByEmailRound.set(`name:${vendorName}::${round}`, row);
    }
  }

  const findPrevQuoteFile = (email, name, round) => {
    const byEmail = previousFiles.get(`${String(email || '').toLowerCase()}::${round}`);
    if (byEmail) return byEmail;
    const vendorName = String(name || '').trim().toLowerCase();
    if (!vendorName) return null;
    return previousFiles.get(`name:${vendorName}::${round}`) || null;
  };
  const findExistingSubmission = (email, name, round) => {
    const byEmail = submissionsByEmailRound.get(`${String(email || '').toLowerCase()}::${round}`);
    if (byEmail) return byEmail;
    const vendorName = String(name || '').trim().toLowerCase();
    if (!vendorName) return null;
    return submissionsByEmailRound.get(`name:${vendorName}::${round}`) || null;
  };

  const hasNewFileData = vendors.some((v) =>
    (Array.isArray(v.quotes) ? v.quotes : []).some((q) => Boolean(q.quotationFileData))
  );

  // Fast path: existing invitations — UPDATE prices in place, and replace files when the client sent new BLOBs.
  if (invitationsByEmail.size) {
    const resolved = [];
    let canFastUpdate = true;
    for (const vendor of vendors) {
      const { name, email } = await resolveVendorIdentity(vendor);
      if (!name || !email) {
        canFastUpdate = false;
        break;
      }
      const inv =
        invitationsByEmail.get(email) ||
        invitationsByName.get(String(name || '').trim().toLowerCase());
      if (!inv) {
        canFastUpdate = false;
        break;
      }
      const quotes = (Array.isArray(vendor.quotes) ? vendor.quotes : [])
        .map((q) => ({
          round: Math.max(1, Number(q.round) || 1),
          quotedPrice: Number(q.quotedPrice),
          leadTime: Number(q.leadTime) || 0,
          paymentTerms: String(q.paymentTerms || 'Net 30').trim() || 'Net 30',
          quotationFileName: q.quotationFileName,
          quotationFileData: q.quotationFileData,
          quotationFiles: q.quotationFiles,
          keepExtraFileIds: q.keepExtraFileIds,
          replacePrimary: q.replacePrimary,
          clearPrimary: Boolean(q.clearPrimary),
        }))
        .filter((q) => q.round <= maxRounds)
        .sort((a, b) => a.round - b.round);
      const round1 = quotes.find((q) => q.round === 1);
      if (!round1 || !Number.isFinite(round1.quotedPrice) || round1.quotedPrice < 0) {
        throw new Error(`Enter a round-1 quoted price for ${name}`);
      }
      const round1Prev = findPrevQuoteFile(email, name, 1);
      const round1Incoming = collectIncomingQuoteFiles(round1);
      if (!round1.quotationFileData && !round1Incoming.length && !round1Prev?.fileName && !round1.quotationFileName) {
        throw new Error(`Attach a round-1 quotation file for ${name}`);
      }
      for (const quote of quotes) {
        if (!Number.isFinite(quote.quotedPrice) || quote.quotedPrice < 0) continue;
        const prev = findPrevQuoteFile(email, name, quote.round);
        const hasIncoming = Boolean(quote.quotationFileData) || collectIncomingQuoteFiles(quote).length > 0;
        if (!hasIncoming && !quote.quotationFileName && !prev?.fileName) {
          canFastUpdate = false;
          break;
        }
        if (!findExistingSubmission(email, name, quote.round) && !prev?.fileName && !hasIncoming) {
          canFastUpdate = false;
          break;
        }
      }
      if (!canFastUpdate) break;
      resolved.push({ name, email, inv, quotes });
    }

    if (canFastUpdate && resolved.length === vendors.length) {
      const keepInvitationIds = new Set(resolved.map((r) => r.inv.id));
      for (const [, inv] of invitationsByEmail) {
        if (keepInvitationIds.has(inv.id)) continue;
        await pool.query(`DELETE FROM vendor_quotation_submissions WHERE rfq_invitation_id = ?`, [
          inv.id,
        ]);
        await pool.query(`DELETE FROM rfq_invitations WHERE id = ?`, [inv.id]);
      }

      for (const { name, email, inv, quotes } of resolved) {
        const latestRound = quotes[quotes.length - 1]?.round || 1;
        await pool.query(
          `UPDATE rfq_invitations
           SET vendor_name = ?, vendor_email = ?, round = ?, status = 'submitted', updated_at = NOW()
           WHERE id = ?`,
          [name, email, latestRound, inv.id]
        );
        for (const quote of quotes) {
          if (!Number.isFinite(quote.quotedPrice) || quote.quotedPrice < 0) continue;
          const existingSub = findExistingSubmission(email, name, quote.round);
          const prev = findPrevQuoteFile(email, name, quote.round);
          if (existingSub?.submission_id) {
            await pool.query(
              `UPDATE vendor_quotation_submissions
               SET quoted_price = ?, lead_time_days = ?, payment_terms = ?,
                   vendor_notes = ?, status = 'submitted'
               WHERE id = ?`,
              [
                quote.quotedPrice,
                quote.leadTime,
                quote.paymentTerms,
                `Entered on Create PR by ${user.name || user.email}`,
                existingSub.submission_id,
              ]
            );
            await persistQuoteFileSet({
              submissionId: existingSub.submission_id,
              invitationId: inv.id,
              round: quote.round,
              quote,
              existingPrimaryName: existingSub.quotation_file_name || prev?.fileName || null,
            });
          } else if (prev?.fileName || quote.quotationFileData || collectIncomingQuoteFiles(quote).length) {
            // New round (e.g. Q2) or metadata-only prior file — insert and keep/reuse blobs
            let fileName = prev?.fileName || quote.quotationFileName || null;
            let filePath = prev?.filePath || null;
            let fileBuffer = null;
            if (quote.quotationFileName && quote.quotationFileData) {
              const fileInfo = await saveQuotationFile(
                inv.id,
                quote.round,
                quote.quotationFileName,
                quote.quotationFileData
              );
              if (!fileInfo.filePath && !fileInfo.buffer) {
                throw new Error(`Failed to save quotation file for ${name} round ${quote.round}`);
              }
              fileName = fileInfo.fileName;
              filePath = fileInfo.filePath;
              fileBuffer = quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk);
            } else if (prev?.submissionId) {
              const [blobRows] = await pool.query(
                `SELECT quotation_file_data FROM vendor_quotation_submissions WHERE id = ?`,
                [prev.submissionId]
              );
              fileBuffer = blobRows[0]?.quotation_file_data || null;
              if (!mysqlBlobToBuffer(fileBuffer)) {
                fileBuffer = bufferFromDiskPath(prev.filePath);
              }
            }
            if (!fileName && !fileBuffer) {
              const firstExtra = collectIncomingQuoteFiles(quote)[0];
              if (firstExtra) {
                const fileInfo = await saveQuotationFile(
                  inv.id,
                  quote.round,
                  firstExtra.fileName,
                  firstExtra.fileData
                );
                fileName = fileInfo.fileName;
                filePath = fileInfo.filePath;
                fileBuffer = quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk);
              }
            }
            if (!fileName) continue;
            const [ins] = await pool.query(
              `INSERT INTO vendor_quotation_submissions
               (rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance, vendor_notes,
                warranty, delivery_terms, quotation_file_name, quotation_file_path, quotation_file_data, custom_fields, requester_fields, status)
               VALUES (?, ?, ?, ?, ?, 1, ?, '', '', ?, ?, ?, ?, ?, 'submitted')`,
              [
                inv.id,
                quote.round,
                quote.quotedPrice,
                quote.leadTime,
                quote.paymentTerms,
                `Entered on Create PR by ${user.name || user.email}`,
                fileName,
                filePath,
                quotationBlobForDb(fileBuffer),
                JSON.stringify({}),
                JSON.stringify({ enteredBy: user.name, entryMode: 'create-pr' }),
              ]
            );
            await persistQuoteFileSet({
              submissionId: ins.insertId,
              invitationId: inv.id,
              round: quote.round,
              quote,
              existingPrimaryName: fileName,
            });
            if (mysqlBlobToBuffer(fileBuffer) && !useGcsForNewUploads()) {
              await persistPrimaryQuotationBlob(ins.insertId, fileBuffer);
            }
          }
        }
      }

      if (markSubmitted) {
        await pool.query(
          `UPDATE rfq_configs SET requester_submitted_at = NOW(), send_back_remarks = NULL, updated_at = NOW() WHERE pr_id = ?`,
          [prId]
        );
      }
      // Drop rounds the user deleted (e.g. Q3 removed → maxRounds 2)
      for (const { inv } of resolved) {
        try {
          await pool.query(
            `DELETE vqf FROM vendor_quotation_files vqf
             INNER JOIN vendor_quotation_submissions vqs ON vqs.id = vqf.submission_id
             WHERE vqs.rfq_invitation_id = ? AND vqs.round > ?`,
            [inv.id, maxRounds]
          );
        } catch {
          /* extra files table may be missing on older DBs */
        }
        await pool.query(
          `DELETE FROM vendor_quotation_submissions WHERE rfq_invitation_id = ? AND round > ?`,
          [inv.id, maxRounds]
        );
      }
      await applyFunctionalOwnRecommendation(prId, options);
      return;
    }
  }

  // Full reseed: keep DB blobs so later approval emails can attach files (disk is ephemeral).
  for (const [key, meta] of previousFiles) {
    if (!meta.submissionId) continue;
    const [blobRows] = await pool.query(
      `SELECT quotation_file_data FROM vendor_quotation_submissions WHERE id = ?`,
      [meta.submissionId]
    );
    meta.buffer =
      mysqlBlobToBuffer(blobRows[0]?.quotation_file_data) ||
      (await bufferFromGcs(meta.filePath)) ||
      bufferFromDiskPath(meta.filePath);
    try {
      const [extraRows] = await pool.query(
        `SELECT id, file_name, file_path, file_data, sort_order FROM vendor_quotation_files WHERE submission_id = ?`,
        [meta.submissionId]
      );
      meta.extras = extraRows.map((r) => ({
        id: r.id,
        fileName: r.file_name,
        filePath: r.file_path,
        buffer: r.file_data,
        sortOrder: r.sort_order,
      }));
    } catch {
      meta.extras = [];
    }
  }

  for (const vendor of vendors) {
    const { name, email } = await resolveVendorIdentity(vendor);
    if (!name || !email) {
      throw new Error('Each Functional Own vendor needs a name and email');
    }
    const quotes = (Array.isArray(vendor.quotes) ? vendor.quotes : []).filter(
      (q) => Math.max(1, Number(q.round) || 1) <= maxRounds
    );
    const round1 = quotes.find((q) => Math.max(1, Number(q.round) || 1) === 1);
    const round1Prev = findPrevQuoteFile(email, name, 1);
    const hasNewFile = Boolean(round1?.quotationFileData) || collectIncomingQuoteFiles(round1 || {}).length > 0;
    if (!hasNewFile && !round1Prev?.fileName) {
      throw new Error(`Attach a round-1 quotation file for ${name}`);
    }
  }

  if (existing.length) {
    const ids = [...new Set(existing.map((r) => r.invitation_id))];
    const ph = ids.map(() => '?').join(',');
    await pool.query(`DELETE FROM vendor_quotation_submissions WHERE rfq_invitation_id IN (${ph})`, ids);
    await pool.query(`DELETE FROM rfq_invitations WHERE pr_id = ?`, [prId]);
  }

  for (const vendor of vendors) {
    const { name, email } = await resolveVendorIdentity(vendor);
    if (!name || !email) {
      throw new Error('Each Functional Own vendor needs a name and email');
    }

    const quotes = (Array.isArray(vendor.quotes) ? vendor.quotes : [])
      .map((q) => ({
        round: Math.max(1, Number(q.round) || 1),
        quotedPrice: Number(q.quotedPrice),
        leadTime: Number(q.leadTime) || 0,
        paymentTerms: String(q.paymentTerms || 'Net 30').trim() || 'Net 30',
        quotationFileName: q.quotationFileName,
        quotationFileData: q.quotationFileData,
        quotationFiles: q.quotationFiles,
        keepExtraFileIds: q.keepExtraFileIds,
        replacePrimary: q.replacePrimary,
        clearPrimary: Boolean(q.clearPrimary),
      }))
      .filter((q) => q.round <= maxRounds)
      .sort((a, b) => a.round - b.round);

    const round1 = quotes.find((q) => q.round === 1);
    if (!round1 || !Number.isFinite(round1.quotedPrice) || round1.quotedPrice < 0) {
      throw new Error(`Enter a round-1 quoted price for ${name}`);
    }
    const round1Prev = findPrevQuoteFile(email, name, 1);
    if (!round1.quotationFileData) {
      const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: round1.quotationFiles });
      if (!round1Prev?.fileName && !extraIncoming.length) {
        throw new Error(`Attach a round-1 quotation file for ${name}`);
      }
      if (round1Prev?.fileName && !extraIncoming.length) {
        round1.quotationFileName = round1Prev.fileName;
        round1.quotationFileData = null;
        round1._reuse = round1Prev;
      }
    }

    const token = generateToken();
    const latestRound = quotes[quotes.length - 1]?.round || 1;
    const [invResult] = await pool.query(
      `INSERT INTO rfq_invitations (pr_id, vendor_name, vendor_email, access_token, round, status, created_by, invite_mode)
       VALUES (?, ?, ?, ?, ?, 'submitted', ?, 'manual')`,
      [prId, name, email, token, latestRound, user.id]
    );
    const invitationId = invResult.insertId;

    for (const quote of quotes) {
      if (!Number.isFinite(quote.quotedPrice) || quote.quotedPrice < 0) continue;
      const prev = quote._reuse || findPrevQuoteFile(email, name, quote.round);
      const prevExtras = Array.isArray(prev?.extras) ? prev.extras : [];
      const keptPrevExtras = Array.isArray(quote.keepExtraFileIds)
        ? prevExtras.filter((extra) =>
            quote.keepExtraFileIds.map(Number).includes(Number(extra.id))
          )
        : quote.clearPrimary
          ? []
          : prevExtras;
      let fileName = null;
      let filePath = null;
      let fileBuffer = null;
      let promotedExtraId = null;
      if (quote.quotationFileName && quote.quotationFileData) {
        const fileInfo = await saveQuotationFile(
          invitationId,
          quote.round,
          quote.quotationFileName,
          quote.quotationFileData
        );
        if (!fileInfo.filePath && !fileInfo.buffer) {
          throw new Error(`Failed to save quotation file for ${name} round ${quote.round}`);
        }
        fileName = fileInfo.fileName;
        filePath = fileInfo.filePath;
        fileBuffer = quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk);
      } else if (quote.clearPrimary) {
        const promoted = keptPrevExtras[0];
        if (!promoted) continue;
        promotedExtraId = promoted.id;
        fileName = promoted.fileName;
        filePath = promoted.filePath;
        fileBuffer = mysqlBlobToBuffer(promoted.buffer) || bufferFromDiskPath(promoted.filePath);
      } else if (prev?.fileName) {
        fileName = prev.fileName;
        filePath = prev.filePath;
        fileBuffer = mysqlBlobToBuffer(prev.buffer) || bufferFromDiskPath(prev.filePath);
        if (!fileBuffer?.length && !quote.quotationFileData) {
          if (!(useGcsForNewUploads() && prev.filePath)) {
            throw new Error(
              `Quotation file for ${name} is missing after deploy. Re-upload the PDF on Create PR and save.`
            );
          }
        }
      } else {
        continue;
      }
      const [ins] = await pool.query(
        `INSERT INTO vendor_quotation_submissions
         (rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance, vendor_notes,
          warranty, delivery_terms, quotation_file_name, quotation_file_path, quotation_file_data, custom_fields, requester_fields, status)
         VALUES (?, ?, ?, ?, ?, 1, ?, '', '', ?, ?, ?, ?, ?, 'submitted')`,
        [
          invitationId,
          quote.round,
          quote.quotedPrice,
          quote.leadTime,
          quote.paymentTerms,
          `Entered on Create PR by ${user.name || user.email}`,
          fileName,
          filePath,
          fileBuffer,
          JSON.stringify({}),
          JSON.stringify({ enteredBy: user.name, entryMode: 'create-pr' }),
        ]
      );
      await persistQuoteFileSet({
        submissionId: ins.insertId,
        invitationId,
        round: quote.round,
        quote: {
          quotationFileName: quote.quotationFileName,
          quotationFileData: quote.quotationFileData,
          quotationFiles: quote.quotationFiles,
          replacePrimary: quote.replacePrimary,
        },
        existingPrimaryName: fileName,
      });
      if (fileBuffer && !useGcsForNewUploads()) await persistPrimaryQuotationBlob(ins.insertId, fileBuffer);
      const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: quote.quotationFiles });
      const extrasToCopy = keptPrevExtras.filter(
        (extra) => Number(extra.id) !== Number(promotedExtraId)
      );
      if (extrasToCopy.length && !extraIncoming.length) {
        const { keep } = dedupeNamedFiles(fileName, extrasToCopy);
        for (const extra of keep) {
          await pool.query(
            `INSERT INTO vendor_quotation_files (submission_id, file_name, file_path, file_data, sort_order)
             VALUES (?, ?, ?, ?, ?)`,
            [ins.insertId, extra.fileName, extra.filePath, quotationBlobForDb(extra.buffer), extra.sortOrder || 0]
          );
        }
      }
    }
  }

  if (markSubmitted) {
    await pool.query(
      `UPDATE rfq_configs SET requester_submitted_at = NOW(), send_back_remarks = NULL, updated_at = NOW() WHERE pr_id = ?`,
      [prId]
    );
  }

  await applyFunctionalOwnRecommendation(prId, options);
}

function extractCoreVendorValues(body, fieldDefinitions, customFields = {}) {
  const defs = fieldDefinitions.filter((f) => f.filledBy !== 'requester');
  const enabledIds = new Set(defs.map((f) => f.id));
  const merged = { ...customFields, ...(body.customFields || {}), ...body };

  const core = {
    quotedPrice: merged.quotedPrice ?? body.quotedPrice,
    leadTime: enabledIds.has('leadTime') ? merged.leadTime ?? body.leadTime : body.leadTime ?? 0,
    paymentTerms: enabledIds.has('paymentTerms')
      ? merged.paymentTerms ?? body.paymentTerms
      : body.paymentTerms || 'Net 30',
    warranty: enabledIds.has('warranty') ? merged.warranty ?? body.warranty ?? '' : body.warranty || '',
    deliveryTerms: enabledIds.has('deliveryTerms')
      ? merged.deliveryTerms ?? body.deliveryTerms ?? ''
      : body.deliveryTerms || '',
    compliance: enabledIds.has('compliance')
      ? Boolean(merged.compliance ?? body.compliance)
      : body.compliance !== undefined
        ? Boolean(body.compliance)
        : true,
    vendorNotes: enabledIds.has('vendorNotes')
      ? merged.vendorNotes ?? body.vendorNotes ?? ''
      : body.vendorNotes || '',
  };

  const extra = { ...customFields, ...(body.customFields || {}) };
  for (const field of defs) {
    if (VENDOR_COLUMN_FIELD_IDS.has(field.id)) continue;
    const val = merged[field.id];
    if (val !== undefined && val !== '') extra[field.id] = val;
  }
  // Never drop line-item quotes when merging field defs / existing custom_fields
  const lineItems =
    (Array.isArray(body?.customFields?.quoteLineItems) && body.customFields.quoteLineItems.length
      ? body.customFields.quoteLineItems
      : null) ||
    (Array.isArray(body?.quoteLineItems) && body.quoteLineItems.length ? body.quoteLineItems : null) ||
    (Array.isArray(extra.quoteLineItems) && extra.quoteLineItems.length ? extra.quoteLineItems : null) ||
    (Array.isArray(customFields.quoteLineItems) && customFields.quoteLineItems.length
      ? customFields.quoteLineItems
      : null);
  if (lineItems) extra.quoteLineItems = lineItems;
  return { core, customFields: extra };
}

function submissionToFieldValues(submission) {
  const customFields = submission?.customFields || {};
  const requesterFields = submission?.requesterFields || {};
  const quoteLineItems =
    (Array.isArray(submission?.quoteLineItems) && submission.quoteLineItems.length
      ? submission.quoteLineItems
      : null) ||
    (Array.isArray(customFields.quoteLineItems) && customFields.quoteLineItems.length
      ? customFields.quoteLineItems
      : null) ||
    (Array.isArray(requesterFields.quoteLineItems) && requesterFields.quoteLineItems.length
      ? requesterFields.quoteLineItems
      : null) ||
    [];
  return {
    quotedPrice: submission?.quotedPrice,
    leadTime: submission?.leadTime,
    paymentTerms: submission?.paymentTerms,
    warranty: submission?.warranty,
    deliveryTerms: submission?.deliveryTerms,
    compliance: submission?.compliance,
    vendorNotes: submission?.vendorNotes,
    ...customFields,
    ...requesterFields,
    // Always keep quote lines last so custom/requester spreads cannot wipe them
    quoteLineItems,
  };
}

/** Latest vendor quote that counts for RFQ finalize (current round, status submitted). */
function findActiveSubmission(inv) {
  if (!inv?.submissions?.length) return null;

  const currentRound = inv.submissions.find(
    (s) => s.round === inv.round && s.status === 'submitted'
  );
  if (currentRound) return currentRound;

  if (inv.status === 'submitted') {
    return [...inv.submissions].reverse().find((s) => s.status === 'submitted') || null;
  }

  return null;
}

/** Best quote for mail/comparison when active submit is missing (e.g. last sent_back round). */
function latestComparableSubmission(inv) {
  const active = findActiveSubmission(inv);
  if (active) return active;
  const candidates = (inv?.submissions || [])
    .filter((s) => s.status === 'submitted' || s.status === 'sent_back')
    .sort((a, b) => Number(a.round) - Number(b.round));
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function activeQuoteErrorMessage(inv) {
  if (!inv) return 'Recommended vendor not found';
  if (inv.status === 'invited') {
    return `${inv.vendorName} has not submitted a quotation yet. Wait for the vendor to submit via the RFQ email link.`;
  }
  if (inv.status === 'sent_back') {
    return `${inv.vendorName} must re-submit quotation for Round ${inv.round} before you can finalize RFQ.`;
  }
  return `${inv.vendorName} does not have a valid submitted quotation. Select a vendor with a completed quote.`;
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function appUrl(path) {
  const base = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${base}${path}`;
}

/** Notify the RFQ-entry assignee when a vendor quote is submitted. */
async function notifyQuoteSubmittedAssignees(pr, inv, submission) {
  const isOwn = (pr.vendorSelection || pr.vendor_selection) === 'own';
  const recipients = [];

  if (isOwn) {
    const [requesterRows] = await pool.query(
      `SELECT u.email, u.name FROM users u WHERE u.id = ?`,
      [pr.requesterId || pr.requester_id]
    );
    if (requesterRows[0]?.email) {
      recipients.push({
        email: requesterRows[0].email,
        name: requesterRows[0].name,
        reviewUrl: appUrl(`/requester/rfq-entry/${inv.pr_id}`),
      });
    }
  } else {
    const buyer = await resolveScmBuyerUser();
    if (buyer?.email) {
      recipients.push({
        email: buyer.email,
        name: buyer.name,
        reviewUrl: appUrl(`/scm/rfq-entry/${inv.pr_id}`),
      });
    }
  }

  for (const r of recipients) {
    queueRfqSubmittedNotifyRequester(
      pr,
      inv.vendor_name,
      r.email,
      r.name,
      submission,
      r.reviewUrl
    );
  }
}

async function getInvitationsWithSubmissions(prId) {
  const [invitations] = await pool.query(
    `SELECT * FROM rfq_invitations WHERE pr_id = ? ORDER BY id ASC`,
    [prId]
  );

  const result = [];
  for (const inv of invitations) {
    const [submissions] = await pool.query(
      `SELECT id, rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance,
              vendor_notes, warranty, delivery_terms, quotation_file_name, quotation_file_path,
              custom_fields, requester_fields, status, submitted_at,
              LENGTH(quotation_file_data) AS quotation_file_bytes
       FROM vendor_quotation_submissions
       WHERE rfq_invitation_id = ?
       ORDER BY round ASC, submitted_at ASC`,
      [inv.id]
    );
    result.push({
      id: inv.id,
      prId: inv.pr_id,
      vendorName: inv.vendor_name,
      vendorEmail: inv.vendor_email,
      accessToken: inv.access_token,
      round: inv.round,
      status: inv.status,
      inviteMode: inv.invite_mode || 'email',
      sendBackReason: inv.send_back_reason,
      sendBackFields: parseJsonArray(inv.send_back_fields),
      submissions: await attachQuotationFilesToSubmissions(submissions.map(mapSubmissionRow)),
    });
  }
  return result;
}

export async function inviteVendors(user, prId, vendors, fieldDefinitions = null, { sendEmail = true } = {}) {
  if (!vendors?.length) throw new Error('At least one vendor is required');

  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  const canAct = await userCanActOnRequesterRfq(user, pr);
  if (!canAct && user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Unauthorized');
  }

  const config = await getOrCreateRfqConfig(prId);
  if (config.finalizedAt) throw new Error('RFQ already finalized');
  if (user.role === 'Requester' && config.requesterSubmittedAt) {
    throw new Error('RFQ already submitted to SCM');
  }

  if (fieldDefinitions?.length) {
    await pool.query(
      `UPDATE rfq_configs SET field_definitions = ?, updated_at = NOW() WHERE pr_id = ?`,
      [JSON.stringify(normalizeFieldDefinitions(fieldDefinitions)), prId]
    );
  }

  const [existingRows] = await pool.query(
    `SELECT vendor_email, vendor_name FROM rfq_invitations WHERE pr_id = ?`,
    [prId]
  );
  const existingNames = new Set(
    existingRows.map((r) => r.vendor_name.trim().toLowerCase())
  );

  const created = [];
  const skipped = [];
  for (const vendor of vendors) {
    const email = vendor.email?.trim().toLowerCase();
    const name = vendor.name?.trim();
    if (!email || !name) throw new Error('Vendor name and email are required');
    if (existingNames.has(name.toLowerCase())) {
      skipped.push(name);
      continue;
    }

    const token = generateToken();
    const inviteMode = sendEmail ? 'email' : 'manual';
    const [result] = await pool.query(
      `INSERT INTO rfq_invitations (pr_id, vendor_name, vendor_email, access_token, round, status, created_by, invite_mode)
       VALUES (?, ?, ?, ?, 1, 'invited', ?, ?)`,
      [prId, name, email, token, user.id, inviteMode]
    );

    if (sendEmail) {
      const submitUrl = appUrl(`/vendor/submit-quote/${token}`);
      queueRfqVendorEmail(pr, name, email, submitUrl, 1);
    }
    created.push({ id: result.insertId, vendorName: name, vendorEmail: email, inviteMode });
    existingNames.add(name.toLowerCase());
  }

  if (!created.length && skipped.length) {
    throw new Error(
      skipped.length === 1
        ? `"${skipped[0]}" was already invited for this PR. Select a different vendor.`
        : `These vendors were already invited: ${skipped.join(', ')}`
    );
  }
  if (!created.length) {
    throw new Error('No new vendors to invite');
  }

  const rfq = await getInvitationsWithSubmissions(prId);
  const updatedConfig = await getOrCreateRfqConfig(prId);
  return {
    invitations: created,
    skipped,
    rfq,
    config: updatedConfig,
    sendEmail,
    message: sendEmail
      ? `RFQ emails sent to ${created.length} vendor(s)`
      : `${created.length} vendor(s) added for manual entry (no email sent)`,
  };
}

/** Remove a vendor invitation (and their quote submissions) before RFQ finalize. */
export async function removeRfqInvitation(user, invitationId) {
  if (!['Requester', 'SCM Buyer'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const [rows] = await pool.query(
    `SELECT ri.*, pr.requester_id
     FROM rfq_invitations ri
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE ri.id = ?`,
    [invitationId]
  );
  if (!rows.length) throw new Error('Vendor invitation not found');

  const inv = rows[0];
  await assertRequesterRfqAccess(user, { id: inv.pr_id, requesterId: inv.requester_id });

  const config = await getOrCreateRfqConfig(inv.pr_id);
  if (config.finalizedAt) throw new Error('Cannot remove vendor after RFQ is finalized');
  if (user.role === 'Requester' && config.requesterSubmittedAt) {
    throw new Error('Cannot remove vendor after RFQ is submitted to SCM');
  }

  if (config.recommendedInvitationId === inv.id) {
    await pool.query(
      `UPDATE rfq_configs
       SET recommended_invitation_id = NULL,
           recommendation_justification = NULL,
           updated_at = NOW()
       WHERE pr_id = ?`,
      [inv.pr_id]
    );
  }

  await pool.query(`DELETE FROM rfq_invitations WHERE id = ?`, [invitationId]);

  const rfq = await getInvitationsWithSubmissions(inv.pr_id);
  const updatedConfig = await getOrCreateRfqConfig(inv.pr_id);
  return {
    prId: inv.pr_id,
    removedVendorName: inv.vendor_name,
    rfq,
    config: updatedConfig,
    tableRows: mapInvitationsToTableRows(rfq, updatedConfig),
    quotations: mapInvitationsToQuotations(rfq),
    message: `"${inv.vendor_name}" removed from RFQ`,
  };
}

async function userCanViewPrQuotes(user, pr) {
  if (!user || !pr) return false;
  const privileged = [
    'Super Admin',
    'SCM Buyer',
    'SCM Manager',
    'HOD Approver',
    'PR Manager',
    'CFO',
    'Accounts Payable',
    'Accounts Manager',
  ];
  const role = String(user.role || '');
  if (privileged.includes(role) || /l1 manager/i.test(role)) return true;
  if (Number(pr.requesterId) === Number(user.id)) return true;
  const chain = Array.isArray(pr.approvalUserIds) ? pr.approvalUserIds : [];
  if (chain.some((id) => Number(id) === Number(user.id))) return true;
  if (pr.approvalUserId && Number(pr.approvalUserId) === Number(user.id)) return true;
  const [tasks] = await pool.query(
    `SELECT id FROM workflow_tasks
     WHERE pr_id = ? AND assigned_user_id = ? AND status IN ('pending', 'in_progress', 'completed')
     LIMIT 1`,
    [pr.id, user.id]
  );
  return Boolean(tasks.length);
}

/** Requester of PR, or assigned RFQ Entry agent (e.g. Reginold for New Joiners Laptop).
 *  Do not treat SCM/Admin as requester here — that breaks Create PO finalize. */
async function userCanActOnRequesterRfq(user, pr) {
  if (!user || !pr) return false;
  const prId = Number(pr.id || pr.prId || 0);
  const requesterId = Number(pr.requesterId ?? pr.requester_id ?? 0);
  if (requesterId && Number(user.id) === requesterId) return true;
  if (!prId) return false;
  const email = String(user.email || '').trim().toLowerCase();
  const [tasks] = await pool.query(
    `SELECT wt.id
     FROM workflow_tasks wt
     LEFT JOIN users au ON au.id = wt.assigned_user_id
     WHERE wt.pr_id = ?
       AND wt.task_type = 'RFQ_ENTRY'
       AND wt.assigned_role = 'Requester'
       AND wt.status IN ('pending', 'in_progress', 'completed')
       AND (
         wt.assigned_user_id = ?
         OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
       )
     LIMIT 1`,
    [prId, user.id, email, email]
  );
  return Boolean(tasks.length);
}

/** Requester role must own the PR or hold an RFQ_ENTRY assignment (New Joiners agents). */
async function assertRequesterRfqAccess(user, prLike) {
  if (user.role !== 'Requester') return;
  if (!(await userCanActOnRequesterRfq(user, prLike))) {
    throw new Error('Unauthorized');
  }
}

function lineItemsFromJoinerDevices(pr) {
  const joiners = Array.isArray(pr?.joinerDetails) ? pr.joinerDetails : [];
  if (!joiners.length) return [];
  const fromBuy = lineItemsFromNewPurchaseJoiners(joiners);
  const lines = fromBuy.length ? fromBuy : lineItemsFromJoiners(joiners, pr.lineItems || []);
  if (lines?.length) {
    return lines.map((li, idx) => ({
      id: li.id || `joiner-device-${idx}`,
      itemName: li.itemName || li.item_name || li.description || li.item || 'Device',
      description: li.description || li.itemName || li.item || 'Device',
      category: li.category || 'IT Hardware',
      quantity: Number(li.quantity) || 0,
      uom: li.uom || li.unit || 'Nos',
      unitCost: Number(li.unitCost ?? li.unitPrice) || 0,
      total: Number(li.total) || 0,
    }));
  }
  // Fallback: count deviceTypes on each joiner (Laptop + Desktop)
  const counts = new Map();
  for (const j of joiners) {
    const types = Array.isArray(j.deviceTypes)
      ? j.deviceTypes
      : j.deviceType
        ? [j.deviceType]
        : ['Laptop'];
    for (const raw of types) {
      const name = String(raw || 'Laptop').trim() || 'Laptop';
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  return [...counts.entries()].map(([name, qty], idx) => ({
    id: `joiner-device-${idx}`,
    itemName: name,
    description: name,
    category: 'IT Hardware',
    quantity: qty,
    uom: 'Nos',
    unitCost: 0,
    total: 0,
  }));
}

function mapBundleMemberSummary(pr, { isPrimary = false } = {}) {
  let lineItems = (pr.lineItems || []).map((li) => ({
    id: li.id,
    itemName: li.itemName || li.item_name || li.description || li.item || '',
    description: li.description || li.itemName || li.item || '',
    category: li.category || '',
    quantity: Number(li.quantity) || 0,
    uom: li.uom || li.unit || 'Nos',
    unitCost: Number(li.unitCost ?? li.unitPrice) || 0,
    total: Number(li.total) || 0,
  }));
  // New Joiners: ensure Laptop / Desktop show even when PR lines are empty or stale
  if (!lineItems.length) {
    lineItems = lineItemsFromJoinerDevices(pr);
  }
  const approvalHistory = Array.isArray(pr.approvalHistory)
    ? pr.approvalHistory.map((h) => ({
        stage: h.stage || '',
        user: h.user || h.approver || 'System',
        role: h.role || '',
        date: h.date || '',
        status: h.status || h.action || '',
        remarks: h.remarks || '',
      }))
    : [];
  return {
    prId: Number(pr.id),
    prNumber: pr.prNumber || pr.pr_number || '',
    title: pr.title || '',
    requester: pr.requester || pr.requester_name || '',
    department: pr.department || pr.department_name || '',
    totalAmount: Number(pr.totalAmount ?? pr.total_amount) || 0,
    currency: pr.currency || 'INR',
    status: pr.status || '',
    statusUI: pr.statusUI || '',
    isPrimary: Boolean(isPrimary),
    lineItems,
    approvalHistory,
  };
}

/** Soft-combine: linked PRs that share one RFQ entry / vendor recommendation. */
export async function getRfqBundleForPr(prId) {
  const id = Number(prId);
  if (!id) return null;
  const [memberRows] = await pool.query(
    `SELECT bm.bundle_id, bm.is_primary, b.primary_pr_id
     FROM rfq_bundle_members bm
     JOIN rfq_bundles b ON b.id = bm.bundle_id
     WHERE bm.pr_id = ?
     LIMIT 1`,
    [id]
  );
  if (!memberRows.length) return null;
  const bundleId = Number(memberRows[0].bundle_id);
  const primaryPrId = Number(memberRows[0].primary_pr_id);
  const [rows] = await pool.query(
    `SELECT bm.pr_id, bm.is_primary
     FROM rfq_bundle_members bm
     WHERE bm.bundle_id = ?
     ORDER BY bm.is_primary DESC, bm.pr_id ASC`,
    [bundleId]
  );
  const members = [];
  for (const row of rows) {
    const pr = await getPurchaseRequestById(row.pr_id);
    if (!pr) continue;
    members.push(mapBundleMemberSummary(pr, { isPrimary: Boolean(row.is_primary) || Number(row.pr_id) === primaryPrId }));
  }
  if (members.length < 2) return null;
  return {
    bundleId,
    primaryPrId,
    members,
  };
}

async function assertPendingRequesterRfqEntry(user, prId) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error(`PR ${prId} not found`);
  if (!(await userCanActOnRequesterRfq(user, pr))) {
    throw new Error(`Unauthorized for PR ${pr.prNumber || prId}`);
  }
  const email = String(user.email || '').trim().toLowerCase();
  const [tasks] = await pool.query(
    `SELECT wt.id
     FROM workflow_tasks wt
     LEFT JOIN users au ON au.id = wt.assigned_user_id
     WHERE wt.pr_id = ?
       AND wt.task_type = 'RFQ_ENTRY'
       AND wt.assigned_role = 'Requester'
       AND wt.status = 'pending'
       AND (
         wt.assigned_user_id = ?
         OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
       )
     LIMIT 1`,
    [prId, user.id, email, email]
  );
  if (!tasks.length) {
    throw new Error(`No pending RFQ Entry task for ${pr.prNumber || prId}`);
  }
  const config = await getOrCreateRfqConfig(prId);
  if (config.requesterSubmittedAt || config.finalizedAt) {
    throw new Error(`RFQ already submitted for ${pr.prNumber || prId}`);
  }
  return { pr, taskId: Number(tasks[0].id) };
}

/**
 * Soft-combine assigned RFQ Entry PRs (e.g. Laptop + MS Office) into one RFQ workflow.
 * Keeps each PR id; primary owns vendor invitations / recommendation.
 */
export async function createRfqBundle(user, prIdsInput = []) {
  const uniqueIds = [...new Set((prIdsInput || []).map((n) => Number(n)).filter((n) => n > 0))];
  if (uniqueIds.length < 2) {
    throw new Error('Select at least two RFQ Entry tasks to combine');
  }

  const checked = [];
  for (const prId of uniqueIds) {
    checked.push({ prId, ...(await assertPendingRequesterRfqEntry(user, prId)) });
  }

  // Drop members from any prior incomplete bundle so they can be recombined
  for (const { prId } of checked) {
    const [existing] = await pool.query(
      `SELECT bundle_id FROM rfq_bundle_members WHERE pr_id = ? LIMIT 1`,
      [prId]
    );
    if (!existing.length) continue;
    const oldBundleId = existing[0].bundle_id;
    await pool.query(`DELETE FROM rfq_bundle_members WHERE pr_id = ?`, [prId]);
    const [left] = await pool.query(
      `SELECT COUNT(*) AS c FROM rfq_bundle_members WHERE bundle_id = ?`,
      [oldBundleId]
    );
    if (Number(left[0]?.c || 0) < 2) {
      await pool.query(`DELETE FROM rfq_bundle_members WHERE bundle_id = ?`, [oldBundleId]);
      await pool.query(`DELETE FROM rfq_bundles WHERE id = ?`, [oldBundleId]);
    }
  }

  // Prefer IT Vendor Selection, then New Joiners, else first selected — all share Reginold RFQ Entry
  const itPrimary = checked.find((c) =>
    isItVendorSelection(c.pr.vendorSelection || c.pr.vendor_selection)
  );
  const njlPrimary = checked.find((c) => isNewJoinersLaptopPr(c.pr));
  const primary = itPrimary || njlPrimary || checked[0];
  const primaryPrId = primary.prId;

  const [ins] = await pool.query(
    `INSERT INTO rfq_bundles (primary_pr_id, created_by) VALUES (?, ?)`,
    [primaryPrId, user.id || null]
  );
  const bundleId = ins.insertId;
  for (const { prId } of checked) {
    await pool.query(
      `INSERT INTO rfq_bundle_members (bundle_id, pr_id, is_primary) VALUES (?, ?, ?)`,
      [bundleId, prId, prId === primaryPrId ? 1 : 0]
    );
  }

  const bundle = await getRfqBundleForPr(primaryPrId);
  return {
    bundleId,
    primaryPrId,
    primaryTaskId: primary.taskId,
    members: bundle?.members || checked.map((c) => mapBundleMemberSummary(c.pr, { isPrimary: c.prId === primaryPrId })),
  };
}

async function finalizeRfqBundleSiblings(user, primaryPrId, { recommendedVendorName, justification, quotePriceLabel }) {
  const bundle = await getRfqBundleForPr(primaryPrId);
  if (!bundle || Number(bundle.primaryPrId) !== Number(primaryPrId)) return [];
  const primaryLabel = bundle.members.find((m) => m.isPrimary)?.prNumber || `PR#${primaryPrId}`;
  const advanced = [];
  for (const member of bundle.members) {
    if (Number(member.prId) === Number(primaryPrId)) continue;
    const siblingId = Number(member.prId);
    await pool.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ?
         AND task_type = 'RFQ_ENTRY'
         AND assigned_role = 'Requester'
         AND status = 'pending'`,
      [siblingId]
    );
    await getOrCreateRfqConfig(siblingId);
    const siblingJustification = [
      `Combined RFQ with ${primaryLabel}.`,
      `Recommended vendor: ${recommendedVendorName} (${quotePriceLabel}).`,
      justification ? `Justification: ${justification}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    await pool.query(
      `UPDATE rfq_configs
       SET recommendation_justification = ?,
           requester_submitted_at = NOW(), send_back_remarks = NULL, updated_at = NOW()
       WHERE pr_id = ?`,
      [siblingJustification, siblingId]
    );
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, ?, ?, 'submitted', ?)`,
      [
        siblingId,
        STAGE.RFQ_REQUESTER_SUBMIT,
        user.id,
        `Combined RFQ submitted with ${primaryLabel}. Recommended vendor: ${recommendedVendorName} (${quotePriceLabel}).`,
      ]
    );
    await startOwnVendorPostRfqWorkflow(siblingId);
    advanced.push(siblingId);
  }
  return advanced;
}

export async function getRfqByPrId(user, prId) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (!(await userCanViewPrQuotes(user, pr))) {
    throw new Error('Unauthorized');
  }
  const isScmViewer = ['SCM Buyer', 'SCM Manager'].includes(user.role);
  if (isScmViewer && isSassPurchaseType(pr.purchaseType || pr.purchase_type)) {
    throw new Error('Cloud Subscription requests are not handled in SCM RFQ Entry');
  }
  const rfqBundle = await getRfqBundleForPr(prId);
  const quotePrId =
    rfqBundle && Number(rfqBundle.primaryPrId) !== Number(prId)
      ? Number(rfqBundle.primaryPrId)
      : Number(prId);
  const config = await getOrCreateRfqConfig(quotePrId);
  const invitations = await getInvitationsWithSubmissions(quotePrId);
  let rfqClosed = false;
  if (isScmViewer) {
    const [openPo] = await pool.query(
      `SELECT id FROM purchase_orders
       WHERE pr_id = ?
         AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'rejected')
       LIMIT 1`,
      [prId]
    );
    rfqClosed = Boolean(openPo.length);
  }
  return { pr, invitations, config, rfqClosed, rfqBundle };
}

export async function getRfqByToken(token) {
  const [rows] = await pool.query(
    `SELECT ri.*, pr.id AS pr_id FROM rfq_invitations ri
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE ri.access_token = ?`,
    [token]
  );
  if (!rows.length) throw new Error('Invalid or expired RFQ link');

  const inv = rows[0];
  const pr = await getPurchaseRequestById(inv.pr_id);
  const config = await getOrCreateRfqConfig(inv.pr_id);

  const [submissions] = await pool.query(
    `SELECT * FROM vendor_quotation_submissions WHERE rfq_invitation_id = ? ORDER BY round DESC LIMIT 1`,
    [inv.id]
  );
  const latestSubmission = submissions[0] || null;

  return {
    invitation: {
      id: inv.id,
      vendorName: inv.vendor_name,
      vendorEmail: inv.vendor_email,
      round: inv.round,
      status: inv.status,
      sendBackReason: inv.send_back_reason,
      sendBackFields: parseJsonArray(inv.send_back_fields),
    },
    pr,
    latestSubmission: latestSubmission
      ? {
          round: latestSubmission.round,
          quotedPrice: Number(latestSubmission.quoted_price),
          leadTime: latestSubmission.lead_time_days,
          paymentTerms: latestSubmission.payment_terms,
          warranty: latestSubmission.warranty || '',
          deliveryTerms: latestSubmission.delivery_terms || '',
          compliance: Boolean(latestSubmission.compliance),
          vendorNotes: latestSubmission.vendor_notes,
          quotationFileName: latestSubmission.quotation_file_name || '',
          status: latestSubmission.status,
        }
      : null,
    canSubmit: inv.status === 'invited' || inv.status === 'sent_back',
    fieldDefinitions: config.fieldDefinitions.filter((f) => f.filledBy === 'vendor'),
  };
}

export async function submitVendorQuotation(token, body = {}) {
  const [rows] = await pool.query(`SELECT * FROM rfq_invitations WHERE access_token = ?`, [token]);
  if (!rows.length) throw new Error('Invalid RFQ link');

  const inv = rows[0];
  if (inv.status !== 'invited' && inv.status !== 'sent_back') {
    throw new Error('Quotation already submitted. Wait for buyer feedback if revision is needed.');
  }

  const pr = await getPurchaseRequestById(inv.pr_id);
  applyQuoteLineItemsToSubmissionBody(body, pr);

  const {
    quotedPrice,
    leadTime,
    paymentTerms,
    compliance,
    vendorNotes,
    warranty,
    deliveryTerms,
    quotationFileName,
    quotationFileData,
  } = body;
  if (quotedPrice == null || Number.isNaN(Number(quotedPrice)) || Number(quotedPrice) < 0) {
    throw new Error('Quoted price is required');
  }

  const config = await getOrCreateRfqConfig(inv.pr_id);
  const { core, customFields } = extractCoreVendorValues(body, config.fieldDefinitions);

  const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: body.quotationFiles });
  if (!quotationFileName || !quotationFileData) {
    if (!extraIncoming.length) {
      throw new Error('Quotation file is required (PDF or image)');
    }
  }
  const primaryFile = quotationFileName && quotationFileData
    ? { fileName: quotationFileName, fileData: quotationFileData }
    : extraIncoming[0];
  const fileInfo = await saveQuotationFile(inv.id, inv.round, primaryFile.fileName, primaryFile.fileData);
  if (!fileInfo.filePath && !fileInfo.buffer) {
    throw new Error('Failed to save quotation file');
  }

  const [ins] = await pool.query(
    `INSERT INTO vendor_quotation_submissions
     (rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance, vendor_notes, warranty, delivery_terms, quotation_file_name, quotation_file_path, quotation_file_data, custom_fields, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')`,
    [
      inv.id,
      inv.round,
      Number(core.quotedPrice),
      Number(core.leadTime) || 0,
      core.paymentTerms || 'Net 30',
      core.compliance !== false ? 1 : 0,
      core.vendorNotes || '',
      core.warranty || '',
      core.deliveryTerms || '',
      fileInfo.fileName,
      fileInfo.filePath,
      quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk),
      JSON.stringify(customFields),
    ]
  );
  if (!useGcsForNewUploads()) await persistPrimaryQuotationBlob(ins.insertId, fileInfo.buffer);
  await persistQuoteFileSet({
    submissionId: ins.insertId,
    invitationId: inv.id,
    round: inv.round,
    quote: {
      quotationFiles: quotationFileName && quotationFileData ? extraIncoming : extraIncoming.slice(1),
    },
    existingPrimaryName: fileInfo.fileName,
  });

  await pool.query(
    `UPDATE rfq_invitations SET status = 'submitted', send_back_reason = NULL, send_back_fields = NULL, updated_at = NOW() WHERE id = ?`,
    [inv.id]
  );

  await notifyQuoteSubmittedAssignees(pr, inv, {
    quotedPrice: Number(core.quotedPrice),
    leadTime: Number(core.leadTime) || 0,
    paymentTerms: core.paymentTerms || 'Net 30',
    warranty: core.warranty || '',
    deliveryTerms: core.deliveryTerms || '',
    compliance: core.compliance !== false,
    vendorNotes: core.vendorNotes || '',
  });

  return { message: 'Quotation submitted successfully', round: inv.round };
}

export async function submitManualVendorQuotation(user, invitationId, body = {}) {
  if (!['Requester', 'SCM Buyer'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const [rows] = await pool.query(
    `SELECT ri.*, pr.requester_id FROM rfq_invitations ri
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE ri.id = ?`,
    [invitationId]
  );
  if (!rows.length) throw new Error('RFQ invitation not found');

  const inv = rows[0];
  await assertRequesterRfqAccess(user, { id: inv.pr_id, requesterId: inv.requester_id });
  if (inv.status !== 'invited' && inv.status !== 'sent_back') {
    throw new Error('Quotation already submitted. Use Send Back if vendor must revise.');
  }

  const pr = await getPurchaseRequestById(inv.pr_id);
  applyQuoteLineItemsToSubmissionBody(body, pr);

  const config = await getOrCreateRfqConfig(inv.pr_id);
  const { core, customFields } = extractCoreVendorValues(body, config.fieldDefinitions);
  if (core.quotedPrice == null || Number.isNaN(Number(core.quotedPrice)) || Number(core.quotedPrice) < 0) {
    throw new Error('Quoted price is required');
  }

  let fileInfo = { fileName: '', filePath: null, buffer: null };
  if (body.quotationFileName && body.quotationFileData) {
    fileInfo = await saveQuotationFile(
      inv.id,
      inv.round,
      body.quotationFileName,
      body.quotationFileData
    );
    if (!fileInfo.filePath && !fileInfo.buffer) {
      throw new Error('Failed to save quotation file — try a smaller PDF/image under 5MB');
    }
  } else {
    const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: body.quotationFiles });
    const [prevFiles] = await pool.query(
      `SELECT quotation_file_name, quotation_file_path, quotation_file_data
       FROM vendor_quotation_submissions
       WHERE rfq_invitation_id = ? AND quotation_file_name IS NOT NULL AND quotation_file_name <> ''
       ORDER BY round DESC, id DESC
       LIMIT 1`,
      [inv.id]
    );
    if (!prevFiles.length && !extraIncoming.length) {
      throw new Error('Quotation file is required. Upload a PDF or photo first.');
    }
    if (prevFiles.length) {
      fileInfo = {
        fileName: prevFiles[0].quotation_file_name,
        filePath: prevFiles[0].quotation_file_path,
        buffer: prevFiles[0].quotation_file_data,
      };
    } else {
      fileInfo = await saveQuotationFile(
        inv.id,
        inv.round,
        extraIncoming[0].fileName,
        extraIncoming[0].fileData
      );
      body.quotationFiles = extraIncoming.slice(1);
    }
  }

  const requesterFieldDefs = config.fieldDefinitions.filter((f) => f.filledBy === 'requester');
  const requesterFields = {
    ...(body.requesterFields || {}),
    technicalScore: Number(body.requesterFields?.technicalScore ?? body.technicalScore) || 0,
    commercialScore: Number(body.requesterFields?.commercialScore ?? body.commercialScore) || 0,
    overallScore: Number(body.requesterFields?.overallScore ?? body.overallScore) || 0,
    enteredBy: user.name,
    entryMode: 'manual',
  };
  for (const field of requesterFieldDefs) {
    if (body.requesterFields?.[field.id] !== undefined) {
      requesterFields[field.id] = body.requesterFields[field.id];
    }
  }

  const manualNote = body.vendorNotes?.trim()
    ? body.vendorNotes.trim()
    : `Manually entered by ${user.name}`;

  const [ins] = await pool.query(
    `INSERT INTO vendor_quotation_submissions
     (rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance, vendor_notes, warranty, delivery_terms, quotation_file_name, quotation_file_path, quotation_file_data, custom_fields, requester_fields, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')`,
    [
      inv.id,
      inv.round,
      Number(core.quotedPrice),
      Number(core.leadTime) || 0,
      core.paymentTerms || 'Net 30',
      core.compliance !== false ? 1 : 0,
      manualNote,
      core.warranty || '',
      core.deliveryTerms || '',
      fileInfo.fileName,
      fileInfo.filePath,
      quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk),
      JSON.stringify(customFields),
      JSON.stringify(requesterFields),
    ]
  );
  if (fileInfo.buffer && !useGcsForNewUploads()) await persistPrimaryQuotationBlob(ins.insertId, fileInfo.buffer);
  await persistQuoteFileSet({
    submissionId: ins.insertId,
    invitationId: inv.id,
    round: inv.round,
    quote: body,
    existingPrimaryName: fileInfo.fileName,
  });

  await pool.query(
    `UPDATE rfq_invitations SET status = 'submitted', send_back_reason = NULL, send_back_fields = NULL, updated_at = NOW() WHERE id = ?`,
    [inv.id]
  );

  await notifyQuoteSubmittedAssignees(pr, inv, {
    quotedPrice: Number(core.quotedPrice),
    leadTime: Number(core.leadTime) || 0,
    paymentTerms: core.paymentTerms || 'Net 30',
    warranty: core.warranty || '',
    deliveryTerms: core.deliveryTerms || '',
    compliance: core.compliance !== false,
    vendorNotes: manualNote,
  });

  const rfq = await getInvitationsWithSubmissions(inv.pr_id);
  const full = await getRfqByPrId(user, inv.pr_id);
  return {
    message: `Quotation saved for ${inv.vendor_name}. Requester notified by email.`,
    quotations: mapInvitationsToQuotations(rfq),
    tableRows: mapInvitationsToTableRows(rfq, full.config),
    config: full.config,
  };
}

export async function resendRfqInvitationEmail(user, invitationId) {
  if (!['Requester', 'SCM Buyer'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const [rows] = await pool.query(
    `SELECT ri.*, pr.requester_id FROM rfq_invitations ri
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE ri.id = ?`,
    [invitationId]
  );
  if (!rows.length) throw new Error('RFQ invitation not found');

  const inv = rows[0];
  await assertRequesterRfqAccess(user, { id: inv.pr_id, requesterId: inv.requester_id });
  if (inv.invite_mode !== 'email') {
    throw new Error('Manual-entry vendors do not receive RFQ email. Edit the row directly in the table.');
  }

  const pr = await getPurchaseRequestById(inv.pr_id);
  const submitUrl = appUrl(`/vendor/submit-quote/${inv.access_token}`);
  await sendRfqVendorEmail(pr, inv.vendor_name, inv.vendor_email, submitUrl, inv.round);

  return { message: `RFQ email sent to ${inv.vendor_email}` };
}

export async function sendBackVendorQuote(user, invitationId, reason, fields = []) {
  const [rows] = await pool.query(
    `SELECT ri.*, pr.requester_id FROM rfq_invitations ri
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE ri.id = ?`,
    [invitationId]
  );
  if (!rows.length) throw new Error('RFQ invitation not found');

  const inv = rows[0];
  await assertRequesterRfqAccess(user, { id: inv.pr_id, requesterId: inv.requester_id });
  if (inv.status !== 'submitted') {
    throw new Error('Can only send back submitted quotations');
  }

  const config = await getOrCreateRfqConfig(inv.pr_id);
  const newRound = inv.round + 1;
  if (config.maxRounds != null && newRound > config.maxRounds) {
    await pool.query(`UPDATE rfq_configs SET max_rounds = ?, updated_at = NOW() WHERE pr_id = ?`, [
      newRound,
      inv.pr_id,
    ]);
  }

  const reasonText = [reason, ...(fields || [])].filter(Boolean).join('\n');

  await pool.query(
    `UPDATE vendor_quotation_submissions SET status = 'sent_back'
     WHERE rfq_invitation_id = ? AND round = ?`,
    [inv.id, inv.round]
  );

  await pool.query(
    `UPDATE rfq_invitations
     SET status = 'sent_back', round = ?, send_back_reason = ?, send_back_fields = ?, updated_at = NOW()
     WHERE id = ?`,
    [newRound, reason || '', JSON.stringify(fields || []), inv.id]
  );

  const pr = await getPurchaseRequestById(inv.pr_id);
  if (inv.invite_mode !== 'manual') {
    const submitUrl = appUrl(`/vendor/submit-quote/${inv.access_token}`);
    queueRfqSendBackEmail(pr, inv.vendor_name, inv.vendor_email, submitUrl, newRound, reasonText, fields);
  }

  return getInvitationsWithSubmissions(inv.pr_id);
}

export async function saveRfqConfig(
  user,
  prId,
  { fieldDefinitions, maxRounds, recommendedInvitationId, recommendationJustification }
) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (user.role === 'Requester' && !(await userCanActOnRequesterRfq(user, pr))) {
    throw new Error('Unauthorized');
  }

  const config = await getOrCreateRfqConfig(prId);
  if (config.finalizedAt) throw new Error('RFQ already finalized');
  if (user.role === 'Requester' && config.requesterSubmittedAt) {
    throw new Error('RFQ already submitted to SCM');
  }

  let defs = config.fieldDefinitions;
  if (fieldDefinitions?.length) {
    defs = normalizeFieldDefinitions(
      fieldDefinitions.map((f) => ({
        ...f,
        id: f.id || slugifyFieldId(f.label),
        filledBy: f.filledBy === 'requester' ? 'requester' : 'vendor',
      }))
    );
  }

  const nextJustification =
    recommendationJustification !== undefined
      ? String(recommendationJustification || '').trim()
      : config.recommendationJustification || '';

  await pool.query(
    `UPDATE rfq_configs
     SET field_definitions = ?, max_rounds = ?, recommended_invitation_id = ?,
         recommendation_justification = ?, updated_at = NOW()
     WHERE pr_id = ?`,
    [
      JSON.stringify(defs),
      maxRounds ?? config.maxRounds,
      recommendedInvitationId ?? config.recommendedInvitationId,
      nextJustification || null,
      prId,
    ]
  );
  return getOrCreateRfqConfig(prId);
}

/**
 * Delete one negotiation round (Q2+) for every vendor on the PR.
 * Vendors stay. Higher rounds are renumbered down so tabs stay Q1, Q2… with no gaps.
 */
export async function removeRfqNegotiationRound(user, prId, roundInput) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (!(await userCanViewPrQuotes(user, pr))) throw new Error('Unauthorized');
  await assertRequesterRfqAccess(user, pr);

  const target = Math.max(1, Number(roundInput) || 0);
  if (target <= 1) throw new Error('Round Q1 cannot be deleted');

  const config = await getOrCreateRfqConfig(prId);
  if (config.finalizedAt) throw new Error('RFQ already finalized');
  if (user.role === 'Requester' && config.requesterSubmittedAt) {
    throw new Error('RFQ already submitted — rounds cannot be removed');
  }

  const [invRows] = await pool.query(`SELECT id FROM rfq_invitations WHERE pr_id = ?`, [prId]);
  for (const inv of invRows) {
    const invitationId = inv.id;
    const [toDelete] = await pool.query(
      `SELECT id FROM vendor_quotation_submissions WHERE rfq_invitation_id = ? AND round = ?`,
      [invitationId, target]
    );
    for (const sub of toDelete) {
      try {
        await pool.query(`DELETE FROM vendor_quotation_files WHERE submission_id = ?`, [sub.id]);
      } catch {
        /* optional table */
      }
    }
    await pool.query(
      `DELETE FROM vendor_quotation_submissions WHERE rfq_invitation_id = ? AND round = ?`,
      [invitationId, target]
    );
    // Renumber higher rounds down (Q3 → Q2 when Q2 deleted)
    const [higher] = await pool.query(
      `SELECT id, round FROM vendor_quotation_submissions
       WHERE rfq_invitation_id = ? AND round > ?
       ORDER BY round ASC`,
      [invitationId, target]
    );
    for (const row of higher) {
      await pool.query(`UPDATE vendor_quotation_submissions SET round = ? WHERE id = ?`, [
        Number(row.round) - 1,
        row.id,
      ]);
    }
  }

  const prevMax =
    config.maxRounds != null && Number(config.maxRounds) > 0
      ? Number(config.maxRounds)
      : Math.max(target, 1);
  const maxRounds = Math.max(1, prevMax - 1);
  await pool.query(`UPDATE rfq_configs SET max_rounds = ?, updated_at = NOW() WHERE pr_id = ?`, [
    maxRounds,
    prId,
  ]);

  return {
    maxRounds,
    removedRound: target,
    config: await getOrCreateRfqConfig(prId),
  };
}

export async function updateSubmissionReviewFields(user, submissionId, requesterFields) {
  const [rows] = await pool.query(
    `SELECT vqs.*, ri.pr_id, pr.requester_id
     FROM vendor_quotation_submissions vqs
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE vqs.id = ?`,
    [submissionId]
  );
  if (!rows.length) throw new Error('Submission not found');
  const row = rows[0];
  await assertRequesterRfqAccess(user, { id: row.pr_id, requesterId: row.requester_id });

  const existing = parseJsonObject(row.requester_fields);
  const merged = { ...existing, ...(requesterFields || {}) };

  await pool.query(`UPDATE vendor_quotation_submissions SET requester_fields = ? WHERE id = ?`, [
    JSON.stringify(merged),
    submissionId,
  ]);
  return { success: true };
}

export async function finalizeRfq(user, prId, { recommendedInvitationId, taskId, recommendationJustification }) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  const canActRequesterRfq = await userCanActOnRequesterRfq(user, pr);
  if (user.role === 'Requester' && !canActRequesterRfq) throw new Error('Unauthorized');

  const isItVendor = isItVendorSelection(pr.vendorSelection || pr.vendor_selection);
  const isOwnVendor = pr.vendorSelection === 'own' || isItVendor;
  // Keep original Create PO roles: SCM Buyer finalizes; Requester (or assigned RFQ agent) submits own-vendor.
  const isRequester = user.role === 'Requester' || canActRequesterRfq;
  const isScmBuyer = user.role === 'SCM Buyer';

  if (user.role === 'Requester' && !isOwnVendor) {
    throw new Error('RFQ entry for this PR is handled by SCM');
  }
  if (!isRequester && !isScmBuyer) {
    throw new Error('Unauthorized');
  }

  const existingBundle = await getRfqBundleForPr(prId);
  const quotePrId =
    existingBundle && Number(existingBundle.primaryPrId) > 0
      ? Number(existingBundle.primaryPrId)
      : Number(prId);
  // Soft-combine: vendor invitations / recommendation live on the primary PR
  if (isOwnVendor && isRequester && quotePrId !== Number(prId)) {
    return finalizeRfq(user, quotePrId, {
      recommendedInvitationId,
      // Do not pass a sibling task id — primary path completes its own RFQ_ENTRY task
      recommendationJustification,
    });
  }

  const config = await getOrCreateRfqConfig(prId);
  if (config.finalizedAt) throw new Error('RFQ already finalized');
  if (isRequester && config.requesterSubmittedAt) {
    // Allow retry when a prior submit marked the config but failed before L1 task creation
    const [postTasks] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL' AND status = 'pending'
       LIMIT 1`,
      [prId]
    );
    const postRfqStarted =
      Boolean(postTasks.length) ||
      pr.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL ||
      pr.status === PR_STATUS.PENDING_BUSINESS_APPROVAL ||
      pr.status === PR_STATUS.PENDING_CFO_APPROVAL;
    if (postRfqStarted) {
      throw new Error('RFQ already submitted for vendor approval');
    }
  }
  // Own SCM final only after HOD → L2 → CFO post-RFQ (status back to APPROVED)
  if (isOwnVendor && isScmBuyer) {
    if (!config.requesterSubmittedAt) {
      throw new Error('Requester must submit RFQ before SCM finalization');
    }
    if (pr.status !== PR_STATUS.APPROVED) {
      throw new Error(
        pr.prFlow === 'functional'
          ? 'Selected user must approve this PR before SCM final RFQ'
          : 'PR must complete HOD / L2 / CFO vendor approvals before SCM final RFQ'
      );
    }
  }
  if (!isOwnVendor && isScmBuyer && pr.status !== PR_STATUS.APPROVED) {
    throw new Error('PR is not ready for SCM RFQ entry');
  }

  const invitations = await getInvitationsWithSubmissions(quotePrId);
  if (!invitations.length) throw new Error('Invite at least one vendor before submitting RFQ');

  if (!recommendedInvitationId) {
    throw new Error('Select a recommended vendor before submitting RFQ');
  }

  const recommended = invitations.find((i) => i.id === Number(recommendedInvitationId));
  if (!recommended) throw new Error('Recommended vendor not found');

  const latestQuote = findActiveSubmission(recommended);
  if (!latestQuote) {
    throw new Error(activeQuoteErrorMessage(recommended));
  }

  const justification = String(
    recommendationJustification ?? config.recommendationJustification ?? ''
  ).trim();
  if (!justification) {
    throw new Error('Provide justification for the recommended vendor');
  }

  const requesterFieldDefs = config.fieldDefinitions.filter((f) => f.filledBy === 'requester' && f.required);
  for (const field of requesterFieldDefs) {
    const val = latestQuote.requesterFields?.[field.id];
    if (val === undefined || val === null || val === '') {
      throw new Error(`Fill required field: ${field.label}`);
    }
  }

  const quotePrice = Number(latestQuote.quotedPrice) || 0;
  const [prCurRows] = await pool.query(`SELECT currency FROM purchase_requests WHERE id = ? LIMIT 1`, [
    prId,
  ]);
  const quotePriceLabel = formatCurrency(quotePrice, prCurRows[0]?.currency);
  const justificationNote = ` Justification: ${justification}`;

  // Own vendor + Requester → HOD vendor final → L2 → CFO
  if (isOwnVendor && isRequester) {
    // Complete RFQ Entry task first (Reginold is assignee, not always pr.requester_id)
    if (taskId) {
      try {
        await completeRequesterTask(user, taskId);
      } catch {
        await pool.query(
          `UPDATE workflow_tasks
           SET status = 'completed', completed_at = NOW()
           WHERE pr_id = ?
             AND task_type = 'RFQ_ENTRY'
             AND assigned_role = 'Requester'
             AND status = 'pending'
             AND (assigned_user_id = ? OR id = ?)`,
          [prId, user.id, taskId]
        );
      }
    }
    await pool.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ?
         AND task_type = 'RFQ_ENTRY'
         AND assigned_role = 'Requester'
         AND status = 'pending'`,
      [prId]
    );
    await pool.query(
      `UPDATE rfq_configs
       SET recommended_invitation_id = ?, recommendation_justification = ?,
           requester_submitted_at = NOW(), send_back_remarks = NULL, updated_at = NOW()
       WHERE pr_id = ?`,
      [recommendedInvitationId, justification, prId]
    );
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, ?, ?, 'submitted', ?)`,
      [
        prId,
        STAGE.RFQ_REQUESTER_SUBMIT,
        user.id,
        `RFQ submitted for Vendor Final Approval. Recommended vendor: ${recommended.vendorName} (${quotePriceLabel}).${justificationNote}`,
      ]
    );
    await startOwnVendorPostRfqWorkflow(prId);
    const combinedPrIds = await finalizeRfqBundleSiblings(user, prId, {
      recommendedVendorName: recommended.vendorName,
      justification,
      quotePriceLabel,
    });
    queueApproverActionConfirmationForUser(prId, user, 'submitted', {
      remarks: `RFQ submitted for Vendor Final Approval. Recommended vendor: ${recommended.vendorName} (${quotePriceLabel}).${justificationNote}`,
      approverRole: user.role,
    });
    return {
      success: true,
      recommendedVendor: recommended.vendorName,
      combinedPrIds,
      message:
        combinedPrIds.length > 0
          ? `Combined RFQ submitted for ${1 + combinedPrIds.length} PRs — HOD vendor final approval`
          : 'RFQ submitted for HOD vendor final approval',
    };
  }

  await pool.query(
    `UPDATE rfq_configs
     SET recommended_invitation_id = ?, recommendation_justification = ?, finalized_at = NOW(), send_back_remarks = NULL, updated_at = NOW()
     WHERE pr_id = ?`,
    [recommendedInvitationId, justification, prId]
  );

  if (taskId) {
    try {
      await completeRequesterTask(user, taskId);
    } catch {
      // SCM Go PO may pass a buyer RFQ_ENTRY task id — completed below
    }
  }

  await pool.query(
    `UPDATE workflow_tasks
     SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'RFQ_ENTRY' AND status = 'pending'`,
    [prId]
  );

  // SCM Buyer vendor selection / final RFQ — always record in approval history
  const selectionRemarks = isOwnVendor
    ? `SCM Buyer Final RFQ — vendor selected: ${recommended.vendorName} (${quotePriceLabel}). Sent to Create PO.${justificationNote}`
    : `SCM Buyer Vendor Selection — recommended vendor: ${recommended.vendorName} (${quotePriceLabel}). Sent to SCM Manager Vendor Approval.${justificationNote}`;

  await pool.query(
    `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
     VALUES (?, ?, ?, 'approved', ?)`,
    [prId, STAGE.RFQ_SCM_BUYER_SELECTION, user.id, selectionRemarks]
  );

  if (isOwnVendor && isScmBuyer) {
    // Own: after CFO → SCM final RFQ → Create PO (no SCM Manager vendor step)
    await moveToScmCreatePo(prId);
  } else {
    // SCM vendor: SCM RFQ → SCM Manager vendor approval → Create PO
    await startScmVendorPostRfqWorkflow(prId);
  }

  queueApproverActionConfirmationForUser(prId, user, 'approved', {
    remarks: selectionRemarks,
    approverRole: user.role,
  });

  return {
    success: true,
    recommendedVendor: recommended.vendorName,
    goPo: true,
    nextStep: isOwnVendor && isScmBuyer ? 'create_po' : 'rfq_approval',
    message:
      isOwnVendor && isScmBuyer
        ? 'RFQ finalized. Continue to Create PO.'
        : 'RFQ finalized. Task is now in RFQ Approval.',
  };
}

async function getRequesterEmailForPr(prId) {
  const [rows] = await pool.query(
    `SELECT u.email, pr.department_id
     FROM purchase_requests pr
     JOIN users u ON u.id = pr.requester_id
     WHERE pr.id = ?`,
    [prId]
  );
  if (!rows.length) throw new Error('Requester not found');
  return { email: rows[0].email, departmentId: rows[0].department_id };
}

async function resolvePostRfqManager(requesterEmail, departmentId, level) {
  let workflowRole = 'PR Manager';
  let manager = null;

  if (level === 'hod') {
    workflowRole = 'HOD Approver';
    manager = await getL1ManagerForEmail(requesterEmail);
  } else if (level === 'l2') {
    workflowRole = 'PR Manager';
    manager = await getL2ManagerForEmail(requesterEmail);
  } else if (level === 'scm_manager') {
    workflowRole = 'SCM Manager';
    const mgr = await resolveScmManagerUser();
    if (mgr) {
      return {
        userId: mgr.id,
        email: mgr.email,
        name: mgr.name,
        workflowRole,
      };
    }
    return { userId: null, email: null, name: null, workflowRole };
  }

  if (!manager?.email) {
    return { userId: null, email: null, name: null, workflowRole };
  }

  const userId = await ensureApproverUser(manager, workflowRole, departmentId);
  return {
    userId,
    email: manager.email,
    name: manager.name,
    workflowRole,
  };
}

/** New Joiners post-RFQ: pending L1 → Mugesh, pending L2 → Srivaths. */
async function healNewJoinersPostRfqAssignees(prId, departmentId = null) {
  try {
    const pr = await getPurchaseRequestById(prId);
    if (!isNewJoinersLaptopPr(pr)) return;
    const dept = departmentId ?? pr.departmentId ?? pr.department_id ?? null;
    const mugeshId = await ensureApproverUser(
      { email: SASS_MUGESH_EMAIL, name: SASS_MUGESH_NAME },
      'HOD Approver',
      dept
    );
    const l2Id = await ensureApproverUser(
      { email: SASS_L2_EMAIL, name: SASS_L2_NAME },
      'PR Manager',
      dept
    );
    if (mugeshId) {
      await pool.query(
        `UPDATE workflow_tasks
         SET assigned_user_id = ?, assigned_role = 'HOD Approver'
         WHERE pr_id = ?
           AND task_type = 'RFQ_POST_APPROVAL'
           AND status = 'pending'
           AND assigned_role = 'HOD Approver'
           AND (assigned_user_id IS NULL OR assigned_user_id <> ?)`,
        [mugeshId, prId, mugeshId]
      );
    }
    if (l2Id) {
      await pool.query(
        `UPDATE workflow_tasks
         SET assigned_user_id = ?, assigned_role = 'PR Manager'
         WHERE pr_id = ?
           AND task_type = 'RFQ_POST_APPROVAL'
           AND status = 'pending'
           AND assigned_role = 'PR Manager'
           AND (assigned_user_id IS NULL OR assigned_user_id <> ?)`,
        [l2Id, prId, l2Id]
      );
    }
  } catch (err) {
    console.warn('healNewJoinersPostRfqAssignees:', err.message);
  }
}

/**
 * Reginold's managers after RFQ Entry (IT Vendor + New Joiners):
 * L1 = Mugesh, L2 = Srivaths — person-assigned, not an open HOD queue.
 */
async function resolveReginoldPostRfqManager(departmentId, level) {
  const workflowRole = level === 'hod' ? 'HOD Approver' : 'PR Manager';
  const person =
    level === 'hod'
      ? { email: SASS_MUGESH_EMAIL, name: SASS_MUGESH_NAME }
      : { email: SASS_L2_EMAIL, name: SASS_L2_NAME };
  const userId = await ensureApproverUser(person, workflowRole, departmentId);
  if (!userId) {
    throw new Error(
      level === 'hod'
        ? "Could not resolve Reginold's L1 Manager (Mugesh)"
        : "Could not resolve Reginold's L2 Manager (Srivaths)"
    );
  }
  return {
    userId,
    email: person.email,
    name: person.name,
    workflowRole,
  };
}

async function createPostRfqApprovalTask(conn, prId, level) {
  const requester = await getRequesterEmailForPr(prId);
  let assignee;
  let pendingPr = null;
  try {
    pendingPr = await getPurchaseRequestById(prId);
  } catch (err) {
    console.warn('createPostRfqApprovalTask PR load skipped:', err.message);
  }
  const isIt = isItVendorSelection(pendingPr?.vendorSelection || pendingPr?.vendor_selection);
  const isNjl = isNewJoinersLaptopPr(pendingPr);

  // IT Vendor + New Joiners: Reginold RFQ → L1 Mugesh → L2 Srivaths
  if ((isIt || isNjl) && (level === 'hod' || level === 'l2')) {
    try {
      assignee = await resolveReginoldPostRfqManager(requester.departmentId, level);
    } catch (err) {
      console.warn('Reginold L1/L2 (Mugesh/Srivaths) resolve skipped:', err.message);
    }
  }

  if (!assignee) {
    assignee = await resolvePostRfqManager(requester.email, requester.departmentId, level);
  }

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  // SCM Buyer is role-queued (any active buyer can act). SCM Manager is assigned to Rajeev.
  // Reginold L1/L2 must always be person-assigned (Mugesh / Srivaths).
  const roleQueued = assignee.workflowRole === 'SCM Buyer';
  const assignedUserId = roleQueued ? null : assignee.userId;
  if (!roleQueued && !assignedUserId) {
    throw new Error(`No assignee resolved for post-RFQ ${level} on PR ${prId}`);
  }
  const sql = `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'RFQ_POST_APPROVAL', ?, ?, 'pending', ?)`;
  const params = [prId, assignee.workflowRole, assignedUserId, dueDate.toISOString().split('T')[0]];

  if (conn) {
    await conn.query(sql, params);
  } else {
    await pool.query(sql, params);
  }

  return assignee;
}

async function buildRfqSummary(prId) {
  const config = await getOrCreateRfqConfig(prId);
  const invitations = await getInvitationsWithSubmissions(prId);
  if (!invitations.length) return null;

  const [prCurrencyRows] = await pool.query(
    `SELECT currency FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  const currency = normalizeEmailCurrency(prCurrencyRows[0]?.currency);

  const recommended = invitations.find((i) => i.id === config.recommendedInvitationId);
  const latest =
    latestComparableSubmission(recommended) ||
    recommended?.submissions?.find((s) => s.status === 'submitted' || s.status === 'sent_back');
  const recommendedQuoteLineItems = Array.isArray(latest?.quoteLineItems)
    ? latest.quoteLineItems
    : Array.isArray(latest?.customFields?.quoteLineItems)
      ? latest.customFields.quoteLineItems
      : [];

  const vendors = invitations.map((inv) => {
    // Include sent_back rounds — they are prior negotiation history (status flips on Send Back)
    const rounds = (inv.submissions || [])
      .filter((s) => s.status === 'submitted' || s.status === 'sent_back')
      .sort((a, b) => Number(a.round) - Number(b.round))
      .map((s) => {
        const files = listQuotationFilesFromSubmission(s);
        const values = submissionToFieldValues(s);
        const quoteLineItems = Array.isArray(values.quoteLineItems)
          ? values.quoteLineItems
          : s.quoteLineItems || s.customFields?.quoteLineItems || [];
        return {
        round: s.round,
        quotedPrice: s.quotedPrice,
        leadTime: s.leadTime,
        paymentTerms: s.paymentTerms || '',
        warranty: s.warranty || '',
        quotationFileName: s.quotationFileName || files[0]?.fileName || '',
        quotationFiles: files.map(({ fileName, id, isPrimary }) => ({ fileName, id, isPrimary })),
        quotationFilePath: s.quotationFilePath || '',
        submissionId: s.id,
        submittedAt: s.submittedAt,
        quoteLineItems,
        values: { ...values, quoteLineItems },
      };
      });

    const active = latestComparableSubmission(inv);
    return {
      id: inv.id,
      name: inv.vendorName,
      isRecommended: config.recommendedInvitationId === inv.id,
      rounds,
      latest: submissionToFieldValues(active),
      quotationFileName: active?.quotationFileName || '',
      quoteLineItems: active?.quoteLineItems || active?.customFields?.quoteLineItems || [],
    };
  });

  const totalRounds = Math.max(
    1,
    ...vendors.map((v) => Math.max(0, ...(v.rounds || []).map((r) => Number(r.round) || 0))),
    ...vendors.map((v) => (v.rounds || []).length)
  );

  const fieldDefs = normalizeFieldDefinitions(config.fieldDefinitions).map((f) =>
    f.id === 'quotedPrice'
      ? {
          ...f,
          // Rewrite stored "Quoted Price (₹)" (or any currency) to match this PR
          label: quotedPriceFieldLabel(currency),
        }
      : f
  );
  const comparisonRows = fieldDefs
    .filter((f) => shouldIncludeComparisonField(f, vendors))
    .map((f) => {
      const cells = {};
      let bestVendorId = null;
      let bestVal = null;
      for (const vendor of vendors) {
        const raw = vendor.latest?.[f.id];
        cells[vendor.id] = formatMatrixValue(f.id, raw, f.type, currency);
        if (typeof raw === 'number' && !Number.isNaN(raw)) {
          const lower = isLowerBetter(f.id);
          if (bestVal === null || (lower ? raw < bestVal : raw > bestVal)) {
            bestVal = raw;
            bestVendorId = vendor.id;
          }
        }
      }
      return { id: f.id, label: f.label, cells, bestVendorId };
    });

  return {
    currency,
    recommendedVendor: recommended?.vendorName || '',
    recommendationJustification: config.recommendationJustification || '',
    vendorCount: invitations.length,
    quotedPrice: latest?.quotedPrice || 0,
    recommendedRound: latest?.round || null,
    recommendedQuoteLineItems,
    maxRounds: config.maxRounds || 3,
    totalRounds,
    vendors,
    comparisonRows,
  };
}

async function nodemailerAttachment(filename, row) {
  const fromDb = mysqlBlobToBuffer(row.quotation_file_data || row.file_data);
  if (fromDb?.length) {
    return { filename, content: fromDb };
  }
  const stored = row.quotation_file_path || row.file_path;
  const gcsBuf = await bufferFromGcs(stored);
  if (gcsBuf?.length) return { filename, content: gcsBuf };
  const diskBuf = bufferFromDiskPath(stored);
  if (diskBuf?.length) return { filename, content: diskBuf };
  return null;
}

async function loadQuotationMailAttachments(prId) {
  // Always load DB BLOB as fallback — Cloud Run disk is ephemeral; path alone is not enough.
  const [rows] = await pool.query(
    `SELECT vqs.id, vqs.round, vqs.quotation_file_name, vqs.quotation_file_path,
            vqs.quotation_file_data, ri.vendor_name
     FROM vendor_quotation_submissions vqs
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     WHERE ri.pr_id = ?
       AND vqs.quotation_file_name IS NOT NULL AND vqs.quotation_file_name <> ''
     ORDER BY ri.id ASC, vqs.round ASC`,
    [prId]
  );
  const attachments = [];
  const seen = new Set();
  for (const row of rows) {
    const safeVendor = String(row.vendor_name || 'vendor').replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeFile = String(row.quotation_file_name || 'quotation.pdf').replace(
      /[^a-zA-Z0-9._-]/g,
      '_'
    );
    const filename = `${safeVendor}_R${row.round}_${safeFile}`;
    const attachment = await nodemailerAttachment(filename, row);
    if (!attachment) {
      console.warn(
        `Quotation attachment missing for PR ${prId} submission ${row.id} (${filename}) — no GCS object, disk file, or DB blob`
      );
      continue;
    }
    // Avoid duplicate filenames when multiple vendors share a name
    let uniqueName = filename;
    let n = 2;
    while (seen.has(uniqueName.toLowerCase())) {
      uniqueName = `${safeVendor}_R${row.round}_${n}_${safeFile}`;
      n += 1;
    }
    seen.add(uniqueName.toLowerCase());
    attachments.push({ ...attachment, filename: uniqueName });
  }

  try {
    const ids = rows.map((r) => r.id).filter(Boolean);
    if (ids.length) {
      const [extras] = await pool.query(
        `SELECT vqf.file_name, vqf.file_path, vqf.file_data, vqs.round, ri.vendor_name
         FROM vendor_quotation_files vqf
         JOIN vendor_quotation_submissions vqs ON vqs.id = vqf.submission_id
         JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
         WHERE vqf.submission_id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      for (const extra of extras) {
        const safeVendor = String(extra.vendor_name || 'vendor').replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeFile = String(extra.file_name || 'quotation.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
        const filename = `${safeVendor}_R${extra.round}_${safeFile}`;
        const attachment = await nodemailerAttachment(filename, {
          quotation_file_data: extra.file_data,
          quotation_file_path: extra.file_path,
        });
        if (!attachment) {
          console.warn(
            `Extra quotation attachment missing for PR ${prId} (${filename}) — no GCS object, disk file, or DB blob`
          );
          continue;
        }
        let uniqueName = filename;
        let n = 2;
        while (seen.has(uniqueName.toLowerCase())) {
          uniqueName = `${safeVendor}_R${extra.round}_${n}_${safeFile}`;
          n += 1;
        }
        seen.add(uniqueName.toLowerCase());
        attachments.push({ ...attachment, filename: uniqueName });
      }
    }
  } catch (err) {
    if (String(err?.code || '') !== 'ER_NO_SUCH_TABLE') {
      console.warn('Extra quotation mail attachments skipped:', err.message);
    }
  }
  return attachments;
}

/** Collect quotation files (disk or DB) for RFQ approval emails */
export async function collectQuotationAttachments(prId) {
  return loadQuotationMailAttachments(prId);
}

export async function getRfqEmailPack(prId) {
  const rfqSummary = await buildRfqSummary(prId);
  const quoteAttachments = await loadQuotationMailAttachments(prId);
  let prDocs = [];
  try {
    const { loadPrAttachmentsForMail } = await import('./prAttachmentService.js');
    prDocs = await loadPrAttachmentsForMail(prId);
  } catch (err) {
    console.warn(`PR/FSD attachments for mail PR ${prId} skipped:`, err.message);
  }

  const seen = new Set(quoteAttachments.map((a) => String(a.filename || '').toLowerCase()));
  const merged = [...quoteAttachments];
  for (const doc of prDocs) {
    let filename = doc.filename;
    let n = 2;
    while (seen.has(String(filename).toLowerCase())) {
      const ext = path.extname(doc.filename);
      const base = path.basename(doc.filename, ext);
      filename = `${base}_${n}${ext}`;
      n += 1;
    }
    seen.add(String(filename).toLowerCase());
    merged.push({ ...doc, filename });
  }

  console.log(
    `Mail file pack for PR ${prId}: ${quoteAttachments.length} quotation + ${prDocs.length} PR/FSD = ${merged.length}`
  );
  return {
    rfqSummary,
    attachments: merged,
  };
}

/**
 * Queue approval/step mail with RFQ negotiation summary + quotation file attachments.
 * Used by Standard Own (after quote rounds → L1/L2/CFO → SCM Buyer), SCM vendor path,
 * Functional Own → SCM Buyer, Create PO, etc.
 */
export async function queuePostQuotationApprovalMail(pr, assignedRole, options = {}) {
  // Cloud Subscription never involves SCM — refuse RFQ Entry step mails to buyers
  const purchaseType = String(pr?.purchaseType || pr?.purchase_type || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (
    options.rfqEntry &&
    assignedRole === 'SCM Buyer' &&
    (purchaseType === 'sass' || purchaseType === 'saas' || purchaseType === 'cloud_subscription')
  ) {
    console.log(
      `Skipped SCM RFQ Entry mail for Cloud Subscription PR ${pr?.prNumber || pr?.id || ''}`
    );
    return { rfqSummary: null, attachments: [] };
  }

  const prId = pr?.id || pr?.prId;
  let pack = { rfqSummary: null, attachments: [] };
  if (prId) {
    try {
      pack = await getRfqEmailPack(prId);
    } catch (err) {
      // Never block step mail if quotation pack fails (SCM Buyer still needs Create PO / RFQ mail)
      console.warn(
        `RFQ email pack failed for PR ${pr?.prNumber || prId} → ${assignedRole}:`,
        err.message
      );
    }
  }
  const namedFiles = [];
  for (const vendor of pack.rfqSummary?.vendors || []) {
    for (const round of vendor.rounds || []) {
      if (round.quotationFileName) namedFiles.push(round.quotationFileName);
      for (const f of round.quotationFiles || []) {
        if (f?.fileName) namedFiles.push(f.fileName);
      }
    }
  }
  if (namedFiles.length && !(pack.attachments || []).length) {
    console.warn(
      `RFQ step mail PR ${pr?.prNumber || prId} → ${assignedRole}: ${namedFiles.length} quotation file name(s) but 0 attachments loaded (missing DB blobs?)`
    );
  }

  let approverEmails = [...(options.approverEmails || [])].map((e) => String(e || '').trim()).filter(Boolean);
  if (assignedRole === 'SCM Buyer') {
    try {
      const buyers = await getScmBuyerNotifyEmails();
      approverEmails = [...new Set([...approverEmails, ...buyers])];
    } catch (err) {
      console.warn('getScmBuyerNotifyEmails failed:', err.message);
    }
  }

  if (!approverEmails.length && assignedRole === 'SCM Buyer') {
    console.warn(
      `No SCM Buyer emails resolved for PR ${pr?.prNumber || prId} — step mail may be skipped`
    );
  }

  queuePrApprovalPendingNotification(
    pr,
    assignedRole,
    options.requester || { name: pr?.requester || '', email: '' },
    options.departmentId ?? pr?.departmentId ?? null,
    {
      ...options,
      approverEmails: approverEmails.length ? approverEmails : undefined,
      rfqSummary: pack.rfqSummary,
      attachments: pack.attachments,
    }
  );
  return pack;
}

/** Own vendor + Requester RFQ submit → L1 vendor final (Standard Own after quotation rounds) */
async function startOwnVendorPostRfqWorkflow(prId) {
  await pool.query(
    `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
    [PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL, STAGE.RFQ_MANAGER_REVIEW, prId]
  );

  // Clear any stale pending post-RFQ tasks before creating the L1 vendor-final task
  await pool.query(
    `UPDATE workflow_tasks
     SET status = 'cancelled', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL' AND status = 'pending'`,
    [prId]
  );

  const assignee = await createPostRfqApprovalTask(null, prId, 'hod');
  const pr = await getPurchaseRequestById(prId);

  const isNjl = isNewJoinersLaptopPr(pr);
  const isIt = isItVendorSelection(pr?.vendorSelection || pr?.vendor_selection);
  // New Joiners: L1 = Mugesh, L2 = Srivaths. IT Vendor: L1/L2 are Reginold's managers.
  const l1StageLabel = isNjl || isIt
    ? "Reginold's L1 Manager (Mugesh) Approval"
    : 'L1 Manager Vendor Final Approval';
  await queuePostQuotationApprovalMail(pr, 'HOD Approver', {
    postRfq: true,
    stageLabel: l1StageLabel,
    approverEmails: assignee.email ? [assignee.email] : undefined,
    approverName: assignee.name || SASS_MUGESH_NAME,
  });
  queueRequesterStepProgressNotification(pr, {
    action: 'submitted',
    actorRole: 'Requester',
    actorName: pr.requester,
    completedStepLabel: isNjl || isIt
      ? 'RFQ Entry (Reginold) submitted'
      : 'RFQ Entry (Own Vendor) submitted',
    nextStepLabel: l1StageLabel,
    requesterName: pr.requester,
  });
}

/** SCM path after SCM RFQ: SCM Manager vendor selection approval */
async function startScmVendorPostRfqWorkflow(prId) {
  await pool.query(
    `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
    [PR_STATUS.PENDING_BUSINESS_APPROVAL, STAGE.BUSINESS_REVIEW, prId]
  );

  const assignee = await createPostRfqApprovalTask(null, prId, 'scm_manager');
  const pr = await getPurchaseRequestById(prId);

  await queuePostQuotationApprovalMail(pr, 'SCM Manager', {
    postRfq: true,
    stageLabel: 'SCM Manager Vendor Approval',
    approverEmails: assignee.email ? [assignee.email] : undefined,
    approverName: assignee.name || undefined,
  });
  queueRequesterStepProgressNotification(pr, {
    action: 'approve',
    actorRole: 'SCM Buyer',
    completedStepLabel: 'SCM RFQ / Vendor Selection',
    nextStepLabel: 'SCM Manager Vendor Approval',
    requesterName: pr.requester,
  });
}

/** Own path after CFO post-RFQ: notify SCM Buyer to run final RFQ (/scm/rfq-entry) */
async function notifyScmBuyerForFinalRfq(prId) {
  const [flagRows] = await pool.query(
    `SELECT po_creation_by FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  if (String(flagRows[0]?.po_creation_by || 'scm') === 'requester') {
    await moveToScmCreatePo(prId, {
      actorRole: 'L2 Manager',
      completedStepLabel: 'L2 Manager Approval',
    });
    return;
  }
  const pr = await getPurchaseRequestById(prId);
  const itVendor = isItVendorSelection(pr?.vendorSelection || pr?.vendor_selection);
  const njl = isNewJoinersLaptopPr(pr);
  if (itVendor || njl) {
    await pool.query(
      `UPDATE purchase_requests SET current_stage = ?, updated_at = NOW() WHERE id = ?`,
      [STAGE.RFQ_SCM_BUYER_SELECTION, prId]
    );
  }

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 5);
  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'RFQ_ENTRY', 'SCM Buyer', ?, 'pending', ?)`,
    [prId, null, dueDate.toISOString().split('T')[0]]
  );

  await queuePostQuotationApprovalMail(pr, 'SCM Buyer', {
    rfqEntry: true,
    stageLabel: itVendor ? 'SCM RFQ Entry' : 'SCM Final RFQ',
    approverName: 'SCM Buyer',
  });
  queueRequesterStepProgressNotification(pr, {
    action: 'approve',
    actorRole: itVendor ? 'L2 Manager' : 'CFO',
    completedStepLabel: itVendor ? 'L2 Manager Approval' : 'Mugesh Vendor Final Approval',
    nextStepLabel: itVendor ? 'SCM RFQ Entry' : 'SCM Final RFQ',
    requesterName: pr.requester,
  });
}

/** Own path after SCM final RFQ, or after L2/Mugesh when the requester creates the PO. */
async function moveToScmCreatePo(prId, meta = {}) {
  await pool.query(
    `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
    [PR_STATUS.PENDING_SCM_PO, STAGE.SCM_PO_CREATE, prId]
  );

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  const [flagRows] = await pool.query(
    `SELECT po_creation_by, requester_id FROM purchase_requests WHERE id = ?`,
    [prId]
  );
  const requesterCreates = String(flagRows[0]?.po_creation_by || 'scm') === 'requester';
  if (requesterCreates) {
    await pool.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending'
         AND assigned_role IN ('SCM Buyer', 'SCM Manager')`,
      [prId]
    );
    const [openRequester] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL'
         AND assigned_role = 'Requester' AND status = 'pending'
       LIMIT 1`,
      [prId]
    );
    if (openRequester.length) return;
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
       VALUES (?, 'RFQ_POST_APPROVAL', 'Requester', ?, 'pending', ?)`,
      [prId, flagRows[0].requester_id, dueDate.toISOString().split('T')[0]]
    );
    const pr = await getPurchaseRequestById(prId);
    const [reqRows] = await pool.query(`SELECT name, email FROM users WHERE id = ?`, [
      flagRows[0].requester_id,
    ]);
    await queuePostQuotationApprovalMail(pr, 'Requester', {
      postRfq: true,
      createPo: true,
      stageLabel: 'Requester PO Create',
      approverEmails: reqRows[0]?.email ? [reqRows[0].email] : undefined,
      approverName: reqRows[0]?.name || pr.requester,
      ccEmails: [],
    });
    queueRequesterStepProgressNotification(pr, {
      action: 'approve',
      actorRole: meta.actorRole || 'SCM Buyer',
      completedStepLabel: meta.completedStepLabel || 'SCM Final RFQ',
      nextStepLabel: 'Requester Create PO',
      requesterName: pr.requester,
    });
    return;
  }

  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'RFQ_POST_APPROVAL', 'SCM Buyer', ?, 'pending', ?)`,
    [prId, null, dueDate.toISOString().split('T')[0]]
  );

  const pr = await getPurchaseRequestById(prId);
  await queuePostQuotationApprovalMail(pr, 'SCM Buyer', {
    postRfq: true,
    createPo: true,
    stageLabel: 'SCM PO Create',
    approverName: 'SCM Buyer',
    ccEmails: [],
  });
  queueRequesterStepProgressNotification(pr, {
    action: 'approve',
    actorRole: 'SCM Buyer',
    completedStepLabel: 'SCM Final RFQ',
    nextStepLabel: 'SCM Buyer Create PO',
    requesterName: pr.requester,
  });
}

async function getPendingPostRfqTask(prId) {
  const [rows] = await pool.query(
    `SELECT id, assigned_role, assigned_user_id
     FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [prId]
  );
  return rows[0] || null;
}

async function resolvePostRfqRoleConfigForUser(user, prId, prStatus) {
  const pendingTask = await getPendingPostRfqTask(prId);

  // Assigned person (any JWT role) may act as the task's workflow role
  if (pendingTask?.assigned_user_id === user.id) {
    const cfg = getPostRfqRoleConfig(pendingTask.assigned_role);
    if (cfg && cfg.status === prStatus) {
      return { roleConfig: cfg, workflowRole: pendingTask.assigned_role, pendingTask };
    }
  }

  // Super Admin / admin override: act as the role required for the current PR status
  if (user.role === 'Super Admin') {
    if (pendingTask?.assigned_role) {
      const fromTask = getPostRfqRoleConfig(pendingTask.assigned_role);
      if (fromTask && fromTask.status === prStatus) {
        return { roleConfig: fromTask, workflowRole: pendingTask.assigned_role, pendingTask };
      }
    }
    for (const [role, cfg] of Object.entries(POST_RFQ_ROLE_MAP)) {
      if (cfg.status === prStatus) {
        return { roleConfig: cfg, workflowRole: role, pendingTask };
      }
    }
    throw new Error('PR is not in a post-RFQ approval stage');
  }

  const roleConfig = getPostRfqRoleConfig(user.role);
  if (roleConfig && roleConfig.status === prStatus) {
    // Role-queued: SCM Manager / SCM Buyer — any user of that role may act
    const roleQueued = user.role === 'SCM Manager' || user.role === 'SCM Buyer';
    if (
      pendingTask?.assigned_user_id &&
      pendingTask.assigned_user_id !== user.id &&
      !roleQueued
    ) {
      throw new Error('This RFQ approval is assigned to another manager');
    }
    // If pending task is for a different role, block
    if (
      pendingTask?.assigned_role &&
      pendingTask.assigned_role !== user.role &&
      pendingTask.assigned_user_id &&
      pendingTask.assigned_user_id !== user.id
    ) {
      throw new Error('This RFQ approval is assigned to another manager');
    }
    return { roleConfig, workflowRole: user.role, pendingTask };
  }

  throw new Error('You are not authorized for this RFQ approval step');
}

async function startPostRfqWorkflow(prId) {
  // Kept for compatibility — SCM vendor path uses SCM Manager vendor approval
  return startScmVendorPostRfqWorkflow(prId);
}

const PARAM_ICONS = {
  quotedPrice: 'ri-money-rupee-circle-line',
  leadTime: 'ri-time-line',
  paymentTerms: 'ri-bank-card-line',
  warranty: 'ri-shield-check-line',
  deliveryTerms: 'ri-truck-line',
  compliance: 'ri-shield-star-line',
  technicalScore: 'ri-cpu-line',
  commercialScore: 'ri-bar-chart-box-line',
  overallScore: 'ri-star-line',
};

function paramIcon(fieldId) {
  return PARAM_ICONS[fieldId] || 'ri-list-check';
}

function isLowerBetter(paramId) {
  return paramId === 'quotedPrice' || paramId === 'leadTime';
}

function formatMatrixValue(fieldId, value, fieldType, currency = 'INR') {
  if (value === undefined || value === null || value === '') return '—';
  if (fieldType === 'boolean') return value ? 'Compliant' : 'Non-Compliant';
  if (fieldId === 'quotedPrice') return formatCurrency(Number(value), currency);
  if (fieldId === 'leadTime') return `${value} days`;
  if (['technicalScore', 'commercialScore', 'overallScore'].includes(fieldId)) {
    return `${value}/100`;
  }
  return String(value);
}

/** Score rows only when requester actually entered a value (> 0). Default 0 must not appear in mail/UI. */
function scoreFieldWasEntered(vendors, fieldId) {
  if (!REQUESTER_SCORE_FIELD_IDS.has(fieldId)) return true;
  return (vendors || []).some((v) => {
    const raw = v?.latest?.[fieldId];
    if (raw === undefined || raw === null || raw === '') return false;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0;
  });
}

/** Keep comparison lean: always quoted price; scores only if entered; skip empty optional fields. */
function shouldIncludeComparisonField(field, vendors) {
  const id = field?.id;
  if (!id) return false;
  if (id === 'quotedPrice') return true;
  if (REQUESTER_SCORE_FIELD_IDS.has(id)) {
    return scoreFieldWasEntered(vendors, id);
  }
  // Optional vendor/requester fields — only if at least one vendor has a real value
  return (vendors || []).some((v) => {
    const raw = v?.latest?.[id];
    if (raw === undefined || raw === null || raw === '') return false;
    if (typeof raw === 'number') {
      if (id === 'leadTime') return raw > 0;
      return !Number.isNaN(raw);
    }
    if (typeof raw === 'boolean') return true;
    return String(raw).trim() !== '';
  });
}

/** Same item key RFQ Entry uses when several company requests share one quotation. */
function mergedBundleComparisonLines(members) {
  const byKey = new Map();
  for (const member of members || []) {
    const lines = Array.isArray(member.lineItems) ? member.lineItems : [];
    for (const li of lines) {
      const name = String(li.itemName || li.description || 'Item').trim() || 'Item';
      const key = name.toLowerCase().replace(/\s+/g, ' ');
      const qty = Number(li.quantity) || 0;
      const total = Number(li.total) || 0;
      const unitCost = Number(li.unitCost) || 0;
      const existing = byKey.get(key);
      if (existing) {
        existing.quantity += qty;
        existing.total += total;
        if (!existing.category && li.category) existing.category = String(li.category);
        if (!existing.unitCost && unitCost) existing.unitCost = unitCost;
      } else {
        byKey.set(key, {
          id: `bundle-item-${key.replace(/[^a-z0-9]+/g, '-')}`,
          description: name,
          category: String(li.category || ''),
          quantity: qty,
          uom: String(li.uom || 'Nos'),
          unitCost,
          total,
        });
      }
    }
  }
  return [...byKey.values()];
}

export async function getVendorComparisonMatrix(user, prId) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (isNewJoinersLaptopPr(pr)) {
    await healNewJoinersPostRfqAssignees(prId, pr.departmentId || pr.department_id);
  }

  const pendingTask = await getPendingPostRfqTask(prId);
  const assignedRoleConfig =
    pendingTask?.assigned_user_id === user.id
      ? getPostRfqRoleConfig(pendingTask.assigned_role)
      : null;
  const userRoleConfig = getPostRfqRoleConfig(user.role);
  // Prefer assignment-based config so HOD L1 assignees get Manager Approval permissions
  const roleConfig = assignedRoleConfig || userRoleConfig;
  const postRfqStatuses = Object.values(POST_RFQ_ROLE_MAP).map((c) => c.status);
  const canView =
    roleConfig ||
    user.role === 'Requester' ||
    user.role === 'CFO' ||
    user.role === 'SCM Manager' ||
    user.role === 'SCM Buyer' ||
    user.role === 'HOD Approver' ||
    user.role === 'Super Admin' ||
    pendingTask?.assigned_user_id === user.id ||
    postRfqStatuses.includes(pr.status);
  if (!canView) throw new Error('Unauthorized');

  const rfqBundle = await getRfqBundleForPr(prId);
  const quotePrId =
    rfqBundle && Number(rfqBundle.primaryPrId) > 0 ? Number(rfqBundle.primaryPrId) : Number(prId);
  const config = await getOrCreateRfqConfig(quotePrId);
  const invitations = await getInvitationsWithSubmissions(quotePrId);
  const showFullNegotiation = roleConfig?.showFullNegotiation ?? true;
  const currency = normalizeEmailCurrency(pr.currency || pr.currency_code);

  const vendors = invitations.map((inv) => {
    const activeSubmission = latestComparableSubmission(inv);

    // Include sent_back — Round 1 stays visible after Send Back creates Round 2
    const allRounds = inv.submissions
      .filter((s) => s.status === 'submitted' || s.status === 'sent_back')
      .map((s) => {
        const files = listQuotationFilesFromSubmission(s);
        const values = submissionToFieldValues(s);
        const quoteLineItems = Array.isArray(values.quoteLineItems)
          ? values.quoteLineItems
          : s.quoteLineItems || s.customFields?.quoteLineItems || [];
        return {
        round: s.round,
        values: { ...values, quoteLineItems },
        submittedAt: s.submittedAt,
        quotationFileName: s.quotationFileName || files[0]?.fileName || '',
        quotationFiles: files.map(({ fileName, id, isPrimary }) => ({ fileName, id, isPrimary })),
        hasQuotationFile: Boolean(s.hasQuotationFile || files.length),
        submissionId: s.id,
        sendBackReason: inv.sendBackReason,
        status: s.status,
        quoteLineItems,
      };
      });

    return {
      id: inv.id,
      name: inv.vendorName,
      email: inv.vendorEmail,
      isRecommended: config.recommendedInvitationId === inv.id,
      round: inv.round,
      status: inv.status,
      latest: submissionToFieldValues(activeSubmission),
      latestSubmissionId: activeSubmission?.id || null,
      quotationFileName: activeSubmission?.quotationFileName || '',
      hasQuotationFile: Boolean(activeSubmission?.hasQuotationFile || activeSubmission?.quotationFileName),
      quoteLineItems:
        activeSubmission?.quoteLineItems || activeSubmission?.customFields?.quoteLineItems || [],
      // Always pass full round history for comparison sheet columns (Round 1 + Round 2…)
      // Compact/manager views still use latest for matrix "best" cells via vendor.latest
      rounds: allRounds,
    };
  });

  const parameters = config.fieldDefinitions
    .map((f) => ({
      id: f.id,
      label: f.id === 'quotedPrice' ? quotedPriceFieldLabel(currency) : f.label,
      type: f.type,
      icon: paramIcon(f.id),
      showIn: f.showIn === 'commercial' ? 'commercial' : 'technical',
    }))
    .filter((f) => shouldIncludeComparisonField(f, vendors));

  const matrix = {};
  for (const param of parameters) {
    const values = {};
    let bestVendorId = null;
    let bestVal = null;

    for (const vendor of vendors) {
      const raw = vendor.latest?.[param.id];
      const display = formatMatrixValue(param.id, raw, param.type, currency);
      values[vendor.id] = { raw, display };

      if (typeof raw === 'number' && !Number.isNaN(raw)) {
        const lower = isLowerBetter(param.id);
        if (bestVal === null || (lower ? raw < bestVal : raw > bestVal)) {
          bestVal = raw;
          bestVendorId = vendor.id;
        }
      }
    }

    matrix[param.id] = { values, bestVendorId };
  }

  const recommendedVendor = vendors.find((v) => v.isRecommended);
  const recommendedLatestRound = [...(recommendedVendor?.rounds || [])].sort(
    (a, b) => Number(a.round) - Number(b.round)
  ).pop();
  const quoteLineCandidates = [
    recommendedVendor?.quoteLineItems,
    recommendedLatestRound?.quoteLineItems,
    recommendedLatestRound?.values?.quoteLineItems,
    recommendedVendor?.latest?.quoteLineItems,
  ];
  const recommendedQuoteLineItems =
    quoteLineCandidates.find((rows) => Array.isArray(rows) && rows.length > 0) || [];
  const totalRounds = Math.max(
    1,
    ...vendors.map((v) => Math.max(Number(v.round) || 0, ...(v.rounds || []).map((r) => Number(r.round) || 0))),
    ...vendors.map((v) => (v.rounds || []).length)
  );
  const configuredMaxRounds = config.maxRounds != null ? Number(config.maxRounds) : null;

  const joinerDetails = Array.isArray(pr.joinerDetails) ? pr.joinerDetails : [];
  const isNewJoinersLaptop = Boolean(pr.isNewJoinersLaptop || isNewJoinersLaptopPr(pr));

  return {
    pr: {
      id: pr.id,
      prNumber: pr.prNumber,
      title: pr.title,
      department: pr.department,
      entityId: pr.entityId || null,
      entityName: pr.entityName || '',
      entityCode: pr.entityCode || '',
      requestType: pr.requestType,
      purchaseType: pr.purchaseType || pr.purchase_type || null,
      totalAmount: pr.totalAmount,
      estimatedBudget: pr.totalAmount,
      status: pr.status,
      statusUI: pr.statusUI,
      vendorSelection: normalizeVendorSelection(pr.vendorSelection),
      prFlow: pr.prFlow === 'functional' ? 'functional' : 'standard',
      justification: pr.justification,
      approvalHistory: pr.approvalHistory,
      isNewJoinersLaptop,
      joinerDetails,
      lineItems: (() => {
        const merged = rfqBundle ? mergedBundleComparisonLines(rfqBundle.members) : [];
        if (merged.length) return merged;
        return (pr.lineItems || []).map((li) => ({
          id: li.id,
          description: li.description || li.itemName || li.item || '',
          category: li.category || '',
          quantity: Number(li.quantity) || 0,
          uom: li.uom || li.unit || 'Nos',
          unitCost: Number(li.unitCost ?? li.unitPrice) || 0,
          total: Number(li.total) || 0,
        }));
      })(),
    },
    rfqBundle: rfqBundle
      ? {
          bundleId: rfqBundle.bundleId,
          primaryPrId: rfqBundle.primaryPrId,
          members: rfqBundle.members,
        }
      : null,
    vendorCount: vendors.length,
    totalRounds,
    maxRounds: configuredMaxRounds,
    recommendedVendorId: config.recommendedInvitationId,
    recommendedVendorName: recommendedVendor?.name || '',
    recommendationJustification: config.recommendationJustification || '',
    sendBackRemarks: config.sendBackRemarks || '',
    recommendedRound: recommendedLatestRound?.round || recommendedVendor?.round || null,
    recommendedQuoteLineItems: Array.isArray(recommendedQuoteLineItems)
      ? recommendedQuoteLineItems
      : [],
    showFullNegotiation,
    stageLabel: roleConfig?.label || null,
    /** Own-vendor HOD final: UI must ask Yes=CFO path / No=SCM vendor selection.
     *  IT Vendor Selection + New Joiners skip this (Reginold → Mugesh → Srivaths). */
    askBusinessApproval: Boolean(
      pr.vendorSelection === 'own' &&
        !isNewJoinersLaptopPr(pr) &&
        !isItVendorSelection(pr.vendorSelection || pr.vendor_selection) &&
        pr.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL &&
        (user.role === 'Super Admin' ||
          user.role === 'HOD Approver' ||
          pendingTask?.assigned_role === 'HOD Approver' ||
          assignedRoleConfig?.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL)
    ),
    canApprove: Boolean(
      user.role === 'Super Admin'
        ? postRfqStatuses.includes(pr.status)
        : assignedRoleConfig
        ? pr.status === assignedRoleConfig.status
        : userRoleConfig &&
            (pr.status === userRoleConfig.status ||
              // Buyer Create-PO orphans incorrectly left as APPROVED with no PO
              (user.role === 'SCM Buyer' &&
                userRoleConfig.status === PR_STATUS.PENDING_SCM_PO &&
                pr.status === PR_STATUS.APPROVED)) &&
            (!pendingTask?.assigned_user_id ||
              pendingTask.assigned_user_id === user.id ||
              // Role-queued: any SCM Manager / SCM Buyer of matching role may act
              ((user.role === 'SCM Manager' || user.role === 'SCM Buyer') &&
                pendingTask.assigned_role === user.role))
    ),
    vendors,
    parameters,
    matrix,
    finalizedAt: config.finalizedAt,
  };
}

async function pullRequesterPosOffScm() {
  const [rows] = await pool.query(
    `SELECT pr.id
     FROM purchase_requests pr
     WHERE COALESCE(pr.po_creation_by, 'scm') = 'requester'
       AND NOT EXISTS (
         SELECT 1 FROM purchase_orders po
         WHERE po.pr_id = pr.id
           AND po.status NOT IN ('cancelled', 'rejected')
       )
       AND EXISTS (
         SELECT 1 FROM workflow_tasks wt
         WHERE wt.pr_id = pr.id
           AND wt.status = 'pending'
           AND wt.assigned_role IN ('SCM Buyer', 'SCM Manager')
           AND wt.task_type IN ('RFQ_ENTRY', 'RFQ_POST_APPROVAL')
       )`
  );
  for (const row of rows) {
    await moveToScmCreatePo(row.id, {
      actorRole: 'L2 Manager',
      completedStepLabel: 'L2 Manager Approval',
    });
  }
}

export async function listScmRfqEntryPrs(user) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('Unauthorized');
  }
  await pullRequesterPosOffScm();

  // SCM vendor: after CFO pre-RFQ. Own vendor: after HOD→L2→CFO post-RFQ (APPROVED again).
  const [rows] = await pool.query(
    `SELECT pr.id, pr.pr_number, pr.title, pr.total_amount, pr.request_type, pr.priority,
            pr.required_date, pr.status, pr.updated_at, pr.vendor_selection,
            d.name AS department_name, u.name AS requester_name,
            rc.finalized_at, rc.requester_submitted_at,
            rc.recommended_invitation_id, rc.recommendation_justification,
            (SELECT COUNT(*) FROM rfq_invitations ri WHERE ri.pr_id = pr.id) AS vendor_count,
            (SELECT ri.vendor_name FROM rfq_invitations ri WHERE ri.id = rc.recommended_invitation_id) AS recommended_vendor,
            (
              SELECT vqs.quoted_price
              FROM vendor_quotation_submissions vqs
              WHERE vqs.rfq_invitation_id = rc.recommended_invitation_id
                AND vqs.status IN ('submitted', 'sent_back')
                AND vqs.quoted_price IS NOT NULL
              ORDER BY vqs.round DESC, vqs.id DESC
              LIMIT 1
            ) AS recommended_quoted_price,
            COALESCE(
              (
                SELECT MIN(wt.created_at)
                FROM workflow_tasks wt
                WHERE wt.pr_id = pr.id
                  AND wt.task_type = 'RFQ_ENTRY'
                  AND wt.assigned_role = 'SCM Buyer'
              ),
              (
                SELECT MIN(wt2.created_at)
                FROM workflow_tasks wt2
                WHERE wt2.pr_id = pr.id
                  AND wt2.task_type = 'RFQ_ENTRY'
              ),
              pr.updated_at
            ) AS scm_rfq_entry_at
     FROM purchase_requests pr
     JOIN departments d ON d.id = pr.department_id
     JOIN users u ON u.id = pr.requester_id
     LEFT JOIN rfq_configs rc ON rc.pr_id = pr.id
     WHERE pr.status = ?
       AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'
       AND LOWER(REPLACE(REPLACE(COALESCE(pr.purchase_type, ''), '-', '_'), ' ', '_'))
           NOT IN ('sass', 'saas', 'cloud_subscription')
       AND (rc.finalized_at IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM purchase_orders po_done
         WHERE po_done.pr_id = pr.id
           AND LOWER(COALESCE(po_done.status, '')) NOT IN ('cancelled', 'rejected')
       )
       AND (
         LOWER(TRIM(COALESCE(pr.vendor_selection, 'scm'))) = 'scm'
         OR (LOWER(TRIM(pr.vendor_selection)) = 'own' AND rc.requester_submitted_at IS NOT NULL)
         OR (
           LOWER(TRIM(pr.vendor_selection)) = 'it'
           AND rc.requester_submitted_at IS NOT NULL
           AND (
             pr.current_stage = 'RFQ_SCM_BUYER_SELECTION'
             OR EXISTS (
               SELECT 1 FROM workflow_tasks it_scm
               WHERE it_scm.pr_id = pr.id
                 AND it_scm.task_type = 'RFQ_ENTRY'
                 AND it_scm.assigned_role = 'SCM Buyer'
                 AND it_scm.status = 'pending'
             )
           )
         )
         OR (
           COALESCE(pr.pr_flow, 'standard') = 'functional'
           AND LOWER(TRIM(COALESCE(pr.vendor_selection, ''))) NOT IN ('it', 'own')
         )
         OR EXISTS (
           SELECT 1 FROM workflow_tasks scm_wt
           WHERE scm_wt.pr_id = pr.id
             AND scm_wt.task_type = 'RFQ_ENTRY'
             AND scm_wt.assigned_role = 'SCM Buyer'
             AND scm_wt.status = 'pending'
         )
       )
       AND NOT (
         LOWER(TRIM(pr.vendor_selection)) = 'it'
         AND EXISTS (
           SELECT 1 FROM workflow_tasks reg_wt
           WHERE reg_wt.pr_id = pr.id
             AND reg_wt.task_type = 'RFQ_ENTRY'
             AND reg_wt.assigned_role = 'Requester'
             AND reg_wt.status = 'pending'
         )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM rfq_bundle_members bm
         JOIN rfq_bundles b ON b.id = bm.bundle_id
         WHERE bm.pr_id = pr.id
           AND b.primary_pr_id <> pr.id
       )
     ORDER BY pr.updated_at DESC`,
    [PR_STATUS.APPROVED]
  );

  return rows.map((row) => {
    const recommendedInvitationId = row.recommended_invitation_id
      ? Number(row.recommended_invitation_id)
      : null;
    const recommendationJustification = String(row.recommendation_justification || '').trim();
    const quoted = Number(row.recommended_quoted_price);
    const canGoPo = Boolean(
      recommendedInvitationId && recommendationJustification && Number.isFinite(quoted) && quoted > 0
    );
    return {
      prId: row.id,
      prNumber: row.pr_number,
      title: row.title,
      department: row.department_name,
      requester: row.requester_name,
      totalAmount: Number.isFinite(quoted) && quoted > 0 ? quoted : Number(row.total_amount),
      requestType: row.request_type,
      priority: row.priority,
      requiredDate: formatDate(row.required_date),
      vendorSelection: normalizeVendorSelection(row.vendor_selection),
      vendorCount: Number(row.vendor_count),
      status:
        row.vendor_selection === 'own'
          ? 'Ready for SCM Final RFQ'
          : row.vendor_selection === 'it'
            ? 'SCM RFQ Entry'
            : 'RFQ Entry',
      /** Date PR entered SCM RFQ Entry / SCM Verify queue */
      prDate: formatDate(row.scm_rfq_entry_at) || '',
      scmRfqEntryDate: formatDate(row.scm_rfq_entry_at) || '',
      recommendedInvitationId,
      recommendationJustification,
      recommendedVendor: row.recommended_vendor || '',
      canGoPo,
    };
  });
}

export async function listPostRfqPending(user) {
  if (user.role === 'SCM Buyer' || user.role === 'SCM Manager' || user.role === 'Super Admin') {
    await pullRequesterPosOffScm();
  }
  // SCM Manager / SCM Buyer tasks are role-queued (assigned_user_id NULL).
  // HOD / L2 tasks are assigned to a specific user. Match either pattern.
  const [assignedRows] = await pool.query(
    `SELECT pr.id
     FROM purchase_requests pr
     JOIN workflow_tasks wt ON wt.pr_id = pr.id
     WHERE wt.task_type = 'RFQ_POST_APPROVAL'
       AND wt.status = 'pending'
       AND LOWER(REPLACE(REPLACE(COALESCE(pr.purchase_type, ''), '-', '_'), ' ', '_'))
           NOT IN ('sass', 'saas', 'cloud_subscription')
       AND (
         wt.assigned_user_id = ?
         OR (wt.assigned_user_id IS NULL AND wt.assigned_role = ?)
       )
       AND NOT (
         wt.assigned_role IN ('SCM Buyer', 'SCM Manager')
         AND COALESCE(pr.po_creation_by, 'scm') = 'requester'
       )
     GROUP BY pr.id
     ORDER BY MAX(COALESCE(pr.submitted_at, pr.created_at, pr.updated_at)) DESC, pr.id DESC`,
    [user.id, user.role]
  );

  // Also include PRs in this role's post-RFQ status for role-queued roles
  // (SCM Manager / SCM Buyer tasks use assigned_user_id NULL).
  // Do NOT do this for HOD / L2 / CFO — those are person-assigned via RefexOne.
  const ROLE_QUEUED_POST_RFQ = new Set(['SCM Manager', 'SCM Buyer']);
  const userRoleConfig = getPostRfqRoleConfig(user.role);
  const idSet = new Set(assignedRows.map((r) => r.id));
  if (ROLE_QUEUED_POST_RFQ.has(user.role) && userRoleConfig?.status) {
    const hideRequesterPoQueue = userRoleConfig.status === PR_STATUS.PENDING_SCM_PO;
    const [statusRows] = await pool.query(
      `SELECT id FROM purchase_requests
       WHERE status = ?
         ${hideRequesterPoQueue ? "AND COALESCE(po_creation_by, 'scm') <> 'requester'" : ''}
         AND LOWER(REPLACE(REPLACE(COALESCE(purchase_type, ''), '-', '_'), ' ', '_'))
             NOT IN ('sass', 'saas', 'cloud_subscription')
       ORDER BY COALESCE(submitted_at, created_at, updated_at) DESC, id DESC`,
      [userRoleConfig.status]
    );
    for (const row of statusRows) idSet.add(row.id);
  }

  // Recover orphans: Buyer RFQ "approve" used to mark APPROVED before PO create.
  // Exclude PRs that already have any PO (including cancelled/rejected) so cancelled
  // POs do not reappear in RFQ Approvals as "Approved".
  if (user.role === 'SCM Buyer') {
    const [orphanRows] = await pool.query(
      `SELECT pr.id
       FROM purchase_requests pr
       JOIN rfq_configs rc ON rc.pr_id = pr.id AND rc.finalized_at IS NOT NULL
       WHERE pr.status = ?
         AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'
         AND LOWER(REPLACE(REPLACE(COALESCE(pr.purchase_type, ''), '-', '_'), ' ', '_'))
             NOT IN ('sass', 'saas', 'cloud_subscription')
         AND NOT EXISTS (
           SELECT 1 FROM purchase_orders po WHERE po.pr_id = pr.id
         )
       ORDER BY COALESCE(pr.submitted_at, pr.created_at, pr.updated_at) DESC, pr.id DESC`,
      [PR_STATUS.APPROVED]
    );
    for (const row of orphanRows) idSet.add(row.id);

    // Also show RFQs still waiting on SCM Manager vendor approval
    const [pendingMgrRows] = await pool.query(
      `SELECT id FROM purchase_requests
       WHERE status = ?
         AND COALESCE(po_creation_by, 'scm') <> 'requester'
         AND LOWER(REPLACE(REPLACE(COALESCE(purchase_type, ''), '-', '_'), ' ', '_'))
             NOT IN ('sass', 'saas', 'cloud_subscription')
       ORDER BY COALESCE(submitted_at, created_at, updated_at) DESC, id DESC`,
      [PR_STATUS.PENDING_BUSINESS_APPROVAL]
    );
    for (const row of pendingMgrRows) idSet.add(row.id);
  }

  const rows = [...idSet].map((id) => ({ id }));
  const candidateIds = rows.map((r) => r.id);
  if (!candidateIds.length) return [];

  const quoteAmountByPr = await getRecommendedQuotedAmounts(candidateIds);
  const idPh = candidateIds.map(() => '?').join(',');

  const [[prRows], [poStatusAll], [taskRows], [cfgRows], [vendorCounts], [recVendors]] =
    await Promise.all([
      pool.query(
        `SELECT pr.id, pr.pr_number, pr.title, pr.status, pr.pr_flow, pr.vendor_selection,
                pr.purchase_type, pr.request_type, pr.priority, pr.total_amount,
                pr.submitted_at, pr.created_at, pr.entity_id,
                d.name AS department_name, u.name AS requester_name,
                e.name AS entity_name, e.code AS entity_code
         FROM purchase_requests pr
         LEFT JOIN departments d ON d.id = pr.department_id
         LEFT JOIN users u ON u.id = pr.requester_id
         LEFT JOIN entity_masters e ON e.id = pr.entity_id
         WHERE pr.id IN (${idPh})`,
        candidateIds
      ),
      pool.query(
        `SELECT pr_id, status FROM purchase_orders WHERE pr_id IN (${idPh})`,
        candidateIds
      ),
      pool.query(
        `SELECT wt.pr_id, wt.assigned_role, wt.assigned_user_id
         FROM workflow_tasks wt
         INNER JOIN (
           SELECT pr_id, MAX(id) AS max_id
           FROM workflow_tasks
           WHERE pr_id IN (${idPh}) AND task_type = 'RFQ_POST_APPROVAL' AND status = 'pending'
           GROUP BY pr_id
         ) latest ON latest.max_id = wt.id`,
        candidateIds
      ),
      pool.query(
        `SELECT pr_id, recommended_invitation_id FROM rfq_configs WHERE pr_id IN (${idPh})`,
        candidateIds
      ),
      pool.query(
        `SELECT pr_id, COUNT(*) AS cnt FROM rfq_invitations WHERE pr_id IN (${idPh}) GROUP BY pr_id`,
        candidateIds
      ),
      pool.query(
        `SELECT rc.pr_id, ri.vendor_name
         FROM rfq_configs rc
         JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
         WHERE rc.pr_id IN (${idPh}) AND rc.recommended_invitation_id IS NOT NULL`,
        candidateIds
      ),
    ]);

  const prById = new Map(prRows.map((p) => [Number(p.id), p]));
  const poByPr = new Map();
  for (const p of poStatusAll) {
    const prid = Number(p.pr_id);
    if (!poByPr.has(prid)) poByPr.set(prid, []);
    poByPr.get(prid).push(p);
  }
  const taskByPr = new Map(taskRows.map((t) => [Number(t.pr_id), t]));
  const vendorCountByPr = new Map(vendorCounts.map((v) => [Number(v.pr_id), Number(v.cnt) || 0]));
  const recVendorByPr = new Map(recVendors.map((v) => [Number(v.pr_id), v.vendor_name || '']));
  // Ensure rfq_configs exist only when missing (rare) — avoid getOrCreate in hot path
  const cfgPrIds = new Set(cfgRows.map((c) => Number(c.pr_id)));

  const results = [];
  for (const row of rows) {
    const raw = prById.get(Number(row.id));
    if (!raw) continue;

    const poStatusRows = poByPr.get(Number(row.id)) || [];
    const hasCancelledPo = poStatusRows.some((p) => String(p.status) === 'cancelled');
    const hasOpenPo = poStatusRows.some(
      (p) => !['cancelled', 'rejected'].includes(String(p.status || '').toLowerCase())
    );
    if (hasCancelledPo && !hasOpenPo) continue;

    const pendingTask = taskByPr.get(Number(row.id)) || null;
    const roleConfig = getPostRfqRoleConfig(pendingTask?.assigned_role || user.role);
    if (!roleConfig) continue;

    const prStatus = raw.status;
    const statusMatches = prStatus === roleConfig.status;
    const buyerOrphan =
      user.role === 'SCM Buyer' &&
      prStatus === PR_STATUS.APPROVED &&
      !poStatusRows.length &&
      (roleConfig.status === PR_STATUS.PENDING_SCM_PO || !pendingTask);
    const buyerPendingManager =
      user.role === 'SCM Buyer' && prStatus === PR_STATUS.PENDING_BUSINESS_APPROVAL;
    if (!statusMatches && !buyerOrphan && !buyerPendingManager) continue;

    if (!cfgPrIds.has(Number(row.id))) {
      try {
        await getOrCreateRfqConfig(row.id);
      } catch {
        /* non-fatal for list */
      }
    }

    const approvalState =
      prStatus === PR_STATUS.PENDING_BUSINESS_APPROVAL ? 'pending' : 'approved';
    const stageLabel = buyerPendingManager
      ? 'Pending SCM Manager Approval'
      : buyerOrphan
        ? 'Approved — Create PO'
        : roleConfig.label;

    const recommendedQuote = quoteAmountByPr.get(Number(raw.id));
    results.push({
      prId: Number(raw.id),
      prNumber: raw.pr_number,
      title: raw.title,
      department: raw.department_name || '',
      entityId: raw.entity_id || null,
      entityName: raw.entity_name || '',
      entityCode: raw.entity_code || '',
      requester: raw.requester_name || '',
      totalAmount:
        recommendedQuote != null && recommendedQuote > 0
          ? recommendedQuote
          : Number(raw.total_amount) || 0,
      requestType: raw.request_type,
      priority: raw.priority,
      status: mapStatusToManagerUI(
        raw.status,
        raw.pr_flow,
        raw.vendor_selection,
        raw.purchase_type
      ),
      submittedDate: formatDate(raw.submitted_at || raw.created_at),
      vendorCount: vendorCountByPr.get(Number(raw.id)) || 0,
      recommendedVendor: recVendorByPr.get(Number(raw.id)) || '',
      stageLabel,
      approvalState,
    });
  }
  return results;
}

export async function processPostRfqApproval(user, prId, action, remarks, options = {}) {
  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');

  const pr = prRows[0];
  const { roleConfig, workflowRole } = await resolvePostRfqRoleConfigForUser(user, prId, pr.status);
  if (!remarks?.trim()) throw new Error('Remarks are required');

  const isNjl = isNewJoinersLaptopPr(pr);
  const isIt = isItVendorSelection(pr.vendor_selection);
  /** IT Vendor Selection + New Joiners: both land on Reginold RFQ Entry → Mugesh L1 → Srivaths L2 */
  const isReginoldManaged = isIt || isNjl;

  const isOwnHodVendorFinal =
    action === 'approve' &&
    workflowRole === 'HOD Approver' &&
    pr.vendor_selection === 'own' &&
    !isNjl &&
    pr.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL;

  // IT / New Joiners: Reginold L1 (Mugesh) → L2 (Srivaths) — no Business/CFO question
  const isReginoldL1Final =
    action === 'approve' &&
    workflowRole === 'HOD Approver' &&
    isReginoldManaged &&
    pr.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL;

  // Own vendor HOD final: must choose Business/CFO path or skip to SCM vendor selection
  let goToBusinessApproval = null;
  if (isOwnHodVendorFinal) {
    if (typeof options.goToBusinessApproval === 'boolean') {
      goToBusinessApproval = options.goToBusinessApproval;
    } else if (options.goToBusinessApproval === 'yes' || options.goToBusinessApproval === 'true') {
      goToBusinessApproval = true;
    } else if (options.goToBusinessApproval === 'no' || options.goToBusinessApproval === 'false') {
      goToBusinessApproval = false;
    }
    if (goToBusinessApproval === null) {
      throw new Error('Select whether to go to Business / CFO Approval (Yes or No)');
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let newStatus;
    let newStage;
    let nextRole = null;

    if (action === 'approve') {
      // SCM Buyer "approve" at Create PO stage must not mark the PR APPROVED —
      // that hides it from Purchase Requests / Create PO before a PO exists.
      // Buyer should open Create PO instead; PO create completes this step.
      if (workflowRole === 'SCM Buyer' && pr.status === PR_STATUS.PENDING_SCM_PO) {
        throw new Error('Open Create PO to complete this step — do not approve from RFQ Approval');
      }
      newStatus = roleConfig.nextStatus;
      newStage = roleConfig.nextStage;
      nextRole = roleConfig.nextRole;

      // Own HOD vendor final branch (both paths go to L2 first):
      // Yes → L2 → CFO → SCM Final RFQ
      // No  → L2 → SCM Final RFQ (skip CFO)
      if (isOwnHodVendorFinal) {
        newStatus = PR_STATUS.PENDING_RFQ_L2_APPROVAL;
        newStage = STAGE.RFQ_L2_REVIEW;
        nextRole = 'PR Manager';
        await conn.query(
          `UPDATE rfq_configs SET require_cfo_approval = ?, updated_at = NOW() WHERE pr_id = ?`,
          [goToBusinessApproval ? 1 : 0, prId]
        );
      }

      // IT / New Joiners: Mugesh L1 → Srivaths L2 (no Business/CFO question)
      if (isReginoldL1Final) {
        newStatus = PR_STATUS.PENDING_RFQ_L2_APPROVAL;
        newStage = STAGE.RFQ_L2_REVIEW;
        nextRole = 'PR Manager';
      }

      // IT / New Joiners L2 approve → SCM RFQ Entry (skip CFO)
      if (
        workflowRole === 'PR Manager' &&
        isReginoldManaged &&
        pr.status === PR_STATUS.PENDING_RFQ_L2_APPROVAL
      ) {
        newStatus = PR_STATUS.APPROVED;
        newStage = null;
        nextRole = null;
      }

      if (
        workflowRole === 'PR Manager' &&
        pr.vendor_selection === 'own' &&
        !isNjl &&
        pr.status === PR_STATUS.PENDING_RFQ_L2_APPROVAL
      ) {
        const config = await getOrCreateRfqConfig(prId);
        if (config.requireCfoApproval === false) {
          newStatus = PR_STATUS.APPROVED;
          newStage = null;
          nextRole = null;
        }
        // requireCfoApproval true/null → keep default L2 map (CFO)
      }
    } else if (action === 'reject') {
      newStatus = PR_STATUS.REJECTED;
      newStage = null;
    } else if (action === 'return' || action === 'rework') {
      const defaultReturnTo =
        pr.pr_flow === 'functional' ? 'HOD_PRE' : pr.vendor_selection === 'own' ? 'REQUESTER_RFQ' : 'SCM_RFQ';
      const returnTo = options.returnTo || defaultReturnTo;
      const applyResult = await applySendBackToTarget(conn, pr, returnTo, remarks, user, {
        admin: canUseAdminSendBackCatalog(user),
      });
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
        [prId, roleConfig.stage, user.id, action, applyResult.remarksLine]
      );
      await conn.commit();
      const updatedPr = await getPurchaseRequestById(prId);
      queueSendBackNotifications(updatedPr, { ...applyResult, actorRole: workflowRole });
      queueApproverActionConfirmationForUser(prId, user, action, {
        remarks: applyResult.remarksLine || remarks,
        approverRole: workflowRole,
      });
      return updatedPr;
    } else {
      throw new Error('Invalid action');
    }

    let approvalRemarks = remarks.trim();
    if (isOwnHodVendorFinal) {
      approvalRemarks = `${approvalRemarks}\n[Go to Business/CFO Approval: ${
        goToBusinessApproval ? 'Yes — L2 → CFO → SCM Final' : 'No — L2 → SCM Final (skip CFO)'
      }]`;
    }

    // Append recommended vendor on vendor-final / SCM Manager vendor approval steps
    if (action === 'approve') {
      try {
        const cfg = await getOrCreateRfqConfig(prId);
        if (cfg.recommendedInvitationId) {
          const [vendRows] = await conn.query(
            `SELECT vendor_name FROM rfq_invitations WHERE id = ? LIMIT 1`,
            [cfg.recommendedInvitationId]
          );
          const vName = vendRows[0]?.vendor_name;
          if (vName) {
            approvalRemarks = `${approvalRemarks}\nRecommended vendor: ${vName}`;
          }
        }
      } catch {
        /* non-blocking */
      }
    }

    await conn.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
      [prId, roleConfig.stage, user.id, action, approvalRemarks]
    );

    await conn.query(
      `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
      [newStatus, newStage, prId]
    );
    if (action === 'approve' || action === 'reject') {
      await conn.query(
        `UPDATE rfq_configs SET send_back_remarks = NULL, updated_at = NOW() WHERE pr_id = ?`,
        [prId]
      );
    }

    await conn.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND assigned_role = ? AND task_type = 'RFQ_POST_APPROVAL' AND status = 'pending'`,
      [prId, workflowRole]
    );

    let nextAssignee = null;
    if (nextRole && action === 'approve') {
      if (nextRole === 'PR Manager') {
        nextAssignee = await createPostRfqApprovalTask(conn, prId, 'l2');
      } else if (nextRole === 'HOD Approver') {
        nextAssignee = await createPostRfqApprovalTask(conn, prId, 'hod');
      } else if (nextRole === 'SCM Manager') {
        nextAssignee = await createPostRfqApprovalTask(conn, prId, 'scm_manager');
      } else {
        const dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + 2);
        let roleUser = null;
        let assignedRole = nextRole;
        if (nextRole === 'SCM Buyer' && String(pr.po_creation_by || 'scm') === 'requester') {
          assignedRole = 'Requester';
          const [reqUsers] = await conn.query(
            `SELECT id, email, name FROM users WHERE id = ? LIMIT 1`,
            [pr.requester_id]
          );
          roleUser = reqUsers[0] || null;
        } else if (nextRole === 'SCM Buyer') {
          roleUser = null; // role-queue: Gopi + Satish both act / get mail
        } else {
          const [roleUsers] = await conn.query(
            `SELECT id, email, name FROM users WHERE role = ? AND is_active = 1 ORDER BY id ASC LIMIT 1`,
            [nextRole]
          );
          roleUser = roleUsers[0] || null;
        }
        await conn.query(
          `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
           VALUES (?, 'RFQ_POST_APPROVAL', ?, ?, 'pending', ?)`,
          [prId, assignedRole, roleUser?.id || null, dueDate.toISOString().split('T')[0]]
        );
        if (roleUser?.email) {
          nextAssignee = { email: roleUser.email, name: roleUser.name, userId: roleUser.id };
        } else if (nextRole === 'SCM Buyer') {
          // Ensure Create PO / buyer step mail has buyer addresses even when role-queued
          const buyerEmails = await getScmBuyerNotifyEmails(conn);
          if (buyerEmails.length) {
            nextAssignee = {
              email: buyerEmails.join(', '),
              name: 'SCM Buyer',
              userId: null,
              emails: buyerEmails,
            };
          }
        }
      }
    }

    await conn.commit();

    const updatedPr = await getPurchaseRequestById(prId);
    const [reqRows] = await pool.query(`SELECT name, email FROM users WHERE id = ?`, [
      updatedPr.requesterId || pr.requester_id,
    ]);
    const requester = {
      name: reqRows[0]?.name || updatedPr.requester,
      email: reqRows[0]?.email || '',
    };

    const requesterCreatesPo =
      nextRole === 'SCM Buyer' && String(pr.po_creation_by || 'scm') === 'requester';
    if (requesterCreatesPo && action === 'approve') {
      await queuePostQuotationApprovalMail(updatedPr, 'Requester', {
        requester,
        postRfq: true,
        createPo: true,
        stageLabel: 'Requester PO Create',
        approverEmails: requester.email ? [requester.email] : undefined,
        approverName: requester.name,
        ccEmails: [],
      });
      queueRequesterStepProgressNotification(updatedPr, {
        action: 'approve',
        actorRole: workflowRole,
        actorName: user.name,
        completedStepLabel: roleConfig?.label || workflowRole,
        nextStepLabel: 'Requester Create PO',
        remarks,
        requesterEmail: requester.email,
        requesterName: requester.name,
      });
    } else if (nextRole && action === 'approve') {
      const nextCfg = POST_RFQ_ROLE_MAP[nextRole];
      const nextLabel = nextCfg?.label || (nextRole === 'SCM Buyer' ? 'SCM PO Create' : nextRole);
      const nextApproverEmails = Array.isArray(nextAssignee?.emails)
        ? nextAssignee.emails
        : nextAssignee?.email
          ? String(nextAssignee.email)
              .split(/[,;]+/)
              .map((e) => e.trim())
              .filter(Boolean)
          : undefined;
      // L2 / CFO / SCM Buyer (and SCM Manager → Create PO) get negotiation + quotation files
      await queuePostQuotationApprovalMail(updatedPr, nextRole, {
        requester,
        postRfq: true,
        createPo: nextRole === 'SCM Buyer',
        stageLabel: nextLabel,
        approverEmails: nextApproverEmails,
        approverName: nextAssignee?.name || (nextRole === 'SCM Buyer' ? 'SCM Buyer' : undefined),
        // Create PO mail: buyers only — do not CC SCM Manager (Rajeev)
        ccEmails: nextRole === 'SCM Buyer' ? [] : undefined,
      });
      queueRequesterStepProgressNotification(updatedPr, {
        action: 'approve',
        actorRole: workflowRole,
        actorName: user.name,
        completedStepLabel: roleConfig?.label || workflowRole,
        nextStepLabel: nextLabel,
        remarks,
        requesterEmail: requester.email,
        requesterName: requester.name,
      });
    } else if (
      action === 'approve' &&
      !nextRole &&
      newStatus === PR_STATUS.APPROVED &&
      (pr.vendor_selection === 'own' || isItVendorSelection(pr.vendor_selection))
    ) {
      if (String(pr.po_creation_by || 'scm') === 'requester') {
        // Requester creates the PO. Do not park this on SCM Final RFQ.
        await moveToScmCreatePo(prId, {
          actorRole: workflowRole,
          completedStepLabel: roleConfig?.label || workflowRole,
        });
      } else {
        // Own path: CFO / L2 done → SCM Buyer final RFQ (queue + mail with quotation files)
        await notifyScmBuyerForFinalRfq(prId);
      }
    } else if (action === 'reject' || action === 'return' || action === 'rework') {
      queuePostRfqActionNotification(updatedPr, workflowRole, action, remarks, requester);
    }

    if (action === 'approve' || action === 'reject') {
      queueApproverActionConfirmationForUser(prId, user, action, {
        remarks,
        approverRole: workflowRole,
      });
    }

    return updatedPr;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export function mapInvitationsToTableRows(invitations, config = null) {
  const fieldDefinitions = config?.fieldDefinitions || DEFAULT_FIELD_DEFINITIONS;
  const maxRounds = config?.maxRounds ?? null;
  const recommendedId = config?.recommendedInvitationId ?? null;

  return invitations.map((inv) => {
    const activeSubmission = findActiveSubmission(inv);
    const display = activeSubmission;

    return {
      id: String(inv.id),
      invitationId: inv.id,
      vendorName: inv.vendorName,
      vendorEmail: inv.vendorEmail,
      inviteMode: inv.inviteMode || 'email',
      status: inv.status,
      round: inv.round,
      maxRounds,
      quotedPrice: display?.quotedPrice || 0,
      leadTime: display?.leadTime || 0,
      paymentTerms: display?.paymentTerms || 'Net 30',
      warranty: display?.warranty || '',
      deliveryTerms: display?.deliveryTerms || '',
      compliance: display?.compliance ?? true,
      vendorNotes: display?.vendorNotes || '',
      submittedAt: display?.submittedAt || '',
      quotationFileName: display?.quotationFileName || '',
      submissionId: display?.id || null,
      hasActiveQuote: Boolean(activeSubmission),
      fieldValues: submissionToFieldValues(display),
      isRecommended: recommendedId === inv.id,
      sendBackReason: inv.sendBackReason,
      sendBackFields: inv.sendBackFields || [],
      canSendBack: inv.status === 'submitted',
      showHistory: inv.submissions.filter((s) => s.quotedPrice > 0).length > 1,
      quotes: inv.submissions.map((s) => ({
        submissionId: s.id,
        round: s.round,
        quotedPrice: s.quotedPrice,
        leadTime: s.leadTime,
        paymentTerms: s.paymentTerms,
        warranty: s.warranty,
        deliveryTerms: s.deliveryTerms,
        compliance: s.compliance,
        vendorNotes: s.vendorNotes,
        quotationFileName: s.quotationFileName,
        quotationFiles: s.quotationFiles || [],
        quoteLineItems: s.quoteLineItems || [],
        customFields: s.customFields,
        requesterFields: s.requesterFields,
        fieldValues: submissionToFieldValues(s),
        status: s.status,
        submittedAt: s.submittedAt,
        isCurrentRound: s.round === inv.round,
      })),
    };
  });
}

/**
 * Admin / SCM: update amounts + commercial fields on an existing submitted quotation.
 * Optional quotation file replace in the same call.
 */
export async function adminUpdateVendorQuotationSubmission(user, submissionId, body = {}) {
  const allowedRoles = ['Requester', 'SCM Buyer', 'SCM Manager', 'Super Admin'];
  if (!allowedRoles.includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const [rows] = await pool.query(
    `SELECT vqs.*, ri.id AS invitation_id, ri.pr_id, ri.round AS inv_round, ri.vendor_name,
            pr.requester_id
     FROM vendor_quotation_submissions vqs
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE vqs.id = ?`,
    [submissionId]
  );
  if (!rows.length) throw new Error('Submission not found');
  const row = rows[0];

  await assertRequesterRfqAccess(user, { id: row.pr_id, requesterId: row.requester_id });
  {
    const config = await getOrCreateRfqConfig(row.pr_id);
    const isPrivilegedAdmin =
      user.role === 'Super Admin' || Boolean(user.isSuperAdmin);
    // Super Admin may correct amounts/files after SCM Manager sign (finalized RFQ).
    if (config.finalizedAt && !isPrivilegedAdmin) {
      throw new Error('RFQ already finalized — quotation amounts cannot be changed');
    }
    if (user.role === 'Requester' && config.requesterSubmittedAt && !isPrivilegedAdmin) {
      throw new Error('RFQ already submitted — quotation amounts cannot be changed');
    }
  }

  const pr = await getPurchaseRequestById(row.pr_id);
  applyQuoteLineItemsToSubmissionBody(body, pr);

  const config = await getOrCreateRfqConfig(row.pr_id);
  const existingCustom = parseJsonObject(row.custom_fields);
  const { core, customFields } = extractCoreVendorValues(body, config.fieldDefinitions, existingCustom);

  if (core.quotedPrice == null || Number.isNaN(Number(core.quotedPrice)) || Number(core.quotedPrice) < 0) {
    throw new Error('Quoted price is required');
  }

  let fileName = row.quotation_file_name;
  let filePath = row.quotation_file_path;
  let fileBuffer = null;
  let replaceFile = false;
  if (body.quotationFileName && body.quotationFileData) {
    const fileInfo = await saveQuotationFile(
      row.invitation_id,
      row.round || row.inv_round || 1,
      body.quotationFileName,
      body.quotationFileData
    );
    if (!fileInfo.filePath && !fileInfo.buffer) {
      throw new Error('Failed to save quotation file');
    }
    fileName = fileInfo.fileName;
    filePath = fileInfo.filePath;
    fileBuffer = quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk);
    replaceFile = true;
  }

  const existingRequester = parseJsonObject(row.requester_fields);
  const requesterFields = {
    ...existingRequester,
    ...(body.requesterFields || {}),
    technicalScore:
      Number(body.requesterFields?.technicalScore ?? body.technicalScore ?? existingRequester.technicalScore) ||
      0,
    commercialScore:
      Number(
        body.requesterFields?.commercialScore ?? body.commercialScore ?? existingRequester.commercialScore
      ) || 0,
    overallScore:
      Number(body.requesterFields?.overallScore ?? body.overallScore ?? existingRequester.overallScore) || 0,
    lastEditedBy: user.name,
    lastEditedRole: user.role,
    entryMode: existingRequester.entryMode || 'manual',
  };

  const noteSuffix = `Updated by ${user.name} (${user.role})`;
  const vendorNotes = body.vendorNotes?.trim()
    ? String(body.vendorNotes).trim()
    : row.vendor_notes
      ? `${row.vendor_notes}`
      : noteSuffix;

  const extraIncoming = collectIncomingQuoteFiles({ quotationFiles: body.quotationFiles });
  const keepIdsPre =
    body.keepExtraFileIds !== undefined
      ? (Array.isArray(body.keepExtraFileIds) ? body.keepExtraFileIds.map(Number).filter((n) => n > 0) : [])
      : null;
  if (
    body.clearPrimary &&
    !replaceFile &&
    !extraIncoming.length &&
    Array.isArray(keepIdsPre) &&
    keepIdsPre.length === 0
  ) {
    throw new Error('Quotation file is required. Upload a replacement file before removing the last one.');
  }

  if (replaceFile) {
    await pool.query(
      `UPDATE vendor_quotation_submissions
       SET quoted_price = ?, lead_time_days = ?, payment_terms = ?, compliance = ?,
           vendor_notes = ?, warranty = ?, delivery_terms = ?,
           quotation_file_name = ?, quotation_file_path = ?, quotation_file_data = ?,
           custom_fields = ?, requester_fields = ?
       WHERE id = ?`,
      [
        Number(core.quotedPrice),
        Number(core.leadTime) || 0,
        core.paymentTerms || row.payment_terms || 'Net 30',
        core.compliance !== false ? 1 : 0,
        vendorNotes,
        core.warranty ?? row.warranty ?? '',
        core.deliveryTerms ?? row.delivery_terms ?? '',
        fileName,
        filePath,
        fileBuffer,
        JSON.stringify(customFields),
        JSON.stringify(requesterFields),
        submissionId,
      ]
    );
    if (fileBuffer && !useGcsForNewUploads()) await persistPrimaryQuotationBlob(submissionId, fileBuffer);
  } else {
    await pool.query(
      `UPDATE vendor_quotation_submissions
       SET quoted_price = ?, lead_time_days = ?, payment_terms = ?, compliance = ?,
           vendor_notes = ?, warranty = ?, delivery_terms = ?,
           custom_fields = ?, requester_fields = ?
       WHERE id = ?`,
      [
        Number(core.quotedPrice),
        Number(core.leadTime) || 0,
        core.paymentTerms || row.payment_terms || 'Net 30',
        core.compliance !== false ? 1 : 0,
        vendorNotes,
        core.warranty ?? row.warranty ?? '',
        core.deliveryTerms ?? row.delivery_terms ?? '',
        JSON.stringify(customFields),
        JSON.stringify(requesterFields),
        submissionId,
      ]
    );
  }

  await persistQuoteFileSet({
    submissionId,
    invitationId: row.invitation_id,
    round: row.round || row.inv_round || 1,
    quote: body,
    existingPrimaryName: body.clearPrimary && !replaceFile ? null : replaceFile ? fileName : row.quotation_file_name,
  });

  const full = await getRfqByPrId(user, row.pr_id);
  const rfq = await getInvitationsWithSubmissions(row.pr_id);
  return {
    message: `Quotation updated for ${row.vendor_name}`,
    submissionId,
    quotations: mapInvitationsToQuotations(rfq),
    tableRows: mapInvitationsToTableRows(rfq, full.config),
    config: full.config,
  };
}

/** Attach / replace quotation file on an existing quote (admin can update existing files). */
export async function attachQuotationFileToSubmission(user, submissionId, body) {
  const allowedRoles = ['Requester', 'SCM Buyer', 'SCM Manager', 'Super Admin'];
  if (!allowedRoles.includes(user.role)) {
    throw new Error('Unauthorized');
  }
  const [rows] = await pool.query(
    `SELECT vqs.*, ri.id AS invitation_id, ri.pr_id, ri.round AS inv_round, pr.requester_id, pr.status AS pr_status
     FROM vendor_quotation_submissions vqs
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE vqs.id = ?`,
    [submissionId]
  );
  if (!rows.length) throw new Error('Submission not found');
  const row = rows[0];
  await assertRequesterRfqAccess(user, { id: row.pr_id, requesterId: row.requester_id });
  // Super Admin / SCM Manager may repair files anytime; others only on submitted quotes
  if (
    !['Super Admin', 'SCM Manager'].includes(user.role) &&
    row.status !== 'submitted'
  ) {
    throw new Error('Can only attach files to submitted quotations');
  }
  if (!body?.quotationFileName || !body?.quotationFileData) {
    throw new Error('Quotation file is required');
  }

  const fileInfo = await saveQuotationFile(
    row.invitation_id,
    row.round || row.inv_round || 1,
    body.quotationFileName,
    body.quotationFileData
  );
  if (!fileInfo.filePath && !fileInfo.buffer) {
    throw new Error('Failed to save quotation file');
  }

  const hadFile = Boolean(row.quotation_file_name || row.quotation_file_path || row.quotation_file_data);
  await pool.query(
    `UPDATE vendor_quotation_submissions
     SET quotation_file_name = ?, quotation_file_path = ?, quotation_file_data = ?
     WHERE id = ?`,
    [fileInfo.fileName, fileInfo.filePath, quotationBlobForDb(fileInfo.buffer, fileInfo.gcsOk), submissionId]
  );
  if (!useGcsForNewUploads()) await persistPrimaryQuotationBlob(submissionId, fileInfo.buffer);

  return {
    submissionId,
    quotationFileName: fileInfo.fileName,
    replaced: hadFile,
    message: hadFile
      ? 'Quotation file updated successfully'
      : 'Quotation file attached successfully',
  };
}

export async function getSubmissionFile(user, submissionId) {
  const [rows] = await pool.query(
    `SELECT vqs.id, vqs.quotation_file_name, vqs.quotation_file_path, vqs.quotation_file_data,
            ri.pr_id, pr.requester_id, pr.approval_user_id, pr.approval_user_ids
     FROM vendor_quotation_submissions vqs
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE vqs.id = ?`,
    [submissionId]
  );
  if (!rows.length) throw new Error('Quotation file not found');

  const row = rows[0];
  let chain = [];
  try {
    const raw = row.approval_user_ids;
    if (Array.isArray(raw)) chain = raw.map(Number).filter((id) => id > 0);
    else if (typeof raw === 'string' && raw.trim()) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) chain = parsed.map(Number).filter((id) => id > 0);
    }
  } catch {
    chain = [];
  }
  const pr = {
    id: row.pr_id,
    requesterId: row.requester_id,
    approvalUserId: row.approval_user_id,
    approvalUserIds: chain.length ? chain : row.approval_user_id ? [row.approval_user_id] : [],
  };
  if (!(await userCanViewPrQuotes(user, pr))) {
    throw new Error('Unauthorized');
  }

  const fileName = row.quotation_file_name || 'quotation.pdf';

  // Legacy MySQL blob, then GCS, then disk.
  const fromDb = mysqlBlobToBuffer(row.quotation_file_data);
  if (fromDb?.length) {
    return { fullPath: null, fileName, buffer: fromDb };
  }

  const gcsBuf = await bufferFromGcs(row.quotation_file_path);
  if (gcsBuf?.length) return { fullPath: null, fileName, buffer: gcsBuf };

  const diskBuf = bufferFromDiskPath(row.quotation_file_path);
  if (diskBuf?.length) {
    if (!useGcsForNewUploads()) {
      try {
        await persistPrimaryQuotationBlob(submissionId, diskBuf);
      } catch (err) {
        console.warn('Quotation DB backfill skipped:', err.message);
      }
    }
    return { fullPath: null, fileName, buffer: diskBuf };
  }

  if (!row.quotation_file_path && !row.quotation_file_name) {
    throw new Error('No quotation file attached');
  }
  throw new Error(
    'Quotation file missing after deploy. Re-upload the PDF on Create PR (or Attach file on RFQ Entry) and save.'
  );
}

export async function getQuotationExtraFile(user, fileId) {
  const [rows] = await pool.query(
    `SELECT vqf.id, vqf.file_name, vqf.file_path, vqf.file_data, vqs.id AS submission_id,
            ri.pr_id, pr.requester_id, pr.approval_user_id, pr.approval_user_ids
     FROM vendor_quotation_files vqf
     JOIN vendor_quotation_submissions vqs ON vqs.id = vqf.submission_id
     JOIN rfq_invitations ri ON ri.id = vqs.rfq_invitation_id
     JOIN purchase_requests pr ON pr.id = ri.pr_id
     WHERE vqf.id = ?`,
    [fileId]
  );
  if (!rows.length) throw new Error('Quotation file not found');
  const row = rows[0];
  let chain = [];
  try {
    const raw = row.approval_user_ids;
    if (Array.isArray(raw)) chain = raw.map(Number).filter((id) => id > 0);
    else if (typeof raw === 'string' && raw.trim()) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) chain = parsed.map(Number).filter((id) => id > 0);
    }
  } catch {
    chain = [];
  }
  const pr = {
    id: row.pr_id,
    requesterId: row.requester_id,
    approvalUserId: row.approval_user_id,
    approvalUserIds: chain.length ? chain : row.approval_user_id ? [row.approval_user_id] : [],
  };
  if (!(await userCanViewPrQuotes(user, pr))) {
    throw new Error('Unauthorized');
  }
  const fileName = row.file_name || 'quotation.pdf';
  const fromDb = mysqlBlobToBuffer(row.file_data);
  if (fromDb?.length) {
    return { fullPath: null, fileName, buffer: fromDb };
  }
  const gcsBuf = await bufferFromGcs(row.file_path);
  if (gcsBuf?.length) return { fullPath: null, fileName, buffer: gcsBuf };
  const diskBuf = bufferFromDiskPath(row.file_path);
  if (diskBuf?.length) {
    if (!useGcsForNewUploads()) {
      try {
        await pool.query(`UPDATE vendor_quotation_files SET file_data = ? WHERE id = ?`, [
          diskBuf,
          fileId,
        ]);
      } catch (err) {
        console.warn('Extra quotation DB backfill skipped:', err.message);
      }
    }
    return { fullPath: null, fileName, buffer: diskBuf };
  }
  throw new Error('Quotation file missing after deploy. Re-upload the file on Create PR or RFQ Entry.');
}

export function mapInvitationsToQuotations(invitations) {
  return invitations.map((inv) => {
    const quotes = inv.submissions.length
      ? inv.submissions.map((s) => ({
          round: s.round,
          quotedPrice: s.quotedPrice,
          leadTime: s.leadTime,
          paymentTerms: s.paymentTerms || 'Standard',
          compliance: s.compliance,
          technicalScore: Number(s.requesterFields?.technicalScore) || 0,
          commercialScore: Number(s.requesterFields?.commercialScore) || 0,
          overallScore: Number(s.requesterFields?.overallScore) || 0,
          quotationFile:
            s.hasQuotationFile || s.quotationFileName || s.quotationFilePath
              ? `/api/rfq/submissions/${s.id}/file`
              : null,
          quotationFileName: s.quotationFileName || '',
          quotationFiles: s.quotationFiles || [],
          status: s.status === 'sent_back' ? 'sent-back' : 'active',
          sentBackReason: inv.sendBackReason || undefined,
          sentBackFields: inv.sendBackFields?.length ? inv.sendBackFields : undefined,
          vendorSubmitted: true,
          vendorSubmittedDate: s.submittedAt?.split(',')[0] || s.submittedAt,
          vendorNotes: s.vendorNotes,
          warranty: s.warranty,
          deliveryTerms: s.deliveryTerms,
        }))
      : [];

    if ((inv.status === 'invited' || inv.status === 'sent_back') && !quotes.some((q) => q.round === inv.round)) {
      quotes.push({
        round: inv.round,
        quotedPrice: 0,
        leadTime: 0,
        paymentTerms: 'Standard',
        compliance: true,
        technicalScore: 0,
        commercialScore: 0,
        overallScore: 0,
        quotationFile: null,
        quotationFileName: '',
        status: 'active',
        sentBackReason: inv.sendBackReason || undefined,
        sentBackFields: inv.sendBackFields?.length ? inv.sendBackFields : undefined,
      });
    }

    if (!quotes.length) {
      quotes.push({
        round: inv.round,
        quotedPrice: 0,
        leadTime: 0,
        paymentTerms: 'Standard',
        compliance: true,
        technicalScore: 0,
        commercialScore: 0,
        overallScore: 0,
        quotationFile: null,
        quotationFileName: '',
        status: 'active',
      });
    }

    return {
      id: String(inv.id),
      invitationId: inv.id,
      vendorName: inv.vendorName,
      vendorEmail: inv.vendorEmail,
      quotes,
      showHistory: quotes.filter((q) => q.quotedPrice > 0).length > 1,
      source: inv.inviteMode === 'manual'
        ? 'manual'
        : inv.submissions.some((s) => s.requesterFields?.entryMode === 'manual')
          ? 'manual'
          : inv.status === 'submitted'
            ? 'vendor-portal'
            : 'manual',
      rfqStatus: inv.status,
      inviteMode: inv.inviteMode || 'email',
    };
  });
}
