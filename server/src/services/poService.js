import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pool from '../config/db.js';
import { uploadToGcs, downloadFromGcs, gcsEnabled, listGcsKeys, awaitGcsUpload } from './gcsStorage.js';
import { getPurchaseRequestById } from './prService.js';
import { generatePoPdf, PO_UPLOAD_DIR, resolvePoDocumentPath, ensurePoPdf } from './poPdfService.js';
import { sendPoVendorNotification, queuePoWorkflowNotification, queueApproverActionConfirmationForUser } from './emailService.js';
import { formatDate, formatDateTime, PR_STATUS, REQUESTER_PO_DOCUMENT_STATUSES } from '../utils/constants.js';
import { getL1ManagerForEmail } from './refexOneService.js';
import { getLetterheadByType, alignPoTypeWithPurchaseType, mergeQuoteNoIntoPoContent } from './poLetterheadService.js';
import {
  getActiveLetterheadBranding,
  getLetterheadMasterById,
} from './letterheadBrandingService.js';
import {
  nextDocumentNumber,
  normalizePurchaseType,
  purchaseTypeLabel,
  purchaseTypeToDocType,
  isDraftPlaceholderPoNumber,
  stableDraftPoNumber,
  tempDraftPoNumber,
} from './documentNumberService.js';
import { resolveUserEntityScope, poEntityScopeSql } from '../utils/entityScope.js';
import {
  resolveScmBuyerUser,
  getScmBuyerNotifyEmails,
  resolveScmManagerUser,
  resolvePoSignAssignee,
  getScmManagerNotifyEmails,
  getPreferredScmManagerName,
  getPreferredScmManagerEmail,
  resolveScmManagerSignName,
  resolveSignerDesignation,
  insertScmManagerPoApprovalTask,
  insertScmBuyerVerifyTask,
  resolveBuyerVerifyAssignee,
  canEditAnyScmPurchaseOrder,
  isPreferredPoApproverUser,
  isPreferredScmManagerUser,
} from '../utils/scmAssignee.js';
import { getWhatsAppPublicBaseUrl } from './whatsappService.js';
import { parseAnnexureIi, serializeAnnexureIi } from '../utils/annexureIi.js';
import { wrapPortalUrlWithSso } from './refexOneSamlService.js';
import { buildSignatureRenderOptions } from './signatureService.js';
import {
  startPoApprovalRouting,
  actOnPoValueApproval,
  normalizePoReleaseCategory,
  poAmountExGst,
  PO_RELEASE_CATEGORIES,
} from './approvalMatrixService.js';

export {
  actOnPoValueApproval,
  PO_RELEASE_CATEGORIES,
  normalizePoReleaseCategory,
};

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function resolvePoDate(value, fallback) {
  const s = String(value || fallback || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return todayYmd();
}

function isManualPoBody(body = {}, existing = null) {
  return Boolean(
    body.manualPrDetails != null ||
    (Array.isArray(body.comparisonRounds) && body.comparisonRounds.length) ||
    body.selectedEntityId !== undefined ||
    (existing && !existing.pr_id)
  );
}

async function resolveEntityIdFromPoBody(body = {}, existing = null) {
  if (isManualPoBody(body, existing)) {
    if (body.selectedEntityId !== undefined) {
      const fromSelected = Number(body.selectedEntityId);
      return fromSelected > 0 ? fromSelected : 0;
    }
    if (body.entityId !== undefined) {
      const fromBody = Number(body.entityId);
      return fromBody > 0 ? fromBody : 0;
    }
    return Number(existing?.entity_id || 0);
  }

  const direct = Number(body.entityId || existing?.entity_id || 0);
  if (direct) return direct;

  const letterheadId = Number(body.letterheadId || existing?.letterhead_id || 0);
  let entityName = String(body.entity || existing?.entity || '').trim();
  let letterheadName = '';
  if (letterheadId) {
    try {
      const selected = await getLetterheadMasterById(letterheadId);
      entityName = String(selected.entity || entityName).trim();
      letterheadName = String(selected.name || '').trim();
    } catch {
      /* optional */
    }
  }
  if (!entityName && !letterheadName) return 0;

  const [rows] = await pool.query(
    `SELECT id FROM entity_masters
     WHERE status = 'active'
       AND (
         LOWER(name) = LOWER(?)
         OR LOWER(IFNULL(code, '')) = LOWER(?)
         OR LOWER(name) = LOWER(?)
         OR LOWER(IFNULL(code, '')) = LOWER(?)
       )
     LIMIT 1`,
    [entityName, entityName, letterheadName, letterheadName]
  );
  return Number(rows[0]?.id || 0);
}

function poPortalUrl(path) {
  const base = getWhatsAppPublicBaseUrl().replace(/\/$/, '');
  return wrapPortalUrlWithSso(`${base}${path.startsWith('/') ? path : `/${path}`}`);
}

async function resolveRoleEmails(role) {
  if (role === 'SCM Buyer') {
    const emails = await getScmBuyerNotifyEmails();
    return emails.map((email) => ({ email, name: 'SCM Buyer' }));
  }
  if (role === 'SCM Manager') {
    const approver = await resolveScmManagerUser();
    const emails = await getScmManagerNotifyEmails();
    return emails.map((email) => ({
      email,
      name: approver?.name || getPreferredScmManagerName() || 'SCM Manager',
    }));
  }
  const [rows] = await pool.query(
    `SELECT email, name FROM users WHERE role = ? AND is_active = 1`,
    [role]
  );
  return rows.map((r) => ({ email: r.email, name: r.name }));
}

/** Mail + name for the person who must sign this PO. */
async function resolvePoSignRecipient(po) {
  const creatorId = Number(po?.createdByUserId || po?.created_by || 0) || null;
  const approver = await resolvePoSignAssignee(creatorId);
  const email = String(approver?.email || '').trim();
  return {
    approver,
    emails: email ? [email] : [],
    name: approver?.name || 'SCM Manager',
  };
}

/** SCM Manager may sign only the POs assigned to them. Super Admin is not blocked here. */
async function assertPoSignActor(user, poRow) {
  if (user?.role === 'Super Admin') return;
  const signer = await resolvePoSignAssignee(poRow?.created_by);
  if (signer?.id && Number(signer.id) !== Number(user?.id)) {
    throw new Error(`This PO is assigned to ${signer.name} for sign and approval`);
  }
}

async function resolvePoNotifyParties(po) {
  const emails = new Set();
  const names = [];

  if (po.createdBy || po.created_by) {
    const [creator] = await pool.query(
      `SELECT email, name FROM users WHERE id = ? AND is_active = 1`,
      [po.createdBy || po.created_by]
    );
    if (creator[0]?.email) {
      emails.add(creator[0].email);
      names.push(creator[0].name);
    }
  }

  if (po.prId || po.pr_id) {
    const [reqRows] = await pool.query(
      `SELECT u.email, u.name
       FROM purchase_requests pr
       JOIN users u ON u.id = pr.requester_id
       WHERE pr.id = ? AND u.is_active = 1`,
      [po.prId || po.pr_id]
    );
    if (reqRows[0]?.email) {
      emails.add(reqRows[0].email);
      names.push(reqRows[0].name);
    }
  }

  if (po.signerId || po.signer_id) {
    const [signer] = await pool.query(
      `SELECT email, name FROM users WHERE id = ? AND is_active = 1`,
      [po.signerId || po.signer_id]
    );
    if (signer[0]?.email) {
      emails.add(signer[0].email);
      names.push(signer[0].name);
    }
  }

  return {
    emails: [...emails],
    name: names[0] || po.requester || 'User',
  };
}

function addInternalNotifyEmail(emails, names, email, name, exclude) {
  const e = String(email || '').trim();
  if (!e || !e.includes('@')) return;
  const lower = e.toLowerCase();
  if (exclude.has(lower)) return;
  if (lower.endsWith('@imported.local')) return;
  if (emails.has(e) || [...emails].some((x) => x.toLowerCase() === lower)) return;
  emails.add(e);
  if (name) names.push(name);
}

/** Requester + L1 + this PR's approvers only — never the vendor. */
async function collectRequesterAndApproverEmails(po, { excludeEmails = [] } = {}) {
  const emails = new Set();
  const names = [];
  const exclude = new Set(
    [...excludeEmails, po.vendorEmail || po.vendor_email]
      .map((e) => String(e || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const prId = po.prId || po.pr_id;
  if (prId) {
    const pr = await getPurchaseRequestById(prId);
    if (pr?.requesterId) {
      const [reqRows] = await pool.query(
        `SELECT email, name, supervisor_email, supervisor_name
         FROM users WHERE id = ? AND is_active = 1`,
        [pr.requesterId]
      );
      const requester = reqRows[0];
      if (requester) {
        addInternalNotifyEmail(emails, names, requester.email, requester.name, exclude);
        addInternalNotifyEmail(
          emails,
          names,
          requester.supervisor_email,
          requester.supervisor_name,
          exclude
        );
        try {
          const l1 = await getL1ManagerForEmail(requester.email);
          if (l1?.email) addInternalNotifyEmail(emails, names, l1.email, l1.name, exclude);
        } catch {
          /* L1 lookup optional */
        }
      }

      const chainIds = [...new Set(
        [...(pr.approvalUserIds || []), pr.approvalUserId].map((id) => Number(id)).filter(Boolean)
      )];
      if (chainIds.length) {
        const [chainUsers] = await pool.query(
          `SELECT email, name FROM users WHERE id IN (${chainIds.map(() => '?').join(',')}) AND is_active = 1`,
          chainIds
        );
        chainUsers.forEach((u) => addInternalNotifyEmail(emails, names, u.email, u.name, exclude));
      }

      const [acted] = await pool.query(
        `SELECT DISTINCT u.email, u.name
         FROM pr_approvals pa
         JOIN users u ON u.id = pa.approver_id
         WHERE pa.pr_id = ? AND pa.approver_id IS NOT NULL AND u.is_active = 1`,
        [prId]
      );
      acted.forEach((u) => addInternalNotifyEmail(emails, names, u.email, u.name, exclude));
    }
  }

  if (po.signerId || po.signer_id) {
    const [signer] = await pool.query(
      `SELECT email, name FROM users WHERE id = ? AND is_active = 1`,
      [po.signerId || po.signer_id]
    );
    if (signer[0]) addInternalNotifyEmail(emails, names, signer[0].email, signer[0].name, exclude);
  }

  return {
    emails: [...emails],
    name: names[0] || po.requester || 'User',
  };
}

function normalizeCurrency(value) {
  const code = String(value || '')
    .trim()
    .toUpperCase();
  if (code === 'EUR' || code === 'USD' || code === 'INR') return code;
  return 'INR';
}

function ensurePoUploadDir() {
  if (!fs.existsSync(PO_UPLOAD_DIR)) {
    fs.mkdirSync(PO_UPLOAD_DIR, { recursive: true });
  }
}

function uniquePaths(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function poUploadSearchDirs() {
  return uniquePaths([
    PO_UPLOAD_DIR,
    path.join(path.dirname(PO_UPLOAD_DIR), 'vendor-acceptance'),
    path.join(path.dirname(PO_UPLOAD_DIR), 'purchase-orders'),
    path.resolve(process.cwd(), 'uploads/po'),
    path.resolve(process.cwd(), 'server/uploads/po'),
  ]);
}

async function saveVendorAcceptanceFile(poId, fileName, base64Data) {
  if (!base64Data || !fileName) return { fileName: null, filePath: null };
  ensurePoUploadDir();
  const safeName = path.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const storedName = `po-${poId}-vendor-acceptance-${Date.now()}-${safeName}`;
  const fullPath = path.join(PO_UPLOAD_DIR, storedName);
  const raw = String(base64Data).includes(',') ? String(base64Data).split(',').pop() : String(base64Data);
  const buffer = Buffer.from(raw, 'base64');
  fs.writeFileSync(fullPath, buffer);
  await awaitGcsUpload(`purchase-orders/${storedName}`, buffer);
  return { fileName: safeName, filePath: storedName };
}

function savePoAttachment(poId, prefix, fileName, base64Data) {
  if (!base64Data || !fileName) return { fileName: null, filePath: null };
  ensurePoUploadDir();
  const safeName = path.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const storedName = `po-${poId}-${prefix}-${Date.now()}-${safeName}`;
  const fullPath = path.join(PO_UPLOAD_DIR, storedName);
  const raw = String(base64Data).includes(',') ? String(base64Data).split(',').pop() : String(base64Data);
  const buffer = Buffer.from(raw, 'base64');
  fs.writeFileSync(fullPath, buffer);
  return { fileName: safeName, filePath: storedName, buffer };
}

/** Persist local disk + GCS so files survive Cloud Run redeploy. */
async function savePoAttachmentAwaited(poId, prefix, fileName, base64Data) {
  const saved = savePoAttachment(poId, prefix, fileName, base64Data);
  if (!saved.filePath || !saved.buffer) return { fileName: saved.fileName, filePath: saved.filePath };
  await awaitGcsUpload(`purchase-orders/${saved.filePath}`, saved.buffer);
  return { fileName: saved.fileName, filePath: saved.filePath };
}

async function persistManualVendorQuoteFiles(poId, vendorQuotes = []) {
  const storedQuotes = [];
  for (const row of vendorQuotes) {
    // Last entry wins per fileName so re-upload / autosave does not stack duplicates
    const byFileName = new Map();
    for (const file of row.files || []) {
      if (!file?.fileName) continue;
      const fileName = String(file.fileName).trim();
      if (!fileName) continue;
      const nameKey = fileName.toLowerCase();
      const storedName = String(file.storedName || file.filePath || '').trim();
      if (storedName) {
        byFileName.set(nameKey, {
          fileName,
          storedName,
          mimeType: file.mimeType || null,
        });
        continue;
      }
      if (!file.data && !file.dataBase64) continue;
      // Skip re-upload when same name already has a stored ref in this batch
      if (byFileName.has(nameKey) && byFileName.get(nameKey).storedName) continue;
      const saved = await savePoAttachmentAwaited(poId, 'manual-quote', fileName, file.data || file.dataBase64);
      if (saved.fileName) {
        byFileName.set(nameKey, {
          fileName: saved.fileName,
          storedName: saved.filePath,
          mimeType: file.mimeType || null,
        });
      }
    }
    storedQuotes.push({
      round: Number(row.round) || 1,
      vendorId: row.vendorId || '',
      vendorName: row.vendorName || '',
      vendorEmail: row.vendorEmail || '',
      quotedPrice: row.quotedPrice || 0,
      leadTime: row.leadTime || '',
      paymentTerms: row.paymentTerms || '',
      recommended: Boolean(row.recommended),
      files: Array.from(byFileName.values()),
      sortOrder: row.sortOrder ?? 0,
    });
  }
  return storedQuotes;
}

async function persistManualComparisonRounds(poId, comparisonRounds = []) {
  const out = [];
  for (const roundRow of comparisonRounds) {
    const storedQuotes = await persistManualVendorQuoteFiles(poId, roundRow.vendorQuotes || []);
    out.push({
      round: Number(roundRow.round) || 1,
      label: String(roundRow.label || `Round ${roundRow.round || 1}`).trim(),
      notes: String(roundRow.notes || '').trim(),
      vendorQuotes: storedQuotes,
    });
  }
  return out;
}

async function poPdfMailAttachment(po, { signed = false } = {}) {
  if (!po) return [];
  try {
    const filename = signed
      ? `${po.poNumber || 'PO'}_signed.pdf`
      : `${po.poNumber || 'PO'}_draft.pdf`;
    const doc = await resolvePoDocumentPath({
      signedPdfPath: signed ? po.signedPdfPath || filename : po.signedPdfPath,
      pdfPath: signed ? po.pdfPath : po.pdfPath || filename,
    });
    if (doc?.buffer?.length) {
      return [{ filename, content: doc.buffer, contentType: 'application/pdf' }];
    }
    if (doc?.fullPath && fs.existsSync(doc.fullPath) && !doc.isHtml) {
      return [{ filename, path: doc.fullPath, contentType: 'application/pdf' }];
    }
  } catch (err) {
    console.warn('PO PDF mail attachment skipped:', err.message);
  }
  return [];
}

function parseManualContextJson(value) {
  if (!value) return { prDetails: null, vendorQuotes: [], comparisonRounds: [], selectedEntityId: null };
  try {
    const raw = typeof value === 'string' ? JSON.parse(value) : value;
    if (!raw || typeof raw !== 'object') {
      return { prDetails: null, vendorQuotes: [], comparisonRounds: [], selectedEntityId: null };
    }
    const vendorQuotes = Array.isArray(raw.vendorQuotes) ? raw.vendorQuotes : [];
    let comparisonRounds = Array.isArray(raw.comparisonRounds) ? raw.comparisonRounds : [];
    // Rebuild rounds from flat quotes when comparisonRounds missing (keeps R1/R2 amounts separate)
    if (!comparisonRounds.length && vendorQuotes.length) {
      const byRound = new Map();
      for (const q of vendorQuotes) {
        const roundNum = Math.max(1, Number(q.round) || 1);
        if (!byRound.has(roundNum)) byRound.set(roundNum, []);
        byRound.get(roundNum).push(q);
      }
      comparisonRounds = [...byRound.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([roundNum, quotes]) => ({
          round: roundNum,
          label: `Round ${roundNum}`,
          notes: '',
          vendorQuotes: quotes,
        }));
    }
    const selectedEntityId =
      raw.selectedEntityId !== undefined && raw.selectedEntityId !== null && raw.selectedEntityId !== ''
        ? Number(raw.selectedEntityId) || null
        : raw.entityId !== undefined && raw.entityId !== null && raw.entityId !== ''
          ? Number(raw.entityId) || null
          : null;
    return {
      prDetails: raw.prDetails && typeof raw.prDetails === 'object' ? raw.prDetails : null,
      vendorQuotes,
      comparisonRounds,
      selectedEntityId,
    };
  } catch {
    return { prDetails: null, vendorQuotes: [], comparisonRounds: [], selectedEntityId: null };
  }
}

function normalizeVendorQuoteRow(row = {}, idx = 0, defaultRound = 1) {
  return {
    round: Number(row.round) || defaultRound,
    vendorId: String(row.vendorId || row.vendor_id || '').trim(),
    vendorName: String(row.vendorName || row.vendor_name || '').trim(),
    vendorEmail: String(row.vendorEmail || row.vendor_email || '').trim(),
    quotedPrice: Number(row.quotedPrice ?? row.quoted_price) || 0,
    leadTime: String(row.leadTime || row.lead_time || '').trim(),
    paymentTerms: String(row.paymentTerms || row.payment_terms || '').trim(),
    recommended: Boolean(row.recommended),
    files: Array.isArray(row.files) ? row.files : [],
    sortOrder: Number(row.sortOrder ?? row.sort_order) || idx,
  };
}

function normalizeManualContextInput(body = {}) {
  const prRaw = body.manualPrDetails || body.prDetails || {};
  const prDetails = {
    prNumber: String(prRaw.prNumber || body.prNumber || body.pr_number || '').trim(),
    title: String(prRaw.title || body.title || '').trim(),
    department: String(prRaw.department || body.department || '').trim(),
    requester: String(prRaw.requester || body.requester || '').trim(),
    justification: String(prRaw.justification || '').trim(),
    requestType: String(prRaw.requestType || body.requestType || 'Opex').trim(),
    priority: String(prRaw.priority || body.priority || 'Medium').trim(),
    plantId: Number(prRaw.plantId ?? body.plantId) || null,
    plantCode: String(prRaw.plantCode || body.plantCode || '').trim(),
    plantName: String(prRaw.plantName || body.plantName || '').trim(),
    plantBillingLocation: String(prRaw.plantBillingLocation || '').trim(),
    plantSiteAddress: String(prRaw.plantSiteAddress || '').trim(),
  };

  let comparisonRounds = [];
  if (Array.isArray(body.comparisonRounds) && body.comparisonRounds.length) {
    comparisonRounds = body.comparisonRounds.map((roundRow, roundIdx) => {
      const roundNum = Number(roundRow.round) || roundIdx + 1;
      const vendorQuotes = (Array.isArray(roundRow.vendorQuotes) ? roundRow.vendorQuotes : []).map(
        (row, idx) => normalizeVendorQuoteRow(row, idx, roundNum)
      );
      return {
        round: roundNum,
        label: String(roundRow.label || `Round ${roundNum}`).trim(),
        notes: String(roundRow.notes || '').trim(),
        vendorQuotes,
      };
    });
  }

  let vendorQuotes = comparisonRounds.length
    ? comparisonRounds.flatMap((roundRow) => roundRow.vendorQuotes)
    : (Array.isArray(body.vendorQuotes) ? body.vendorQuotes : []).map((row, idx) =>
        normalizeVendorQuoteRow(row, idx, 1)
      );

  if (!comparisonRounds.length && vendorQuotes.length) {
    const byRound = new Map();
    for (const q of vendorQuotes) {
      const roundNum = Math.max(1, Number(q.round) || 1);
      if (!byRound.has(roundNum)) byRound.set(roundNum, []);
      byRound.get(roundNum).push(q);
    }
    comparisonRounds = [...byRound.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([roundNum, quotes]) => ({
        round: roundNum,
        label: `Round ${roundNum}`,
        notes: '',
        vendorQuotes: quotes,
      }));
  }

  const selectedEntityId =
    body.selectedEntityId !== undefined &&
    body.selectedEntityId !== null &&
    body.selectedEntityId !== ''
      ? Number(body.selectedEntityId) || null
      : body.entityId !== undefined && body.entityId !== null && body.entityId !== ''
        ? Number(body.entityId) || null
        : null;

  return { prDetails, vendorQuotes, comparisonRounds, selectedEntityId };
}

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function newVendorAcceptanceToken() {
  return crypto.randomBytes(24).toString('hex');
}

function parseClauseJson(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return [];
  }
}

/** True when the client sent this array key (including empty = user cleared it). */
function pickProvidedArray(body, ...keys) {
  if (!body || typeof body !== 'object') return { provided: false, value: [] };
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(body, key) && Array.isArray(body[key])) {
      return { provided: true, value: body[key] };
    }
  }
  return { provided: false, value: [] };
}

function pickAnnexureIiSource(body, fallback = '') {
  if (!body || typeof body !== 'object') return fallback;
  if (Array.isArray(body.annexureIiRows)) return body.annexureIiRows;
  if (Object.prototype.hasOwnProperty.call(body, 'annexureIiHtml')) return body.annexureIiHtml || '';
  if (Object.prototype.hasOwnProperty.call(body, 'annexure_ii_html')) return body.annexure_ii_html || '';
  return fallback;
}

function parseSignatureDsc(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Keep the stored SCM Manager signature on live preview so Buyer Final Verify shows the signed block. */
function attachStoredPoSignature(preview, row) {
  if (!preview || !row) return preview;
  return {
    ...preview,
    signedAt: row.signed_at ? formatDateTime(row.signed_at) : null,
    signedPdfPath: row.signed_pdf_path || null,
    signatureName: row.signature_name || null,
    signatureImagePath: row.signature_image_path || null,
    signatureImageData: row.signature_image_data || null,
    signatureDsc: parseSignatureDsc(row.signature_dsc_json),
    signerComments: row.signer_comments || null,
    signerId: row.signer_id || null,
  };
}

export const EMPTY_PO_TERMS_DETAILS = {
  paymentTermsText: '',
  siteAddress: '',
  siteContactPerson: '',
  siteContactPhone: '',
  siteContactEmail: '',
  projectManagerHo: '',
  projectManagerContact: '',
  projectManagerEmail: '',
  invoicingAddress: '',
  mailingAddress: '',
  reasonForCancellation: '',
  subject: '',
  quoteNo: '',
  quoteDate: '',
  locationName: '',
  buyerGstNo: '',
  letterheadLocationId: '',
};

/** Buyer GST from the PO, otherwise entity-location or letterhead master. */
async function fillBuyerGstFromMaster(entityId, entityName, terms, letterheadId) {
  const current = String(terms?.buyerGstNo || '').trim();
  if (current) return terms;
  const locationName = String(terms?.locationName || '').trim();
  const locationId = Number(terms?.letterheadLocationId) || 0;
  if (locationId) {
    const [loc] = await pool.query(
      `SELECT gst_no FROM letterhead_locations WHERE id = ? AND TRIM(COALESCE(gst_no, '')) <> '' LIMIT 1`,
      [locationId]
    );
    const locGst = String(loc[0]?.gst_no || '').trim();
    if (locGst) return { ...terms, buyerGstNo: locGst };
  }
  let id = Number(entityId) || 0;
  if (!id && entityName) {
    const [ents] = await pool.query(
      `SELECT id FROM entity_masters WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1`,
      [String(entityName).trim()]
    );
    id = Number(ents[0]?.id) || 0;
  }
  if (id && locationName) {
    const [named] = await pool.query(
      `SELECT gst_no FROM entity_locations
       WHERE entity_id = ? AND LOWER(TRIM(location)) = LOWER(?) AND TRIM(COALESCE(gst_no, '')) <> ''
       LIMIT 1`,
      [id, locationName]
    );
    const namedGst = String(named[0]?.gst_no || '').trim();
    if (namedGst) return { ...terms, buyerGstNo: namedGst };
  }
  const lhId = Number(letterheadId) || 0;
  if (lhId && locationName) {
    const [namedLh] = await pool.query(
      `SELECT gst_no FROM letterhead_locations
       WHERE letterhead_id = ? AND LOWER(TRIM(location)) = LOWER(?) AND TRIM(COALESCE(gst_no, '')) <> ''
       LIMIT 1`,
      [lhId, locationName]
    );
    const namedLhGst = String(namedLh[0]?.gst_no || '').trim();
    if (namedLhGst) return { ...terms, buyerGstNo: namedLhGst };
  }
  if (id) {
    const [rows] = await pool.query(
      `SELECT gst_no FROM entity_locations
       WHERE entity_id = ? AND TRIM(COALESCE(gst_no, '')) <> ''
       ORDER BY sort_order ASC, id ASC LIMIT 1`,
      [id]
    );
    const gst = String(rows[0]?.gst_no || '').trim();
    if (gst) return { ...terms, buyerGstNo: gst };
  }
  if (lhId) {
    const [lh] = await pool.query(
      `SELECT gst_no FROM letterhead_locations
       WHERE letterhead_id = ? AND TRIM(COALESCE(gst_no, '')) <> ''
       ORDER BY sort_order ASC, id ASC LIMIT 1`,
      [lhId]
    );
    const lhGst = String(lh[0]?.gst_no || '').trim();
    if (lhGst) return { ...terms, buyerGstNo: lhGst };
  }
  return terms;
}

export function normalizePoTermsDetails(raw) {
  let src = raw;
  if (typeof raw === 'string') {
    try {
      src = JSON.parse(raw);
    } catch {
      src = {};
    }
  }
  if (!src || typeof src !== 'object') src = {};
  const out = { ...EMPTY_PO_TERMS_DETAILS };
  for (const key of Object.keys(EMPTY_PO_TERMS_DETAILS)) {
    if (src[key] != null) out[key] = String(src[key]);
  }
  return out;
}

async function generatePoNumber(entityId, purchaseType = 'purchase_order', connection = pool) {
  const docType = purchaseTypeToDocType(purchaseType);
  return nextDocumentNumber(docType, entityId, connection);
}

const PO_NUMBER_MAX_LEN = 40;

function normalizeRequestedPoNumber(value) {
  const n = String(value || '').trim().slice(0, PO_NUMBER_MAX_LEN);
  return n || null;
}

async function assertPoNumberAvailable(poNumber, excludeId, connection = pool, docLabel = 'Purchase Order') {
  const sql = excludeId
    ? `SELECT id FROM purchase_orders WHERE LOWER(po_number) = LOWER(?) AND id <> ? LIMIT 1`
    : `SELECT id FROM purchase_orders WHERE LOWER(po_number) = LOWER(?) LIMIT 1`;
  const params = excludeId ? [poNumber, excludeId] : [poNumber];
  const [dup] = await connection.query(sql, params);
  if (dup.length) throw new Error(`${docLabel} number ${poNumber} already exists`);
}

/** Use the buyer-typed number when unique; otherwise keep the existing / generated number.
 * Draft placeholders (DRAFT-*) are not treated as official numbers.
 */
async function resolvePersistedPoNumber({
  requested,
  existingNumber,
  entityId,
  purchaseType,
  excludeId,
  connection,
  docLabel,
}) {
  const custom = normalizeRequestedPoNumber(requested);
  const current = String(existingNumber || '').trim() || null;
  const currentIsDraft = isDraftPlaceholderPoNumber(current);

  // Ignore draft-looking custom values — official numbers only
  if (custom && !isDraftPlaceholderPoNumber(custom)) {
    if (!current || custom.toLowerCase() !== current.toLowerCase()) {
      await assertPoNumberAvailable(custom, excludeId, connection, docLabel);
    }
    return custom;
  }
  if (current && !currentIsDraft) return current;
  return generatePoNumber(entityId, purchaseType, connection);
}

/** Assign official PO/WO number when leaving draft (send to SCM Manager). */
async function assignOfficialPoNumberIfNeeded({
  poId,
  entityId,
  purchaseType,
  currentPoNumber,
  requested,
  connection,
  docLabel,
}) {
  const current = String(currentPoNumber || '').trim();
  const currentIsDraft = isDraftPlaceholderPoNumber(current);
  const custom = normalizeRequestedPoNumber(requested);

  // Form / previous official number wins over regenerating from sequence (avoids 0001 → 0002)
  if (custom && !isDraftPlaceholderPoNumber(custom)) {
    if (!current || custom.toLowerCase() !== current.toLowerCase()) {
      await assertPoNumberAvailable(custom, poId, connection, docLabel);
    }
    return custom;
  }

  if (!currentIsDraft && current) {
    return current;
  }

  return resolvePersistedPoNumber({
    requested: null,
    existingNumber: null,
    entityId,
    purchaseType,
    excludeId: poId,
    connection,
    docLabel,
  });
}

async function getRecommendedVendor(prId) {
  const [configRows] = await pool.query(`SELECT recommended_invitation_id FROM rfq_configs WHERE pr_id = ?`, [prId]);
  if (!configRows.length || !configRows[0].recommended_invitation_id) {
    throw new Error('No recommended vendor found for this PR');
  }
  const [inv] = await pool.query(`SELECT * FROM rfq_invitations WHERE id = ?`, [
    configRows[0].recommended_invitation_id,
  ]);
  if (!inv.length) throw new Error('Recommended vendor invitation not found');
  return inv[0];
}

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeUnit(value) {
  const unit = String(value || '').trim().slice(0, 50);
  return unit || 'Nos';
}

function lineItemTotal(quantity, unitPrice) {
  const gross = (Number(quantity) || 0) * (Number(unitPrice) || 0);
  return roundMoney(gross);
}

function lineItemTax(total, taxPercentage) {
  return roundMoney(((Number(total) || 0) * (Number(taxPercentage) || 0)) / 100);
}

function plainText(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function lookupUnitsFromItemMaster(lineItems) {
  if (!lineItems?.length) return lineItems;
  try {
    const [rows] = await pool.query(`SELECT name, description, unit FROM items`);
    const byName = new Map();
    const byDesc = new Map();
    for (const row of rows) {
      const unit = normalizeUnit(row.unit);
      const name = String(row.name || '').trim().toLowerCase();
      const desc = String(row.description || '').trim().toLowerCase();
      if (name) byName.set(name, unit);
      if (desc) byDesc.set(desc, unit);
    }
    return lineItems.map((item) => {
      const current = String(item.unit || item.uom || '').trim();
      if (current && current.toLowerCase() !== 'nos' && current.toLowerCase() !== "no's") {
        return { ...item, unit: current };
      }
      const name = plainText(item.itemName || item.name || '');
      const desc = plainText(item.description || item.item || '');
      const found = (name && byName.get(name)) || (desc && byName.get(desc)) || (desc && byDesc.get(desc));
      return { ...item, unit: found || current || 'Nos' };
    });
  } catch {
    return lineItems.map((item) => ({ ...item, unit: normalizeUnit(item.unit || item.uom) }));
  }
}

async function getLineItems(poId) {
  const [rows] = await pool.query(`SELECT * FROM po_line_items WHERE po_id = ? ORDER BY id`, [poId]);
  return rows.map((r) => ({
    id: r.id,
    category: r.category || '',
    itemName: r.item_name || '',
    description: r.description,
    quantity: Number(r.quantity) || 0,
    unit: normalizeUnit(r.unit),
    uom: normalizeUnit(r.unit),
    unitPrice: Number(r.unit_price),
    discount: Number(r.discount) || 0,
    taxPercentage: Number(r.tax_percentage) || 0,
    total: Number(r.total),
  }));
}

async function enrichPO(row, { slimList = false } = {}) {
  let pr = null;
  if (row.pr_id) {
    try {
      pr = await getPurchaseRequestById(row.pr_id);
    } catch {
      pr = null;
    }
  }
  const lineItems = await getLineItems(row.id);

  const vendor = await lookupVendorMaster(row.vendor_email, row.vendor_name, { vendorId: row.vendor_id });
  const vendorView = mergeVendorOntoPo(
    {
      vendorName: row.vendor_name,
      vendorEmail: row.vendor_email,
    },
    vendor
  );
  const [creatorRows] = await pool.query(`SELECT name, role FROM users WHERE id = ?`, [row.created_by]);
  const creator = creatorRows[0] || {};
  const [cancelledByRows] = row.cancelled_by
    ? await pool.query(`SELECT name FROM users WHERE id = ?`, [row.cancelled_by])
    : [[]];
  const cancelledBy = cancelledByRows[0] || {};
  const approvalHistory = await getFullPoApprovalHistory(row);
  const quoteMerged = mergeQuoteNoIntoPoContent(
    parseClauseJson(row.terms_clauses),
    await fillBuyerGstFromMaster(
      row.entity_id,
      row.entity,
      normalizePoTermsDetails(row.po_terms_details),
      row.letterhead_id
    )
  );

  return {
    id: row.id,
    poNumber: row.po_number,
    referencePoNumber: row.reference_po_number || '',
    prId: row.pr_id,
    prNumber: pr?.prNumber || '',
    prTitle: pr?.title || '',
    department: pr?.department || '',
    requester: pr?.requester || '',
    plantName:
      String(pr?.projectDetail || '').trim() ||
      String(parseManualContextJson(row.manual_context_json)?.prDetails?.plantName || '').trim(),
    vendorId: Number(row.vendor_id) || Number(vendor?.id) || null,
    vendorName: vendorView.vendorName,
    vendorEmail: vendorView.vendorEmail,
    vendorAddress: vendorView.vendorAddress,
    vendorGst: vendorView.vendorGst,
    vendorPan: vendorView.vendorPan,
    vendorPhone: vendorView.vendorPhone,
    deliveryAddress: row.delivery_address,
    expectedDeliveryDate: formatDate(row.expected_delivery_date),
    poDate: formatDate(row.po_date) || formatDate(row.created_at),
    paymentTerms: row.payment_terms,
    incoterms: row.incoterms,
    specialInstructions: row.special_instructions || '',
    poType: row.po_type || 'short_po',
    purchaseType: row.purchase_type || pr?.purchaseType || 'purchase_order',
    purchaseTypeLabel: purchaseTypeLabel(row.purchase_type || pr?.purchaseType),
    letterheadHeader: row.letterhead_header || '',
    letterheadId: row.letterhead_id || null,
    entityId: row.entity_id || null,
    entity: row.entity || '',
    headerLogo: slimList ? '' : row.header_logo || '',
    footerLogo: slimList ? '' : row.footer_logo || '',
    termsClauses: quoteMerged.terms,
    annexureClauses: parseClauseJson(row.annexure_clauses),
    annexureIiHtml: slimList ? '' : row.annexure_ii_html || '',
    annexureIiRows: slimList ? [] : parseAnnexureIi(row.annexure_ii_html || ''),
    poTermsDetails: quoteMerged.poTermsDetails,
    gstPercentage: Number(row.gst_percentage),
    currency: normalizeCurrency(row.currency),
    subtotal: Number(row.subtotal),
    taxAmount: Number(row.tax_amount),
    grandTotal: Number(row.grand_total),
    status: mapPoStatusUI(
      row.status,
      row.vendor_acceptance_status,
      row.purchase_type || pr?.purchaseType
    ),
    statusRaw: row.status,
    vendorAcceptanceStatus: row.vendor_acceptance_status || null,
    vendorAcceptanceMode: row.vendor_acceptance_mode || null,
    vendorAcceptanceRemarks: row.vendor_acceptance_remarks || '',
    vendorAcceptanceFileName: row.vendor_acceptance_file_name || '',
    vendorAcceptanceFilePath: row.vendor_acceptance_file_path || '',
    vendorDeliveryConfirmedDate: row.vendor_delivery_confirmed_date
      ? formatDate(row.vendor_delivery_confirmed_date)
      : '',
    vendorAcceptedAt: row.vendor_accepted_at ? formatDateTime(row.vendor_accepted_at) : null,
    cancellationReason: row.cancellation_reason || '',
    cancellationAttachments: parseJsonArray(row.cancellation_attachments_json),
    cancelledAt: row.cancelled_at ? formatDateTime(row.cancelled_at) : null,
    cancelledBy: row.cancelled_by || null,
    cancelledByName: cancelledBy.name || '',
    manualContext: parseManualContextJson(row.manual_context_json),
    vendorAcceptanceToken: row.vendor_acceptance_token || null,
    pdfPath: row.pdf_path,
    signedPdfPath: row.signed_pdf_path,
    signatureName: row.signature_name,
    signatureImagePath: row.signature_image_path || null,
    signatureImageDataUrl:
      !slimList &&
      (row.signed_at || row.signature_image_path || row.signed_pdf_path || row.signature_image_data)
        ? buildSignatureRenderOptions({
            signatureName: row.signature_name,
            signatureImagePath: row.signature_image_path,
            signatureImageData: row.signature_image_data,
            signatureDsc: parseSignatureDsc(row.signature_dsc_json),
            signedAt: row.signed_at,
            signedPdfPath: row.signed_pdf_path,
            signerComments: row.signer_comments,
          })?.imageDataUrl || null
        : null,
    signatureDsc: parseSignatureDsc(row.signature_dsc_json),
    signerComments: row.signer_comments,
    signedAt: row.signed_at ? formatDateTime(row.signed_at) : null,
    revisionNo: Number(row.revision_no) || 0,
    revisionLabel: Number(row.revision_no) > 0 ? `R${Number(row.revision_no)}` : 'Original',
    lastAmendmentNotes: row.last_amendment_notes || '',
    lastAmendedAt: row.last_amended_at ? formatDateTime(row.last_amended_at) : null,
    signedOff: Boolean(
      row.signed_at ||
        [
          'pending_buyer_verify',
          'approved',
          'sent_to_vendor',
          'awaiting_grn',
          'grn_completed',
          'invoice_entry',
          'pending_accounts_approval',
          'approved_for_payment',
          'paid',
        ].includes(String(row.status || '').toLowerCase())
    ),
    createdAt: formatDate(row.created_at),
    updatedAt: row.updated_at ? formatDateTime(row.updated_at) : null,
    updatedAtMs: row.updated_at ? new Date(row.updated_at).getTime() : 0,
    createdByUserId: row.created_by || null,
    createdBy: creator.name || 'SCM Buyer',
    createdByRole: creator.role || 'SCM Buyer',
    approvalHistory,
    lineItems,
    priority: pr?.priorityLower || 'medium',
  };
}

function mapPoStatusUI(status, acceptanceStatus, purchaseType) {
  if (status === 'sent_to_vendor') {
    if (acceptanceStatus === 'accepted') return 'Vendor Accepted';
    if (acceptanceStatus === 'rejected') return 'Vendor Rejected';
    if (acceptanceStatus === 'partial') return 'Partially Accepted';
    return 'Pending Vendor Acceptance';
  }
  const isWo = String(purchaseType || '').toLowerCase() === 'work_order';
  const doc = isWo ? 'WO' : 'PO';
  const map = {
    draft: 'Draft',
    imported: 'Imported',
    pending_value_approval: 'Pending Value Approval',
    pending_approval: 'Pending SCM Manager Sign',
    pending_buyer_verify: 'SCM Manager Signed — Buyer Verify',
    approved: `${doc} Approved`,
    rejected: `${doc} Rejected`,
    sent_to_vendor: 'Pending Vendor Acceptance',
    awaiting_grn: 'Awaiting GRN',
    grn_completed: 'GRN Completed',
    invoice_entry: 'Invoice Entry',
    pending_accounts_approval: 'Pending Accounts Approval',
    approved_for_payment: 'Approved for Payment',
    paid: 'Paid',
    cancelled: 'Cancelled',
  };
  return map[status] || status;
}

function formatApprovalStage(stage) {
  const labels = {
    PO_CREATED: 'PO Created',
    PO_UPDATED: 'PO Updated',
    PO_SIGNED: 'SCM Manager Sign',
    PO_BUYER_VERIFIED: 'SCM Buyer Final Verify',
    PO_BUYER_REJECTED: 'SCM Buyer Final Verify',
    PO_BUYER_SENT_BACK: 'SCM Buyer Final Verify',
    PO_REJECTED: 'SCM Manager Approval',
    PO_SENT_BACK: 'SCM Manager Approval',
    PO_CANCELLED: 'PO Cancellation',
    PO_RETRIEVED: 'PO Retrieved as Draft',
    HOD_REVIEW: 'HOD / Manager Approval',
    PR_MANAGER_REVIEW: 'L2 Manager Approval',
    CFO_REVIEW: 'Mugesh Approval',
    RFQ_REQUESTER_SUBMIT: 'RFQ Submitted — Vendor Final',
    RFQ_MANAGER_REVIEW: 'Vendor Final Approval (Manager)',
    RFQ_L2_REVIEW: 'Vendor Final — L2 Manager',
    RFQ_CFO_REVIEW: 'Vendor Final — Mugesh Approval',
    RFQ_SCM_BUYER_SELECTION: 'SCM Buyer Vendor Selection',
    BUSINESS_REVIEW: 'SCM Manager Vendor Approval',
    SCM_PO_CREATE: 'SCM Buyer Create PO',
    SUBMITTED: 'PR Submitted',
  };
  return labels[stage] || String(stage || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function mapApprovalAction(action) {
  const normalized = String(action || '').toLowerCase();
  if (normalized === 'submitted') return 'Submitted';
  if (normalized === 'approve' || normalized === 'approved') return 'Approved';
  if (normalized === 'reject' || normalized === 'rejected') return 'Rejected';
  if (normalized === 'created') return 'Created';
  if (normalized === 'updated') return 'Updated';
  if (normalized === 'verified') return 'Verified';
  if (normalized === 'return' || normalized === 'returned') return 'Returned';
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : 'Updated';
}

async function getFullPoApprovalHistory(row) {
  if (!row.pr_id) {
    const [creator] = await pool.query(`SELECT name, role FROM users WHERE id = ?`, [row.created_by]);
    return [
      {
        stage: 'PO Created',
        approver: creator[0]?.name || 'SCM Buyer',
        role: creator[0]?.role || 'SCM Buyer',
        action: 'Created',
        date: formatDateTime(row.created_at),
        remarks: `Manual PO ${row.po_number} created (no PR reference)`,
      },
    ];
  }

  const [approvalRows] = await pool.query(
    `SELECT pa.*, u.name AS approver_name, u.role AS approver_role
     FROM pr_approvals pa
     LEFT JOIN users u ON u.id = pa.approver_id
     WHERE pa.pr_id = ?
     ORDER BY pa.created_at ASC`,
    [row.pr_id]
  );

  const history = approvalRows.map((r) => ({
    stage: formatApprovalStage(r.stage),
    approver: r.approver_name || 'System',
    role: r.approver_role || formatApprovalStage(r.stage),
    action: mapApprovalAction(r.action),
    date: formatDateTime(r.created_at),
    remarks: r.remarks || '',
    sortAt: new Date(r.created_at).getTime(),
  }));

  const stages = new Set(approvalRows.map((r) => r.stage));

  // Backfill vendor-final submit + SCM buyer selection when RFQ exists but history rows are missing
  if (row.pr_id) {
    const [cfgRows] = await pool.query(
      `SELECT rc.requester_submitted_at, rc.finalized_at, ri.vendor_name
       FROM rfq_configs rc
       LEFT JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
       WHERE rc.pr_id = ?
       LIMIT 1`,
      [row.pr_id]
    );
    const cfg = cfgRows[0];
    if (cfg?.requester_submitted_at && !stages.has('RFQ_REQUESTER_SUBMIT')) {
      history.push({
        stage: formatApprovalStage('RFQ_REQUESTER_SUBMIT'),
        approver: 'Requester',
        role: 'Requester',
        action: 'Submitted',
        date: formatDateTime(cfg.requester_submitted_at),
        remarks: `RFQ submitted for Vendor Final Approval${cfg.vendor_name ? `. Recommended vendor: ${cfg.vendor_name}` : ''}`,
        sortAt: new Date(cfg.requester_submitted_at).getTime(),
      });
    }
    if (cfg?.finalized_at && !stages.has('RFQ_SCM_BUYER_SELECTION')) {
      history.push({
        stage: formatApprovalStage('RFQ_SCM_BUYER_SELECTION'),
        approver: 'SCM Buyer',
        role: 'SCM Buyer',
        action: 'Approved',
        date: formatDateTime(cfg.finalized_at),
        remarks: `SCM Buyer Vendor Selection${cfg.vendor_name ? ` — recommended vendor: ${cfg.vendor_name}` : ''}`,
        sortAt: new Date(cfg.finalized_at).getTime(),
      });
    }
  }

  if (!stages.has('PO_CREATED')) {
    const [creator] = await pool.query(`SELECT name, role FROM users WHERE id = ?`, [row.created_by]);
    history.push({
      stage: 'PO Created',
      approver: creator[0]?.name || 'SCM Buyer',
      role: creator[0]?.role || 'SCM Buyer',
      action: 'Created',
      date: formatDateTime(row.created_at),
      remarks: `PO ${row.po_number} created and sent for SCM Manager approval`,
      sortAt: new Date(row.created_at).getTime(),
    });
  }

  if (row.status === 'rejected' && !stages.has('PO_REJECTED')) {
    history.push({
      stage: 'SCM Manager Approval',
      approver: row.signature_name || 'SCM Manager',
      role: 'SCM Manager',
      action: 'Rejected',
      date: formatDateTime(row.updated_at),
      remarks: row.signer_comments || 'PO rejected by SCM Manager',
      sortAt: new Date(row.updated_at).getTime(),
    });
  }

  if (row.signed_at && !stages.has('PO_SIGNED')) {
    history.push({
      stage: 'SCM Manager Sign',
      approver: row.signature_name || 'SCM Manager',
      role: 'SCM Manager',
      action: 'Approved',
      date: formatDateTime(row.signed_at),
      remarks: row.signer_comments || 'PO signed and sent to vendor',
      sortAt: new Date(row.signed_at).getTime(),
    });
  }

  history.sort((a, b) => a.sortAt - b.sortAt);
  return history.map(({ sortAt: _sortAt, ...entry }) => entry);
}

export async function getPoCreateContext(user, prId) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const vendor = await getRecommendedVendor(prId);
  const [subRows] = await pool.query(
    `SELECT payment_terms, delivery_terms, quoted_price FROM vendor_quotation_submissions
     WHERE rfq_invitation_id = ? AND status = 'submitted' ORDER BY round DESC LIMIT 1`,
    [vendor.id]
  );
  const quote = subRows[0] || {};

  const lineItemsRaw = await lookupUnitsFromItemMaster(pr.lineItems || []);
  const orderedByKey = await getPrLineOrderedQtyByKey(prId, null);
  const lineItems = lineItemsRaw
    .map((li) => {
      const key = lineMatchKey(li);
      const prQuantity = Number(li.quantity) || 0;
      const orderedQty = key ? Number(orderedByKey.get(key) || 0) : 0;
      const remainingQty = Math.max(0, Math.round((prQuantity - orderedQty) * 1000) / 1000);
      return {
        ...li,
        prQuantity,
        orderedQty,
        remainingQty,
        // Default qty for a new / next PO is only what is still open on the PR.
        quantity: remainingQty,
        unitCost: li.unitCost,
      };
    })
    .filter((li) => Number(li.remainingQty) > 0.0001);

  // Any SCM Buyer / Manager / Super Admin can open a draft after send-back.
  // Requester may open draft on their own PR only.
  if (user.role === 'Requester' && Number(pr.requesterId || pr.requester_id) !== Number(user.id)) {
    throw new Error('Unauthorized');
  }
  const [draftRows] = await pool.query(
    `SELECT id FROM purchase_orders WHERE pr_id = ? AND status = 'draft'
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [prId]
  );

  return {
    pr: {
      id: pr.id,
      prNumber: pr.prNumber,
      title: pr.title,
      department: pr.department,
      entityId: pr.entityId || null,
      entityName: pr.entityName || '',
      entityCode: pr.entityCode || '',
      requester: pr.requester,
      totalAmount: pr.totalAmount,
      currency: pr.currency,
      purchaseType: pr.purchaseType,
      purchaseTypeLabel: pr.purchaseTypeLabel,
      placeOfDelivery: pr.placeOfDelivery || '',
      deliveryPoc: pr.deliveryPoc || '',
      expectedDeliveryTimeline: pr.expectedDeliveryTimeline || '',
      billingLocation: pr.billingLocation || '',
      billingGstNo: pr.billingGstNo || '',
      paymentTerms: pr.paymentTerms || '',
      lineItems,
    },
    vendor: {
      name: vendor.vendor_name,
      email: vendor.vendor_email,
      paymentTerms: quote.payment_terms || pr.paymentTerms || 'Net 30 Days',
      deliveryTerms: quote.delivery_terms || 'DDP',
      quotedPrice: Number(quote.quoted_price) || pr.totalAmount,
    },
    draftPoId: Number(draftRows[0]?.id || 0) || null,
    hasOpenPrQty: lineItems.length > 0,
  };
}

function vendorNameKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(private|limited|pvt|ltd|llp|inc|corp|company)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPlaceholderVendorName(value) {
  const key = vendorNameKey(value);
  return (
    !key ||
    ['vendor', 'vendor name', 'imported vendor', 'na', 'n a', 'nil', 'none', 'tbd', 'name'].includes(key)
  );
}

/** Same company, not a short token such as "vendor" inside another name. */
function vendorNamesMatch(a, b) {
  const ka = vendorNameKey(a);
  const kb = vendorNameKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const shorter = ka.length <= kb.length ? ka : kb;
  const longer = ka.length <= kb.length ? kb : ka;
  return shorter.length >= 8 && longer.includes(shorter);
}

function mergeVendorOntoPo(po, master) {
  const base = {
    vendorName: String(po?.vendorName || '').trim(),
    vendorEmail: String(po?.vendorEmail || '').trim(),
    vendorAddress: String(po?.vendorAddress || '').trim(),
    vendorGst: String(po?.vendorGst || '').trim(),
    vendorPan: String(po?.vendorPan || '').trim(),
    vendorPhone: String(po?.vendorPhone || '').trim(),
  };
  if (
    !master ||
    (!master.name && !master.email && !master.address && !master.gst_number && !master.pan_number && !master.phone)
  ) {
    return base;
  }
  const placeholder = isPlaceholderVendorName(base.vendorName);
  const same = vendorNamesMatch(base.vendorName, master.name);
  const useMaster = placeholder || same || !base.vendorName;
  return {
    vendorName: useMaster ? String(master.name || base.vendorName).trim() : base.vendorName,
    vendorEmail: String(master.email || base.vendorEmail).trim(),
    vendorAddress: String((useMaster ? master.address : '') || base.vendorAddress || '').trim(),
    vendorGst: String((useMaster ? master.gst_number : '') || base.vendorGst || '').trim(),
    vendorPan: String((useMaster ? master.pan_number : '') || base.vendorPan || '').trim(),
    vendorPhone: String((useMaster ? master.phone : '') || base.vendorPhone || '').trim(),
  };
}

async function lookupVendorMaster(vendorEmail, vendorName, extras = {}) {
  const email = String(vendorEmail || '').trim();
  const name = String(vendorName || '').trim();
  const gst = String(extras.gst || extras.gstNumber || extras.gst_number || '').trim();
  const vendorId = Number(extras.vendorId || extras.vendor_id || 0);
  const select = `SELECT id, name, email, address, gst_number, pan_number, phone FROM vendors`;

  if (vendorId) {
    const [byId] = await pool.query(`${select} WHERE id = ? AND status = 'active' LIMIT 1`, [vendorId]);
    if (byId[0]) return byId[0];
    const [byIdAny] = await pool.query(`${select} WHERE id = ? LIMIT 1`, [vendorId]);
    if (byIdAny[0]) return byIdAny[0];
  }

  // Name first — email on the PO is often stale after Vendor Master updates.
  // Skip placeholders ("Vendor") and short tokens so a different company is not substituted.
  if (name && !isPlaceholderVendorName(name)) {
    const [byName] = await pool.query(
      `${select} WHERE LOWER(TRIM(name)) = LOWER(?) ORDER BY (status = 'active') DESC, id ASC LIMIT 25`,
      [name]
    );
    if (byName.length > 1) {
      // Same name, different vendor codes — pick the one whose email / GST matches the PO
      const gstKey = gst.replace(/\s+/g, '').toUpperCase();
      const hit =
        (email && byName.find((row) => String(row.email || '').trim().toLowerCase() === email.toLowerCase())) ||
        (gstKey && byName.find((row) => String(row.gst_number || '').replace(/\s+/g, '').toUpperCase() === gstKey));
      if (hit) return hit;
    }
    if (byName[0]) return byName[0];

    const key = vendorNameKey(name);
    const token = key.split(' ').find((t) => t.length >= 5) || '';
    if (token && key.length >= 8) {
      const [fuzzy] = await pool.query(
        `${select} WHERE LOWER(name) LIKE ? LIMIT 25`,
        [`%${token}%`]
      );
      const hit = fuzzy.find((row) => vendorNamesMatch(name, row.name));
      if (hit) return hit;
    }
  }
  if (gst) {
    const [byGst] = await pool.query(
      `${select} WHERE REPLACE(UPPER(IFNULL(gst_number, '')), ' ', '') = REPLACE(UPPER(?), ' ', '') LIMIT 1`,
      [gst]
    );
    if (byGst[0]) return byGst[0];
  }
  if (email) {
    const [byEmail] = await pool.query(
      `${select} WHERE LOWER(TRIM(email)) = LOWER(?) LIMIT 1`,
      [email]
    );
    if (byEmail[0]) return byEmail[0];
  }
  return {};
}

/** Remember exactly which Vendor Master row was chosen (same-name vendors have different codes). */
async function persistPoVendorId(db, poId, vendorId) {
  const id = Number(vendorId) || 0;
  if (!poId || !id) return;
  try {
    await db.query(`UPDATE purchase_orders SET vendor_id = ? WHERE id = ?`, [id, poId]);
  } catch (err) {
    console.warn('PO vendor_id not saved:', err.message);
  }
}

export async function overlayVendorMasterOnPo(po) {
  if (!po) return po;
  const master = await lookupVendorMaster(po.vendorEmail, po.vendorName, {
    gst: po.vendorGst,
    vendorId: po.vendorId,
  });
  const merged = mergeVendorOntoPo(po, master);
  return { ...po, ...merged };
}

async function resolvePoDraftContent(prId, body) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');

  let vendor;
  try {
    vendor = await getRecommendedVendor(prId);
  } catch (err) {
    const name = String(body?.vendorName || '').trim();
    const email = String(body?.vendorEmail || '').trim();
    if (!name) throw err;
    vendor = {
      vendor_name: name,
      vendor_email: email || `${name.replace(/\s+/g, '.').toLowerCase()}@imported.local`,
    };
  }
  if (body?.vendorName) {
    vendor = {
      ...vendor,
      vendor_name: String(body.vendorName).trim() || vendor.vendor_name,
      vendor_email: String(body.vendorEmail || '').trim() || vendor.vendor_email,
    };
  }
  const vendorMaster = await lookupVendorMaster(vendor.vendor_email, vendor.vendor_name, {
    vendorId: body?.vendorId,
    gst: body?.vendorGst || body?.gstNumber,
  });
  const mergedVendor = mergeVendorOntoPo(
    {
      vendorName: vendor.vendor_name,
      vendorEmail: vendor.vendor_email,
      vendorAddress: body?.vendorAddress,
      vendorGst: body?.vendorGst,
      vendorPan: body?.vendorPan,
      vendorPhone: body?.vendorPhone,
    },
    vendorMaster
  );

  const {
    lineItems = [],
    deliveryAddress = '',
    expectedDeliveryDate = '',
    paymentTerms = 'Net 30 Days',
    incoterms = 'DDP',
    specialInstructions = '',
    gstPercentage = 18,
    poType = 'short_po',
    letterheadHeader,
    terms = [],
    annexure = [],
    annexureIiHtml = '',
    poNumber,
    poTermsDetails: bodyPoTermsDetails,
  } = body || {};
  const poDate = resolvePoDate(body?.poDate || body?.po_date);

  const resolvedPoTermsDetails = normalizePoTermsDetails(bodyPoTermsDetails);
  if (!resolvedPoTermsDetails.quoteNo) {
    resolvedPoTermsDetails.quoteNo = String(body?.quoteNo || body?.quote_no || '').trim();
  }
  if (!resolvedPoTermsDetails.quoteDate) {
    resolvedPoTermsDetails.quoteDate = String(body?.quoteDate || body?.quote_date || '').trim();
  }
  // Prefer free-text payment terms from Terms tab when provided
  const resolvedPaymentTerms =
    String(resolvedPoTermsDetails.paymentTermsText || '').trim() || paymentTerms;

  const resolvedPurchaseTypeEarly = normalizePurchaseType(body?.purchaseType || pr.purchaseType);
  const normalizedPoType = alignPoTypeWithPurchaseType(poType, resolvedPurchaseTypeEarly);
  let resolvedLetterhead = letterheadHeader ?? '';
  let resolvedLetterheadId = body?.letterheadId ? Number(body.letterheadId) : null;
  let resolvedEntity = body?.entity ?? '';
  let resolvedHeaderLogo = body?.headerLogo ?? '';
  let resolvedFooterLogo = body?.footerLogo ?? '';
  const termsPick = pickProvidedArray(body, 'terms', 'termsClauses');
  const annexurePick = pickProvidedArray(body, 'annexure', 'annexureClauses');
  let resolvedTerms = termsPick.provided ? termsPick.value : Array.isArray(terms) ? terms : [];
  let resolvedAnnexure = annexurePick.provided
    ? annexurePick.value
    : Array.isArray(annexure)
      ? annexure
      : [];
  const resolvedAnnexureIiHtml = serializeAnnexureIi(pickAnnexureIiSource(body, annexureIiHtml || ''));

  // Branding from selected Letterhead Master (entity + logos) for PO PDF.
  // Header and footer are common on the letterhead; location only affects GST/invoicing.
  try {
    if (resolvedLetterheadId) {
      const selected = await getLetterheadMasterById(resolvedLetterheadId);
      resolvedEntity = selected.entity || resolvedEntity || '';
      resolvedHeaderLogo = selected.headerLogo || '';
      resolvedFooterLogo =
        body?.footerLogo || selected.footerLogo || resolvedFooterLogo || '';
    } else {
      const branding = await getActiveLetterheadBranding();
      if (branding.id) resolvedLetterheadId = branding.id;
      resolvedEntity = branding.entity || resolvedEntity || '';
      resolvedHeaderLogo = branding.headerLogo || resolvedHeaderLogo || '';
      resolvedFooterLogo = body?.footerLogo || branding.footerLogo || resolvedFooterLogo || '';
    }
  } catch (err) {
    if (resolvedLetterheadId) throw err;
  }

  const skipMaster = Boolean(body?.skipLetterheadMaster);
  if (
    !skipMaster &&
    (!resolvedTerms.length || !resolvedAnnexure.length || !resolvedLetterhead)
  ) {
    try {
      const master = await getLetterheadByType(normalizedPoType);
      resolvedLetterhead = resolvedLetterhead || master.letterheadHeader || '';
      if (!termsPick.provided && !resolvedTerms.length) resolvedTerms = master.terms || [];
      if (!annexurePick.provided && !resolvedAnnexure.length) resolvedAnnexure = master.annexure || [];
    } catch {
      /* master optional when client already sent full content */
    }
  }

  const quoteMerged = mergeQuoteNoIntoPoContent(resolvedTerms, resolvedPoTermsDetails);
  resolvedTerms = quoteMerged.terms;
  Object.assign(
    resolvedPoTermsDetails,
    await fillBuyerGstFromMaster(
      body?.entityId || pr?.entityId,
      resolvedEntity,
      quoteMerged.poTermsDetails,
      resolvedLetterheadId
    )
  );

  const mappedLineItems = lineItems.map((item) => {
    const taxPercentage = Math.min(100, Math.max(0, Number(item.taxPercentage ?? item.tax_percentage ?? gstPercentage) || 0));
    const total = lineItemTotal(item.quantity, item.unitPrice);
    const unit = normalizeUnit(item.unit || item.uom);
    return {
      itemName: item.itemName || item.name || '',
      description: item.description,
      category: item.category || '',
      quantity: Number(item.quantity),
      unit,
      uom: unit,
      unitPrice: Number(item.unitPrice),
      discount: 0,
      taxPercentage,
      total,
      taxAmount: lineItemTax(total, taxPercentage),
    };
  });

  const subtotal = roundMoney(mappedLineItems.reduce((sum, item) => sum + item.total, 0));
  const taxAmount = roundMoney(mappedLineItems.reduce((sum, item) => sum + item.taxAmount, 0));
  const effectiveGst =
    subtotal > 0 ? Math.round((taxAmount / subtotal) * 10000) / 100 : Number(gstPercentage) || 0;
  const grandTotal = roundMoney(subtotal + taxAmount);
  const resolvedCurrency = normalizeCurrency(body?.currency || pr.currency);
  const resolvedPurchaseType = normalizePurchaseType(body?.purchaseType || pr.purchaseType);

  return {
    poNumber: poNumber || `DRAFT-${pr.prNumber}`,
    createdAt: new Date(),
    prNumber: pr.prNumber,
    quoteNo: resolvedPoTermsDetails.quoteNo || '',
    quoteDate: resolvedPoTermsDetails.quoteDate || '',
    prTitle: pr.title,
    department: pr.department,
    requester: pr.requester,
    vendorId: Number(vendorMaster?.id) || Number(body?.vendorId) || null,
    vendorName: mergedVendor.vendorName,
    vendorEmail: mergedVendor.vendorEmail,
    vendorAddress: mergedVendor.vendorAddress,
    vendorGst: mergedVendor.vendorGst,
    vendorPan: mergedVendor.vendorPan,
    vendorPhone: mergedVendor.vendorPhone,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms: resolvedPaymentTerms,
    incoterms,
    specialInstructions,
    poType: normalizedPoType,
    purchaseType: resolvedPurchaseType,
    purchaseTypeLabel: purchaseTypeLabel(resolvedPurchaseType),
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    annexureIiRows: parseAnnexureIi(resolvedAnnexureIiHtml),
    poTermsDetails: {
      ...resolvedPoTermsDetails,
      paymentTermsText:
        resolvedPoTermsDetails.paymentTermsText || resolvedPaymentTerms || '',
    },
    gstPercentage: effectiveGst,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
    lineItems: mappedLineItems,
  };
}

/** Build PO draft payload without a Purchase Request (manual create). */
export async function resolveManualPoDraftContent(body = {}, options = {}) {
  const forPreview = Boolean(options.forPreview);
  let vendorName = String(body.vendorName || '').trim();
  let vendorEmail = String(body.vendorEmail || '').trim();
  if (!vendorName) {
    if (forPreview) vendorName = 'Vendor Name';
    else throw new Error('Vendor name is required');
  }
  if (!vendorEmail) {
    if (forPreview) vendorEmail = 'vendor@example.com';
    else throw new Error('Vendor email is required');
  }

  const vendorMaster = await lookupVendorMaster(vendorEmail, vendorName, {
    vendorId: body.vendorId,
    gst: body.vendorGst || body.gstNumber,
  });
  const mergedVendor = mergeVendorOntoPo(
    {
      vendorName,
      vendorEmail,
      vendorAddress: body.vendorAddress,
      vendorGst: body.vendorGst,
      vendorPan: body.vendorPan,
      vendorPhone: body.vendorPhone,
    },
    vendorMaster
  );
  vendorName = mergedVendor.vendorName;
  vendorEmail = mergedVendor.vendorEmail;
  const {
    lineItems = [],
    deliveryAddress = '',
    expectedDeliveryDate = '',
    paymentTerms = 'Net 30 Days',
    incoterms = 'DDP',
    specialInstructions = '',
    gstPercentage = 18,
    poType = 'short_po',
    letterheadHeader,
    terms = [],
    annexure = [],
    annexureIiHtml = '',
    poNumber,
    poTermsDetails: bodyPoTermsDetails,
    title = '',
    department = '',
    requester = '',
  } = body;
  const poDate = resolvePoDate(body?.poDate || body?.po_date);

  const resolvedPoTermsDetails = normalizePoTermsDetails(bodyPoTermsDetails);
  if (!resolvedPoTermsDetails.quoteNo) {
    resolvedPoTermsDetails.quoteNo = String(body?.quoteNo || body?.quote_no || '').trim();
  }
  if (!resolvedPoTermsDetails.quoteDate) {
    resolvedPoTermsDetails.quoteDate = String(body?.quoteDate || body?.quote_date || '').trim();
  }
  const resolvedPaymentTerms =
    String(resolvedPoTermsDetails.paymentTermsText || '').trim() || paymentTerms;
  const resolvedPurchaseTypeEarly = normalizePurchaseType(body?.purchaseType);
  const normalizedPoType = alignPoTypeWithPurchaseType(poType, resolvedPurchaseTypeEarly);

  let resolvedLetterhead = letterheadHeader ?? '';
  let resolvedLetterheadId = body?.letterheadId ? Number(body.letterheadId) : null;
  let resolvedEntity = body?.entity ?? '';
  let resolvedHeaderLogo = body?.headerLogo ?? '';
  let resolvedFooterLogo = body?.footerLogo ?? '';
  const termsPick = pickProvidedArray(body, 'terms', 'termsClauses');
  const annexurePick = pickProvidedArray(body, 'annexure', 'annexureClauses');
  let resolvedTerms = termsPick.provided ? termsPick.value : Array.isArray(terms) ? terms : [];
  let resolvedAnnexure = annexurePick.provided
    ? annexurePick.value
    : Array.isArray(annexure)
      ? annexure
      : [];
  const resolvedAnnexureIiHtml = serializeAnnexureIi(pickAnnexureIiSource(body, annexureIiHtml || ''));

  try {
    if (resolvedLetterheadId) {
      const selected = await getLetterheadMasterById(resolvedLetterheadId);
      resolvedEntity = selected.entity || resolvedEntity || '';
      resolvedHeaderLogo = selected.headerLogo || '';
      resolvedFooterLogo = body?.footerLogo || selected.footerLogo || resolvedFooterLogo || '';
    } else {
      const branding = await getActiveLetterheadBranding();
      if (branding.id) resolvedLetterheadId = branding.id;
      resolvedEntity = branding.entity || resolvedEntity || '';
      resolvedHeaderLogo = branding.headerLogo || resolvedHeaderLogo || '';
      resolvedFooterLogo = body?.footerLogo || branding.footerLogo || resolvedFooterLogo || '';
    }
  } catch (err) {
    if (resolvedLetterheadId) throw err;
  }

  const skipMaster = Boolean(body?.skipLetterheadMaster);
  if (
    !skipMaster &&
    (!resolvedTerms.length || !resolvedAnnexure.length || !resolvedLetterhead)
  ) {
    try {
      const master = await getLetterheadByType(normalizedPoType);
      resolvedLetterhead = resolvedLetterhead || master.letterheadHeader || '';
      if (!termsPick.provided && !resolvedTerms.length) resolvedTerms = master.terms || [];
      if (!annexurePick.provided && !resolvedAnnexure.length) resolvedAnnexure = master.annexure || [];
    } catch {
      /* optional */
    }
  }

  const quoteMerged = mergeQuoteNoIntoPoContent(resolvedTerms, resolvedPoTermsDetails);
  resolvedTerms = quoteMerged.terms;
  Object.assign(
    resolvedPoTermsDetails,
    await fillBuyerGstFromMaster(
      body?.entityId,
      resolvedEntity,
      quoteMerged.poTermsDetails,
      resolvedLetterheadId
    )
  );

  const mappedLineItems = lineItems.map((item) => {
    const taxPercentage = Math.min(
      100,
      Math.max(0, Number(item.taxPercentage ?? item.tax_percentage ?? gstPercentage) || 0)
    );
    const total = lineItemTotal(item.quantity, item.unitPrice);
    const unit = normalizeUnit(item.unit || item.uom);
    return {
      itemName: item.itemName || item.name || '',
      description: item.description,
      category: item.category || '',
      quantity: Number(item.quantity),
      unit,
      uom: unit,
      unitPrice: Number(item.unitPrice),
      discount: 0,
      taxPercentage,
      total,
      taxAmount: lineItemTax(total, taxPercentage),
    };
  });

  const subtotal = roundMoney(mappedLineItems.reduce((sum, item) => sum + item.total, 0));
  const taxAmount = roundMoney(mappedLineItems.reduce((sum, item) => sum + item.taxAmount, 0));
  const effectiveGst =
    subtotal > 0 ? Math.round((taxAmount / subtotal) * 10000) / 100 : Number(gstPercentage) || 0;
  const grandTotal = roundMoney(subtotal + taxAmount);
  const resolvedCurrency = normalizeCurrency(body?.currency);
  const resolvedPurchaseType = normalizePurchaseType(body?.purchaseType);
  const subject = String(resolvedPoTermsDetails.subject || title || '').trim();

  return {
    poNumber: poNumber || 'DRAFT-MANUAL',
    createdAt: new Date(),
    prNumber: String(body.prNumber || body.pr_number || '').trim(),
    quoteNo: resolvedPoTermsDetails.quoteNo || '',
    quoteDate: resolvedPoTermsDetails.quoteDate || '',
    prTitle: subject || 'Manual Purchase Order',
    department: String(department || '').trim(),
    requester: String(requester || '').trim() || 'SCM Buyer',
    vendorId: Number(vendorMaster?.id) || Number(body.vendorId) || null,
    vendorName,
    vendorEmail,
    vendorAddress: mergedVendor.vendorAddress,
    vendorGst: mergedVendor.vendorGst,
    vendorPan: mergedVendor.vendorPan,
    vendorPhone: mergedVendor.vendorPhone,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms: resolvedPaymentTerms,
    incoterms,
    specialInstructions,
    poType: normalizedPoType,
    purchaseType: resolvedPurchaseType,
    purchaseTypeLabel: purchaseTypeLabel(resolvedPurchaseType),
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    annexureIiRows: parseAnnexureIi(resolvedAnnexureIiHtml),
    poTermsDetails: {
      ...resolvedPoTermsDetails,
      subject: subject || resolvedPoTermsDetails.subject || '',
      paymentTermsText:
        resolvedPoTermsDetails.paymentTermsText || resolvedPaymentTerms || '',
    },
    gstPercentage: effectiveGst,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
    lineItems: mappedLineItems,
  };
}

export async function buildPoPreviewDocument(user, prId, body) {
  if (user.role !== 'SCM Buyer' && user.role !== 'SCM Manager' && user.role !== 'Super Admin') {
    throw new Error('Unauthorized to preview purchase orders');
  }
  if (!body?.lineItems?.length) throw new Error('At least one line item is required for preview');
  return overlayVendorMasterOnPo(await resolvePoDraftContent(prId, body));
}

export async function buildPoPreviewForPo(user, poId, body) {
  if (user.role !== 'SCM Manager' && user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Unauthorized to preview PO edits');
  }
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (!body?.lineItems?.length) throw new Error('At least one line item is required for preview');
  if (!rows[0].pr_id) {
    return attachStoredPoSignature(
      await overlayVendorMasterOnPo(
        await resolveManualPoDraftContent({
          ...body,
          vendorId: body.vendorId || rows[0].vendor_id || undefined,
          poNumber: normalizeRequestedPoNumber(body.poNumber) || rows[0].po_number,
          vendorName: body.vendorName || rows[0].vendor_name,
          vendorEmail: body.vendorEmail || rows[0].vendor_email,
          poDate: body.poDate || body.po_date || formatDate(rows[0].po_date) || formatDate(rows[0].created_at),
          terms: body.terms ?? body.termsClauses,
          annexure: body.annexure ?? body.annexureClauses,
          annexureIiHtml: body.annexureIiHtml ?? rows[0].annexure_ii_html ?? '',
          annexureIiRows: body.annexureIiRows ?? parseAnnexureIi(body.annexureIiHtml ?? rows[0].annexure_ii_html),
        })
      ),
      rows[0]
    );
  }
  return attachStoredPoSignature(
    await overlayVendorMasterOnPo(
      await resolvePoDraftContent(rows[0].pr_id, {
        ...body,
        vendorId: body.vendorId || rows[0].vendor_id || undefined,
        poNumber: normalizeRequestedPoNumber(body.poNumber) || rows[0].po_number,
        poDate: body.poDate || body.po_date || formatDate(rows[0].po_date) || formatDate(rows[0].created_at),
        terms: body.terms ?? body.termsClauses,
        annexure: body.annexure ?? body.annexureClauses,
        annexureIiHtml: body.annexureIiHtml ?? rows[0].annexure_ii_html ?? '',
        annexureIiRows: body.annexureIiRows ?? parseAnnexureIi(body.annexureIiHtml ?? rows[0].annexure_ii_html),
      })
    ),
    rows[0]
  );
}

function lineMatchKey(item = {}) {
  const name = String(item.itemName || item.item_name || item.name || '').trim().toLowerCase();
  const desc = String(item.description || '').trim().toLowerCase();
  return name || desc || '';
}

/** Sum ordered qty on active POs for a PR, keyed like lineMatchKey (optionally exclude one PO). */
async function getPrLineOrderedQtyByKey(prId, excludePoId = null) {
  const [rows] = await pool.query(
    `SELECT pli.item_name, pli.description, pli.quantity
     FROM po_line_items pli
     JOIN purchase_orders po ON po.id = pli.po_id
     WHERE po.pr_id = ?
       AND po.status NOT IN ('cancelled', 'rejected')
       ${excludePoId ? 'AND po.id <> ?' : ''}`,
    excludePoId ? [prId, excludePoId] : [prId]
  );
  const used = new Map();
  for (const r of rows || []) {
    const key = lineMatchKey(r);
    if (!key) continue;
    used.set(key, (used.get(key) || 0) + (Number(r.quantity) || 0));
  }
  return used;
}

/**
 * Ensure sum of PO line qtys across active POs for this PR does not exceed PR line qty.
 * Match by item name / description (case-insensitive).
 */
async function assertPrLineQtyNotExceeded(prId, incomingLineItems = [], excludePoId = null) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr?.lineItems?.length) return;

  const prQtyByKey = new Map();
  for (const li of pr.lineItems) {
    const key = lineMatchKey(li);
    if (!key) continue;
    prQtyByKey.set(key, (prQtyByKey.get(key) || 0) + (Number(li.quantity) || 0));
  }
  if (!prQtyByKey.size) return;

  const used = await getPrLineOrderedQtyByKey(prId, excludePoId);
  for (const item of incomingLineItems || []) {
    const key = lineMatchKey(item);
    if (!key || !prQtyByKey.has(key)) continue;
    used.set(key, (used.get(key) || 0) + (Number(item.quantity) || 0));
  }

  for (const [key, usedQty] of used.entries()) {
    const allowed = prQtyByKey.get(key) || 0;
    if (usedQty > allowed + 0.0001) {
      throw new Error(
        `Quantity for "${key}" exceeds PR qty (${usedQty} > ${allowed}). Split POs without exceeding PR line quantity.`
      );
    }
  }
}

/**
 * A new PO may be sent only when the selected vendor exists in Vendor Master
 * and has at least one stored document. Draft saves stay allowed.
 * Historical imports (skipApproval) are not gated.
 */
async function assertVendorHasDocument({ vendorId, vendorName, vendorEmail, vendorGst } = {}) {
  const master = await lookupVendorMaster(vendorEmail, vendorName, {
    vendorId,
    gst: vendorGst,
  });
  const label = String(master?.name || vendorName || 'Selected vendor').trim();
  if (!master?.id) {
    throw new Error(
      `${label} is not in Vendor Master. Add the vendor and upload at least one document before creating this PO.`
    );
  }
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM vendor_documents WHERE vendor_id = ?`,
    [master.id]
  );
  if (Number(rows[0]?.cnt) < 1) {
    throw new Error(
      `${label} has no documents. Upload at least one document in Vendor Master before creating this PO.`
    );
  }
  return master;
}

export async function createPurchaseOrder(user, prId, body) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'].includes(user.role)) {
    throw new Error('Only SCM Buyer, SCM Manager, or Requester can create purchase orders');
  }

  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (user.role === 'Requester' && Number(pr.requesterId || pr.requester_id) !== Number(user.id)) {
    throw new Error('You can only create POs for your own purchase requests');
  }

  // RMC: one or multiple POs per PR allowed. Reuse draft if present.
  const [existingRows] = await pool.query(
    `SELECT id, status, created_by FROM purchase_orders
     WHERE pr_id = ?
       AND status IN ('draft', 'pending_value_approval', 'pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
     ORDER BY id DESC`,
    [prId]
  );

  const existingDraft = existingRows.find((r) => {
    if (String(r.status) !== 'draft') return false;
    // SCM team and requester may continue any draft on this PR after send-back
    if (['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) return true;
    if (canEditAnyScmPurchaseOrder(user)) return true;
    return Number(r.created_by) === Number(user.id);
  });
  if (existingDraft && !body?.forceNewPo) {
    return updatePurchaseOrder(user, existingDraft.id, {
      ...(body || {}),
      resubmitForApproval: true,
      saveAsDraft: false,
      adminEdit: false,
    });
  }

  // Old / historical PO import: create only — no manager approval workflow
  const skipApproval = Boolean(body?.skipApproval || body?.legacyImport || body?.oldPoImport);
  const requestedPoNumber = skipApproval
    ? normalizeRequestedPoNumber(body?.poNumber || body?.existingPoNumber)
    : null;
  const bodyVendorName = String(body?.vendorName || '').trim();
  const bodyVendorEmail = String(body?.vendorEmail || '').trim();

  let vendor;
  try {
    vendor = await getRecommendedVendor(prId);
  } catch (err) {
    if (!skipApproval || !bodyVendorName) throw err;
    vendor = {
      id: null,
      vendor_name: bodyVendorName,
      vendor_email: bodyVendorEmail || `${bodyVendorName.replace(/\s+/g, '.').toLowerCase()}@imported.local`,
    };
  }
  if (skipApproval && bodyVendorName) {
    vendor = {
      ...vendor,
      vendor_name: bodyVendorName,
      vendor_email: bodyVendorEmail || vendor.vendor_email,
    };
  }

  const draft = await resolvePoDraftContent(prId, body);
  const {
    lineItems,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms,
    incoterms,
    specialInstructions,
    gstPercentage,
    poType: normalizedPoType,
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    poTermsDetails: resolvedPoTermsDetails,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

  if (!skipApproval) {
    await assertVendorHasDocument({
      vendorId: draft.vendorId || body.vendorId,
      vendorName: body.vendorName || vendor.vendor_name,
      vendorEmail: body.vendorEmail || vendor.vendor_email,
      vendorGst: body.vendorGst || body.vendorGstNumber,
    });
  }

  await assertPrLineQtyNotExceeded(prId, lineItems, null);

  const entityIdForNumber = Number(pr.entityId || body.entityId || 0);
  if (!entityIdForNumber) {
    throw new Error('PR has no entity. Set entity on the PR before creating a PO.');
  }

  const purchaseType = normalizePurchaseType(body.purchaseType || pr.purchaseType);
  const docLabel = purchaseTypeLabel(purchaseType);

  const referencePoNumber = body.referencePoNumber?.trim() || null;
  const initialStatus = skipApproval ? 'approved' : 'pending_approval';

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const poNumber = await resolvePersistedPoNumber({
      requested: requestedPoNumber,
      existingNumber: null,
      entityId: entityIdForNumber,
      purchaseType,
      excludeId: null,
      connection: conn,
      docLabel,
    });

    const [result] = await conn.query(
      `INSERT INTO purchase_orders
       (po_number, reference_po_number, pr_id, vendor_name, vendor_email, rfq_invitation_id, created_by,
        delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
        po_type, purchase_type, letterhead_header, letterhead_id, entity_id, entity, header_logo, footer_logo, terms_clauses, annexure_clauses,
        annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        poNumber,
        referencePoNumber,
        prId,
        vendor.vendor_name,
        vendor.vendor_email,
        vendor.id || null,
        user.id,
        deliveryAddress,
        expectedDeliveryDate,
        poDate,
        paymentTerms,
        incoterms,
        specialInstructions,
        normalizedPoType,
        purchaseType,
        resolvedLetterhead,
        resolvedLetterheadId || null,
        entityIdForNumber,
        resolvedEntity || '',
        resolvedHeaderLogo || '',
        resolvedFooterLogo || '',
        JSON.stringify(resolvedTerms),
        JSON.stringify(resolvedAnnexure),
        resolvedAnnexureIiHtml || '',
        JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
        gstPercentage,
        resolvedCurrency || 'INR',
        subtotal,
        taxAmount,
        grandTotal,
        initialStatus,
      ]
    );

    const poId = result.insertId;
    await persistPoVendorId(conn, poId, draft.vendorId);
    for (const item of lineItems) {
      const total = lineItemTotal(item.quantity, item.unitPrice);
      const taxPercentage = Math.min(100, Math.max(0, Number(item.taxPercentage) || 0));
      const itemName = String(item.itemName || item.name || '').trim();
      const description = String(item.description || itemName || '').trim() || '(no description)';
      await conn.query(
        `INSERT INTO po_line_items (po_id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [poId, '', itemName || null, description, item.quantity, normalizeUnit(item.unit || item.uom), item.unitPrice, 0, taxPercentage, total]
      );
    }

    let routing = { status: initialStatus, skippedToSign: true };
    if (!skipApproval) {
      const category =
        normalizePoReleaseCategory(body.poReleaseCategory || body.po_release_category) ||
        normalizePoReleaseCategory(pr.poReleaseCategory || pr.po_release_category, pr.requestType);
      routing = await startPoApprovalRouting(conn, {
        poId,
        prId,
        createdByUserId: user.id,
        categoryCode: category,
        amountExGst: poAmountExGst({ subtotal, tax_amount: taxAmount, grand_total: grandTotal }),
      });
    }

    // Complete SCM Create PO step and mark PR as PO created
    await conn.query(
      `UPDATE purchase_requests
       SET status = 'APPROVED', current_stage = 'PO_CREATED', updated_at = NOW()
       WHERE id = ?`,
      [prId]
    );
    await conn.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL'
         AND assigned_role = 'SCM Buyer' AND status = 'pending'`,
      [prId]
    );

    await conn.commit();

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_CREATED', ?, 'created', ?)`,
      [
        prId,
        user.id,
        skipApproval
          ? `Legacy/old PO ${poNumber} imported — created only (no approval workflow)`
          : routing.skippedToSign
            ? `PO ${poNumber} created and sent for SCM Manager sign`
            : `PO ${poNumber} created and sent for value approval before SCM sign`,
      ]
    );

    const [poRows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    const po = await enrichPO(poRows[0]);
    const { fileName } = await generatePoPdf(po, { fileName: `${poNumber}_draft.pdf` });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    po.pdfPath = fileName;

    if (!skipApproval && routing.skippedToSign) {
      const signer = await resolvePoSignRecipient(po);
      const attachments = await poPdfMailAttachment(po);
      queuePoWorkflowNotification(po, {
        action: 'assign',
        stageLabel: 'SCM Manager PO Approval',
        recipientEmails: signer.emails,
        recipientName: signer.name,
        actorName: user.name,
        actorRole: user.role,
        remarks: `PO ${poNumber} created and sent to ${signer.name} for sign and approval`,
        portalUrl: poPortalUrl('/scm/po-approval'),
        ctaLabel: 'Open PO Approval',
        attachments,
      });
    } else if (!skipApproval && !routing.skippedToSign) {
      const emails = (routing.assignees || [])
        .map((u) => String(u.email || '').trim().toLowerCase())
        .filter(Boolean);
      if (emails.length) {
        queuePoWorkflowNotification(po, {
          action: 'assign',
          stageLabel: 'PO Value Approval',
          recipientEmails: emails,
          recipientName: routing.assignees?.[0]?.name || 'Value Approver',
          actorName: user.name,
          actorRole: user.role,
          remarks: `PO ${poNumber} sent for value approval (L${routing.currentLevel}) before SCM sign`,
          portalUrl: poPortalUrl('/tasks'),
          ctaLabel: 'Open Tasks',
        });
      }
    }

    return po;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Create PO / WO with no Purchase Request reference. */
export async function createManualPurchaseOrder(user, body = {}) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('Only SCM Buyer or SCM Manager can create purchase orders');
  }

  // Save Draft first → Save & Send: promote draft, assign official PO number now.
  const skipApproval = Boolean(body?.skipApproval || body?.legacyImport || body?.oldPoImport);
  const draftPoId = Number(body.poId || body.id || 0) || null;
  if (draftPoId) {
    const [draftRows] = await pool.query(
      `SELECT id, status, created_by, pr_id FROM purchase_orders WHERE id = ? LIMIT 1`,
      [draftPoId]
    );
    const draftRow = draftRows[0];
    if (draftRow && String(draftRow.status) === 'draft' && !draftRow.pr_id) {
      // Any SCM Buyer/Manager may resubmit a manual draft after send-back
      const promoted = await updatePurchaseOrder(user, draftPoId, {
        ...(body || {}),
        resubmitForApproval: true,
        saveAsDraft: false,
        adminEdit: false,
      });
      await pool.query(
        `UPDATE purchase_orders SET status = ?, updated_at = NOW() WHERE id = ?`,
        [skipApproval ? 'approved' : 'pending_approval', draftPoId]
      );
      const po = await getPurchaseOrderById(draftPoId);
      try {
        const { fileName } = await generatePoPdf(po, {
          fileName: `${po.poNumber}_draft.pdf`,
          signed: false,
        });
        await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, draftPoId]);
        po.pdfPath = fileName;
      } catch {
        /* non-fatal */
      }
      return po || promoted;
    }
  }

  const manualContextInput = normalizeManualContextInput(body);
  const recommendedQuote =
    manualContextInput.vendorQuotes.find((v) => v.recommended) ||
    manualContextInput.vendorQuotes[manualContextInput.vendorQuotes.length - 1];
  const bodyForDraft = {
    ...body,
    title: manualContextInput.prDetails.title || body.title,
    department: manualContextInput.prDetails.department || body.department,
    requester: manualContextInput.prDetails.requester || body.requester,
    prNumber: manualContextInput.prDetails.prNumber || body.prNumber,
    vendorName: body.vendorName || recommendedQuote?.vendorName,
    vendorEmail: body.vendorEmail || recommendedQuote?.vendorEmail,
    paymentTerms: body.paymentTerms || recommendedQuote?.paymentTerms,
  };
  const draft = await resolveManualPoDraftContent(bodyForDraft);
  const {
    lineItems,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms,
    incoterms,
    specialInstructions,
    gstPercentage,
    poType: normalizedPoType,
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    poTermsDetails: resolvedPoTermsDetails,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
    vendorName,
    vendorEmail,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

  if (!skipApproval) {
    await assertVendorHasDocument({
      vendorId: draft.vendorId || body.vendorId,
      vendorName: vendorName || body.vendorName,
      vendorEmail: vendorEmail || body.vendorEmail,
      vendorGst: body.vendorGst || body.vendorGstNumber,
    });
  }

  const entityIdForNumber = await resolveEntityIdFromPoBody(body);
  if (!entityIdForNumber) {
    throw new Error('Select an entity to generate the PO / WO number');
  }

  const purchaseType = normalizePurchaseType(body.purchaseType || 'purchase_order');
  const docLabel = purchaseTypeLabel(purchaseType);
  const referencePoNumber = body.referencePoNumber?.trim() || null;
  const requestedPoNumber = normalizeRequestedPoNumber(body?.poNumber || body?.existingPoNumber);
  const initialStatus = skipApproval ? 'approved' : 'pending_approval';

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const poNumber = await resolvePersistedPoNumber({
      requested: requestedPoNumber,
      existingNumber: null,
      entityId: entityIdForNumber,
      purchaseType,
      excludeId: null,
      connection: conn,
      docLabel,
    });

    const [result] = await conn.query(
      `INSERT INTO purchase_orders
       (po_number, reference_po_number, pr_id, vendor_name, vendor_email, rfq_invitation_id, created_by,
        delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
        po_type, purchase_type, letterhead_header, letterhead_id, entity_id, entity, header_logo, footer_logo, terms_clauses, annexure_clauses,
        annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, status, manual_context_json)
       VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        poNumber,
        referencePoNumber,
        vendorName,
        vendorEmail,
        user.id,
        deliveryAddress,
        expectedDeliveryDate,
        poDate,
        paymentTerms,
        incoterms,
        specialInstructions,
        normalizedPoType,
        purchaseType,
        resolvedLetterhead,
        resolvedLetterheadId || null,
        entityIdForNumber,
        resolvedEntity || '',
        resolvedHeaderLogo || '',
        resolvedFooterLogo || '',
        JSON.stringify(resolvedTerms),
        JSON.stringify(resolvedAnnexure),
        resolvedAnnexureIiHtml || '',
        JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
        gstPercentage,
        resolvedCurrency || 'INR',
        subtotal,
        taxAmount,
        grandTotal,
        initialStatus,
        null,
      ]
    );

    const poId = result.insertId;
    await persistPoVendorId(conn, poId, draft.vendorId);
    const storedComparisonRounds = await persistManualComparisonRounds(
      poId,
      manualContextInput.comparisonRounds
    );
    const storedVendorQuotes = storedComparisonRounds.flatMap((roundRow) => roundRow.vendorQuotes);
    const manualContextJson = JSON.stringify({
      prDetails: manualContextInput.prDetails,
      comparisonRounds: storedComparisonRounds,
      vendorQuotes: storedVendorQuotes,
      selectedEntityId: manualContextInput.selectedEntityId,
    });
    await conn.query(`UPDATE purchase_orders SET manual_context_json = ? WHERE id = ?`, [
      manualContextJson,
      poId,
    ]);
    const justification = manualContextInput.prDetails.justification;
    if (justification) {
      await conn.query(`UPDATE purchase_orders SET special_instructions = ? WHERE id = ?`, [
        justification,
        poId,
      ]);
    }
    for (const item of lineItems) {
      const total = lineItemTotal(item.quantity, item.unitPrice);
      const taxPercentage = Math.min(100, Math.max(0, Number(item.taxPercentage) || 0));
      const itemName = String(item.itemName || item.name || '').trim();
      const description = String(item.description || itemName || '').trim() || '(no description)';
      await conn.query(
        `INSERT INTO po_line_items (po_id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          poId,
          '',
          itemName || null,
          description,
          item.quantity,
          normalizeUnit(item.unit || item.uom),
          item.unitPrice,
          0,
          taxPercentage,
          total,
        ]
      );
    }

    let routing = { status: initialStatus, skippedToSign: true };
    if (!skipApproval) {
      const category = normalizePoReleaseCategory(
        body.poReleaseCategory || body.po_release_category,
        body.requestType || body.request_type || ''
      );
      routing = await startPoApprovalRouting(conn, {
        poId,
        prId: null,
        createdByUserId: user.id,
        categoryCode: category,
        amountExGst: poAmountExGst({ subtotal, tax_amount: taxAmount, grand_total: grandTotal }),
      });
    }

    await conn.commit();

    const [poRows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    const po = await enrichPO(poRows[0]);
    const { fileName } = await generatePoPdf(po, {
      fileName: `${poNumber}_draft.pdf`,
      signed: false,
    });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    po.pdfPath = fileName;

    if (!skipApproval && routing.skippedToSign) {
      try {
        const signer = await resolvePoSignRecipient(po);
        const attachments = await poPdfMailAttachment(po);
        queuePoWorkflowNotification(po, {
          action: 'assign',
          stageLabel: 'SCM Manager PO Approval',
          recipientEmails: signer.emails,
          recipientName: signer.name,
          actorName: user.name,
          actorRole: user.role,
          remarks: `Manual ${poNumber} created and sent to ${signer.name} for sign and approval`,
          portalUrl: poPortalUrl('/scm/po-approval'),
          ctaLabel: 'Open PO Approval',
          attachments,
        });
      } catch (err) {
        console.warn('Manual PO manager notify failed:', err.message);
      }
    } else if (!skipApproval && !routing.skippedToSign) {
      const emails = (routing.assignees || [])
        .map((u) => String(u.email || '').trim().toLowerCase())
        .filter(Boolean);
      if (emails.length) {
        queuePoWorkflowNotification(po, {
          action: 'assign',
          stageLabel: 'PO Value Approval',
          recipientEmails: emails,
          recipientName: routing.assignees?.[0]?.name || 'Value Approver',
          actorName: user.name,
          actorRole: user.role,
          remarks: `Manual ${poNumber} sent for value approval before SCM sign`,
          portalUrl: poPortalUrl('/tasks'),
          ctaLabel: 'Open Tasks',
        });
      }
    }

    return po;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function buildManualPoPreviewDocument(user, body) {
  if (user.role !== 'SCM Buyer' && user.role !== 'SCM Manager' && user.role !== 'Super Admin') {
    throw new Error('Unauthorized to preview purchase orders');
  }
  const payload = { ...(body || {}) };
  // Preview should render even while the form is incomplete
  if (!Array.isArray(payload.lineItems) || !payload.lineItems.length) {
    payload.lineItems = [
      {
        itemName: 'Sample item',
        description: 'Add line items on the PO Details tab',
        quantity: 1,
        unitPrice: 0,
        taxPercentage: 18,
        unit: 'Nos',
      },
    ];
  }
  if (!String(payload.deliveryAddress || '').trim()) {
    payload.deliveryAddress = 'Site / delivery address';
  }
  if (!payload.expectedDeliveryDate) {
    payload.expectedDeliveryDate = new Date().toISOString().slice(0, 10);
  }
  return overlayVendorMasterOnPo(await resolveManualPoDraftContent(payload, { forPreview: true }));
}

function normalizeDraftSaveBody(body = {}) {
  const payload = { ...body };
  if (!Array.isArray(payload.lineItems) || !payload.lineItems.length) {
    payload.lineItems = [
      {
        itemName: 'Draft item',
        description: '',
        quantity: 1,
        unitPrice: 0,
        taxPercentage: payload.gstPercentage ?? 18,
        unit: 'Nos',
      },
    ];
  }
  const site = String(payload.poTermsDetails?.siteAddress || payload.deliveryAddress || '').trim();
  if (!site) payload.deliveryAddress = 'TBD';
  if (!payload.expectedDeliveryDate) {
    payload.expectedDeliveryDate = new Date().toISOString().slice(0, 10);
  }
  if (!payload.poDate && !payload.po_date) {
    payload.poDate = todayYmd();
  }
  return payload;
}

async function resolveDraftSaveContent({ prId, existing, body }) {
  const payload = normalizeDraftSaveBody({ ...body, skipLetterheadMaster: true });
  const effectivePrId = existing?.pr_id || prId;
  let draft;
  if (effectivePrId) {
    let vendor;
    try {
      vendor = await getRecommendedVendor(effectivePrId);
    } catch {
      vendor = {
        vendor_name: String(payload.vendorName || existing?.vendor_name || 'Vendor Name').trim(),
        vendor_email: String(payload.vendorEmail || existing?.vendor_email || 'vendor@example.com').trim(),
        id: null,
      };
    }
    if (payload.vendorName) {
      vendor = {
        ...vendor,
        vendor_name: String(payload.vendorName).trim() || vendor.vendor_name,
        vendor_email: String(payload.vendorEmail || '').trim() || vendor.vendor_email,
      };
    }
    draft = await resolvePoDraftContent(effectivePrId, {
      ...payload,
      skipLetterheadMaster: true,
      poNumber: normalizeRequestedPoNumber(payload.poNumber) || existing?.po_number || null,
      vendorId: payload.vendorId || existing?.vendor_id || undefined,
      vendorName: vendor.vendor_name,
      vendorEmail: vendor.vendor_email,
      poDate: payload.poDate || payload.po_date || formatDate(existing?.po_date) || formatDate(existing?.created_at),
    });
    draft = {
      ...draft,
      vendorName: vendor.vendor_name,
      vendorEmail: vendor.vendor_email,
      rfqInvitationId: vendor.id || null,
    };
  } else {
    const needsPreviewVendor =
      !String(payload.vendorName || existing?.vendor_name || '').trim() ||
      !String(payload.vendorEmail || existing?.vendor_email || '').trim();
    draft = await resolveManualPoDraftContent(
      {
        ...payload,
        skipLetterheadMaster: true,
        poNumber: normalizeRequestedPoNumber(payload.poNumber) || existing?.po_number || null,
        vendorId: payload.vendorId || existing?.vendor_id || undefined,
        vendorName: payload.vendorName || existing?.vendor_name,
        vendorEmail: payload.vendorEmail || existing?.vendor_email,
        poDate: payload.poDate || payload.po_date || formatDate(existing?.po_date) || formatDate(existing?.created_at),
      },
      { forPreview: needsPreviewVendor }
    );
  }

  // Persist exactly what the user sent — never rehydrate Type Master clauses on draft save
  const termsPick = pickProvidedArray(payload, 'terms', 'termsClauses');
  const annexurePick = pickProvidedArray(payload, 'annexure', 'annexureClauses');
  if (termsPick.provided) {
    const quoteMerged = mergeQuoteNoIntoPoContent(termsPick.value, draft.poTermsDetails || {});
    draft.termsClauses = quoteMerged.terms;
    draft.poTermsDetails = { ...draft.poTermsDetails, ...quoteMerged.poTermsDetails };
  }
  if (annexurePick.provided) {
    draft.annexureClauses = annexurePick.value;
  }
  if (Array.isArray(payload.lineItems)) {
    draft.lineItems = payload.lineItems.map((item) => {
      const taxPercentage = Math.min(
        100,
        Math.max(0, Number(item.taxPercentage ?? item.tax_percentage ?? payload.gstPercentage) || 0)
      );
      const total = lineItemTotal(item.quantity, item.unitPrice);
      const unit = normalizeUnit(item.unit || item.uom);
      return {
        itemName: item.itemName || item.name || '',
        description: item.description,
        category: item.category || '',
        quantity: Number(item.quantity),
        unit,
        uom: unit,
        unitPrice: Number(item.unitPrice),
        discount: 0,
        taxPercentage,
        total,
        taxAmount: lineItemTax(total, taxPercentage),
      };
    });
    const subtotal = roundMoney(draft.lineItems.reduce((sum, item) => sum + item.total, 0));
    const taxAmount = roundMoney(draft.lineItems.reduce((sum, item) => sum + item.taxAmount, 0));
    draft.subtotal = subtotal;
    draft.taxAmount = taxAmount;
    draft.grandTotal = roundMoney(subtotal + taxAmount);
  }
  if (
    Array.isArray(payload.annexureIiRows) ||
    Object.prototype.hasOwnProperty.call(payload, 'annexureIiHtml') ||
    Object.prototype.hasOwnProperty.call(payload, 'annexure_ii_html')
  ) {
    const html = serializeAnnexureIi(pickAnnexureIiSource(payload, ''));
    draft.annexureIiHtml = html;
    draft.annexureIiRows = parseAnnexureIi(html);
  }
  return draft;
}

async function persistDraftLineItems(conn, poId, lineItems) {
  const [poRows] = await conn.query(`SELECT pr_id FROM purchase_orders WHERE id = ?`, [poId]);
  const prId = Number(poRows[0]?.pr_id) || 0;
  if (prId) await assertPrLineQtyNotExceeded(prId, lineItems, poId);
  await conn.query(`DELETE FROM po_line_items WHERE po_id = ?`, [poId]);
  for (const item of lineItems) {
    const total = lineItemTotal(item.quantity, item.unitPrice);
    const taxPercentage = Math.min(100, Math.max(0, Number(item.taxPercentage) || 0));
    const itemName = String(item.itemName || item.name || '').trim();
    const description = String(item.description || itemName || '').trim() || '(draft)';
    await conn.query(
      `INSERT INTO po_line_items (po_id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        poId,
        '',
        itemName || null,
        description,
        item.quantity,
        normalizeUnit(item.unit || item.uom),
        item.unitPrice,
        0,
        taxPercentage,
        total,
      ]
    );
  }
}

/** True when Requester owns the PR linked to this PO (functional Create PO). */
async function requesterOwnsDraftPo(user, poRow, prIdHint = null) {
  if (user?.role !== 'Requester') return false;
  const prId = Number(poRow?.pr_id || prIdHint || 0) || null;
  if (!prId) {
    // Manual PO drafts are SCM-only
    return Number(poRow?.created_by) === Number(user.id);
  }
  const [prRows] = await pool.query(
    `SELECT requester_id, po_creation_by FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  const pr = prRows[0];
  if (!pr) return false;
  // Functional Create PO: PR requester may always save/edit draft on their PR
  return Number(pr.requester_id) === Number(user.id);
}

/** Save or update a draft PO / WO (PR-linked or manual). */
export async function savePurchaseOrderDraft(user, body = {}) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'].includes(user.role)) {
    throw new Error('Only SCM Buyer, SCM Manager, or Requester can save PO drafts');
  }

  const poId = Number(body.poId || body.id || 0) || null;
  const prId = Number(body.prId || 0) || null;

  let existing = null;
  if (poId) {
    const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    existing = rows[0] || null;
    if (!existing) throw new Error('PO not found');
    if (existing.status !== 'draft') throw new Error('Only draft POs can be saved with Save Draft');
    // SCM Buyer/Manager/Super Admin may save any draft (send-back / team revise).
    // Requester may save only their own functional Create PO draft.
    if (user.role === 'Requester') {
      const owns = await requesterOwnsDraftPo(user, existing, prId);
      if (!owns) throw new Error('You can only edit your own draft POs');
    }
  } else if (prId) {
    // RMC: allow multiple POs per PR (split vendors / partial lines). Reuse draft if present.
    if (user.role === 'Requester') {
      const ownsPr = await requesterOwnsDraftPo(user, null, prId);
      if (!ownsPr) throw new Error('You can only edit your own draft POs');
      const [draftRows] = await pool.query(
        `SELECT * FROM purchase_orders WHERE pr_id = ? AND status = 'draft' ORDER BY id DESC LIMIT 1`,
        [prId]
      );
      existing = draftRows[0] || null;
      if (existing) {
        const ownsDraft = await requesterOwnsDraftPo(user, existing, prId);
        if (!ownsDraft) existing = null;
      }
    } else if (canEditAnyScmPurchaseOrder(user) || user.role === 'SCM Buyer') {
      // Any SCM Buyer can continue a draft after manager send-back (created_by may differ)
      const [draftRows] = await pool.query(
        `SELECT * FROM purchase_orders WHERE pr_id = ? AND status = 'draft' ORDER BY id DESC LIMIT 1`,
        [prId]
      );
      existing = draftRows[0] || null;
    } else {
      const [draftRows] = await pool.query(
        `SELECT * FROM purchase_orders WHERE pr_id = ? AND status = 'draft' AND created_by = ? ORDER BY id DESC LIMIT 1`,
        [prId, user.id]
      );
      existing = draftRows[0] || null;
    }
  }

  const isManual = !existing?.pr_id && !prId;
  const entityIdForNumber = await resolveEntityIdFromPoBody(body, existing);
  if (isManual && !entityIdForNumber) {
    throw new Error('Select an entity before saving a manual PO draft');
  }

  const resolved = await resolveDraftSaveContent({ prId, existing, body });
  const {
    lineItems,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms,
    incoterms,
    specialInstructions,
    gstPercentage,
    poType: normalizedPoType,
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    poTermsDetails: resolvedPoTermsDetails,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
    vendorName,
    vendorEmail,
    rfqInvitationId,
  } = resolved;

  const purchaseType = normalizePurchaseType(
    body.purchaseType || existing?.purchase_type || 'purchase_order'
  );
  const referencePoNumber =
    body.referencePoNumber !== undefined
      ? body.referencePoNumber?.trim() || null
      : existing?.reference_po_number || null;

  const conn = await pool.getConnection();
  let savedPoId = existing?.id || null;
  try {
    await conn.beginTransaction();

    let poNumber = existing?.po_number || null;
    // Save Draft: use DRAFT-{id} for new / PR drafts only.
    // Manual drafts that already have an official WO/PO number (send-back / repaired)
    // must keep that number — rewriting to DRAFT-* and re-assigning on send bumps 0001 → 0002.

    if (existing) {
      const existingNo = String(existing.po_number || '').trim();
      const keepOfficialManualNumber =
        !existing.pr_id && existingNo && !isDraftPlaceholderPoNumber(existingNo);
      poNumber = keepOfficialManualNumber ? existingNo : stableDraftPoNumber(existing.id);
      savedPoId = existing.id;
      await conn.query(
        `UPDATE purchase_orders SET
          po_number = ?,
          reference_po_number = ?,
          vendor_name = ?, vendor_email = ?,
          delivery_address = ?, expected_delivery_date = ?, po_date = ?, payment_terms = ?, incoterms = ?,
          special_instructions = ?, po_type = ?, purchase_type = ?, letterhead_header = ?, letterhead_id = ?, entity_id = ?, entity = ?,
          header_logo = ?, footer_logo = ?, terms_clauses = ?, annexure_clauses = ?, annexure_ii_html = ?,
          po_terms_details = ?, gst_percentage = ?, currency = ?, subtotal = ?, tax_amount = ?, grand_total = ?,
          status = 'draft', updated_at = NOW()
         WHERE id = ?`,
        [
          poNumber,
          referencePoNumber,
          vendorName,
          vendorEmail,
          deliveryAddress,
          expectedDeliveryDate,
          poDate,
          paymentTerms,
          incoterms,
          specialInstructions,
          normalizedPoType,
          purchaseType,
          resolvedLetterhead,
          resolvedLetterheadId || null,
          entityIdForNumber || existing.entity_id,
          resolvedEntity || '',
          resolvedHeaderLogo || '',
          resolvedFooterLogo || '',
          JSON.stringify(resolvedTerms),
          JSON.stringify(resolvedAnnexure),
          resolvedAnnexureIiHtml || '',
          JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
          gstPercentage,
          resolvedCurrency || 'INR',
          subtotal,
          taxAmount,
          grandTotal,
          savedPoId,
        ]
      );
      await persistDraftLineItems(conn, savedPoId, lineItems);
    } else if (prId) {
      const pr = await getPurchaseRequestById(prId);
      if (!pr) throw new Error('PR not found');
      const prEntityId = Number(pr.entityId || body.entityId || entityIdForNumber || 0);
      if (!prEntityId) throw new Error('PR has no entity. Set entity on the PR before saving a draft.');

      poNumber = tempDraftPoNumber(user.id);
      const [result] = await conn.query(
        `INSERT INTO purchase_orders
         (po_number, reference_po_number, pr_id, vendor_name, vendor_email, rfq_invitation_id, created_by,
          delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
          po_type, purchase_type, letterhead_header, letterhead_id, entity_id, entity, header_logo, footer_logo, terms_clauses, annexure_clauses,
          annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
        [
          poNumber,
          referencePoNumber,
          prId,
          vendorName,
          vendorEmail,
          rfqInvitationId || null,
          user.id,
          deliveryAddress,
          expectedDeliveryDate,
          poDate,
          paymentTerms,
          incoterms,
          specialInstructions,
          normalizedPoType,
          purchaseType,
          resolvedLetterhead,
          resolvedLetterheadId || null,
          prEntityId,
          resolvedEntity || '',
          resolvedHeaderLogo || '',
          resolvedFooterLogo || '',
          JSON.stringify(resolvedTerms),
          JSON.stringify(resolvedAnnexure),
          resolvedAnnexureIiHtml || '',
          JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
          gstPercentage,
          resolvedCurrency || 'INR',
          subtotal,
          taxAmount,
          grandTotal,
        ]
      );
      savedPoId = result.insertId;
      poNumber = stableDraftPoNumber(savedPoId);
      await conn.query(`UPDATE purchase_orders SET po_number = ? WHERE id = ?`, [poNumber, savedPoId]);
      await persistDraftLineItems(conn, savedPoId, lineItems);
    } else {
      if (!entityIdForNumber) {
        throw new Error('Select an entity before saving a manual PO draft');
      }
      poNumber = tempDraftPoNumber(user.id);
      const [result] = await conn.query(
        `INSERT INTO purchase_orders
         (po_number, reference_po_number, pr_id, vendor_name, vendor_email, rfq_invitation_id, created_by,
          delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
          po_type, purchase_type, letterhead_header, letterhead_id, entity_id, entity, header_logo, footer_logo, terms_clauses, annexure_clauses,
          annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, status)
         VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
        [
          poNumber,
          referencePoNumber,
          vendorName,
          vendorEmail,
          user.id,
          deliveryAddress,
          expectedDeliveryDate,
          poDate,
          paymentTerms,
          incoterms,
          specialInstructions,
          normalizedPoType,
          purchaseType,
          resolvedLetterhead,
          resolvedLetterheadId || null,
          entityIdForNumber,
          resolvedEntity || '',
          resolvedHeaderLogo || '',
          resolvedFooterLogo || '',
          JSON.stringify(resolvedTerms),
          JSON.stringify(resolvedAnnexure),
          resolvedAnnexureIiHtml || '',
          JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
          gstPercentage,
          resolvedCurrency || 'INR',
          subtotal,
          taxAmount,
          grandTotal,
        ]
      );
      savedPoId = result.insertId;
      poNumber = stableDraftPoNumber(savedPoId);
      await conn.query(`UPDATE purchase_orders SET po_number = ? WHERE id = ?`, [poNumber, savedPoId]);
      await persistDraftLineItems(conn, savedPoId, lineItems);
    }

    await persistPoVendorId(conn, savedPoId, resolved.vendorId);
    await conn.commit();

    const manualContextInput = normalizeManualContextInput(body);
    const shouldPersistManualContext =
      isManual ||
      !existing?.pr_id ||
      manualContextInput.prDetails.title ||
      manualContextInput.comparisonRounds.length ||
      manualContextInput.vendorQuotes.length ||
      Boolean(manualContextInput.selectedEntityId) ||
      Boolean(entityIdForNumber);
    if (shouldPersistManualContext && savedPoId) {
      const existingCtx = parseManualContextJson(existing?.manual_context_json);
      const roundsToStore = manualContextInput.comparisonRounds.length
        ? manualContextInput.comparisonRounds
        : manualContextInput.vendorQuotes.length
          ? [{ round: 1, label: 'Round 1', notes: '', vendorQuotes: manualContextInput.vendorQuotes }]
          : existingCtx.comparisonRounds || [];
      const storedComparisonRounds = roundsToStore.length
        ? await persistManualComparisonRounds(savedPoId, roundsToStore)
        : [];
      const storedVendorQuotes = storedComparisonRounds.flatMap((roundRow) => roundRow.vendorQuotes);
      const manualContextJson = JSON.stringify({
        prDetails:
          body.manualPrDetails || manualContextInput.prDetails?.title
            ? manualContextInput.prDetails
            : existingCtx.prDetails || manualContextInput.prDetails,
        comparisonRounds: storedComparisonRounds,
        vendorQuotes: storedVendorQuotes,
        selectedEntityId:
          manualContextInput.selectedEntityId ||
          entityIdForNumber ||
          existingCtx.selectedEntityId ||
          Number(existing?.entity_id) ||
          null,
      });
      await pool.query(`UPDATE purchase_orders SET manual_context_json = ? WHERE id = ?`, [
        manualContextJson,
        savedPoId,
      ]);
      if (manualContextInput.prDetails.justification) {
        await pool.query(`UPDATE purchase_orders SET special_instructions = ? WHERE id = ?`, [
          manualContextInput.prDetails.justification,
          savedPoId,
        ]);
      }
    }
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const po = await getPurchaseOrderById(savedPoId);
  return po;
}

/**
 * Live fix: manual POs wrongly saved as approved/signed without SCM Manager sign
 * are moved back to draft so SCM Buyer can Edit Draft, then Send for Approval.
 */
export async function repairUnsignedManualPosToPendingApproval() {
  const [rows] = await pool.query(
    `SELECT id, po_number, status, pdf_path, signed_pdf_path
     FROM purchase_orders
     WHERE pr_id IS NULL
       AND COALESCE(purchase_type, 'purchase_order') <> 'sass'
       AND po_number NOT LIKE 'CS-%'
       AND signed_at IS NULL
       AND status IN ('approved', 'pending_buyer_verify')
       AND (
         manual_context_json IS NOT NULL
         OR created_by IS NOT NULL
       )
     ORDER BY id ASC
     LIMIT 500`
  );

  let repaired = 0;
  for (const row of rows) {
    try {
      await pool.query(
        `UPDATE purchase_orders SET
           status = 'draft',
           signed_pdf_path = NULL,
           signer_id = NULL,
           signature_name = NULL,
           signature_image_path = NULL,
           signature_image_data = NULL,
           signer_comments = NULL,
           signature_dsc_json = NULL,
           updated_at = NOW()
         WHERE id = ?
           AND signed_at IS NULL
           AND status IN ('approved', 'pending_buyer_verify')`,
        [row.id]
      );

      for (const name of [row.signed_pdf_path, row.pdf_path]) {
        if (!name) continue;
        try {
          const full = path.join(PO_UPLOAD_DIR, path.basename(String(name)));
          if (fs.existsSync(full)) fs.unlinkSync(full);
        } catch {
          /* ignore */
        }
      }

      try {
        const po = await getPurchaseOrderById(row.id);
        if (po) {
          const { fileName } = await generatePoPdf(po, {
            fileName: `${po.poNumber}_draft.pdf`,
            signed: false,
          });
          await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, row.id]);
        }
      } catch (pdfErr) {
        console.warn(`Manual PO repair PDF regen skipped id=${row.id}:`, pdfErr.message);
      }

      repaired += 1;
      console.log(
        `Manual PO repair: ${row.po_number} (${row.status} → draft) id=${row.id}`
      );
    } catch (err) {
      console.warn(`Manual PO repair failed id=${row.id}:`, err.message);
    }
  }

  return { scanned: rows.length, repaired };
}

/**
 * Convert draft POs that already consumed official PO/WO numbers back to DRAFT-{id}
 * and realign document sequences. Official numbers are assigned only on Save & Send.
 */
export async function rewriteDraftPoNumbersToPlaceholders(connection = pool) {
  // Only reclaim numbers on PR-linked drafts. Manual drafts that were repaired
  // from false "approved" keep their official WO/PO number for Edit → Send.
  const [rows] = await connection.query(
    `SELECT id, po_number, entity_id
     FROM purchase_orders
     WHERE status = 'draft'
       AND pr_id IS NOT NULL
       AND po_number NOT LIKE 'DRAFT-%'
       AND po_number NOT LIKE 'CS-%'
       AND COALESCE(purchase_type, 'purchase_order') <> 'sass'`
  );

  let rewritten = 0;
  for (const row of rows) {
    const draftNo = stableDraftPoNumber(row.id);
    try {
      await connection.query(`UPDATE purchase_orders SET po_number = ?, updated_at = NOW() WHERE id = ?`, [
        draftNo,
        row.id,
      ]);
      rewritten += 1;
      console.log(`Draft PO rewrite: ${row.po_number} → ${draftNo} (id=${row.id})`);
    } catch (err) {
      console.warn(`Draft PO rewrite skipped id=${row.id}:`, err.message);
    }
  }

  const [seqRows] = await connection.query(
    `SELECT dns.id, dns.doc_type, dns.fy_label, dns.last_seq, e.code, e.cost_center, e.name
     FROM document_number_sequences dns
     JOIN entity_masters e ON e.id = dns.entity_id
     WHERE dns.doc_type IN ('PO', 'WO')`
  );

  let sequencesFixed = 0;
  for (const seq of seqRows) {
    const code =
      String(seq.code || seq.cost_center || seq.name || 'ENT')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 10) || 'ENT';
    const type = String(seq.doc_type || 'PO').toUpperCase();
    const prefix = `${type}-${code}-${seq.fy_label}-`;
    const [maxRows] = await connection.query(
      `SELECT MAX(CAST(SUBSTRING_INDEX(po_number, '-', -1) AS UNSIGNED)) AS max_seq
       FROM purchase_orders
       WHERE po_number LIKE ?
         AND po_number NOT LIKE 'CS-%'
         AND po_number NOT LIKE 'DRAFT-%'
         AND COALESCE(purchase_type, 'purchase_order') <> 'sass'`,
      [`${prefix}%`]
    );
    const maxSeq = Number(maxRows[0]?.max_seq) || 0;
    const current = Number(seq.last_seq) || 0;
    if (maxSeq !== current) {
      await connection.query(`UPDATE document_number_sequences SET last_seq = ? WHERE id = ?`, [
        maxSeq,
        seq.id,
      ]);
      sequencesFixed += 1;
    }
  }

  return { scanned: rows.length, rewritten, sequencesFixed };
}

/** POs left in value approval are moved to SCM Manager sign. Matrix routing is paused. */
export async function releaseOpenValueApprovalsToSign() {
  const [rows] = await pool.query(
    `SELECT id, pr_id, created_by, subtotal, tax_amount, grand_total, po_release_category
     FROM purchase_orders
     WHERE status = 'pending_value_approval'`
  );
  let released = 0;
  for (const row of rows) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [locked] = await conn.query(
        `SELECT status FROM purchase_orders WHERE id = ? FOR UPDATE`,
        [row.id]
      );
      if (locked[0]?.status !== 'pending_value_approval') {
        await conn.commit();
        continue;
      }
      await startPoApprovalRouting(conn, {
        poId: row.id,
        prId: row.pr_id || null,
        createdByUserId: row.created_by,
        categoryCode: row.po_release_category,
        amountExGst: poAmountExGst(row),
      });
      await conn.commit();
      released += 1;
    } catch (err) {
      await conn.rollback();
      console.warn(`PO ${row.id} value-approval release failed:`, err.message);
    } finally {
      conn.release();
    }
  }
  return { scanned: rows.length, released };
}

const APPROVED_QUEUE_STATUSES = [
  'pending_buyer_verify',
  'approved',
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
];

function summarizePoQueue(rows) {
  const summary = { pending: 0, approved: 0, rejected: 0, total: 0, pendingValue: 0 };
  for (const row of rows) {
    const count = Number(row.cnt) || 0;
    const amount = Number(row.amount) || 0;
    summary.total += count;
    if (row.status === 'pending_approval') {
      summary.pending += count;
      summary.pendingValue += amount;
    } else if (row.status === 'rejected') {
      summary.rejected += count;
    } else if (
      row.status &&
      row.status !== 'draft' &&
      row.status !== 'cancelled' &&
      row.status !== 'imported' &&
      row.status !== 'pending_value_approval'
    ) {
      summary.approved += count;
    }
  }
  return summary;
}

export async function listPurchaseOrders(
  user,
  {
    pendingOnly = false,
    buyerVerifyOnly = false,
    approvalQueue = false,
    paginate = false,
    page = 1,
    limit = 10,
    search = '',
    queueFilter = 'all',
  } = {}
) {
  if (approvalQueue || pendingOnly) {
    try {
      await releaseOpenValueApprovalsToSign();
    } catch (err) {
      console.warn('Value-approval release skipped:', err.message);
    }
  }

  let sql = `SELECT po.* FROM purchase_orders po WHERE 1=1`;
  const params = [];

  // Cloud Subscription shells are not real POs — never list in SCM PO queues
  sql += ` AND COALESCE(po.purchase_type, 'purchase_order') <> 'sass'`;
  sql += ` AND po.po_number NOT LIKE 'CS-%'`;

  if (buyerVerifyOnly) {
    sql += ` AND po.status = 'pending_buyer_verify'`;
  } else if (approvalQueue || (user.role === 'SCM Manager' && pendingOnly)) {
    // Manager PO Sign & Approve: workflow POs only (exclude imported/draft noise).
    // Include post-sign lifecycle statuses so "Approved" counts stay accurate after GRN/invoice/payment.
    if (pendingOnly) {
      sql += ` AND po.status = 'pending_approval'`;
    } else {
      sql += ` AND po.status IN (
        'pending_approval',
        'pending_buyer_verify',
        'approved',
        'rejected',
        'sent_to_vendor',
        'awaiting_grn',
        'grn_completed',
        'invoice_entry',
        'pending_accounts_approval',
        'approved_for_payment',
        'paid'
      )`;
    }
    // Tarkeshwar: pending = assigned to him; approved/rejected = he signed or rejected them.
    if (isPreferredPoApproverUser(user)) {
      const mouneshEmail = getPreferredScmManagerEmail();
      sql += ` AND (
        (
          po.status = 'pending_approval'
          AND (
            EXISTS (
              SELECT 1 FROM workflow_tasks wt
              WHERE wt.pr_id = po.pr_id
                AND wt.task_type = 'PO_APPROVAL'
                AND wt.status = 'pending'
                AND wt.assigned_user_id = ?
            )
            OR (
              NOT EXISTS (
                SELECT 1 FROM workflow_tasks wt
                WHERE wt.pr_id = po.pr_id
                  AND wt.task_type = 'PO_APPROVAL'
                  AND wt.status = 'pending'
                  AND wt.assigned_user_id IS NOT NULL
                  AND wt.assigned_user_id <> 0
              )
              AND EXISTS (
                SELECT 1 FROM users creator
                WHERE creator.id = po.created_by
                  AND (
                    LOWER(creator.email) = ?
                    OR LOWER(creator.email) LIKE 'mounesh.r@%'
                  )
              )
            )
          )
        )
        OR (
          po.status <> 'pending_approval'
          AND (
            po.signer_id = ?
            OR EXISTS (
              SELECT 1 FROM pr_approvals pa
              WHERE pa.pr_id = po.pr_id
                AND pa.approver_id = ?
                AND pa.stage = 'PO_REJECTED'
                AND pa.action = 'reject'
            )
          )
        )
      )`;
      params.push(user.id, mouneshEmail, user.id, user.id);
    } else if (isPreferredScmManagerUser(user)) {
      sql += ` AND (
        po.status <> 'pending_approval'
        OR NOT EXISTS (
          SELECT 1 FROM users creator
          WHERE creator.id = po.created_by
            AND (
              LOWER(creator.email) = ?
              OR LOWER(creator.email) LIKE 'mounesh.r@%'
            )
        )
      )`;
      params.push(getPreferredScmManagerEmail());
    }
  } else if (user.role === 'SCM Buyer' && !canEditAnyScmPurchaseOrder(user)) {
    sql += ` AND po.created_by = ?`;
    params.push(user.id);
  }

  const summarySql = sql;
  const summaryParams = [...params];

  const searchText = String(search || '').trim();
  if (searchText) {
    const like = `%${searchText}%`;
    sql += ` AND (
      po.po_number LIKE ?
      OR po.vendor_name LIKE ?
      OR EXISTS (
        SELECT 1
        FROM purchase_requests pr
        LEFT JOIN departments d ON d.id = pr.department_id
        LEFT JOIN users u ON u.id = pr.requester_id
        WHERE pr.id = po.pr_id
          AND (
            pr.pr_number LIKE ?
            OR pr.title LIKE ?
            OR d.name LIKE ?
            OR u.name LIKE ?
          )
      )
    )`;
    params.push(like, like, like, like, like, like);
  }

  const filter = String(queueFilter || 'all').toLowerCase();
  if (filter === 'pending') {
    sql += ` AND po.status = 'pending_approval'`;
  } else if (filter === 'rejected') {
    sql += ` AND po.status = 'rejected'`;
  } else if (filter === 'approved') {
    sql += ` AND po.status IN (${APPROVED_QUEUE_STATUSES.map(() => '?').join(', ')})`;
    params.push(...APPROVED_QUEUE_STATUSES);
  }

  const orderSql = ` ORDER BY
    CASE po.status
      WHEN 'pending_approval' THEN 0
      WHEN 'pending_buyer_verify' THEN 1
      WHEN 'approved' THEN 2
      WHEN 'rejected' THEN 3
      WHEN 'sent_to_vendor' THEN 4
      ELSE 5
    END,
    po.created_at DESC`;

  if (!paginate) {
    const [rows] = await pool.query(`${sql}${orderSql}`, params);
    return Promise.all(rows.map((row) => enrichPO(row)));
  }

  const pageSize = Math.min(50, Math.max(5, Number(limit) || 10));
  const requestedPage = Math.max(1, Number(page) || 1);
  const [[countRow]] = await pool.query(`SELECT COUNT(*) AS total FROM (${sql}) queue_rows`, params);
  const total = Number(countRow?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(requestedPage, totalPages);
  const offset = (safePage - 1) * pageSize;
  const [rows] = await pool.query(`${sql}${orderSql} LIMIT ? OFFSET ?`, [...params, pageSize, offset]);
  const [statusRows] = await pool.query(
    `SELECT po.status, COUNT(*) AS cnt, COALESCE(SUM(po.grand_total), 0) AS amount
     FROM (${summarySql}) po
     GROUP BY po.status`,
    summaryParams
  );

  return {
    data: await Promise.all(rows.map((row) => enrichPO(row, { slimList: true }))),
    pagination: { page: safePage, limit: pageSize, total, totalPages },
    summary: summarizePoQueue(statusRows),
  };
}

function mapTrackPoStatus(statusRaw, purchaseType) {
  const s = String(statusRaw || '').toLowerCase();
  const isWo = String(purchaseType || '').toLowerCase() === 'work_order';
  const doc = isWo ? 'WO' : 'PO';
  if (s === 'pending_approval') {
    return { status: 'pending', statusLabel: 'Pending SCM Manager Sign' };
  }
  if (s === 'pending_buyer_verify') {
    return { status: 'approved', statusLabel: 'SCM Manager Signed — Buyer Verify' };
  }
  if (s === 'invoice_entry') return { status: 'invoice', statusLabel: 'Invoice Entry' };
  if (s === 'pending_accounts_approval') return { status: 'invoice', statusLabel: 'Pending Accounts Approval' };
  if (s === 'approved_for_payment') return { status: 'payment', statusLabel: 'Approved for Payment' };
  if (s === 'paid') return { status: 'paid', statusLabel: 'Paid' };
  if (s === 'awaiting_grn' || s === 'grn_completed') return { status: 'grn', statusLabel: s === 'paid' ? 'Paid' : 'GRN' };
  if (s === 'rejected') return { status: 'rejected', statusLabel: `${doc} Rejected` };
  if (s === 'sent_to_vendor') return { status: 'sent', statusLabel: 'Pending Vendor Acceptance' };
  if (s === 'approved') return { status: 'approved', statusLabel: `${doc} Approved` };
  if (s === 'imported') return { status: 'imported', statusLabel: 'Imported' };
  if (s === 'draft') return { status: 'draft', statusLabel: 'Draft' };
  if (s === 'cancelled') return { status: 'cancelled', statusLabel: 'Cancelled' };
  return { status: s || 'unknown', statusLabel: statusRaw || 'Unknown' };
}

/**
 * Paginated Track PO feed: Ready-for-PO PRs + purchase orders.
 * Query: page, limit, search, status (all|ready|pending|approved|rejected|sent|imported|draft|cancelled)
 * Uses indexed filters; stats use separate COUNT queries (no triple UNION scan).
 */
export async function listTrackPurchaseOrders(
  user,
  {
    page = 1,
    limit = 10,
    search = '',
    status = 'all',
    purchaseType = 'all',
    entityId,
    department,
    category,
    dateFrom,
    dateTo,
  } = {}
) {
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 10));
  const pageNum = Math.max(1, Number(page) || 1);
  const q = String(search || '').trim().toLowerCase();
  const statusFilter = String(status || 'all').toLowerCase();
  const typeFilter = String(purchaseType || 'all').toLowerCase().replace(/[\s-]+/g, '_');
  const typeSqlValue =
    typeFilter === 'work_order' || typeFilter === 'wo'
      ? 'work_order'
      : typeFilter === 'purchase_order' || typeFilter === 'po'
        ? 'purchase_order'
        : null;
  const entityFilter = Number(entityId) || 0;
  const deptFilter = String(department || '').trim();
  const categoryFilter = String(category || '').trim();
  const fromDate = String(dateFrom || '').trim();
  const toDate = String(dateTo || '').trim();

  const readyParams = [PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED];
  const poParams = [];

  const includeReady =
    statusFilter === 'all' || statusFilter === 'ready';
  const includePo =
    statusFilter !== 'ready' &&
    (statusFilter === 'all' ||
      ['pending', 'approved', 'rejected', 'sent', 'imported', 'draft', 'cancelled'].includes(statusFilter));

  const readyTypeFilter = typeSqlValue
    ? ` AND COALESCE(pr.purchase_type, 'purchase_order') = ?`
    : '';
  const poTypeFilter = typeSqlValue
    ? ` AND COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') = ?`
    : '';
  const readyEntityFilter = entityFilter ? ` AND pr.entity_id = ?` : '';
  const poEntityFilter = entityFilter ? ` AND COALESCE(po.entity_id, pr.entity_id) = ?` : '';
  const readyDeptFilter = deptFilter ? ` AND d.name = ?` : '';
  const poDeptFilter = deptFilter ? ` AND d.name = ?` : '';
  const readyCatFilter = categoryFilter
    ? ` AND EXISTS (SELECT 1 FROM pr_line_items pli WHERE pli.pr_id = pr.id AND pli.category = ?)`
    : '';
  const poCatFilter = categoryFilter
    ? ` AND (
          EXISTS (SELECT 1 FROM po_line_items pli WHERE pli.po_id = po.id AND pli.category = ?)
          OR EXISTS (SELECT 1 FROM pr_line_items pli2 WHERE pli2.pr_id = po.pr_id AND pli2.category = ?)
        )`
    : '';

  const readySql = `
    SELECT
      CONCAT('ready-', pr.id) COLLATE utf8mb4_unicode_ci AS row_key,
      'ready' COLLATE utf8mb4_unicode_ci AS kind,
      pr.id AS pr_id,
      CAST(NULL AS SIGNED) AS po_id,
      pr.pr_number COLLATE utf8mb4_unicode_ci AS pr_number,
      CAST('' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS po_number,
      pr.title COLLATE utf8mb4_unicode_ci AS title,
      d.name COLLATE utf8mb4_unicode_ci AS department,
      u.name COLLATE utf8mb4_unicode_ci AS requester,
      COALESCE((
        SELECT ri.vendor_name
        FROM rfq_configs rc
        JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
        WHERE rc.pr_id = pr.id
        LIMIT 1
      ), '') COLLATE utf8mb4_unicode_ci AS vendor_name,
      pr.total_amount AS amount,
      'ready' COLLATE utf8mb4_unicode_ci AS status_raw,
      CAST(COALESCE(pr.purchase_type, 'purchase_order') AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS purchase_type,
      pr.entity_id AS entity_id,
      COALESCE(e.name, '') COLLATE utf8mb4_unicode_ci AS entity_name,
      pr.required_date AS required_date,
      CAST(NULL AS DATETIME) AS po_date,
      COALESCE(pr.submitted_at, pr.created_at) AS sort_at
    FROM purchase_requests pr
    JOIN departments d ON d.id = pr.department_id
    JOIN users u ON u.id = pr.requester_id
    LEFT JOIN entity_masters e ON e.id = pr.entity_id
    WHERE COALESCE(pr.purchase_type, 'purchase_order') <> 'sass'
    AND (
      pr.status = ?
      OR (
        pr.status = ?
        AND EXISTS (
          SELECT 1 FROM rfq_configs rc
          WHERE rc.pr_id = pr.id AND rc.finalized_at IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM purchase_orders po2
          WHERE po2.pr_id = pr.id
            AND po2.status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
        )
      )
    )
    AND NOT EXISTS (SELECT 1 FROM purchase_orders po3 WHERE po3.pr_id = pr.id)
    ${readyTypeFilter}
    ${readyEntityFilter}
    ${readyDeptFilter}
    ${readyCatFilter}
  `;

  const poSql = `
    SELECT
      CONCAT('po-', po.id) COLLATE utf8mb4_unicode_ci AS row_key,
      'po' COLLATE utf8mb4_unicode_ci AS kind,
      po.pr_id AS pr_id,
      po.id AS po_id,
      COALESCE(pr.pr_number, '') COLLATE utf8mb4_unicode_ci AS pr_number,
      po.po_number COLLATE utf8mb4_unicode_ci AS po_number,
      COALESCE(NULLIF(pr.title, ''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(po.po_terms_details, '$.subject')), ''), CASE WHEN po.pr_id IS NULL THEN 'Manual PO' ELSE '' END) COLLATE utf8mb4_unicode_ci AS title,
      COALESCE(d.name, '') COLLATE utf8mb4_unicode_ci AS department,
      COALESCE(u.name, '') COLLATE utf8mb4_unicode_ci AS requester,
      COALESCE(po.vendor_name, '') COLLATE utf8mb4_unicode_ci AS vendor_name,
      po.grand_total AS amount,
      CAST(po.status AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS status_raw,
      CAST(COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS purchase_type,
      COALESCE(po.entity_id, pr.entity_id) AS entity_id,
      COALESCE(po.entity, e.name, '') COLLATE utf8mb4_unicode_ci AS entity_name,
      po.expected_delivery_date AS required_date,
      COALESCE(po.po_date, po.created_at) AS po_date,
      po.created_at AS sort_at
    FROM purchase_orders po
    LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
    LEFT JOIN departments d ON d.id = pr.department_id
    LEFT JOIN users u ON u.id = pr.requester_id
    LEFT JOIN entity_masters e ON e.id = COALESCE(po.entity_id, pr.entity_id)
    WHERE 1=1
    AND COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') <> 'sass'
    ${poTypeFilter}
    ${poEntityFilter}
    ${poDeptFilter}
    ${poCatFilter}
  `;

  const unionParts = [];
  const baseParams = [];
  if (includeReady) {
    unionParts.push(`(${readySql})`);
    baseParams.push(...readyParams);
    if (typeSqlValue) baseParams.push(typeSqlValue);
    if (entityFilter) baseParams.push(entityFilter);
    if (deptFilter) baseParams.push(deptFilter);
    if (categoryFilter) baseParams.push(categoryFilter);
  }
  if (includePo) {
    unionParts.push(`(${poSql})`);
    baseParams.push(...poParams);
    if (typeSqlValue) baseParams.push(typeSqlValue);
    if (entityFilter) baseParams.push(entityFilter);
    if (deptFilter) baseParams.push(deptFilter);
    if (categoryFilter) baseParams.push(categoryFilter, categoryFilter);
  }

  if (!unionParts.length) {
    return {
      data: [],
      pagination: { page: 1, limit: pageSize, total: 0, totalPages: 1 },
      stats: await getTrackListStats(user),
    };
  }

  const unionSql = unionParts.join(' UNION ALL ');

  let whereExtra = ' WHERE 1=1';
  const filterParams = [];

  if (statusFilter === 'pending') {
    whereExtra += ` AND t.status_raw = 'pending_approval'`;
  } else if (statusFilter === 'approved') {
    whereExtra += ` AND t.status_raw IN (
      'pending_buyer_verify', 'approved', 'sent_to_vendor',
      'awaiting_grn', 'grn_completed', 'invoice_entry',
      'pending_accounts_approval', 'approved_for_payment', 'paid'
    )`;
  } else if (statusFilter === 'rejected') {
    whereExtra += ` AND t.status_raw = 'rejected'`;
  } else if (statusFilter === 'sent') {
    whereExtra += ` AND t.status_raw = 'sent_to_vendor'`;
  } else if (statusFilter === 'imported') {
    whereExtra += ` AND t.status_raw = 'imported'`;
  } else if (statusFilter === 'draft') {
    whereExtra += ` AND t.status_raw = 'draft'`;
  } else if (statusFilter === 'cancelled') {
    whereExtra += ` AND t.status_raw = 'cancelled'`;
  }

  if (q) {
    whereExtra += ` AND (
      LOWER(COALESCE(t.pr_number,'')) LIKE ?
      OR LOWER(COALESCE(t.po_number,'')) LIKE ?
      OR LOWER(COALESCE(t.title,'')) LIKE ?
      OR LOWER(COALESCE(t.vendor_name,'')) LIKE ?
      OR LOWER(COALESCE(t.department,'')) LIKE ?
      OR LOWER(COALESCE(t.requester,'')) LIKE ?
      OR LOWER(COALESCE(t.entity_name,'')) LIKE ?
    )`;
    const like = `%${q}%`;
    filterParams.push(like, like, like, like, like, like, like);
  }

  if (fromDate) {
    whereExtra += ` AND DATE(t.sort_at) >= ?`;
    filterParams.push(fromDate);
  }
  if (toDate) {
    whereExtra += ` AND DATE(t.sort_at) <= ?`;
    filterParams.push(toDate);
  }

  const listParams = [...baseParams, ...filterParams];

  const [[countRows], stats] = await Promise.all([
    pool.query(`SELECT COUNT(*) AS cnt FROM (${unionSql}) t ${whereExtra}`, listParams),
    getTrackListStats(user),
  ]);

  const total = Number(countRows[0]?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize) || 1);
  const safePage = Math.min(pageNum, totalPages);
  const offset = (safePage - 1) * pageSize;

  const [dataRows] = await pool.query(
    `SELECT * FROM (${unionSql}) t
     ${whereExtra}
     ORDER BY CASE WHEN t.kind = 'ready' THEN 0 ELSE 1 END,
              t.sort_at DESC,
              COALESCE(t.po_id, t.pr_id) DESC
     LIMIT ? OFFSET ?`,
    [...listParams, pageSize, offset]
  );

  const data = dataRows.map((r) => {
    const mapped =
      r.kind === 'ready'
        ? {
            status: 'ready',
            statusLabel:
              String(r.purchase_type || '').toLowerCase() === 'work_order'
                ? 'Ready for WO'
                : 'Ready for PO',
          }
        : mapTrackPoStatus(r.status_raw, r.purchase_type);
    return {
      key: r.row_key,
      prId: r.pr_id != null ? Number(r.pr_id) : 0,
      poId: r.po_id != null ? Number(r.po_id) : null,
      prNumber: r.pr_number || '',
      poNumber: r.po_number || null,
      title: r.title || '',
      department: r.department || '',
      requester: r.requester || '',
      vendorName: r.vendor_name || '',
      amount: Number(r.amount) || 0,
      status: mapped.status,
      statusLabel: mapped.statusLabel,
      statusRaw: r.status_raw,
      purchaseType: r.purchase_type || 'purchase_order',
      purchaseTypeLabel: purchaseTypeLabel(r.purchase_type),
      entityId: r.entity_id != null ? Number(r.entity_id) : null,
      entityName: r.entity_name || '',
      requiredDate: formatDate(r.required_date),
      poDate: formatDate(r.po_date),
      createdAt: formatDate(r.sort_at),
      kind: r.kind,
    };
  });

  return {
    data,
    pagination: {
      page: safePage,
      limit: pageSize,
      total,
      totalPages,
    },
    stats,
  };
}

/** Fast KPI counts using indexed status / created_by columns (no UNION). */
async function getTrackListStats(user) {
  const readySql = `
    SELECT COUNT(*) AS cnt
    FROM purchase_requests pr
    WHERE COALESCE(pr.purchase_type, 'purchase_order') <> 'sass'
    AND (
      pr.status = ?
      OR (
        pr.status = ?
        AND EXISTS (
          SELECT 1 FROM rfq_configs rc
          WHERE rc.pr_id = pr.id AND rc.finalized_at IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM purchase_orders po2
          WHERE po2.pr_id = pr.id
            AND po2.status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
        )
      )
    )
    AND NOT EXISTS (SELECT 1 FROM purchase_orders po3 WHERE po3.pr_id = pr.id)
  `;

  let poSql = `
    SELECT
      COUNT(*) AS po_total,
      SUM(CASE WHEN status = 'pending_approval' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status IN (
        'pending_buyer_verify', 'approved', 'sent_to_vendor',
        'awaiting_grn', 'grn_completed', 'invoice_entry',
        'pending_accounts_approval', 'approved_for_payment', 'paid'
      ) THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draft_count,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_count
    FROM purchase_orders
    WHERE COALESCE(purchase_type, 'purchase_order') <> 'sass'
  `;
  const poParams = [];

  const [[readyRows], [poRows]] = await Promise.all([
    pool.query(readySql, [PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED]),
    pool.query(poSql, poParams),
  ]);

  const ready = Number(readyRows[0]?.cnt || 0);
  const poTotal = Number(poRows[0]?.po_total || 0);
  return {
    total: ready + poTotal,
    ready,
    pending: Number(poRows[0]?.pending || 0),
    approved: Number(poRows[0]?.approved || 0),
    rejected: Number(poRows[0]?.rejected || 0),
    draft: Number(poRows[0]?.draft_count || 0),
    cancelled: Number(poRows[0]?.cancelled_count || 0),
  };
}

export async function getPurchaseOrderById(poId) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) return null;
  return enrichPO(rows[0]);
}

/**
 * Vendor comparison for SCM Manager PO Approval.
 * - PR-linked: RFQ comparison matrix
 * - Manual PO/WO: quotes from manual_context_json (comparison rounds)
 * - Fallback: single default row from PO vendor + grand total
 */
export async function getPurchaseOrderVendorComparison(user, poId) {
  const allowed = ['SCM Manager', 'SCM Buyer', 'Super Admin'].includes(user?.role);
  if (!allowed) throw new Error('Unauthorized');

  // PR-linked: only the PR id is needed — skip the full PO enrich
  const [[lite]] = await pool.query(`SELECT id, pr_id FROM purchase_orders WHERE id = ? LIMIT 1`, [Number(poId)]);
  if (!lite) throw new Error('PO not found');
  if (lite.pr_id) {
    const { getVendorComparisonMatrix } = await import('./rfqService.js');
    return getVendorComparisonMatrix(user, lite.pr_id);
  }

  const po = await getPurchaseOrderById(Number(poId));
  if (!po) throw new Error('PO not found');

  if (po.prId) {
    const { getVendorComparisonMatrix } = await import('./rfqService.js');
    return getVendorComparisonMatrix(user, po.prId);
  }

  const ctx = po.manualContext || parseManualContextJson(null);
  const rounds = Array.isArray(ctx.comparisonRounds) ? ctx.comparisonRounds : [];
  let quoteRows = [];
  for (const roundRow of rounds) {
    const roundNum = Number(roundRow.round) || 1;
    for (const q of roundRow.vendorQuotes || []) {
      if (!String(q.vendorName || '').trim() && !Number(q.quotedPrice)) continue;
      quoteRows.push({ ...q, round: Number(q.round) || roundNum });
    }
  }
  if (!quoteRows.length && Array.isArray(ctx.vendorQuotes)) {
    quoteRows = ctx.vendorQuotes.filter(
      (q) => String(q.vendorName || '').trim() || Number(q.quotedPrice)
    );
  }

  const hadManualQuotes = quoteRows.length > 0;

  // Default: PO / WO awarded vendor when no manual comparison was entered
  if (!quoteRows.length) {
    quoteRows = [
      {
        vendorId: 'po-vendor',
        vendorName: String(po.vendorName || 'Vendor').trim() || 'Vendor',
        vendorEmail: String(po.vendorEmail || '').trim(),
        quotedPrice: Number(po.grandTotal) || 0,
        leadTime: '',
        paymentTerms: String(po.paymentTerms || '').trim(),
        recommended: true,
        round: 1,
        files: [],
      },
    ];
  }

  const byVendor = new Map();
  for (const q of quoteRows) {
    const name = String(q.vendorName || '').trim() || 'Vendor';
    const key = String(q.vendorId || name).toLowerCase();
    if (!byVendor.has(key)) {
      byVendor.set(key, {
        key,
        name,
        email: String(q.vendorEmail || '').trim(),
        recommended: Boolean(q.recommended),
        quotes: [],
      });
    }
    const entry = byVendor.get(key);
    if (q.recommended) entry.recommended = true;
    if (q.vendorEmail) entry.email = String(q.vendorEmail).trim();
    entry.quotes.push(q);
  }

  // Prefer explicitly recommended; else match PO vendor name
  const poVendorKey = String(po.vendorName || '')
    .trim()
    .toLowerCase();
  let hasRecommended = [...byVendor.values()].some((v) => v.recommended);
  if (!hasRecommended && poVendorKey) {
    for (const v of byVendor.values()) {
      if (v.name.toLowerCase() === poVendorKey) {
        v.recommended = true;
        hasRecommended = true;
        break;
      }
    }
  }
  if (!hasRecommended) {
    const first = byVendor.values().next().value;
    if (first) first.recommended = true;
  }

  const parameters = [
    { id: 'quotedPrice', label: 'Quoted Price', type: 'currency', icon: 'ri-money-rupee-circle-line', showIn: 'commercial' },
    { id: 'leadTime', label: 'Lead Time', type: 'text', icon: 'ri-time-line', showIn: 'commercial' },
    { id: 'paymentTerms', label: 'Payment Terms', type: 'text', icon: 'ri-bank-card-line', showIn: 'commercial' },
    { id: 'vendorEmail', label: 'Vendor Email', type: 'text', icon: 'ri-mail-line', showIn: 'commercial' },
  ];

  const vendors = [...byVendor.values()].map((v, idx) => {
    const sorted = [...v.quotes].sort((a, b) => (Number(a.round) || 1) - (Number(b.round) || 1));
    const latest = sorted[sorted.length - 1] || {};
    const vendorId = idx + 1;
    const roundsOut = sorted.map((q, rIdx) => {
      const values = {
        quotedPrice: Number(q.quotedPrice) || 0,
        leadTime: String(q.leadTime || ''),
        paymentTerms: String(q.paymentTerms || ''),
        vendorEmail: String(q.vendorEmail || v.email || ''),
      };
      const files = (Array.isArray(q.files) ? q.files : [])
        .map((f) => ({
          fileName: String(f.fileName || f.storedName || '').trim(),
          storedName: String(f.storedName || f.filePath || '').trim() || null,
          id: null,
          isPrimary: true,
        }))
        .filter((f) => f.fileName);
      return {
        round: Number(q.round) || rIdx + 1,
        values,
        submittedAt: '',
        quotationFileName: files[0]?.fileName || '',
        hasQuotationFile: files.length > 0,
        submissionId: 0,
        quotationFiles: files,
        quoteLineItems: [],
      };
    });
    const latestValues = roundsOut[roundsOut.length - 1]?.values || {
      quotedPrice: Number(latest.quotedPrice) || 0,
      leadTime: '',
      paymentTerms: '',
      vendorEmail: v.email,
    };
    return {
      id: vendorId,
      name: v.name,
      email: v.email,
      isRecommended: Boolean(v.recommended),
      round: roundsOut.length ? roundsOut[roundsOut.length - 1].round : 1,
      status: 'submitted',
      latest: latestValues,
      latestSubmissionId: null,
      quotationFileName: roundsOut[roundsOut.length - 1]?.quotationFileName || '',
      hasQuotationFile: Boolean(roundsOut[roundsOut.length - 1]?.hasQuotationFile),
      quoteLineItems: [],
      rounds: roundsOut,
    };
  });

  const matrix = {};
  for (const param of parameters) {
    const values = {};
    let bestVendorId = null;
    let bestVal = null;
    for (const vendor of vendors) {
      const raw = vendor.latest?.[param.id];
      let display = raw == null || raw === '' ? '—' : String(raw);
      if (param.id === 'quotedPrice' && typeof raw === 'number') {
        display = new Intl.NumberFormat('en-IN', {
          style: 'currency',
          currency: String(po.currency || 'INR'),
          maximumFractionDigits: 0,
        }).format(raw);
      }
      values[vendor.id] = { raw, display };
      if (param.id === 'quotedPrice' && typeof raw === 'number' && !Number.isNaN(raw)) {
        if (bestVal === null || raw < bestVal) {
          bestVal = raw;
          bestVendorId = vendor.id;
        }
      }
    }
    matrix[param.id] = { values, bestVendorId };
  }

  const recommended = vendors.find((v) => v.isRecommended) || vendors[0] || null;
  const prDetails = ctx.prDetails || {};
  const docLabel = String(po.purchaseType || '').toLowerCase() === 'work_order' ? 'WO' : 'PO';
  const totalRounds = Math.max(1, ...vendors.map((v) => v.rounds?.length || 1));

  return {
    pr: {
      id: 0,
      prNumber: String(prDetails.prNumber || '').trim() || `${docLabel} ${po.poNumber}`,
      title:
        String(prDetails.title || '').trim() ||
        String(po.prTitle || '').trim() ||
        `Manual ${docLabel}`,
      department: String(prDetails.department || po.department || po.entity || '').trim() || '—',
      entityName: String(po.entity || '').trim(),
      entityCode: '',
      requestType: String(prDetails.requestType || 'Opex'),
      totalAmount: Number(po.grandTotal) || 0,
      estimatedBudget: Number(po.grandTotal) || 0,
      status: String(po.statusRaw || ''),
      statusUI: String(po.status || ''),
      justification:
        String(prDetails.justification || po.specialInstructions || '').trim() ||
        `Manual ${docLabel} vendor comparison`,
      approvalHistory: Array.isArray(po.approvalHistory) ? po.approvalHistory : [],
      lineItems: Array.isArray(po.lineItems) ? po.lineItems : [],
    },
    vendorCount: vendors.length,
    totalRounds,
    maxRounds: null,
    recommendedVendorId: recommended?.id || null,
    recommendedVendorName: recommended?.name || '',
    recommendationJustification: 'From manual Create PO / WO comparison',
    recommendedRound: recommended?.round || 1,
    recommendedQuoteLineItems: [],
    showFullNegotiation: true,
    stageLabel: 'SCM Manager PO Approval',
    canApprove: false,
    source: hadManualQuotes ? 'manual' : 'default',
    vendors,
    parameters,
    matrix,
  };
}

export async function getPurchaseOrderByNumber(poNumber) {
  const normalized = String(poNumber || '').trim();
  if (!normalized) return null;
  const [rows] = await pool.query(
    `SELECT * FROM purchase_orders WHERE LOWER(po_number) = LOWER(?) LIMIT 1`,
    [normalized]
  );
  if (!rows.length) return null;
  return enrichPO(rows[0]);
}

/** Requester may view signed PO PDF only for their own PR after SCM Manager sign / release. */
export async function assertRequesterPoDocumentAccess(user, poId) {
  const po = await getPurchaseOrderById(Number(poId));
  if (!po) throw new Error('PO not found');
  if (user.role !== 'Requester') return po;
  if (!po.prId) throw new Error('Unauthorized');

  const [prRows] = await pool.query(`SELECT requester_id FROM purchase_requests WHERE id = ? LIMIT 1`, [
    po.prId,
  ]);
  if (!prRows.length || Number(prRows[0].requester_id) !== Number(user.id)) {
    throw new Error('Unauthorized');
  }

  const status = String(po.statusRaw || '').trim().toLowerCase();
  if (!REQUESTER_PO_DOCUMENT_STATUSES.has(status)) {
    throw new Error('PO document is available only after SCM Buyer final verification');
  }
  return po;
}

export async function resolvePoPdfPath(po) {
  return resolvePoDocumentPath(po);
}

async function signedPoPdfMailAttachment(po) {
  if (!po) return [];
  try {
    const signature = buildSignatureRenderOptions(po);
    const preferred =
      po.signedPdfPath || po.signed_pdf_path || `${po.poNumber || 'PO'}_signed.pdf`;
    const { fullPath, fileName, buffer } = await ensurePoPdf(po, {
      fileName: String(preferred).replace(/\.html$/i, '.pdf'),
      signed: true,
      signature,
      forceRegenerate: true,
    });
    if (po.id && fileName && fileName !== po.signedPdfPath) {
      await pool.query(`UPDATE purchase_orders SET signed_pdf_path = ? WHERE id = ?`, [fileName, po.id]);
    }
    if (buffer?.length) {
      return [
        {
          filename: `${po.poNumber || 'PO'}_signed.pdf`,
          content: buffer,
          contentType: 'application/pdf',
        },
      ];
    }
    if (fullPath && fs.existsSync(fullPath)) {
      return [
        {
          filename: `${po.poNumber || 'PO'}_signed.pdf`,
          path: fullPath,
          contentType: 'application/pdf',
        },
      ];
    }
    return [];
  } catch (err) {
    console.warn('Signed PO PDF attachment skipped:', err.message);
    return [];
  }
}

export async function signPurchaseOrder(user, poId, {
  remarks,
  signatureName,
  signatureImage,
  signatureId,
  saveToGallery,
  dsc,
}) {
  if (user.role !== 'SCM Manager') throw new Error('Only SCM Manager can sign purchase orders');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_approval') throw new Error('PO is not pending approval');
  await assertPoSignActor(user, rows[0]);

  const dscDetails =
    dsc && typeof dsc === 'object'
      ? {
          holderName: String(dsc.holderName || '').trim(),
          serial: String(dsc.serial || '').trim(),
          issuer: String(dsc.issuer || '').trim(),
          validTill: String(dsc.validTill || '').trim(),
        }
      : null;
  if (dscDetails && (!dscDetails.holderName || !dscDetails.serial)) {
    throw new Error('DSC holder name and serial number are required');
  }
  if (dscDetails && !dscDetails.validTill) {
    const d = new Date();
    d.setFullYear(d.getFullYear() + 1);
    dscDetails.validTill = d.toISOString().slice(0, 10);
  }

  const signName = resolveScmManagerSignName({
    holderName: dscDetails?.holderName,
    signatureName,
    user,
  });
  if (!remarks?.trim()) throw new Error('Comments are required for signing');

  const {
    parseDataUrlImage,
    saveSignatureFile,
    getUserSignatureImage,
    saveUserSignature,
  } = await import('./signatureService.js');

  let imageDataUrl = null;
  let signatureImagePath = null;
  let signatureImageData = null;

  if (signatureId) {
    const gallery = await getUserSignatureImage(user.id, Number(signatureId));
    imageDataUrl = gallery.dataUrl;
    const { ext, buffer } = parseDataUrlImage(gallery.dataUrl);
    signatureImageData = buffer;
    signatureImagePath = await saveSignatureFile(buffer, ext, `po_${poId}_${Date.now()}`);
  } else if (signatureImage) {
    const { ext, buffer, dataUrl } = parseDataUrlImage(signatureImage);
    imageDataUrl = dataUrl;
    signatureImageData = buffer;
    signatureImagePath = await saveSignatureFile(buffer, ext, `po_${poId}_${Date.now()}`);
    if (saveToGallery) {
      await saveUserSignature(user.id, { image: dataUrl, label: `${signName} Signature` });
    }
  } else if (dscDetails) {
    // DSC stamp is generated on the client and sent as signatureImage; allow text-only if missing
  } else {
    // Fall back to signer default: Tarkeshwar image for PO approver, else Mounesh
    const {
      getSignerDefaultSignatureDataUrl,
      getSignerDefaultSignatureFileName,
    } = await import('./signatureService.js');
    const defaultUrl = getSignerDefaultSignatureDataUrl(user);
    if (!defaultUrl) {
      throw new Error('Please provide a signature (draw, upload, gallery, or Digital Signature / DSC)');
    }
    imageDataUrl = defaultUrl;
    const { ext, buffer } = parseDataUrlImage(defaultUrl);
    signatureImageData = buffer;
    signatureImagePath = await saveSignatureFile(buffer, ext, `po_${poId}_${Date.now()}`);
    if (!signatureImagePath) signatureImagePath = getSignerDefaultSignatureFileName(user);
  }

  const po = await enrichPO(rows[0]);
  const signedFileName = `${po.poNumber}_signed.pdf`;
  const pdfSignature = {
    name: signName,
    designation: resolveSignerDesignation(user),
    date: formatDateTime(new Date()),
    comments: remarks.trim(),
    imageDataUrl,
    dsc: dscDetails || undefined,
  };

  // Commit the signature first. PDF rendering is slow and must not hold the approval screen.
  await pool.query(
    `UPDATE purchase_orders SET status = 'pending_buyer_verify', signer_id = ?,
     signature_name = ?, signature_image_path = ?, signature_image_data = ?, signer_comments = ?, signed_at = NOW(),
     signature_dsc_json = ?, updated_at = NOW()
     WHERE id = ?`,
    [
      user.id,
      signName,
      signatureImagePath,
      signatureImageData,
      remarks.trim(),
      dscDetails ? JSON.stringify({ ...dscDetails, signedAt: new Date().toISOString() }) : null,
      poId,
    ]
  );

  const verifyAssignee = await resolveBuyerVerifyAssignee(po);

  if (po.prId) {
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'SCM Manager' AND status = 'pending'`,
      [po.prId]
    );

    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 1);
    await insertScmBuyerVerifyTask(
      pool,
      po.prId,
      dueDate.toISOString().split('T')[0],
      verifyAssignee?.id || null
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, 'PO_SIGNED', ?, 'approve', ?)`,
      [po.prId, user.id, remarks.trim() || 'Signed — sent to SCM Buyer for final verify']
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const buyerEmails = new Set(await getScmBuyerNotifyEmails());
  if (verifyAssignee?.email) {
    buyerEmails.add(String(verifyAssignee.email).trim().toLowerCase());
  }

  void completeSignedPoAfterApproval({
    po,
    poId,
    signedFileName,
    pdfSignature,
    updated,
    user,
    signName,
    remarks: remarks.trim(),
    verifyAssignee,
    buyerEmails,
  }).catch((err) => {
    console.warn('Signed PO follow-up failed:', err?.message || err);
  });

  return {
    id: updated.id,
    poNumber: updated.poNumber,
    status: updated.status,
    statusRaw: updated.statusRaw,
  };
}

async function completeSignedPoAfterApproval({
  po,
  poId,
  signedFileName,
  pdfSignature,
  updated,
  user,
  signName,
  remarks,
  verifyAssignee,
  buyerEmails,
}) {
  let attachments = [];
  try {
    const { fileName, filePath } = await generatePoPdf(po, {
      fileName: signedFileName,
      signed: true,
      signature: pdfSignature,
    });
    if (fileName) {
      await pool.query(`UPDATE purchase_orders SET signed_pdf_path = ? WHERE id = ?`, [fileName, poId]);
    }
    if (filePath && fs.existsSync(filePath)) {
      attachments = [
        {
          filename: `${po.poNumber || 'PO'}_signed.pdf`,
          path: filePath,
          contentType: 'application/pdf',
        },
      ];
    }
  } catch (err) {
    console.warn('Signed PDF generation failed after approval:', err.message);
  }

  if (buyerEmails.size) {
    queuePoWorkflowNotification(updated, {
      action: 'assign',
      stageLabel: 'SCM Buyer Final Verify',
      recipientEmails: [...buyerEmails],
      recipientName: verifyAssignee?.name || 'SCM Buyer',
      actorName: signName || user.name,
      actorRole: user.role,
      remarks,
      portalUrl: poPortalUrl('/scm/buyer-final-verify'),
      ctaLabel: 'Open Buyer Final Verify',
      bccOps: false,
      notifyWhatsApp: false,
      attachments,
    });
  } else {
    console.warn(`No SCM Buyer email for Buyer Final Verify after sign of ${updated?.poNumber || poId}`);
  }

  queueApproverActionConfirmationForUser(updated, user, 'approve', {
    remarks: remarks || 'Signed — sent to SCM Buyer for final verify',
    approverRole: user.role,
  });
}

export async function finalVerifyPurchaseOrder(user, poId, remarks) {
  if (user.role !== 'SCM Buyer') throw new Error('Only SCM Buyer can final-verify purchase orders');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_buyer_verify') {
    throw new Error('PO is not pending buyer final verification');
  }

  const verifyRemarks =
    remarks?.trim() || 'Final verified by SCM Buyer';

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'awaiting_grn',
       vendor_acceptance_status = NULL,
       vendor_acceptance_mode = NULL,
       vendor_notified_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [poId]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND assigned_role = 'SCM Buyer' AND status = 'pending'`,
    [rows[0].pr_id]
  );

  if (rows[0].pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_BUYER_VERIFIED', ?, 'verified', ?)`,
      [rows[0].pr_id, user.id, verifyRemarks]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  let parties = { emails: [], name: updated.requester || 'User' };
  try {
    parties = await collectRequesterAndApproverEmails(updated, {
      excludeEmails: [updated.vendorEmail],
    });
  } catch (err) {
    console.warn('Final-verify notify lookup failed:', err.message);
  }

  try {
    const scmBuyers = await getScmBuyerNotifyEmails();
    const scmManagers = await getScmManagerNotifyEmails();
    const exclude = new Set(
      [updated.vendorEmail, updated.vendor_email]
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    );
    parties.emails = [...new Set([...parties.emails, ...scmBuyers, ...scmManagers])]
      .map((e) => String(e || '').trim())
      .filter(
        (e) =>
          e &&
          e.includes('@') &&
          !exclude.has(e.toLowerCase()) &&
          !e.toLowerCase().endsWith('@imported.local')
      );
  } catch (err) {
    console.warn('Final-verify SCM team lookup failed:', err.message);
  }

  const attachments = await signedPoPdfMailAttachment(updated);
  const signerName =
    String(updated.signatureName || rows[0].signature_name || '').trim() ||
    getPreferredScmManagerName() ||
    'SCM Manager';

  if (parties.emails.length) {
    queuePoWorkflowNotification(updated, {
      action: 'verified',
      stageLabel: 'PO approved and signed',
      recipientEmails: parties.emails,
      recipientName: parties.name,
      actorName: signerName,
      actorRole: 'SCM Manager',
      remarks: verifyRemarks,
      portalUrl: '',
      ctaLabel: false,
      bccOps: false,
      notifyWhatsApp: false,
      attachments,
    });
  } else {
    console.warn(`No requester/approver/SCM emails for final-verify ${updated.poNumber}`);
  }

  queueApproverActionConfirmationForUser(updated, user, 'verified', {
    remarks: verifyRemarks,
    approverRole: user.role,
  });

  if (rows[0].pr_id) {
    const requesterId = await getPoRequesterId(rows[0]);
    if (requesterId) {
      try {
        const [reqRows] = await pool.query(
          `SELECT u.email, u.name FROM users u WHERE u.id = ? LIMIT 1`,
          [requesterId]
        );
        const reqUser = reqRows[0];
        if (reqUser?.email) {
          queuePoWorkflowNotification(updated, {
            action: 'assign',
            stageLabel: 'GRN — Goods Receipt',
            recipientEmails: [reqUser.email],
            recipientName: reqUser.name || updated.requester || 'Requester',
            actorName: user.name,
            actorRole: user.role,
            remarks: verifyRemarks,
            portalUrl: poPortalUrl('/grn'),
            ctaLabel: 'Open GRN',
            bccOps: false,
            notifyWhatsApp: false,
          });
        }
      } catch (err) {
        console.warn('Post final-verify requester notify failed:', err.message);
      }
    }
  }

  // Vendor mail is a separate optional step — never sent from final verify
  return updated;
}

export async function rejectBuyerFinalVerify(user, poId, remarks) {
  if (user.role !== 'SCM Buyer') throw new Error('Only SCM Buyer can reject at final verify');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_buyer_verify') {
    throw new Error('PO is not pending buyer final verification');
  }
  if (!remarks?.trim()) throw new Error('Rejection remarks are required');

  await pool.query(
    `UPDATE purchase_orders SET status = 'rejected', updated_at = NOW() WHERE id = ?`,
    [poId]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND assigned_role = 'SCM Buyer' AND status = 'pending'`,
    [rows[0].pr_id]
  );

  if (rows[0].pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_BUYER_REJECTED', ?, 'reject', ?)`,
      [rows[0].pr_id, user.id, remarks.trim()]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const parties = await resolvePoNotifyParties(rows[0]);
  const signer = await resolvePoSignRecipient(rows[0]);
  const recipientEmails = [...new Set([...parties.emails, ...signer.emails])];
  queuePoWorkflowNotification(updated, {
    action: 'reject',
    stageLabel: 'SCM Buyer Final Verify — Rejected',
    recipientEmails,
    recipientName: parties.name || signer.name || 'Team',
    actorName: user.name,
    actorRole: user.role,
    remarks: remarks.trim(),
    portalUrl: poPortalUrl('/scm/track-po'),
    ctaLabel: 'Track PO',
  });

  queueApproverActionConfirmationForUser(updated, user, 'reject', {
    remarks: remarks.trim(),
    approverRole: user.role,
  });

  return updated;
}

/** Buyer sends PO back to SCM Manager for re-sign (clears signature). */
export async function sendBackBuyerFinalVerify(user, poId, remarks) {
  if (user.role !== 'SCM Buyer') throw new Error('Only SCM Buyer can send back at final verify');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_buyer_verify') {
    throw new Error('PO is not pending buyer final verification');
  }
  if (!remarks?.trim()) throw new Error('Send-back remarks are required');

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'pending_approval',
       signed_pdf_path = NULL,
       signer_id = NULL,
       signature_name = NULL,
       signature_image_path = NULL,
       signer_comments = NULL,
       signed_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [poId]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND assigned_role = 'SCM Buyer' AND status = 'pending'`,
    [rows[0].pr_id]
  );

  if (rows[0].pr_id) {
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 2);
    await insertScmManagerPoApprovalTask(
      pool,
      rows[0].pr_id,
      dueDate.toISOString().split('T')[0],
      rows[0].created_by
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_BUYER_SENT_BACK', ?, 'return', ?)`,
      [rows[0].pr_id, user.id, remarks.trim()]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const signer = await resolvePoSignRecipient(rows[0]);
  const mouneshEmail = getPreferredScmManagerEmail();
  const ccEmails =
    mouneshEmail && !signer.emails.some((email) => String(email).toLowerCase() === mouneshEmail)
      ? [mouneshEmail]
      : [];
  queuePoWorkflowNotification(updated, {
    action: 'sendback',
    stageLabel: 'SCM Manager PO Approval — Sent Back',
    recipientEmails: signer.emails,
    recipientName: signer.name,
    actorName: user.name,
    actorRole: user.role,
    remarks: remarks.trim(),
    portalUrl: poPortalUrl('/scm/po-approval'),
    ctaLabel: 'Review & Re-sign PO',
    ccEmails,
  });

  queueApproverActionConfirmationForUser(updated, user, 'return', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails,
  });

  return updated;
}

/** Manager (or Super Admin) sends unsigned PO back to SCM Buyer for revision. */
export async function sendBackPurchaseOrder(user, poId, remarks) {
  if (user.role !== 'SCM Manager' && user.role !== 'Super Admin') {
    throw new Error('Only SCM Manager or Super Admin can send back purchase orders');
  }

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_approval') throw new Error('PO is not pending approval');
  if (user.role === 'SCM Manager') await assertPoSignActor(user, rows[0]);
  if (!remarks?.trim()) throw new Error('Send-back remarks are required');

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'draft',
       signed_pdf_path = NULL,
       signer_id = NULL,
       signature_name = NULL,
       signature_image_path = NULL,
       signer_comments = NULL,
       signed_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [poId]
  );

  // Manual POs (no PR): keep send-back marker so Create PO list / revise UX stays clear
  if (!rows[0].pr_id) {
    try {
      let ctx = {};
      if (rows[0].manual_context_json) {
        ctx =
          typeof rows[0].manual_context_json === 'string'
            ? JSON.parse(rows[0].manual_context_json)
            : rows[0].manual_context_json || {};
      }
      ctx = {
        ...ctx,
        sentBackAt: new Date().toISOString(),
        sentBackRemarks: remarks.trim(),
        sentBackBy: user.name || user.role,
      };
      await pool.query(`UPDATE purchase_orders SET manual_context_json = ? WHERE id = ?`, [
        JSON.stringify(ctx),
        poId,
      ]);
    } catch {
      /* non-fatal */
    }
  }

  if (rows[0].pr_id) {
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'SCM Manager' AND status = 'pending'`,
      [rows[0].pr_id]
    );

    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 2);
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, status, due_date)
       VALUES (?, 'PO_REVISION', 'SCM Buyer', 'pending', ?)`,
      [rows[0].pr_id, dueDate.toISOString().split('T')[0]]
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_SENT_BACK', ?, 'return', ?)`,
      [rows[0].pr_id, user.id, remarks.trim()]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const buyerEmails = await getScmBuyerNotifyEmails();
  const buyer = await resolveScmBuyerUser();
  const rajeevEmail = getPreferredScmManagerEmail();
  if (buyerEmails.length) {
    queuePoWorkflowNotification(updated, {
      action: 'sendback',
      stageLabel: 'SCM Manager PO Sign — Sent Back',
      recipientEmails: buyerEmails,
      recipientName: buyer?.name || 'SCM Buyer',
      actorName: user.name,
      actorRole: user.role,
      remarks: remarks.trim(),
      portalUrl: poPortalUrl(`/scm/create-po?poId=${poId}&from=create-po`),
      ctaLabel: 'Revise PO',
      ccEmails: rajeevEmail ? [rajeevEmail] : [],
    });
  }

  queueApproverActionConfirmationForUser(updated, user, 'return', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails: rajeevEmail ? [rajeevEmail] : [],
  });

  return updated;
}

/** Super Admin: place an existing PO on any later workflow step. Earlier PR steps stay on Track PR send-back. */
export const ADMIN_PO_MOVE_STEPS = [
  { key: 'draft', label: 'Create PO (revise draft)' },
  { key: 'po_sign', label: 'PO Sign' },
  { key: 'buyer_verify', label: 'Buyer Final Verify' },
  { key: 'awaiting_grn', label: 'GRN' },
  { key: 'vendor_acceptance', label: 'Vendor Acceptance' },
  { key: 'invoice_entry', label: 'Invoice Entry' },
];

const ADMIN_PO_MOVE_BY_KEY = {
  draft: {
    status: 'draft',
    task: 'revision',
    clearSignature: true,
    clearVendor: true,
    parkFulfillment: true,
    stageLabel: 'Create PO — revise draft',
    portalPath: (id) => `/scm/create-po?poId=${id}&from=create-po`,
  },
  po_sign: {
    status: 'pending_approval',
    task: 'sign',
    clearSignature: true,
    clearVendor: true,
    parkFulfillment: true,
    stageLabel: 'PO Sign',
    portalPath: () => '/scm/po-approval',
  },
  buyer_verify: {
    status: 'pending_buyer_verify',
    task: 'verify',
    clearSignature: false,
    clearVendor: true,
    parkFulfillment: true,
    stageLabel: 'Buyer Final Verify',
    portalPath: () => '/scm/buyer-final-verify',
  },
  awaiting_grn: {
    status: 'awaiting_grn',
    task: null,
    clearSignature: false,
    clearVendor: true,
    parkFulfillment: false,
    stageLabel: 'GRN',
    portalPath: () => '/grn',
  },
  vendor_acceptance: {
    status: 'sent_to_vendor',
    task: 'vendor',
    clearSignature: false,
    clearVendor: false,
    parkFulfillment: false,
    stageLabel: 'Vendor Acceptance',
    portalPath: () => '/requester/vendor-po-acceptance',
  },
  invoice_entry: {
    status: 'invoice_entry',
    task: null,
    clearSignature: false,
    clearVendor: false,
    parkFulfillment: false,
    stageLabel: 'Invoice Entry',
    portalPath: () => '/accounts/invoice-verification',
  },
};

async function parkPoFulfillment(db, poId) {
  await db.query(
    `UPDATE grn_headers SET status = 'rejected', updated_at = NOW()
     WHERE po_id = ? AND status <> 'rejected'`,
    [poId]
  );
  await db.query(
    `UPDATE invoices SET status = 'rejected', updated_at = NOW()
     WHERE po_id = ? AND status <> 'rejected'`,
    [poId]
  );
}

export async function adminMovePurchaseOrderStep(user, poId, stepKey, remarks) {
  if (user.role !== 'Super Admin') {
    throw new Error('Only Super Admin can move a PO to another step');
  }
  const step = ADMIN_PO_MOVE_BY_KEY[String(stepKey || '').trim()];
  if (!step) throw new Error('Select a step to move this PO to');
  const remarksText = String(remarks || '').trim();
  if (!remarksText) throw new Error('Remarks are required');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  if (row.status === 'paid' && step.status !== 'paid') {
    throw new Error('A paid PO cannot be moved. Payment is already recorded.');
  }

  const conn = await pool.getConnection();
  let signer = null;
  let verifyAssignee = null;
  try {
    await conn.beginTransaction();

    await conn.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE status = 'pending'
         AND task_type IN (
           'PO_APPROVAL', 'PO_VALUE_APPROVAL', 'PO_BUYER_VERIFY', 'PO_REVISION',
           'PO_VENDOR_ACCEPTANCE', 'RFQ_POST_APPROVAL'
         )
         AND (po_id = ? OR (? IS NOT NULL AND pr_id = ?))`,
      [poId, row.pr_id || null, row.pr_id || null]
    );

    const sets = ['status = ?', 'updated_at = NOW()', 'cancellation_reason = NULL', 'cancelled_by = NULL', 'cancelled_at = NULL'];
    const params = [step.status];
    if (step.clearSignature) {
      sets.push(
        'signed_pdf_path = NULL',
        'signer_id = NULL',
        'signature_name = NULL',
        'signature_image_path = NULL',
        'signature_image_data = NULL',
        'signer_comments = NULL',
        'signed_at = NULL',
        "value_approval_status = 'skipped'",
        'value_approval_level = 0'
      );
    }
    if (step.clearVendor) {
      sets.push(
        'vendor_acceptance_status = NULL',
        'vendor_acceptance_token = NULL',
        'vendor_acceptance_mode = NULL',
        'vendor_acceptance_remarks = NULL',
        'vendor_acceptance_file_name = NULL',
        'vendor_acceptance_file_path = NULL',
        'vendor_notified_at = NULL'
      );
    }
    if (step.task === 'vendor') {
      const token = row.vendor_acceptance_token || newVendorAcceptanceToken();
      sets.push("vendor_acceptance_status = 'pending'", 'vendor_acceptance_token = ?', 'vendor_notified_at = NULL');
      params.push(token);
    }
    params.push(poId);
    await conn.query(`UPDATE purchase_orders SET ${sets.join(', ')} WHERE id = ?`, params);

    if (step.parkFulfillment) {
      await parkPoFulfillment(conn, poId);
    }

    if (row.pr_id) {
      await conn.query(
        `UPDATE purchase_requests
         SET status = 'APPROVED', current_stage = 'PO_CREATED', updated_at = NOW()
         WHERE id = ?`,
        [row.pr_id]
      );
    }

    const due = new Date();
    due.setDate(due.getDate() + 2);
    const dueStr = due.toISOString().split('T')[0];

    if (step.task === 'revision') {
      await conn.query(
        `INSERT INTO workflow_tasks (pr_id, po_id, task_type, assigned_role, status, due_date)
         VALUES (?, ?, 'PO_REVISION', 'SCM Buyer', 'pending', ?)`,
        [row.pr_id || null, poId, dueStr]
      );
    } else if (step.task === 'sign') {
      if (row.pr_id) {
        signer = await insertScmManagerPoApprovalTask(conn, row.pr_id, dueStr, row.created_by);
        const [taskRows] = await conn.query(
          `SELECT id FROM workflow_tasks
           WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND status = 'pending'
           ORDER BY id DESC LIMIT 1`,
          [row.pr_id]
        );
        if (taskRows[0]?.id) {
          await conn.query(`UPDATE workflow_tasks SET po_id = ? WHERE id = ?`, [poId, taskRows[0].id]);
        }
      } else {
        signer = await resolvePoSignAssignee(row.created_by, conn);
        await conn.query(
          `INSERT INTO workflow_tasks
             (pr_id, po_id, task_type, assigned_role, assigned_user_id, status, due_date)
           VALUES (NULL, ?, 'PO_APPROVAL', 'SCM Manager', ?, 'pending', ?)`,
          [poId, signer?.id || null, dueStr]
        );
      }
    } else if (step.task === 'verify') {
      verifyAssignee = await resolveBuyerVerifyAssignee(row, conn);
      if (row.pr_id) {
        await insertScmBuyerVerifyTask(conn, row.pr_id, dueStr, verifyAssignee?.id || null);
        const [taskRows] = await conn.query(
          `SELECT id FROM workflow_tasks
           WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND status = 'pending'
           ORDER BY id DESC LIMIT 1`,
          [row.pr_id]
        );
        if (taskRows[0]?.id) {
          await conn.query(`UPDATE workflow_tasks SET po_id = ? WHERE id = ?`, [poId, taskRows[0].id]);
        }
      } else {
        await conn.query(
          `INSERT INTO workflow_tasks
             (pr_id, po_id, task_type, assigned_role, assigned_user_id, status, due_date)
           VALUES (NULL, ?, 'PO_BUYER_VERIFY', 'SCM Buyer', ?, 'pending', ?)`,
          [poId, verifyAssignee?.id || null, dueStr]
        );
      }
    } else if (step.task === 'vendor' && row.pr_id) {
      const [reqRows] = await conn.query(
        `SELECT requester_id FROM purchase_requests WHERE id = ? LIMIT 1`,
        [row.pr_id]
      );
      const requesterId = reqRows[0]?.requester_id ? Number(reqRows[0].requester_id) : null;
      if (requesterId) {
        await conn.query(
          `INSERT INTO workflow_tasks
             (pr_id, po_id, task_type, assigned_role, assigned_user_id, status, due_date)
           VALUES (?, ?, 'PO_VENDOR_ACCEPTANCE', 'Requester', ?, 'pending', ?)`,
          [row.pr_id, poId, requesterId, dueStr]
        );
      }
    }

    if (row.pr_id) {
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'ADMIN_PO_MOVE', ?, 'rework', ?)`,
        [
          row.pr_id,
          user.id,
          `[Admin moved PO to ${step.stageLabel}] ${remarksText}`,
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

  const updated = await getPurchaseOrderById(poId);
  try {
    let recipientEmails = [];
    let recipientName = 'Team';
    if (step.task === 'sign') {
      const resolved = signer || (await resolvePoSignRecipient(row));
      recipientEmails = resolved?.emails || (resolved?.email ? [resolved.email] : []);
      recipientName = resolved?.name || 'SCM Manager';
    } else if (step.task === 'verify' || step.task === 'revision') {
      recipientEmails = await getScmBuyerNotifyEmails();
      if (verifyAssignee?.email) recipientEmails.push(verifyAssignee.email);
      recipientName = verifyAssignee?.name || 'SCM Buyer';
    } else if (row.pr_id && (step.task === 'vendor' || stepKey === 'awaiting_grn')) {
      const requesterId = await getPoRequesterId(row);
      if (requesterId) {
        const [reqRows] = await pool.query(
          `SELECT email, name FROM users WHERE id = ? LIMIT 1`,
          [requesterId]
        );
        if (reqRows[0]?.email) {
          recipientEmails = [reqRows[0].email];
          recipientName = reqRows[0].name || 'Requester';
        }
      }
    }
    recipientEmails = [...new Set(recipientEmails.map((e) => String(e || '').trim()).filter(Boolean))];
    if (recipientEmails.length) {
      queuePoWorkflowNotification(updated, {
        action: 'assign',
        stageLabel: step.stageLabel,
        recipientEmails,
        recipientName,
        actorName: user.name,
        actorRole: user.role,
        remarks: remarksText,
        portalUrl: poPortalUrl(step.portalPath(poId)),
        ctaLabel: 'Open step',
      });
    }
  } catch (err) {
    console.warn('Admin PO move notify failed:', err.message);
  }

  return { po: updated, step: { key: stepKey, label: step.stageLabel } };
}

export async function cancelPurchaseOrder(user, poId, body = {}) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('You are not allowed to cancel purchase orders');
  }
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  if (row.status === 'cancelled') throw new Error('PO is already cancelled');
  if (row.status === 'paid') throw new Error('Paid PO cannot be cancelled');

  const reason = String(body.reason || body.remarks || '').trim();
  if (!reason) throw new Error('Cancellation reason is required');

  const incomingFiles = Array.isArray(body.attachments) ? body.attachments : [];
  const attachments = [];
  for (const item of incomingFiles) {
    const entry = item && typeof item === 'object' ? item : {};
    const saved = await savePoAttachmentAwaited(
      poId,
      'cancel',
      String(entry.fileName || entry.name || '').trim(),
      String(entry.fileData || entry.base64 || '').trim()
    );
    if (!saved.filePath) continue;
    attachments.push({
      fileName: saved.fileName,
      filePath: saved.filePath,
      uploadedAt: new Date().toISOString(),
    });
  }

  await pool.query(
    `UPDATE purchase_orders
     SET status = 'cancelled',
         cancellation_reason = ?,
         cancellation_attachments_json = ?,
         cancelled_by = ?,
         cancelled_at = NOW(),
         updated_at = NOW()
     WHERE id = ?`,
    [reason, JSON.stringify(attachments), user.id, poId]
  );

  if (row.pr_id) {
    await pool.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ?
         AND status = 'pending'
         AND task_type IN ('PO_APPROVAL', 'PO_BUYER_VERIFY', 'PO_REVISION', 'RFQ_POST_APPROVAL')`,
      [row.pr_id]
    );
    await pool.query(
      `UPDATE purchase_requests
       SET current_stage = 'PO_CANCELLED', updated_at = NOW()
       WHERE id = ?`,
      [row.pr_id]
    );
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_CANCELLED', ?, 'cancelled', ?)`,
      [row.pr_id, user.id, reason]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const parties = await resolvePoNotifyParties(row);
  queuePoWorkflowNotification(updated, {
    action: 'reject',
    stageLabel: 'PO Cancelled',
    recipientEmails: parties.emails,
    recipientName: parties.name || 'Team',
    actorName: user.name,
    actorRole: user.role,
    remarks: reason,
    portalUrl: poPortalUrl('/scm/track-po'),
    ctaLabel: 'Track PO',
  });
  return updated;
}

/** Restore a cancelled or rejected PO as an editable draft (keeps PO number + line items). */
export async function retrieveCancelledPurchaseOrder(user, poId) {
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('You are not allowed to retrieve this purchase order');
  }

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  if (row.status !== 'cancelled' && row.status !== 'rejected') {
    throw new Error('Only cancelled or rejected POs can be retrieved as draft');
  }
  const wasRejected = row.status === 'rejected';

  if (row.pr_id) {
    const [otherDraft] = await pool.query(
      `SELECT id, po_number FROM purchase_orders
       WHERE pr_id = ? AND status = 'draft' AND id <> ? LIMIT 1`,
      [row.pr_id, poId]
    );
    if (otherDraft.length) {
      throw new Error(
        `A draft PO already exists for this PR (${otherDraft[0].po_number}). Open that draft instead.`
      );
    }
    // RMC: multiple POs per PR allowed — do not block retrieve when another PO is in flight.
  }

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'draft',
       signed_pdf_path = NULL,
       signer_id = NULL,
       signature_name = NULL,
       signature_image_path = NULL,
       signer_comments = NULL,
       signed_at = NULL,
       pdf_path = NULL,
       cancellation_reason = NULL,
       cancellation_attachments_json = NULL,
       cancelled_by = NULL,
       cancelled_at = NULL,
       vendor_acceptance_status = NULL,
       vendor_acceptance_token = NULL,
       vendor_acceptance_mode = NULL,
       vendor_acceptance_remarks = NULL,
       vendor_acceptance_file_name = NULL,
       vendor_acceptance_file_path = NULL,
       created_by = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [user.id, poId]
  );

  if (row.pr_id) {
    await pool.query(
      `UPDATE purchase_requests
       SET status = 'APPROVED', current_stage = 'PO_CREATED', updated_at = NOW()
       WHERE id = ?`,
      [row.pr_id]
    );

    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 2);
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, status, due_date)
       VALUES (?, 'PO_REVISION', 'SCM Buyer', 'pending', ?)`,
      [row.pr_id, dueDate.toISOString().split('T')[0]]
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_RETRIEVED', ?, 'retrieved', ?)`,
      [
        row.pr_id,
        user.id,
        wasRejected
          ? `Rejected PO ${row.po_number} retrieved as draft for revision and resend`
          : `Cancelled PO ${row.po_number} retrieved as draft for revision`,
      ]
    );
  }

  return getPurchaseOrderById(poId);
}

export async function rejectPurchaseOrder(user, poId, remarks) {
  if (user.role !== 'SCM Manager') throw new Error('Only SCM Manager can reject purchase orders');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  if (rows[0].status !== 'pending_approval') throw new Error('PO is not pending approval');
  await assertPoSignActor(user, rows[0]);
  if (!remarks?.trim()) throw new Error('Rejection remarks are required');

  await pool.query(
    `UPDATE purchase_orders SET status = 'rejected', signer_comments = ?, updated_at = NOW() WHERE id = ?`,
    [remarks.trim(), poId]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'SCM Manager' AND status = 'pending'`,
    [rows[0].pr_id]
  );

  if (rows[0].pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_REJECTED', ?, 'reject', ?)`,
      [rows[0].pr_id, user.id, remarks.trim()]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const parties = await resolvePoNotifyParties(rows[0]);
  const buyer = await resolveScmBuyerUser();
  const recipientEmails = [
    ...new Set([...parties.emails, ...(buyer?.email ? [buyer.email] : [])]),
  ];
  queuePoWorkflowNotification(updated, {
    action: 'reject',
    stageLabel: 'SCM Manager PO Approval — Rejected',
    recipientEmails,
    recipientName: parties.name || buyer?.name || 'Team',
    actorName: user.name,
    actorRole: user.role,
    remarks: remarks.trim(),
    portalUrl: poPortalUrl('/scm/track-po'),
    ctaLabel: 'Track PO',
  });

  queueApproverActionConfirmationForUser(updated, user, 'reject', {
    remarks: remarks.trim(),
    approverRole: user.role,
  });

  return updated;
}

export async function updatePurchaseOrder(user, poId, body) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const existing = rows[0];
  const { isPoSignedOff } = await import('./poAmendmentService.js');
  const signedOff = isPoSignedOff(existing);
  const isAmendment = Boolean(body?.amendment);
  if (signedOff && !isAmendment) {
    throw new Error('This PO is signed. Use Amendment to record any correction.');
  }
  if (isAmendment && !signedOff) {
    throw new Error('Amendment is available only after PO sign-off');
  }

  const canManagerEdit = user.role === 'SCM Manager' && existing.status === 'pending_approval';
  const canBuyerEdit = user.role === 'SCM Buyer' && existing.status === 'pending_buyer_verify';
  // Draft after admin/manager send-back (or first create): Save → SCM Manager Rajeev for sign
  const wantsManagerResubmit =
    Boolean(body?.resubmitForApproval) ||
    (existing.status === 'draft' && !Boolean(body?.adminEdit) && !Boolean(body?.saveAsDraft));
  const canBuyerRevise =
    wantsManagerResubmit &&
    existing.status === 'draft' &&
    ['SCM Buyer', 'Super Admin', 'SCM Manager'].includes(user.role);
  const canRequesterRevise =
    wantsManagerResubmit &&
    existing.status === 'draft' &&
    user.role === 'Requester' &&
    (await requesterOwnsDraftPo(user, existing));
  // Requester Save Draft on their functional Create PO (keep status draft)
  const canRequesterSaveDraft =
    existing.status === 'draft' &&
    Boolean(body?.saveAsDraft) &&
    user.role === 'Requester' &&
    (await requesterOwnsDraftPo(user, existing));
  // Track PO / admin correction: edit existing PO without changing workflow status
  const canAdminEdit =
    existing.status !== 'cancelled' &&
    (user.role === 'Super Admin' || user.role === 'SCM Manager' || user.role === 'SCM Buyer');
  const canAmendSignedPo =
    isAmendment &&
    signedOff &&
    existing.status !== 'cancelled' &&
    existing.status !== 'rejected' &&
    (user.role === 'Super Admin' || user.role === 'SCM Manager' || user.role === 'SCM Buyer');
  if (
    !canManagerEdit &&
    !canBuyerEdit &&
    !canBuyerRevise &&
    !canRequesterRevise &&
    !canRequesterSaveDraft &&
    !canAdminEdit &&
    !canAmendSignedPo
  ) {
    throw new Error('You are not allowed to edit this purchase order');
  }
  const forceAdminContentEdit =
    Boolean(body?.adminEdit) && existing.status !== 'draft' && existing.status !== 'cancelled';
  // Prefer workflow-aware paths when they apply; otherwise treat as admin content edit
  const isAdminContentEdit =
    forceAdminContentEdit ||
    (canAdminEdit &&
      !canManagerEdit &&
      !canBuyerEdit &&
      !canBuyerRevise &&
      !canRequesterRevise &&
      !canRequesterSaveDraft);

  const draft = existing.pr_id
    ? await resolvePoDraftContent(existing.pr_id, {
        ...body,
        vendorId: body.vendorId || existing.vendor_id || undefined,
        poNumber: normalizeRequestedPoNumber(body.poNumber) || existing.po_number,
        poDate: body.poDate || body.po_date || formatDate(existing.po_date) || formatDate(existing.created_at),
        currency: body.currency ?? existing.currency,
        terms: body.terms ?? body.termsClauses,
        annexure: body.annexure ?? body.annexureClauses,
        annexureIiHtml: body.annexureIiHtml ?? existing.annexure_ii_html ?? '',
        annexureIiRows: body.annexureIiRows ?? parseAnnexureIi(body.annexureIiHtml ?? existing.annexure_ii_html),
      })
    : await resolveManualPoDraftContent({
        ...body,
        vendorId: body.vendorId || existing.vendor_id || undefined,
        poNumber: normalizeRequestedPoNumber(body.poNumber) || existing.po_number,
        poDate: body.poDate || body.po_date || formatDate(existing.po_date) || formatDate(existing.created_at),
        vendorName: body.vendorName || existing.vendor_name,
        vendorEmail: body.vendorEmail || existing.vendor_email,
        currency: body.currency ?? existing.currency,
        terms: body.terms ?? body.termsClauses,
        annexure: body.annexure ?? body.annexureClauses,
        annexureIiHtml: body.annexureIiHtml ?? existing.annexure_ii_html ?? '',
        annexureIiRows: body.annexureIiRows ?? parseAnnexureIi(body.annexureIiHtml ?? existing.annexure_ii_html),
      });

  const {
    lineItems,
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms,
    incoterms,
    specialInstructions,
    gstPercentage,
    poType: normalizedPoType,
    letterheadHeader: resolvedLetterhead,
    letterheadId: resolvedLetterheadId,
    entity: resolvedEntity,
    headerLogo: resolvedHeaderLogo,
    footerLogo: resolvedFooterLogo,
    termsClauses: resolvedTerms,
    annexureClauses: resolvedAnnexure,
    annexureIiHtml: resolvedAnnexureIiHtml,
    poTermsDetails: resolvedPoTermsDetails,
    currency: resolvedCurrency,
    subtotal,
    taxAmount,
    grandTotal,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

  const submittingDraft =
    wantsManagerResubmit &&
    String(existing.status) === 'draft' &&
    !body?.saveAsDraft &&
    !Boolean(body?.skipApproval || body?.legacyImport || body?.oldPoImport);
  if (submittingDraft) {
    await assertVendorHasDocument({
      vendorId: draft.vendorId || body.vendorId || existing.vendor_id,
      vendorName: body.vendorName || existing.vendor_name,
      vendorEmail: body.vendorEmail || existing.vendor_email,
      vendorGst: body.vendorGst || body.vendorGstNumber,
    });
  }

  const changeSummary =
    body.changeSummary?.trim() ||
    (isAdminContentEdit
      ? `PO updated by ${user.role || 'admin'} from Track PO`
      : canRequesterRevise
        ? 'PO revised by Requester — resubmitted for sign'
        : canBuyerRevise
          ? 'PO revised by SCM Buyer after manager send-back — resubmitted for sign'
          : canBuyerEdit
            ? 'PO updated by SCM Buyer during final verify'
            : 'PO updated by SCM Manager before approval');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await persistPoVendorId(conn, poId, draft.vendorId);

    const referencePoNumber =
      body.referencePoNumber !== undefined
        ? body.referencePoNumber?.trim() || null
        : existing.reference_po_number;

    const purchaseTypeForNumber = normalizePurchaseType(body.purchaseType || existing.purchase_type);
    const docLabelForNumber = purchaseTypeLabel(purchaseTypeForNumber);

    // When buyer/requester sends draft → SCM Manager, assign official PO/WO number (draft placeholders only)
    let nextPoNumber;
    if (canBuyerRevise || canRequesterRevise) {
      const formOfficial = normalizeRequestedPoNumber(body.poNumber || body.existingPoNumber);
      const preferFormOfficial =
        formOfficial && !isDraftPlaceholderPoNumber(formOfficial) ? formOfficial : null;
      nextPoNumber = await assignOfficialPoNumberIfNeeded({
        poId,
        entityId: existing.entity_id || (await resolveEntityIdFromPoBody(body, existing)),
        purchaseType: purchaseTypeForNumber,
        currentPoNumber: existing.po_number,
        requested:
          body.skipApproval || body.legacyImport || body.oldPoImport
            ? body.poNumber || body.existingPoNumber
            : preferFormOfficial,
        connection: conn,
        docLabel: docLabelForNumber,
      });
    } else {
      nextPoNumber = await resolvePersistedPoNumber({
        requested: body.poNumber || body.existingPoNumber,
        existingNumber: existing.po_number,
        entityId: existing.entity_id,
        purchaseType: purchaseTypeForNumber,
        excludeId: poId,
        connection: conn,
        docLabel: docLabelForNumber,
      });
    }

    await conn.query(
      `UPDATE purchase_orders SET
        po_number = ?,
        reference_po_number = ?,
        delivery_address = ?, expected_delivery_date = ?, po_date = ?, payment_terms = ?, incoterms = ?,
        special_instructions = ?, po_type = ?, letterhead_header = ?, letterhead_id = ?, entity_id = ?, entity = ?,
        header_logo = ?, footer_logo = ?, terms_clauses = ?,
        annexure_clauses = ?, annexure_ii_html = ?, po_terms_details = ?, gst_percentage = ?, currency = ?, subtotal = ?, tax_amount = ?, grand_total = ?,
        updated_at = NOW()
       WHERE id = ?`,
      [
        nextPoNumber,
        referencePoNumber,
        deliveryAddress,
        expectedDeliveryDate,
        poDate,
        paymentTerms,
        incoterms,
        specialInstructions,
        normalizedPoType,
        resolvedLetterhead,
        resolvedLetterheadId || null,
        (await resolveEntityIdFromPoBody(body, existing)) || existing.entity_id || null,
        resolvedEntity || '',
        resolvedHeaderLogo || '',
        resolvedFooterLogo || '',
        JSON.stringify(resolvedTerms),
        JSON.stringify(resolvedAnnexure),
        resolvedAnnexureIiHtml || '',
        JSON.stringify(resolvedPoTermsDetails || EMPTY_PO_TERMS_DETAILS),
        gstPercentage,
        resolvedCurrency || normalizeCurrency(existing.currency),
        subtotal,
        taxAmount,
        grandTotal,
        poId,
      ]
    );

    if (existing.pr_id) {
      await assertPrLineQtyNotExceeded(existing.pr_id, lineItems, poId);
    }
    await conn.query(`DELETE FROM po_line_items WHERE po_id = ?`, [poId]);
    for (const item of lineItems) {
      const total = lineItemTotal(item.quantity, item.unitPrice);
      const taxPercentage = Math.min(100, Math.max(0, Number(item.taxPercentage) || 0));
      const itemName = String(item.itemName || item.name || '').trim();
      const description = String(item.description || itemName || '').trim() || '(no description)';
      await conn.query(
        `INSERT INTO po_line_items (po_id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [poId, '', itemName || null, description, item.quantity, normalizeUnit(item.unit || item.uom), item.unitPrice, 0, taxPercentage, total]
      );
    }

    if (existing.pr_id) {
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'PO_UPDATED', ?, 'updated', ?)`,
        [existing.pr_id, user.id, changeSummary]
      );
    }

    // Keep / refresh manual vendor comparison on update (Create PO / send-back revise)
    if (!existing.pr_id) {
      const manualContextInput = normalizeManualContextInput(body);
      const hasIncomingComparison =
        manualContextInput.comparisonRounds.length > 0 ||
        manualContextInput.vendorQuotes.length > 0 ||
        Boolean(manualContextInput.prDetails?.title) ||
        Boolean(body.manualPrDetails) ||
        body.selectedEntityId != null ||
        body.entityId != null;
      if (hasIncomingComparison) {
        const existingCtx = parseManualContextJson(existing.manual_context_json);
        const roundsToStore = manualContextInput.comparisonRounds.length
          ? manualContextInput.comparisonRounds
          : manualContextInput.vendorQuotes.length
            ? [
                {
                  round: 1,
                  label: 'Round 1',
                  notes: '',
                  vendorQuotes: manualContextInput.vendorQuotes,
                },
              ]
            : existingCtx.comparisonRounds || [];
        const storedComparisonRounds = roundsToStore.length
          ? await persistManualComparisonRounds(poId, roundsToStore)
          : [];
        const storedVendorQuotes = storedComparisonRounds.flatMap((r) => r.vendorQuotes || []);
        const manualContextJson = JSON.stringify({
          prDetails:
            body.manualPrDetails || manualContextInput.prDetails?.title
              ? manualContextInput.prDetails
              : existingCtx.prDetails || manualContextInput.prDetails,
          comparisonRounds: storedComparisonRounds,
          vendorQuotes: storedVendorQuotes,
          selectedEntityId:
            manualContextInput.selectedEntityId ||
            existingCtx.selectedEntityId ||
            Number(existing.entity_id) ||
            null,
        });
        await conn.query(`UPDATE purchase_orders SET manual_context_json = ? WHERE id = ?`, [
          manualContextJson,
          poId,
        ]);
      }
    }

    if (canBuyerRevise || canRequesterRevise) {
      if (existing.pr_id) {
        await assertPrLineQtyNotExceeded(existing.pr_id, lineItems, poId);
        await conn.query(
          `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
           WHERE pr_id = ? AND task_type IN ('PO_REVISION', 'PO_APPROVAL', 'PO_VALUE_APPROVAL', 'RFQ_POST_APPROVAL')
             AND status = 'pending'
             AND (po_id IS NULL OR po_id = 0 OR po_id = ?)`,
          [existing.pr_id, poId]
        );
        let category = normalizePoReleaseCategory(
          body.poReleaseCategory || body.po_release_category || existing.po_release_category
        );
        if (!category) {
          try {
            const pr = await getPurchaseRequestById(existing.pr_id);
            category = normalizePoReleaseCategory(
              pr?.poReleaseCategory || pr?.po_release_category,
              pr?.requestType
            );
          } catch {
            category = '';
          }
        }
        await startPoApprovalRouting(conn, {
          poId,
          prId: existing.pr_id,
          createdByUserId: existing.created_by || user.id,
          categoryCode: category,
          amountExGst: poAmountExGst({
            subtotal,
            tax_amount: taxAmount,
            grand_total: grandTotal,
          }),
        });
      } else {
        await startPoApprovalRouting(conn, {
          poId,
          prId: null,
          createdByUserId: existing.created_by || user.id,
          categoryCode: '',
          amountExGst: poAmountExGst({
            subtotal,
            tax_amount: taxAmount,
            grand_total: grandTotal,
          }),
        });
      }
      if (!existing.pr_id && existing.manual_context_json) {
        // Clear send-back marker on manual PO after resubmit to Rajeev
        try {
          const ctx =
            typeof existing.manual_context_json === 'string'
              ? JSON.parse(existing.manual_context_json)
              : existing.manual_context_json || {};
          if (ctx && (ctx.sentBackAt || ctx.sentBackRemarks)) {
            const nextCtx = { ...ctx };
            delete nextCtx.sentBackAt;
            delete nextCtx.sentBackRemarks;
            delete nextCtx.sentBackBy;
            await conn.query(`UPDATE purchase_orders SET manual_context_json = ? WHERE id = ?`, [
              JSON.stringify(nextCtx),
              poId,
            ]);
          }
        } catch {
          /* non-fatal */
        }
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const updatedPo = await getPurchaseOrderById(poId);

  // Buyer edits after Manager sign, or admin Track PO edits of signed POs: refresh signed PDF
  const shouldRefreshSignedPdf =
    (canBuyerEdit || isAdminContentEdit || isAmendment) &&
    (existing.signed_at || existing.signature_image_path || existing.signature_image_data);
  if (shouldRefreshSignedPdf) {
    const nextRevisionNo = isAmendment ? (Number(existing.revision_no) || 0) + 1 : Number(existing.revision_no) || 0;
    const signedFileName = isAmendment
      ? `${updatedPo.poNumber}_R${nextRevisionNo}_signed.pdf`
      : `${updatedPo.poNumber}_signed.pdf`;
    const { fileName } = await generatePoPdf(updatedPo, {
      fileName: signedFileName,
      signed: true,
      signature: buildSignatureRenderOptions({
        ...updatedPo,
        signatureName: existing.signature_name || updatedPo.signatureName,
        signatureImagePath: existing.signature_image_path,
        signatureImageData: existing.signature_image_data,
        signatureDsc: updatedPo.signatureDsc || parseSignatureDsc(existing.signature_dsc_json),
        signerComments: existing.signer_comments,
        signedAt: updatedPo.signedAt || existing.signed_at,
        signedPdfPath: existing.signed_pdf_path,
      }),
    });
    await pool.query(
      `UPDATE purchase_orders SET pdf_path = ?, signed_pdf_path = ?, updated_at = NOW() WHERE id = ?`,
      [fileName, fileName, poId]
    );
    updatedPo.pdfPath = fileName;
    updatedPo.signedPdfPath = fileName;
  } else {
    const { fileName } = await generatePoPdf(updatedPo, { fileName: `${updatedPo.poNumber}_draft.pdf` });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    updatedPo.pdfPath = fileName;
  }

  if (canBuyerRevise || canRequesterRevise) {
    const signer = await resolvePoSignRecipient(updatedPo);
    const approverEmails = signer.emails;
    const approverName = signer.name;
    if (approverEmails.length) {
      const attachments = await poPdfMailAttachment(updatedPo).catch(() => undefined);
      queuePoWorkflowNotification(updatedPo, {
        action: 'assign',
        stageLabel: 'SCM Manager PO Approval',
        recipientEmails: approverEmails,
        recipientName: approverName,
        actorName: user.name,
        actorRole: user.role,
        remarks:
          body?.resubmitForApproval || body?.changeSummary
            ? `Revised after send-back — sent to ${approverName} for PO sign`
            : `PO submitted by ${user.name || user.role || 'user'} to ${approverName} for sign`,
        portalUrl: poPortalUrl(`/scm/po-approval?poId=${poId}`),
        ctaLabel: 'Open PO Approval',
        attachments,
      });
    }
  }

  return updatedPo;
}

async function getPoRequesterId(poRow) {
  const prId = Number(poRow?.pr_id ?? poRow?.prId ?? 0);
  if (!prId) return null;
  const [rows] = await pool.query(`SELECT requester_id FROM purchase_requests WHERE id = ? LIMIT 1`, [prId]);
  return rows[0]?.requester_id ? Number(rows[0].requester_id) : null;
}

export async function assertVendorAcceptanceActor(user, poRow) {
  if (!user?.id) throw new Error('Unauthorized');
  if (user.role === 'Super Admin' || user.role === 'SCM Manager') return;
  if (user.role === 'SCM Buyer' && canEditAnyScmPurchaseOrder(user)) return;

  const requesterId = await getPoRequesterId(poRow);
  if (requesterId && user.role === 'Requester') {
    if (requesterId === user.id) return;
    throw new Error('This vendor acceptance task is assigned to another requester');
  }

  if (user.role === 'SCM Buyer') {
    const prId = Number(poRow?.pr_id ?? poRow?.prId ?? 0);
    if (!prId && Number(poRow?.created_by) === user.id) return;
    throw new Error('Vendor acceptance is assigned to the PR requester');
  }

  throw new Error('Unauthorized');
}

async function upsertVendorAcceptanceTask(prId, requesterId) {
  if (!prId || !requesterId) return;
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  const dueStr = dueDate.toISOString().split('T')[0];

  const [existing] = await pool.query(
    `SELECT id FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'PO_VENDOR_ACCEPTANCE' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [prId]
  );

  if (existing.length) {
    await pool.query(
      `UPDATE workflow_tasks
       SET assigned_role = 'Requester', assigned_user_id = ?, due_date = ?
       WHERE id = ?`,
      [requesterId, dueStr, existing[0].id]
    );
    return;
  }

  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PO_VENDOR_ACCEPTANCE', 'Requester', ?, 'pending', ?)`,
    [prId, requesterId, dueStr]
  );
}

async function completeVendorAcceptanceTask(prId) {
  if (!prId) return;
  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_VENDOR_ACCEPTANCE' AND status = 'pending'`,
    [prId]
  );
}

function isWorkOrderPo(row) {
  return String(row?.purchase_type || row?.purchaseType || 'purchase_order') === 'work_order';
}

function resolveStatusAfterVendorAcceptance(poRow, acceptanceStatus) {
  if (!['accepted', 'partial'].includes(acceptanceStatus)) return poRow.status;
  if (isWorkOrderPo(poRow)) return 'invoice_entry';
  if (
    ['invoice_entry', 'pending_accounts_approval', 'approved_for_payment', 'paid'].includes(
      poRow.status
    )
  ) {
    return poRow.status;
  }
  return 'awaiting_grn';
}

/** After GRN + invoice upload on a PO, open vendor acceptance for the requester. */
export async function openVendorAcceptanceStageForPo(poId) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) return null;
  const row = rows[0];
  if (isWorkOrderPo(row)) return null;
  const pt = String(row.purchase_type || '').toLowerCase();
  if (pt === 'sass' || pt === 'saas' || pt === 'cloud_subscription') return null;
  const vaStatus = row.vendor_acceptance_status;
  if (vaStatus && vaStatus !== 'pending') return null;

  const token = row.vendor_acceptance_token || newVendorAcceptanceToken();
  await pool.query(
    `UPDATE purchase_orders SET
       status = 'sent_to_vendor',
       vendor_acceptance_status = 'pending',
       vendor_acceptance_token = ?,
       vendor_notified_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [token, poId]
  );

  if (row.pr_id) {
    const requesterId = await getPoRequesterId(row);
    if (requesterId) {
      await upsertVendorAcceptanceTask(row.pr_id, requesterId);
      try {
        const updated = await getPurchaseOrderById(poId);
        const [reqRows] = await pool.query(
          `SELECT u.email, u.name FROM users u WHERE u.id = ? LIMIT 1`,
          [requesterId]
        );
        const reqUser = reqRows[0];
        if (reqUser?.email) {
          queuePoWorkflowNotification(updated, {
            action: 'assign',
            stageLabel: 'Vendor PO Acceptance',
            recipientEmails: [reqUser.email],
            recipientName: reqUser.name || updated.requester || 'Requester',
            actorName: 'System',
            actorRole: 'System',
            remarks: 'Invoice uploaded — record vendor PO acceptance',
            portalUrl: poPortalUrl('/requester/vendor-po-acceptance'),
            ctaLabel: 'Open Vendor Acceptance',
            bccOps: false,
            notifyWhatsApp: false,
          });
        }
      } catch (err) {
        console.warn('Vendor acceptance open notify failed:', err.message);
      }
    }
  }

  return getPurchaseOrderById(poId);
}

/** Backfill / reassign pending vendor acceptance tasks to PR requesters. */
export async function reassignVendorAcceptanceTasksToRequesters() {
  const [rows] = await pool.query(
    `SELECT po.id AS po_id, po.pr_id, pr.requester_id
     FROM purchase_orders po
     JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE po.status = 'sent_to_vendor'
       AND COALESCE(po.vendor_acceptance_status, 'pending') = 'pending'
       AND pr.requester_id IS NOT NULL`
  );
  let updated = 0;
  for (const row of rows) {
    await upsertVendorAcceptanceTask(row.pr_id, row.requester_id);
    updated += 1;
  }
  return { updated };
}

export async function listVendorAcceptancePOs(user) {
  if (
    user.role !== 'Requester' &&
    user.role !== 'SCM Buyer' &&
    user.role !== 'SCM Manager' &&
    user.role !== 'Super Admin'
  ) {
    throw new Error('Unauthorized');
  }

  let sql = `
    SELECT po.* FROM purchase_orders po
    LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
    WHERE po.status = 'sent_to_vendor'
  `;
  const params = [];
  if (user.role === 'Requester') {
    sql += ` AND pr.requester_id = ?`;
    params.push(user.id);
  } else if (user.role === 'SCM Buyer' && !canEditAnyScmPurchaseOrder(user)) {
    sql += ` AND (pr.requester_id IS NOT NULL OR po.created_by = ?)`;
    params.push(user.id);
  }
  sql += ` ORDER BY
    CASE COALESCE(po.vendor_acceptance_status, 'pending')
      WHEN 'pending' THEN 0
      WHEN 'partial' THEN 1
      WHEN 'accepted' THEN 2
      WHEN 'rejected' THEN 3
      ELSE 4
    END,
    po.updated_at DESC`;

  const [rows] = await pool.query(sql, params);
  return Promise.all(rows.map(enrichPO));
}

async function assertVendorAcceptancePending(poId) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  if (row.status !== 'sent_to_vendor') {
    throw new Error('PO is not in vendor acceptance stage');
  }
  if (row.vendor_acceptance_status && row.vendor_acceptance_status !== 'pending') {
    throw new Error('Vendor acceptance already recorded for this PO');
  }
  return row;
}

export async function sendVendorAcceptanceMail(user, poId) {
  if (!['Requester', 'SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const row = await assertVendorAcceptancePending(poId);
  await assertVendorAcceptanceActor(user, row);
  const token = row.vendor_acceptance_token || newVendorAcceptanceToken();

  await pool.query(
    `UPDATE purchase_orders SET
       vendor_acceptance_token = ?,
       vendor_acceptance_mode = 'email',
       vendor_acceptance_status = 'pending',
       vendor_notified_at = NOW(),
       updated_at = NOW()
     WHERE id = ?`,
    [token, poId]
  );

  const updatedPo = await getPurchaseOrderById(poId);
  const pdfFile = updatedPo.signedPdfPath || updatedPo.pdfPath;
  const pdfPath = pdfFile ? path.join(PO_UPLOAD_DIR, pdfFile) : null;
  const base = (process.env.APP_URL || process.env.CORS_ORIGIN || 'http://localhost:3000').replace(
    /\/$/,
    ''
  );
  const acceptUrl = `${base}/vendor/po-accept/${token}`;

  await sendPoVendorNotification(updatedPo, {
    signerName: updatedPo.signatureName || 'SCM Manager',
    signerComments: updatedPo.signerComments || '',
    ccEmails: [],
    pdfPath,
    portalUrl: acceptUrl,
  });

  if (updatedPo.prId) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_VENDOR_MAIL', ?, 'notified', ?)`,
      [
        updatedPo.prId,
        user.id,
        `Vendor acceptance mail sent to ${updatedPo.vendorEmail}`,
      ]
    );
  }

  return updatedPo;
}

export async function submitManualVendorAcceptance(user, poId, body = {}) {
  if (!['Requester', 'SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role)) {
    throw new Error('Unauthorized');
  }

  const row = await assertVendorAcceptancePending(poId);
  await assertVendorAcceptanceActor(user, row);
  const action = String(body.action || 'accept').toLowerCase();
  const statusMap = {
    accept: 'accepted',
    accepted: 'accepted',
    reject: 'rejected',
    rejected: 'rejected',
    partial: 'partial',
  };
  const acceptanceStatus = statusMap[action];
  if (!acceptanceStatus) throw new Error('Invalid action. Use accept, reject, or partial');

  const remarks = String(body.remarks || '').trim();
  if (!remarks) throw new Error('Remarks are required');

  const fileInfo = await saveVendorAcceptanceFile(poId, body.fileName, body.fileData);
  if (acceptanceStatus === 'accepted' && !fileInfo.filePath) {
    throw new Error('Please upload the vendor acceptance / signed document');
  }

  const deliveryDate = body.deliveryDate || body.deliveryConfirmedDate || null;
  const nextStatus = resolveStatusAfterVendorAcceptance(row, acceptanceStatus);

  await pool.query(
    `UPDATE purchase_orders SET
       vendor_acceptance_mode = 'manual',
       vendor_acceptance_status = ?,
       vendor_acceptance_remarks = ?,
       vendor_acceptance_file_name = COALESCE(?, vendor_acceptance_file_name),
       vendor_acceptance_file_path = COALESCE(?, vendor_acceptance_file_path),
       vendor_delivery_confirmed_date = ?,
       vendor_accepted_at = NOW(),
       status = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [
      acceptanceStatus,
      remarks,
      fileInfo.fileName,
      fileInfo.filePath,
      deliveryDate || null,
      nextStatus,
      poId,
    ]
  );

  if (row.pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_VENDOR_ACCEPTANCE', ?, ?, ?)`,
      [
        row.pr_id,
        user.id,
        acceptanceStatus,
        `Manual vendor acceptance (${acceptanceStatus}) by ${user.name || user.role}: ${remarks}`,
      ]
    );
    await completeVendorAcceptanceTask(row.pr_id);
  }

  return getPurchaseOrderById(poId);
}

export async function getVendorAcceptanceByToken(token) {
  const clean = String(token || '').trim();
  if (!clean) throw new Error('Invalid acceptance link');

  const [rows] = await pool.query(
    `SELECT * FROM purchase_orders WHERE vendor_acceptance_token = ? LIMIT 1`,
    [clean]
  );
  if (!rows.length) throw new Error('Acceptance link is invalid or expired');

  const po = await enrichPO(rows[0]);
  return {
    poNumber: po.poNumber,
    prNumber: po.prNumber,
    prTitle: po.prTitle,
    vendorName: po.vendorName,
    vendorEmail: po.vendorEmail,
    grandTotal: po.grandTotal,
    expectedDeliveryDate: po.expectedDeliveryDate,
    paymentTerms: po.paymentTerms,
    status: po.status,
    vendorAcceptanceStatus: po.vendorAcceptanceStatus || 'pending',
    canRespond: !po.vendorAcceptanceStatus || po.vendorAcceptanceStatus === 'pending',
    lineItems: po.lineItems,
    hasSignedPdf: Boolean(po.signedPdfPath || po.pdfPath),
  };
}

export async function submitVendorAcceptanceByToken(token, body = {}) {
  const clean = String(token || '').trim();
  const [rows] = await pool.query(
    `SELECT * FROM purchase_orders WHERE vendor_acceptance_token = ? LIMIT 1`,
    [clean]
  );
  if (!rows.length) throw new Error('Acceptance link is invalid or expired');

  const row = rows[0];
  if (row.status !== 'sent_to_vendor') throw new Error('PO is not awaiting vendor acceptance');
  if (row.vendor_acceptance_status && row.vendor_acceptance_status !== 'pending') {
    throw new Error('You have already responded to this purchase order');
  }

  const action = String(body.action || 'accept').toLowerCase();
  const statusMap = {
    accept: 'accepted',
    accepted: 'accepted',
    reject: 'rejected',
    rejected: 'rejected',
    partial: 'partial',
  };
  const acceptanceStatus = statusMap[action];
  if (!acceptanceStatus) throw new Error('Invalid action');

  const remarks = String(body.remarks || '').trim();
  if (!remarks) throw new Error('Remarks are required');

  const fileInfo = await saveVendorAcceptanceFile(row.id, body.fileName, body.fileData);
  if (acceptanceStatus !== 'rejected' && !fileInfo.filePath) {
    throw new Error('Please upload the signed / acceptance document');
  }

  const deliveryDate = body.deliveryDate || body.deliveryConfirmedDate || null;
  const nextStatus = resolveStatusAfterVendorAcceptance(row, acceptanceStatus);

  await pool.query(
    `UPDATE purchase_orders SET
       vendor_acceptance_mode = 'email',
       vendor_acceptance_status = ?,
       vendor_acceptance_remarks = ?,
       vendor_acceptance_file_name = COALESCE(?, vendor_acceptance_file_name),
       vendor_acceptance_file_path = COALESCE(?, vendor_acceptance_file_path),
       vendor_delivery_confirmed_date = ?,
       vendor_accepted_at = NOW(),
       status = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [
      acceptanceStatus,
      remarks,
      fileInfo.fileName,
      fileInfo.filePath,
      deliveryDate || null,
      nextStatus,
      row.id,
    ]
  );

  if (row.pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_VENDOR_ACCEPTANCE', NULL, ?, ?)`,
      [row.pr_id, acceptanceStatus, `Vendor response via email link: ${remarks}`]
    );
    await completeVendorAcceptanceTask(row.pr_id);
  }

  return getVendorAcceptanceByToken(clean);
}

export async function resolveVendorAcceptanceFile(poRowOrPath) {
  const po = typeof poRowOrPath === 'string' ? null : poRowOrPath || {};
  const filePath =
    typeof poRowOrPath === 'string'
      ? poRowOrPath
      : po.vendor_acceptance_file_path || po.vendorAcceptanceFilePath || '';
  const origName = String(
    po?.vendor_acceptance_file_name || po?.vendorAcceptanceFileName || ''
  )
    .replace(/\\/g, '/')
    .trim();
  const origBase = origName ? path.basename(origName) : '';
  const poId = Number(po?.id || po?.poId) || 0;
  const stored = String(filePath || '').replace(/\\/g, '/').trim();
  const baseName = stored ? path.basename(stored) : origBase;

  if (!stored && !origBase && !poId) throw new Error('Acceptance file not found');

  const diskCandidates = [];
  if (stored && path.isAbsolute(filePath || stored)) diskCandidates.push(filePath || stored);
  for (const dir of poUploadSearchDirs()) {
    if (stored) {
      diskCandidates.push(path.join(dir, stored));
      if (baseName) diskCandidates.push(path.join(dir, baseName));
    }
    if (origBase) diskCandidates.push(path.join(dir, origBase));
    if (poId && fs.existsSync(dir)) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (String(name).startsWith(`po-${poId}-vendor-acceptance-`)) {
            diskCandidates.push(path.join(dir, name));
          }
        }
      } catch {
        /* ignore unreadable dirs */
      }
    }
  }

  for (const fullPath of uniquePaths(diskCandidates)) {
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        return { fullPath, fileName: origBase || path.basename(fullPath), buffer: null };
      }
    } catch {
      /* ignore */
    }
  }

  if (gcsEnabled()) {
    const keys = uniquePaths([
      stored.startsWith('purchase-orders/') ? stored : '',
      stored ? `purchase-orders/${baseName}` : '',
      stored ? `purchase-orders/${stored.replace(/^\/+/, '')}` : '',
      origBase ? `purchase-orders/${origBase}` : '',
      stored,
      baseName,
      origBase,
    ]);
    for (const key of keys) {
      const buf = await downloadFromGcs(key);
      if (buf?.length) {
        return { buffer: buf, fileName: origBase || baseName || 'vendor-acceptance.pdf', fullPath: null };
      }
    }

    if (poId) {
      const prefixes = [
        `purchase-orders/po-${poId}-vendor-acceptance-`,
        `po-${poId}-vendor-acceptance-`,
        `vendor-acceptance/po-${poId}-`,
      ];
      for (const prefix of prefixes) {
        const listed = (await listGcsKeys(prefix, 30)).sort();
        const pick = listed[listed.length - 1];
        if (!pick) continue;
        const buf = await downloadFromGcs(pick);
        if (buf?.length) {
          return {
            buffer: buf,
            fileName: origBase || path.basename(pick),
            fullPath: null,
          };
        }
      }
    }
  }

  throw new Error('Acceptance file missing on server');
}

/**
 * Serve a manual Create PO quotation attachment (disk or GCS).
 * storedName must belong to this PO's manual_context_json.
 */
export async function resolveManualQuoteAttachment(poId, storedName) {
  const id = Number(poId);
  const requested = path.basename(String(storedName || '').trim());
  if (!id || !requested) throw new Error('Quotation file not found');
  if (!requested.startsWith(`po-${id}-`)) {
    throw new Error('Quotation file does not belong to this PO');
  }

  const po = await getPurchaseOrderById(id);
  if (!po) throw new Error('PO not found');

  const ctx = po.manualContext || parseManualContextJson(null);
  const allFiles = [];
  for (const round of ctx.comparisonRounds || []) {
    for (const q of round.vendorQuotes || []) {
      for (const f of q.files || []) {
        const sn = path.basename(String(f.storedName || f.filePath || '').trim());
        if (sn) allFiles.push({ storedName: sn, fileName: String(f.fileName || sn) });
      }
    }
  }
  for (const q of ctx.vendorQuotes || []) {
    for (const f of q.files || []) {
      const sn = path.basename(String(f.storedName || f.filePath || '').trim());
      if (sn) allFiles.push({ storedName: sn, fileName: String(f.fileName || sn) });
    }
  }
  const hit = allFiles.find((f) => f.storedName === requested);
  if (!hit) throw new Error('Quotation file not found on this PO');

  ensurePoUploadDir();
  const fullPath = path.join(PO_UPLOAD_DIR, requested);
  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    return { fullPath, fileName: hit.fileName, buffer: null };
  }

  if (gcsEnabled()) {
    const keys = [
      `purchase-orders/${requested}`,
      requested.startsWith('purchase-orders/') ? requested : '',
    ].filter(Boolean);
    for (const key of keys) {
      const buf = await downloadFromGcs(key);
      if (buf?.length) {
        return { buffer: buf, fileName: hit.fileName, fullPath: null };
      }
    }
  }

  throw new Error('Quotation file missing on server (try Save Draft again to upload to storage)');
}

export async function resolveCancellationAttachment(po, index) {
  const files = Array.isArray(po?.cancellationAttachments) ? po.cancellationAttachments : [];
  const file = files[Number(index)];
  const stored = String(file?.filePath || '').trim();
  if (!stored) throw new Error('Cancellation attachment not found');
  const baseName = path.basename(stored);
  const fullPath = path.join(PO_UPLOAD_DIR, baseName);
  if (fs.existsSync(fullPath)) return { fullPath, fileName: String(file.fileName || baseName) };
  // GCS fallback
  if (gcsEnabled()) {
    const buf = await downloadFromGcs(`purchase-orders/${baseName}`);
    if (buf?.length) return { fullPath: null, buffer: buf, fileName: String(file.fileName || baseName) };
  }
  throw new Error('Cancellation file missing on server');
}

const CFO_PO_ENTITY_COLORS = [
  '#14B8A6',
  '#F59E0B',
  '#10B981',
  '#6366F1',
  '#3B82F6',
  '#EC4899',
  '#8B5CF6',
  '#F97316',
];

const CFO_PO_EXCLUDED_STATUSES = ['draft', 'cancelled', 'rejected'];
/** Approved = signed by SCM Manager (incl. waiting for Buyer Final Verify). Pending = waiting for the sign. */
const CFO_PO_PENDING_STATUSES = ['pending_approval'];
const CFO_PO_APPROVED_STATUSES = [
  'pending_buyer_verify',
  'approved',
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
  'imported',
];

function sqlInList(values) {
  return values.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(',');
}

function cfoPoStatusLabel(status) {
  const s = String(status || '').toLowerCase();
  if (CFO_PO_PENDING_STATUSES.includes(s)) return 'Pending Approval';
  if (s === 'rejected') return 'Rejected';
  if (CFO_PO_APPROVED_STATUSES.includes(s) || s === 'paid') return 'Approved';
  return status || 'Unknown';
}

/**
 * Live CFO Financial Insights: PO KPIs, entity rollups, monthly trend, recent POs, top vendors.
 * Optional filters: department, category, dateFrom, dateTo (applied server-side).
 */
/** Plant on a PO: PR "Plant" (project_detail) or manual PO prDetails.plantName. */
const CFO_PO_PLANT_EXPR = `COALESCE(
  NULLIF(TRIM((SELECT pr_pl.project_detail FROM purchase_requests pr_pl WHERE pr_pl.id = po.pr_id LIMIT 1)), ''),
  NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(po.manual_context_json, '$.prDetails.plantName'))), ''),
  ''
)`;

/**
 * CFO dashboard: every PO for the filters, one page at a time.
 * status: '' | 'Approved' | 'Pending Approval' | 'Rejected'
 */
export async function listCfoPurchaseOrders(user = null, filters = {}) {
  const { joinSql, whereSql, queryParams } = await buildCfoPoFilterSql(user, filters);
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(100, Math.max(5, Number(filters.pageSize) || 10));
  const where = [`po.status NOT IN ('draft', 'cancelled')${whereSql}`];
  const params = [...queryParams];

  const status = String(filters.status || '').trim();
  if (status === 'Approved') where.push(`po.status IN (${sqlInList(CFO_PO_APPROVED_STATUSES)})`);
  else if (status === 'Pending Approval') where.push(`po.status IN (${sqlInList(CFO_PO_PENDING_STATUSES)})`);
  else if (status === 'Rejected') where.push(`po.status = 'rejected'`);

  const entityId = Number(filters.entityId) || 0;
  if (entityId) {
    where.push('po.entity_id = ?');
    params.push(entityId);
  }
  const vendor = String(filters.vendor || '').trim();
  if (vendor) {
    where.push('TRIM(po.vendor_name) = ?');
    params.push(vendor);
  }
  const min = Number(filters.amountMin);
  if (String(filters.amountMin ?? '') !== '' && Number.isFinite(min)) {
    where.push('po.grand_total >= ?');
    params.push(min);
  }
  const max = Number(filters.amountMax);
  if (String(filters.amountMax ?? '') !== '' && Number.isFinite(max)) {
    where.push('po.grand_total <= ?');
    params.push(max);
  }
  const search = String(filters.search || '').trim();
  if (search) {
    where.push('(po.po_number LIKE ? OR po.vendor_name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  const whereClause = where.join(' AND ');
  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM purchase_orders po ${joinSql} WHERE ${whereClause}`,
    params
  );
  const [rows] = await pool.query(
    `SELECT
       po.id AS po_id,
       po.pr_id,
       po.po_number,
       po.vendor_name,
       po.grand_total,
       po.status,
       COALESCE(po.po_date, po.created_at) AS po_date,
       COALESCE(NULLIF(TRIM(e_list.name), ''), NULLIF(TRIM(po.entity), ''), '—') AS entity_name,
       ${CFO_PO_PLANT_EXPR} AS plant_name
     FROM purchase_orders po
     LEFT JOIN entity_masters e_list ON e_list.id = po.entity_id
     ${joinSql}
     WHERE ${whereClause}
     ORDER BY COALESCE(po.po_date, po.created_at) DESC, po.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );

  return {
    orders: rows.map((row) => ({
      poId: Number(row.po_id) || null,
      prId: Number(row.pr_id) || null,
      poNumber: row.po_number,
      entity: row.entity_name,
      plant: row.plant_name || '',
      vendorName: row.vendor_name || '—',
      poAmount: Number(row.grand_total || 0),
      poDate: formatDate(row.po_date),
      status: cfoPoStatusLabel(row.status),
    })),
    pagination: {
      page,
      pageSize,
      total: Number(countRow?.total || 0),
      totalPages: Math.max(1, Math.ceil(Number(countRow?.total || 0) / pageSize)),
    },
  };
}

/** Shared CFO filter SQL (entity scope, department, category, plant, period). */
async function buildCfoPoFilterSql(user, filters = {}) {
  const scope = await resolveUserEntityScope(user);
  const poScope = poEntityScopeSql(scope.entityId);
  const department = String(filters.department || '').trim();
  const category = String(filters.category || '').trim();
  const plant = String(filters.plant || '').trim();
  const dateFrom = String(filters.dateFrom || '').trim();
  const dateTo = String(filters.dateTo || '').trim();
  const poDateExpr = 'DATE(COALESCE(po.po_date, po.created_at))';

  const extraJoins = [];
  const extraWhere = [];
  const extraParams = [];
  const needsPrJoin = Boolean(department || category);
  if (needsPrJoin && !poScope.join) {
    extraJoins.push('LEFT JOIN purchase_requests pr ON pr.id = po.pr_id');
  }
  if (department) {
    extraJoins.push('LEFT JOIN departments d_cfo ON d_cfo.id = pr.department_id');
    extraWhere.push(' AND d_cfo.name = ?');
    extraParams.push(department);
  }
  if (category) {
    extraWhere.push(` AND (
      EXISTS (SELECT 1 FROM po_line_items pli WHERE pli.po_id = po.id AND pli.category = ?)
      OR EXISTS (SELECT 1 FROM pr_line_items pli2 WHERE pli2.pr_id = po.pr_id AND pli2.category = ?)
    )`);
    extraParams.push(category, category);
  }
  if (plant) {
    extraWhere.push(` AND ${CFO_PO_PLANT_EXPR} = ?`);
    extraParams.push(plant);
  }
  if (dateFrom) {
    extraWhere.push(` AND ${poDateExpr} >= ?`);
    extraParams.push(dateFrom);
  }
  if (dateTo) {
    extraWhere.push(` AND ${poDateExpr} <= ?`);
    extraParams.push(dateTo);
  }

  const joinSql = `${poScope.join} ${extraJoins.join(' ')}`.trim();
  const whereSql = `${poScope.where}${extraWhere.join('')} AND COALESCE(po.purchase_type, 'purchase_order') <> 'sass' AND po.po_number NOT LIKE 'CS-%'`;
  const queryParams = [...poScope.params, ...extraParams];
  return { scope, joinSql, whereSql, queryParams, department, category, plant, dateFrom, dateTo };
}

const RELEASED_PO_STATUSES = [
  'approved',
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
];

/** Released-PO vendors with documents, POs, and invoices for the dashboard accordion. */
export async function listReleasedVendorBoard(user = null, filters = {}) {
  const { joinSql, whereSql, queryParams } = await buildCfoPoFilterSql(user, filters);
  const statusList = RELEASED_PO_STATUSES.map((s) => `'${s}'`).join(', ');
  const [poRows] = await pool.query(
    `SELECT po.id, po.po_number, po.vendor_id, po.vendor_name, po.grand_total, po.status,
            COALESCE(po.po_date, po.created_at) AS po_date,
            COALESCE(NULLIF(TRIM(e_list.name), ''), NULLIF(TRIM(po.entity), ''), '—') AS entity_name
     FROM purchase_orders po
     LEFT JOIN entity_masters e_list ON e_list.id = po.entity_id
     ${joinSql}
     WHERE po.status IN (${statusList})${whereSql}
     ORDER BY po.vendor_name ASC, po.id DESC`,
    queryParams
  );

  const groups = new Map();
  for (const row of poRows) {
    const name = String(row.vendor_name || '').trim() || 'Unknown vendor';
    const key = `${Number(row.vendor_id) || 0}|${name.toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, {
        vendorId: Number(row.vendor_id) || null,
        vendorName: name,
        entity: row.entity_name || '—',
        poCount: 0,
        poAmount: 0,
        purchaseOrders: [],
        invoices: [],
        documents: [],
        vendor: null,
      });
    }
    const group = groups.get(key);
    group.poCount += 1;
    group.poAmount += Number(row.grand_total) || 0;
    group.purchaseOrders.push({
      poId: Number(row.id),
      poNumber: row.po_number,
      poDate: formatDate(row.po_date),
      amount: Number(row.grand_total) || 0,
      status: row.status,
      entity: row.entity_name || '—',
    });
  }

  const poIds = poRows.map((r) => Number(r.id)).filter(Boolean);
  if (poIds.length) {
    const [invRows] = await pool.query(
      `SELECT i.id, i.po_id, i.invoice_number, i.status, i.invoice_grand_total, i.invoice_date, po.vendor_name, po.vendor_id
       FROM invoices i
       JOIN purchase_orders po ON po.id = i.po_id
       WHERE i.po_id IN (${poIds.map(() => '?').join(',')})
         AND i.status <> 'rejected'
         AND NOT (i.status = 'awaiting_upload' AND (i.invoice_file_path IS NULL OR i.invoice_file_path = ''))
       ORDER BY i.id DESC`,
      poIds
    );
    for (const inv of invRows) {
      const name = String(inv.vendor_name || '').trim() || 'Unknown vendor';
      const key = `${Number(inv.vendor_id) || 0}|${name.toLowerCase()}`;
      const group = groups.get(key);
      if (!group) continue;
      group.invoices.push({
        id: Number(inv.id),
        poId: Number(inv.po_id),
        invoiceNumber: inv.invoice_number || `INV-${inv.id}`,
        status: inv.status,
        amount: Number(inv.invoice_grand_total) || 0,
        invoiceDate: inv.invoice_date ? formatDate(inv.invoice_date) : '',
      });
    }
  }

  for (const group of groups.values()) {
    let vendorId = group.vendorId;
    if (!vendorId) {
      const [found] = await pool.query(
        `SELECT id FROM vendors WHERE LOWER(TRIM(name)) = LOWER(?) ORDER BY id DESC LIMIT 1`,
        [group.vendorName]
      );
      vendorId = Number(found[0]?.id) || null;
      group.vendorId = vendorId;
    }
    if (!vendorId) continue;
    const [vendorRows] = await pool.query(
      `SELECT id, vendor_code, name, gst_number, pan_number, email, phone, address, category, status
       FROM vendors WHERE id = ?`,
      [vendorId]
    );
    if (vendorRows[0]) {
      group.vendor = {
        id: vendorRows[0].id,
        vendorCode: vendorRows[0].vendor_code || '',
        name: vendorRows[0].name,
        gstNumber: vendorRows[0].gst_number || '',
        panNumber: vendorRows[0].pan_number || '',
        email: vendorRows[0].email || '',
        phone: vendorRows[0].phone || '',
        address: vendorRows[0].address || '',
        category: vendorRows[0].category || '',
        status: vendorRows[0].status || '',
      };
    }
    const [docs] = await pool.query(
      `SELECT id, doc_type, file_name, uploaded_at FROM vendor_documents WHERE vendor_id = ? ORDER BY id ASC`,
      [vendorId]
    );
    group.documents = docs.map((d) => ({
      id: d.id,
      docType: d.doc_type,
      fileName: d.file_name,
      uploadedAt: d.uploaded_at ? formatDateTime(d.uploaded_at) : '',
    }));
  }

  return {
    vendors: [...groups.values()].sort((a, b) => b.poAmount - a.poAmount),
  };
}

export async function getCfoPoInsights(user = null, filters = {}) {
  const excludedSql = sqlInList(CFO_PO_EXCLUDED_STATUSES);
  const pendingSql = sqlInList(CFO_PO_PENDING_STATUSES);
  const approvedSql = sqlInList(CFO_PO_APPROVED_STATUSES);
  const { scope, joinSql, whereSql, queryParams, department, category, plant, dateFrom, dateTo } =
    await buildCfoPoFilterSql(user, filters);

  const [[kpi]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN po.status NOT IN (${excludedSql}) THEN po.grand_total ELSE 0 END), 0) AS total_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_po_amount,
       COUNT(CASE WHEN po.status NOT IN (${excludedSql}) THEN 1 END) AS total_po_count,
       COUNT(CASE WHEN po.status IN (${approvedSql}) THEN 1 END) AS approved_po_count,
       COUNT(CASE WHEN po.status IN (${pendingSql}) THEN 1 END) AS pending_po_count
     FROM purchase_orders po
     ${joinSql}
     WHERE 1=1${whereSql}`,
    queryParams
  );

  const invoiceFilters = [];
  const invoiceParams = [];
  if (scope.entityId) {
    invoiceFilters.push(` AND EXISTS (
         SELECT 1 FROM purchase_orders po_i
         LEFT JOIN purchase_requests pr_i ON pr_i.id = po_i.pr_id
         WHERE po_i.id = i.po_id AND COALESCE(po_i.entity_id, pr_i.entity_id) = ?
       )`);
    invoiceParams.push(scope.entityId);
  }
  if (department) {
    invoiceFilters.push(` AND EXISTS (
         SELECT 1 FROM purchase_orders po_i
         LEFT JOIN purchase_requests pr_i ON pr_i.id = po_i.pr_id
         LEFT JOIN departments d_i ON d_i.id = pr_i.department_id
         WHERE po_i.id = i.po_id AND d_i.name = ?
       )`);
    invoiceParams.push(department);
  }
  if (category) {
    invoiceFilters.push(` AND EXISTS (
         SELECT 1 FROM purchase_orders po_i
         WHERE po_i.id = i.po_id AND (
           EXISTS (SELECT 1 FROM po_line_items pli WHERE pli.po_id = po_i.id AND pli.category = ?)
           OR EXISTS (SELECT 1 FROM pr_line_items pli2 WHERE pli2.pr_id = po_i.pr_id AND pli2.category = ?)
         )
       )`);
    invoiceParams.push(category, category);
  }
  if (plant) {
    invoiceFilters.push(` AND EXISTS (
         SELECT 1 FROM purchase_orders po
         WHERE po.id = i.po_id AND ${CFO_PO_PLANT_EXPR} = ?
       )`);
    invoiceParams.push(plant);
  }
  if (dateFrom || dateTo) {
    // Align vendor payments with PO period (invoice linked to PO created/dated in range).
    invoiceFilters.push(` AND EXISTS (
         SELECT 1 FROM purchase_orders po_i
         WHERE po_i.id = i.po_id
           ${dateFrom ? ' AND DATE(COALESCE(po_i.po_date, po_i.created_at)) >= ?' : ''}
           ${dateTo ? ' AND DATE(COALESCE(po_i.po_date, po_i.created_at)) <= ?' : ''}
       )`);
    if (dateFrom) invoiceParams.push(dateFrom);
    if (dateTo) invoiceParams.push(dateTo);
  }

  const [[payments]] = await pool.query(
    `SELECT COALESCE(SUM(i.invoice_grand_total), 0) AS paid_value
     FROM invoices i
     WHERE i.status = 'paid'${invoiceFilters.join('')}`,
    invoiceParams
  );

  const [entityRows] = await pool.query(
    `SELECT
       COALESCE(e.id, 0) AS entity_id,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned') AS entity_name,
       COALESCE(NULLIF(TRIM(e.code), ''), 'N/A') AS entity_code,
       COUNT(*) AS total_po_count,
       COALESCE(SUM(po.grand_total), 0) AS total_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_amount,
       COUNT(CASE WHEN po.status IN (${approvedSql}) THEN 1 END) AS approved_count,
       COUNT(CASE WHEN po.status IN (${pendingSql}) THEN 1 END) AS pending_count
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${joinSql}
     WHERE po.status NOT IN (${excludedSql})${whereSql}
     GROUP BY COALESCE(e.id, 0),
              COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned'),
              COALESCE(NULLIF(TRIM(e.code), ''), 'N/A')
     ORDER BY total_po_amount DESC`,
    queryParams
  );

  const entityWisePOSummary = entityRows.map((row, idx) => ({
    entityId: Number(row.entity_id) || null,
    entityName: row.entity_name,
    code: row.entity_code,
    totalPOCount: Number(row.total_po_count || 0),
    totalPOAmount: Number(row.total_po_amount || 0),
    approvedAmount: Number(row.approved_amount || 0),
    pendingAmount: Number(row.pending_amount || 0),
    approvedCount: Number(row.approved_count || 0),
    pendingCount: Number(row.pending_count || 0),
    color: CFO_PO_ENTITY_COLORS[idx % CFO_PO_ENTITY_COLORS.length],
  }));

  const topEntities = entityWisePOSummary.slice(0, 4);
  const seriesKeys = topEntities.map((e, i) => ({
    key: `e${i}`,
    label: e.code !== 'N/A' ? e.code : e.entityName.slice(0, 12),
    entityName: e.entityName,
    color: e.color,
    matchNames: [e.entityName, e.code].filter(Boolean),
  }));

  const trendStart =
    dateFrom ||
    (() => {
      const d = new Date();
      d.setMonth(d.getMonth() - 5);
      d.setDate(1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
    })();
  const trendEnd = dateTo || new Date().toISOString().slice(0, 10);

  const [monthRows] = await pool.query(
    `SELECT
       DATE_FORMAT(COALESCE(po.po_date, po.created_at), '%Y-%m') AS ym,
       DATE_FORMAT(COALESCE(po.po_date, po.created_at), '%b') AS month_label,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned') AS entity_name,
       COALESCE(SUM(po.grand_total), 0) AS amount
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${joinSql}
     WHERE po.status NOT IN (${excludedSql})${whereSql}
     GROUP BY ym, month_label, entity_name
     ORDER BY ym ASC`,
    queryParams
  );

  const monthMap = new Map();
  for (const row of monthRows) {
    if (!monthMap.has(row.ym)) {
      const point = { month: row.month_label, ym: row.ym, total: 0 };
      for (const s of seriesKeys) point[s.key] = 0;
      monthMap.set(row.ym, point);
    }
    const point = monthMap.get(row.ym);
    const amount = Number(row.amount || 0);
    point.total += amount;
    const series = seriesKeys.find((s) => s.matchNames.includes(row.entity_name));
    if (series) point[series.key] += amount;
  }

  // Fill months covering the selected period (or last 6 months when no dates)
  const monthlyPOTrend = [];
  const startParts = String(trendStart).split('-').map(Number);
  const endParts = String(trendEnd).split('-').map(Number);
  let cursor = new Date(startParts[0] || new Date().getFullYear(), (startParts[1] || 1) - 1, 1);
  const endMonth = new Date(endParts[0] || new Date().getFullYear(), (endParts[1] || 1) - 1, 1);
  let guard = 0;
  while (cursor <= endMonth && guard < 36) {
    const ym = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
    const label = cursor.toLocaleString('en-US', { month: 'short' });
    if (monthMap.has(ym)) {
      monthlyPOTrend.push(monthMap.get(ym));
    } else {
      const empty = { month: label, ym, total: 0 };
      for (const s of seriesKeys) empty[s.key] = 0;
      monthlyPOTrend.push(empty);
    }
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
    guard += 1;
  }

  const [recentRows] = await pool.query(
    `SELECT
       po.id AS po_id,
       po.pr_id,
       po.po_number,
       po.vendor_name,
       po.grand_total,
       po.status,
       COALESCE(po.po_date, po.created_at) AS po_date,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '—') AS entity_name,
       COALESCE(NULLIF(TRIM(d_recent.name), ''), '') AS department_name
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     LEFT JOIN purchase_requests pr_recent ON pr_recent.id = po.pr_id
     LEFT JOIN departments d_recent ON d_recent.id = pr_recent.department_id
     ${joinSql}
     WHERE po.status NOT IN ('draft', 'cancelled')${whereSql}
     ORDER BY COALESCE(po.po_date, po.created_at) DESC, po.id DESC
     LIMIT 12`,
    queryParams
  );

  const recentPurchaseOrders = recentRows.map((row) => ({
    poId: Number(row.po_id) || null,
    prId: Number(row.pr_id) || null,
    poNumber: row.po_number,
    entity: row.entity_name,
    department: row.department_name || '',
    vendorName: row.vendor_name || '—',
    poAmount: Number(row.grand_total || 0),
    poDate: formatDate(row.po_date),
    status: cfoPoStatusLabel(row.status),
  }));

  const [vendorRows] = await pool.query(
    `SELECT
       COALESCE(NULLIF(TRIM(po.vendor_name), ''), 'Unknown Vendor') AS vendor_name,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '—') AS entity_name,
       COUNT(*) AS po_count,
       COALESCE(SUM(po.grand_total), 0) AS total_po_amount
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${joinSql}
     WHERE po.status NOT IN (${excludedSql})${whereSql}
     GROUP BY vendor_name, entity_name
     ORDER BY total_po_amount DESC
     LIMIT 10`,
    queryParams
  );

  const topVendorsByPOAmount = vendorRows.map((row) => ({
    vendorName: row.vendor_name,
    entity: row.entity_name,
    totalPOAmount: Number(row.total_po_amount || 0),
    poCount: Number(row.po_count || 0),
  }));

  const totalPoAmount = Number(kpi?.total_po_amount || 0);
  const approvedPoAmount = Number(kpi?.approved_po_amount || 0);
  const pendingPoAmount = Number(kpi?.pending_po_amount || 0);
  const vendorPayments = Number(payments?.paid_value || 0);
  const budgetUtilization =
    totalPoAmount > 0 ? Math.round((approvedPoAmount / totalPoAmount) * 1000) / 10 : 0;

  return {
    kpis: {
      totalPOAmount: totalPoAmount,
      entityWiseSpend: totalPoAmount,
      approvedPOAmount: approvedPoAmount,
      pendingPOAmount: pendingPoAmount,
      totalVendorPayments: vendorPayments,
      budgetUtilization,
      totalPOCount: Number(kpi?.total_po_count || 0),
      approvedPOCount: Number(kpi?.approved_po_count || 0),
      pendingPOCount: Number(kpi?.pending_po_count || 0),
      entityCount: entityWisePOSummary.length,
    },
    entityWisePOSummary,
    monthlyPOTrend,
    monthlySeries: seriesKeys.map(({ key, label, color }) => ({ key, label, color })),
    recentPurchaseOrders,
    topVendorsByPOAmount,
  };
}
