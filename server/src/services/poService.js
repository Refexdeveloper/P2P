import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pool from '../config/db.js';
import { uploadToGcs, downloadFromGcs, gcsEnabled, listGcsKeys, awaitGcsUpload } from './gcsStorage.js';
import {
  getPurchaseRequestById,
  ensureRequesterCreatePoTasks,
  userInvolvedInPurchaseRequest,
} from './prService.js';
import { generatePoPdf, PO_UPLOAD_DIR, resolvePoDocumentPath, ensurePoPdf } from './poPdfService.js';
import { sendPoVendorNotification, queuePoWorkflowNotification, queueApproverActionConfirmationForUser } from './emailService.js';
import { formatDate, formatDateTime, PR_STATUS, REQUESTER_PO_DOCUMENT_STATUSES } from '../utils/constants.js';
import { getL1ManagerForEmail, ensureHodApproverUser, lookupEmployeeDesignation } from './refexOneService.js';
import { SASS_MUGESH_EMAIL, SASS_MUGESH_NAME } from './sassWorkflow.js';
import { ensureApproverUser } from './refexOneService.js';
import {
  isSusmithaActor,
  isRequesterPoSignerActor,
  SUSMITHA_EMAIL,
} from '../templates/emailUtils.js';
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
import { isReginoldFulfillmentPr, ownFulfillmentSql, userOwnsFulfillment, withReginoldFulfillmentScope } from '../utils/fulfillmentScope.js';
import { resolveNewJoinersRfqAssignee } from './newJoinersLaptopWorkflow.js';
import {
  resolveScmBuyerUser,
  getScmBuyerNotifyEmails,
  resolveScmManagerUser,
  resolveScmManagerForPo,
  getScmManagerNotifyEmails,
  getPreferredScmManagerName,
  getPreferredScmManagerEmail,
  insertScmManagerPoApprovalTask,
  canEditAnyScmPurchaseOrder,
} from '../utils/scmAssignee.js';
import { getWhatsAppPublicBaseUrl } from './whatsappService.js';
import { parseAnnexureIi, serializeAnnexureIi } from '../utils/annexureIi.js';
import { wrapPortalUrlWithSso } from './refexOneSamlService.js';
import {
  buildSignatureRenderOptions,
  getDefaultMugeshSignatureDataUrl,
  getDefaultSusmithaSignatureDataUrl,
  getDefaultRequesterPoSignerSignatureDataUrl,
  parseDataUrlImage,
  saveSignatureFile,
} from './signatureService.js';

const SUSMITHA_PO_NAME = 'Susmitha S';

function normalizeRequesterPoSignerEmail(raw) {
  const email = String(raw || '')
    .trim()
    .toLowerCase();
  if (
    email === String(SUSMITHA_EMAIL).toLowerCase() ||
    email.includes('susmitha.s@') ||
    email.includes('susmitha')
  ) {
    return String(SUSMITHA_EMAIL).toLowerCase();
  }
  return String(SASS_MUGESH_EMAIL).toLowerCase();
}

function requesterPoSignerDisplay(signer) {
  if (isSusmithaActor(signer)) {
    return {
      name: String(signer?.name || '').trim() || SUSMITHA_PO_NAME,
      designation: String(signer?.designation || '').trim(),
      defaultSignature: getDefaultSusmithaSignatureDataUrl,
    };
  }
  return {
    name: 'Mugesh M',
    designation: String(signer?.designation || '').trim() || 'IT Infrastructure Head',
    defaultSignature: getDefaultMugeshSignatureDataUrl,
  };
}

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
    const emails = await getScmManagerNotifyEmails();
    const manager = await resolveScmManagerUser();
    return emails.map((email) => ({ email, name: manager?.name || 'SCM Manager' }));
  }
  const [rows] = await pool.query(
    `SELECT email, name FROM users WHERE role = ? AND is_active = 1`,
    [role]
  );
  return rows.map((r) => ({ email: r.email, name: r.name }));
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
    // One entry per fileName — prefer already-stored refs over re-uploading the same PDF.
    const byName = new Map();
    for (const file of row.files || []) {
      const fileName = String(file?.fileName || '').trim();
      if (!fileName) continue;
      const storedName = String(file.storedName || file.filePath || '').trim();
      const prev = byName.get(fileName);
      if (storedName) {
        byName.set(fileName, {
          fileName,
          storedName,
          mimeType: file.mimeType || prev?.mimeType || null,
        });
        continue;
      }
      if (prev?.storedName) continue;
      if (!file.data && !file.dataBase64) continue;
      if (!prev) {
        byName.set(fileName, {
          fileName,
          data: file.data || file.dataBase64,
          mimeType: file.mimeType || null,
        });
      }
    }

    const fileRows = [];
    for (const file of byName.values()) {
      if (file.storedName) {
        fileRows.push({
          fileName: file.fileName,
          storedName: file.storedName,
          mimeType: file.mimeType || null,
        });
        continue;
      }
      const saved = await savePoAttachmentAwaited(poId, 'manual-quote', file.fileName, file.data);
      if (saved.fileName) {
        fileRows.push({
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
      files: fileRows,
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
    const rawName = signed
      ? `${po.poNumber || 'PO'}_signed.pdf`
      : `${po.poNumber || 'PO'}_draft.pdf`;
    const filename = String(rawName)
      .replace(/[^\w.-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/\.pdf$/i, '')
      .concat('.pdf');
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

/**
 * Always notify SCM Manager (Rajeev) that a PO awaits sign.
 * Safe for manual POs (no PR) and PR-linked POs. Never throws.
 */
async function lookupEntityIdentity(db, entityId, entityText) {
  const id = Number(entityId || 0);
  if (id > 0) {
    const [rows] = await db.query(`SELECT code, name FROM entity_masters WHERE id = ? LIMIT 1`, [id]);
    if (rows[0]) return { code: rows[0].code || '', name: rows[0].name || entityText || '' };
  }
  return { code: '', name: String(entityText || '') };
}

async function assignPoApprovalManager(db, { poId, prId, body, entityId, entityName, managerId, dueDateStr }) {
  let manager = null;
  if (managerId) {
    const [rows] = await db.query(
      `SELECT id, email, name, role FROM users WHERE id = ? AND is_active = 1 LIMIT 1`,
      [managerId]
    );
    if (rows[0]) manager = rows[0];
  }
  if (!manager) {
    const identity = await lookupEntityIdentity(db, entityId, entityName);
    manager = await resolveScmManagerForPo(
      { email: body?.scmManagerEmail, entityCode: identity.code, entityName: identity.name },
      db
    );
  }
  if (poId && manager?.id) {
    await db.query(`UPDATE purchase_orders SET approval_manager_id = ? WHERE id = ?`, [manager.id, poId]);
  }
  if (prId) await insertScmManagerPoApprovalTask(db, prId, dueDateStr, manager);
  return manager;
}

export async function notifyScmManagerPoApproval(po, options = {}) {
  if (!po?.id && !po?.poNumber) return { sent: false, reason: 'missing_po' };
  try {
    const manager = options.manager?.email
      ? options.manager
      : await resolveScmManagerForPo(
          {
            email: options.scmManagerEmail,
            entityCode: po.entityCode || po.entity_code,
            entityName: po.entity || po.entityName,
          }
        );
    const emails = [String(manager?.email || '').trim()].filter(Boolean);
    if (!emails.length) {
      console.warn(`SCM Manager notify skipped — no emails for ${po.poNumber || po.id}`);
      return { sent: false, reason: 'no_recipients', to: [] };
    }
    const managerName = manager?.name || getPreferredScmManagerName() || 'Rajeev V';
    const attachments = await poPdfMailAttachment(po).catch(() => []);
    const extraTo = (options.extraTo || [])
      .map((e) => String(e || '').trim())
      .filter(Boolean);
    const allTo = [...new Set([...emails, ...extraTo])];
    queuePoWorkflowNotification(po, {
      action: 'assign',
      stageLabel: options.stageLabel || 'SCM Manager PO Approval',
      recipientEmails: allTo,
      recipientName: managerName,
      actorName: options.actorName || 'System',
      actorRole: options.actorRole || 'Admin',
      remarks:
        options.remarks ||
        `${po.poNumber || 'PO'} sent for SCM Manager (${managerName}) sign / approval`,
      portalUrl: poPortalUrl(`/scm/po-approval?poId=${po.id || ''}`),
      ctaLabel: 'Open PO Approval',
      attachments,
    });
    return { sent: true, to: allTo, poNumber: po.poNumber, poId: po.id };
  } catch (err) {
    console.warn('SCM Manager PO approval notify failed:', err.message);
    return { sent: false, reason: err.message || 'notify_failed' };
  }
}

/** Admin: force-send SCM Manager approval mail for a PO by id or number. */
export async function adminNotifyScmManagerPoApproval(poIdOrNumber, options = {}) {
  const raw = String(poIdOrNumber || '').trim();
  if (!raw) throw new Error('PO id or PO number is required');
  let po = null;
  const asId = Number(raw);
  if (Number.isFinite(asId) && asId > 0 && String(asId) === raw) {
    po = await getPurchaseOrderById(asId);
  }
  if (!po) {
    const base = raw.replace(/\/R\d+$/i, '');
    const [rows] = await pool.query(
      `SELECT id FROM purchase_orders
       WHERE LOWER(po_number) = LOWER(?)
          OR LOWER(po_number) = LOWER(?)
          OR LOWER(po_number) LIKE LOWER(?)
       ORDER BY
         CASE
           WHEN LOWER(po_number) = LOWER(?) THEN 0
           WHEN LOWER(po_number) LIKE LOWER(?) THEN 1
           ELSE 2
         END,
         id DESC
       LIMIT 1`,
      [raw, base, `${base}/R%`, raw, `${base}/R%`]
    );
    if (rows[0]?.id) po = await getPurchaseOrderById(rows[0].id);
  }
  if (!po) throw new Error(`PO not found: ${raw}`);
  // Identical to normal send-for-approval mail (CTA, stage, remarks) — not an admin notice.
  const buyerName =
    po.createdBy || po.buyerName || po.requester || 'SCM Buyer';
  const result = await notifyScmManagerPoApproval(po, {
    actorName: buyerName,
    actorRole: 'SCM Buyer',
    remarks: options.remarks || `PO submitted to SCM Manager for sign`,
    extraTo: options.extraTo || [],
    stageLabel: 'SCM Manager PO Approval',
  });
  if (!result.sent) {
    throw new Error(
      result.reason === 'no_recipients'
        ? 'No SCM Manager email configured'
        : result.reason || 'Failed to queue SCM Manager mail'
    );
  }
  return result;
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
    signerDesignation: row.signer_designation || '',
    signatureImagePath: row.signature_image_path || null,
    signatureImageData: row.signature_image_data || null,
    signatureDsc: parseSignatureDsc(row.signature_dsc_json),
    signerComments: row.signer_comments || null,
    signerId: row.signer_id || null,
    poSignStep: row.po_sign_step || preview.poSignStep || null,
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
  modeOfShipment: '',
};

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

function amendmentPoNumberOrNull(value) {
  const n = normalizeRequestedPoNumber(value);
  if (!n || !/\/R\d+$/i.test(n)) return null;
  return n;
}

function basePoNumber(poNumber) {
  return String(poNumber || '')
    .trim()
    .replace(/\/R\d+$/i, '');
}

/** Next revision of a PO/WO: WO-…-0008 → WO-…-0008/R1, then /R2. */
export async function nextAmendmentPoNumber(poNumber, connection = pool) {
  const base = basePoNumber(poNumber);
  if (!base) throw new Error('PO number is required');
  const likeBase = base.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const [rows] = await connection.query(
    `SELECT po_number FROM purchase_orders
     WHERE po_number = ?
        OR po_number LIKE ? ESCAPE '\\\\'`,
    [base, `${likeBase}/R%`]
  );
  let maxRev = 0;
  for (const row of rows) {
    const match = String(row.po_number || '').match(/\/R(\d+)$/i);
    if (match) maxRev = Math.max(maxRev, Number(match[1]) || 0);
  }
  return `${base}/R${maxRev + 1}`.slice(0, PO_NUMBER_MAX_LEN);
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

async function recommendationPrIds(prId) {
  const ids = [Number(prId)].filter(Boolean);
  try {
    const [rows] = await pool.query(
      `SELECT b.primary_pr_id
       FROM rfq_bundle_members bm
       JOIN rfq_bundles b ON b.id = bm.bundle_id
       WHERE bm.pr_id = ?
       LIMIT 1`,
      [prId]
    );
    const primary = Number(rows[0]?.primary_pr_id || 0);
    if (primary && !ids.includes(primary)) ids.push(primary);
  } catch {
    /* bundle tables may be absent on an older database */
  }
  return ids;
}

async function savedRecommendedInvitationId(prId) {
  const [configRows] = await pool.query(
    `SELECT recommended_invitation_id FROM rfq_configs WHERE pr_id = ? LIMIT 1`,
    [prId]
  );
  return Number(configRows[0]?.recommended_invitation_id || 0);
}

/** Quoted vendor with the lowest latest submitted price, used when no winner was saved. */
async function quotedInvitationId(prIds) {
  if (!prIds.length) return 0;
  const placeholders = prIds.map(() => '?').join(',');
  const [quoted] = await pool.query(
    `SELECT ri.id
     FROM rfq_invitations ri
     JOIN vendor_quotation_submissions vqs ON vqs.id = (
       SELECT s.id
       FROM vendor_quotation_submissions s
       WHERE s.rfq_invitation_id = ri.id AND s.status = 'submitted'
       ORDER BY s.round DESC, s.id DESC
       LIMIT 1
     )
     WHERE ri.pr_id IN (${placeholders})
     ORDER BY vqs.quoted_price ASC, ri.id ASC
     LIMIT 1`,
    prIds
  );
  if (quoted[0]?.id) return Number(quoted[0].id);
  const [anyInv] = await pool.query(
    `SELECT id FROM rfq_invitations
     WHERE pr_id IN (${placeholders}) AND TRIM(IFNULL(vendor_name, '')) <> ''
     ORDER BY id ASC
     LIMIT 1`,
    prIds
  );
  return Number(anyInv[0]?.id || 0);
}

async function persistRecommendedInvitation(prId, invitationId) {
  const id = Number(invitationId) || 0;
  if (!id) return;
  const [cfg] = await pool.query(`SELECT pr_id, recommended_invitation_id FROM rfq_configs WHERE pr_id = ? LIMIT 1`, [
    prId,
  ]);
  if (cfg.length) {
    if (!cfg[0].recommended_invitation_id) {
      await pool.query(
        `UPDATE rfq_configs SET recommended_invitation_id = ?, updated_at = NOW() WHERE pr_id = ?`,
        [id, prId]
      );
    }
    return;
  }
  await pool.query(
    `INSERT INTO rfq_configs (pr_id, field_definitions, recommended_invitation_id)
     VALUES (?, ?, ?)`,
    [prId, JSON.stringify([]), id]
  );
}

async function getRecommendedVendor(prId) {
  const prIds = await recommendationPrIds(prId);
  let invitationId = 0;
  for (const id of prIds) {
    invitationId = await savedRecommendedInvitationId(id);
    if (invitationId) break;
  }
  if (!invitationId) invitationId = await quotedInvitationId(prIds);
  if (!invitationId) {
    throw new Error('No recommended vendor found for this PR');
  }
  const [inv] = await pool.query(`SELECT * FROM rfq_invitations WHERE id = ?`, [invitationId]);
  if (!inv.length) throw new Error('Recommended vendor invitation not found');
  await persistRecommendedInvitation(prId, inv[0].id).catch(() => {});
  return inv[0];
}

function quoteLinesFromSubmission(customFields) {
  let parsed = customFields;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  return Array.isArray(parsed?.quoteLineItems) ? parsed.quoteLineItems : [];
}

function applyQuotePricesToLineItems(lineItems, quoteLines) {
  if (!Array.isArray(lineItems) || !lineItems.length || !quoteLines.length) return lineItems;
  return lineItems.map((li, index) => {
    const current = Number(li.unitCost ?? li.unitPrice) || 0;
    if (current > 0) return li;
    const id = String(li.id ?? '');
    const desc = String(li.description || li.itemName || '')
      .trim()
      .toLowerCase();
    const hit =
      quoteLines.find((line) => String(line.lineItemId ?? line.id ?? '') === id) ||
      quoteLines.find((line) => {
        const label = String(line.description || line.itemName || '')
          .trim()
          .toLowerCase();
        return Boolean(desc) && label === desc;
      }) ||
      (quoteLines.length === lineItems.length ? quoteLines[index] : null);
    const unit = Number(hit?.quotedUnitPrice ?? hit?.unitPrice) || 0;
    if (!(unit > 0)) return li;
    const qty = Number(li.quantity) || 0;
    return { ...li, unitCost: unit, unitPrice: unit, total: qty * unit };
  });
}

function vendorNameKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    // Strip M/s / Messrs before punctuation is removed (M/s → m + s otherwise).
    .replace(/\bm\s*\/\s*s\b/g, ' ')
    .replace(/\bmessrs?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(
      /\b(private|limited|pvt|ltd|llp|inc|corp|corporation|company|co|ms|messrs|proprietary|prop)\b/g,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function sameVendorName(a, b) {
  const left = vendorNameKey(a);
  const right = vendorNameKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  // "MicroGenesis CADSoft" vs "MicroGenesis CADSoft Pvt. Ltd. Chennai"
  if (left.length >= 8 && right.length >= 8 && (left.includes(right) || right.includes(left))) {
    return true;
  }
  const leftParts = left.split(' ').filter(Boolean);
  const rightParts = right.split(' ').filter(Boolean);
  if (leftParts.length >= 2 && rightParts.length >= 2) {
    const overlap = leftParts.filter((p) => rightParts.includes(p) && p.length >= 4);
    if (overlap.length >= 2) return true;
  }
  return false;
}

function vendorProfileScore(row) {
  if (!row) return 0;
  let score = 0;
  if (String(row.gst_number || '').trim()) score += 4;
  if (String(row.address || '').trim()) score += 3;
  if (String(row.pan_number || '').trim()) score += 2;
  if (String(row.phone || '').trim()) score += 1;
  if (String(row.email || '').trim()) score += 1;
  return score;
}

function pickBestVendorCandidate(cands, name) {
  const list = Array.isArray(cands) ? cands.filter(Boolean) : [];
  if (!list.length) return null;
  const exact = list.find((row) => sameVendorName(name, row.name));
  if (exact) return exact;
  const ranked = [...list].sort((a, b) => vendorProfileScore(b) - vendorProfileScore(a));
  if (list.length === 1) return ranked[0];
  // Distinctive soft hit: only one row shares the legal name key closely enough
  const soft = ranked.filter((row) => {
    const key = vendorNameKey(row.name);
    const want = vendorNameKey(name);
    if (!key || !want) return false;
    return key.includes(want.split(' ')[0]) || want.includes(key.split(' ')[0]);
  });
  if (soft.length === 1) return soft[0];
  if (soft.length > 1 && vendorProfileScore(soft[0]) > 0) return soft[0];
  return null;
}

function recommendedQuoteFromRounds(rounds) {
  const list = Array.isArray(rounds) ? rounds : [];
  for (const round of list) {
    const quotes = Array.isArray(round?.vendorQuotes) ? round.vendorQuotes : [];
    const hit = quotes.find(
      (quote) => quote && (quote.recommended === true || quote.recommended === 1 || quote.recommended === 'true')
    );
    const name = String(hit?.vendorName || hit?.vendor_name || '').trim();
    if (!name) continue;
    return {
      vendor_name: name,
      vendor_email: String(hit.vendorEmail || hit.vendor_email || '').trim(),
    };
  }
  return null;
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

/** PO-level discount. 0 when blank; never negative; never above subtotal + GST. */
function resolvePoDiscountAmount(raw, subtotal, taxAmount) {
  const cap = roundMoney((Number(subtotal) || 0) + (Number(taxAmount) || 0));
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return roundMoney(Math.min(n, Math.max(0, cap)));
}

function poTotalsWithDiscount(subtotal, taxAmount, rawDiscount) {
  const discountAmount = resolvePoDiscountAmount(rawDiscount, subtotal, taxAmount);
  return {
    discountAmount,
    grandTotal: roundMoney(subtotal + taxAmount - discountAmount),
  };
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

async function enrichPO(row) {
  let pr = null;
  if (row.pr_id) {
    try {
      pr = await getPurchaseRequestById(row.pr_id);
    } catch {
      pr = null;
    }
  }
  const lineItems = await getLineItems(row.id);

  let sourceVendorName = String(row.vendor_name || '').trim();
  let sourceVendorEmail = String(row.vendor_email || '').trim();
  if (row.pr_id) {
    try {
      const recommended = await getRecommendedVendor(row.pr_id);
      if (String(recommended?.vendor_name || '').trim()) {
        sourceVendorName = String(recommended.vendor_name).trim();
        sourceVendorEmail = String(recommended.vendor_email || sourceVendorEmail).trim();
      }
    } catch {
      /* keep the vendor stored on the PO */
    }
  } else {
    const manualRecommended = recommendedQuoteFromRounds(
      parseManualContextJson(row.manual_context_json)?.comparisonRounds
    );
    if (manualRecommended) {
      sourceVendorName = manualRecommended.vendor_name;
      sourceVendorEmail = manualRecommended.vendor_email || sourceVendorEmail;
    }
  }
  const vendor = await lookupVendorMaster(sourceVendorEmail, sourceVendorName, {
    vendorId: row.vendor_id || pr?.vendorId || pr?.vendor_id,
  });
  const masterIsSame =
    (Number(row.vendor_id || pr?.vendorId || pr?.vendor_id) > 0 &&
      Number(row.vendor_id || pr?.vendorId || pr?.vendor_id) === Number(vendor.id)) ||
    sameVendorName(sourceVendorName, vendor.name) ||
    (sourceVendorEmail &&
      vendor.email &&
      sourceVendorEmail.toLowerCase() === String(vendor.email).trim().toLowerCase()) ||
    (sourceVendorEmail &&
      vendor.email &&
      sourceVendorEmail.includes('@') &&
      String(vendor.email).includes('@') &&
      sourceVendorEmail.split('@').pop().trim().toLowerCase() ===
        String(vendor.email).split('@').pop().trim().toLowerCase() &&
      Boolean(vendorNameKey(sourceVendorName)) &&
      Boolean(vendorNameKey(vendor.name)) &&
      (vendorNameKey(sourceVendorName).includes(vendorNameKey(vendor.name).split(' ')[0] || '') ||
        vendorNameKey(vendor.name).includes(vendorNameKey(sourceVendorName).split(' ')[0] || '')));
  const [creatorRows] = await pool.query(`SELECT name, role FROM users WHERE id = ?`, [row.created_by]);
  const creator = creatorRows[0] || {};
  const [cancelledByRows] = row.cancelled_by
    ? await pool.query(`SELECT name FROM users WHERE id = ?`, [row.cancelled_by])
    : [[]];
  const cancelledBy = cancelledByRows[0] || {};
  const approvalHistory = await getFullPoApprovalHistory(row);
  const quoteMerged = mergeQuoteNoIntoPoContent(
    parseClauseJson(row.terms_clauses),
    normalizePoTermsDetails(row.po_terms_details)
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
    vendorId: Number(vendor.id) || Number(row.vendor_id) || null,
    vendorName: masterIsSame ? vendor.name || sourceVendorName : sourceVendorName,
    vendorEmail: masterIsSame ? vendor.email || sourceVendorEmail : sourceVendorEmail,
    vendorAddress: masterIsSame ? vendor.address || '' : '',
    vendorGst: masterIsSame ? vendor.gst_number || '' : '',
    vendorPan: masterIsSame ? vendor.pan_number || '' : '',
    vendorPhone: masterIsSame ? vendor.phone || '' : '',
    deliveryAddress: row.delivery_address,
    expectedDeliveryDate: formatDate(row.expected_delivery_date),
    poDate: formatDate(row.po_date) || formatDate(row.created_at),
    paymentTerms: row.payment_terms,
    incoterms: row.incoterms,
    modeOfShipment: quoteMerged.poTermsDetails?.modeOfShipment || '',
    specialInstructions: row.special_instructions || '',
    poType: row.po_type || 'short_po',
    purchaseType: row.purchase_type || pr?.purchaseType || 'purchase_order',
    purchaseTypeLabel: purchaseTypeLabel(row.purchase_type || pr?.purchaseType),
    letterheadHeader: row.letterhead_header || '',
    letterheadId: row.letterhead_id || null,
    entityId: row.entity_id || null,
    entity: row.entity || '',
    prEntityId: pr?.entityId || null,
    prEntityName: pr?.entityName || '',
    prEntityCode: pr?.entityCode || '',
    headerLogo: row.header_logo || '',
    footerLogo: row.footer_logo || '',
    termsClauses: quoteMerged.terms,
    annexureClauses: parseClauseJson(row.annexure_clauses),
    annexureIiHtml: row.annexure_ii_html || '',
    annexureIiRows: parseAnnexureIi(row.annexure_ii_html || ''),
    poTermsDetails: quoteMerged.poTermsDetails,
    gstPercentage: Number(row.gst_percentage),
    currency: normalizeCurrency(row.currency),
    subtotal: Number(row.subtotal),
    taxAmount: Number(row.tax_amount),
    discountAmount: Number(row.discount_amount) || 0,
    grandTotal: Number(row.grand_total),
    status: mapPoStatusUI(
      row.status,
      row.vendor_acceptance_status,
      row.purchase_type || pr?.purchaseType,
      row.po_sign_step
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
    signerDesignation: row.signer_designation || '',
    signerId: row.signer_id || null,
    signerEmail: '',
    poSignStep: row.po_sign_step || null,
    poCreationBy: pr?.poCreationBy === 'requester' ? 'requester' : 'scm',
    signatureImagePath: row.signature_image_path || null,
    signatureImageDataUrl:
      row.signed_at || row.signature_image_path || row.signed_pdf_path || row.signature_image_data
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

/** Fast list enrichment: batch PR / lines / creators / history — no per-row enrichPR or vendor fuzzy. */
async function enrichPOListBatch(rows) {
  if (!rows.length) return [];

  const poIds = rows.map((r) => r.id);
  const prIds = [...new Set(rows.map((r) => r.pr_id).filter(Boolean))];
  const creatorIds = [...new Set(rows.map((r) => r.created_by).filter(Boolean))];

  const prById = new Map();
  if (prIds.length) {
    const ph = prIds.map(() => '?').join(',');
    const [prRows] = await pool.query(
      `SELECT pr.id, pr.pr_number, pr.title, pr.priority, pr.purchase_type,
              d.name AS department_name, u.name AS requester_name
       FROM purchase_requests pr
       LEFT JOIN departments d ON d.id = pr.department_id
       LEFT JOIN users u ON u.id = pr.requester_id
       WHERE pr.id IN (${ph})`,
      prIds
    );
    for (const p of prRows) prById.set(Number(p.id), p);
  }

  const linesByPo = new Map();
  {
    const ph = poIds.map(() => '?').join(',');
    const [lineRows] = await pool.query(
      `SELECT id, po_id, item_name, description, category, quantity, unit,
              unit_price, discount, tax_percentage, total
       FROM po_line_items WHERE po_id IN (${ph}) ORDER BY id ASC`,
      poIds
    );
    for (const li of lineRows) {
      const pid = Number(li.po_id);
      if (!linesByPo.has(pid)) linesByPo.set(pid, []);
      linesByPo.get(pid).push({
        id: String(li.id),
        itemName: li.item_name || '',
        description: li.description || '',
        category: li.category || '',
        quantity: Number(li.quantity) || 0,
        unit: normalizeUnit(li.unit),
        uom: normalizeUnit(li.unit),
        unitPrice: Number(li.unit_price),
        discount: Number(li.discount) || 0,
        taxPercentage: Number(li.tax_percentage) || 0,
        total: Number(li.total),
      });
    }
  }

  const creatorById = new Map();
  if (creatorIds.length) {
    const ph = creatorIds.map(() => '?').join(',');
    const [users] = await pool.query(
      `SELECT id, name, role FROM users WHERE id IN (${ph})`,
      creatorIds
    );
    for (const u of users) creatorById.set(Number(u.id), u);
  }

  const historyByPr = new Map();
  if (prIds.length) {
    const ph = prIds.map(() => '?').join(',');
    const [approvalRows] = await pool.query(
      `SELECT pa.pr_id, pa.stage, pa.action, pa.remarks, pa.created_at,
              u.name AS approver_name, u.role AS approver_role
       FROM pr_approvals pa
       LEFT JOIN users u ON u.id = pa.approver_id
       WHERE pa.pr_id IN (${ph})
       ORDER BY pa.created_at ASC`,
      prIds
    );
    for (const r of approvalRows) {
      const prid = Number(r.pr_id);
      if (!historyByPr.has(prid)) historyByPr.set(prid, []);
      historyByPr.get(prid).push({
        stage: formatApprovalStage(r.stage),
        approver: r.approver_name || 'System',
        role: r.approver_role || formatApprovalStage(r.stage),
        action: mapApprovalAction(r.action),
        date: formatDateTime(r.created_at),
        remarks: r.remarks || '',
      });
    }
  }

  return rows.map((row) => {
    const pr = prById.get(Number(row.pr_id)) || null;
    const creator = creatorById.get(Number(row.created_by)) || {};
    const purchaseType = row.purchase_type || pr?.purchase_type || 'purchase_order';
    const quoteMerged = mergeQuoteNoIntoPoContent(
      parseClauseJson(row.terms_clauses),
      normalizePoTermsDetails(row.po_terms_details)
    );
    return {
      id: row.id,
      poNumber: row.po_number,
      referencePoNumber: row.reference_po_number || '',
      prId: row.pr_id,
      prNumber: pr?.pr_number || '',
      prTitle: pr?.title || '',
      department: pr?.department_name || '',
      requester: pr?.requester_name || '',
      vendorName: row.vendor_name || '',
      vendorEmail: row.vendor_email || '',
      vendorAddress: '',
      vendorGst: '',
      vendorPan: '',
      vendorPhone: '',
      deliveryAddress: row.delivery_address,
      expectedDeliveryDate: formatDate(row.expected_delivery_date),
      poDate: formatDate(row.po_date) || formatDate(row.created_at),
      paymentTerms: row.payment_terms,
      incoterms: row.incoterms,
      modeOfShipment: quoteMerged.poTermsDetails?.modeOfShipment || '',
      specialInstructions: row.special_instructions || '',
      poType: row.po_type || 'short_po',
      purchaseType,
      purchaseTypeLabel: purchaseTypeLabel(purchaseType),
      letterheadHeader: row.letterhead_header || '',
      letterheadId: row.letterhead_id || null,
      entityId: row.entity_id || null,
      entity: row.entity || '',
      headerLogo: row.header_logo || '',
      footerLogo: row.footer_logo || '',
      termsClauses: quoteMerged.terms,
      annexureClauses: parseClauseJson(row.annexure_clauses),
      annexureIiHtml: row.annexure_ii_html || '',
      annexureIiRows: parseAnnexureIi(row.annexure_ii_html || ''),
      poTermsDetails: quoteMerged.poTermsDetails,
      gstPercentage: Number(row.gst_percentage),
      currency: normalizeCurrency(row.currency),
      subtotal: Number(row.subtotal),
      taxAmount: Number(row.tax_amount),
      discountAmount: Number(row.discount_amount) || 0,
      grandTotal: Number(row.grand_total),
      status: mapPoStatusUI(row.status, row.vendor_acceptance_status, purchaseType, row.po_sign_step),
      statusRaw: row.status,
      vendorAcceptanceStatus: row.vendor_acceptance_status || null,
      vendorAcceptanceMode: row.vendor_acceptance_mode || null,
      vendorAcceptanceRemarks: row.vendor_acceptance_remarks || '',
      vendorAcceptanceFileName: row.vendor_acceptance_file_name || '',
      vendorAcceptanceFilePath: row.vendor_acceptance_file_path || '',
      vendorDeliveryConfirmedDate: row.vendor_delivery_confirmed_date
        ? formatDate(row.vendor_delivery_confirmed_date)
        : null,
      vendorAcceptedAt: row.vendor_accepted_at ? formatDateTime(row.vendor_accepted_at) : null,
      vendorNotifiedAt: row.vendor_notified_at ? formatDateTime(row.vendor_notified_at) : null,
      pdfPath: row.pdf_path,
      signedPdfPath: row.signed_pdf_path,
      signatureName: row.signature_name,
      signerDesignation: row.signer_designation || '',
      poSignStep: row.po_sign_step || null,
      signatureImagePath: row.signature_image_path || null,
      signatureImageDataUrl:
        row.signed_at || row.signature_image_path || row.signed_pdf_path || row.signature_image_data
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
      createdAt: formatDate(row.created_at),
      updatedAt: row.updated_at ? formatDateTime(row.updated_at) : null,
      updatedAtMs: row.updated_at ? new Date(row.updated_at).getTime() : 0,
      createdByUserId: row.created_by || null,
      createdBy: creator.name || 'SCM Buyer',
      createdByRole: creator.role || 'SCM Buyer',
      approvalHistory: historyByPr.get(Number(row.pr_id)) || [],
      lineItems: linesByPo.get(Number(row.id)) || [],
      priority: String(pr?.priority || 'medium').toLowerCase(),
    };
  });
}

function mapPoStatusUI(status, acceptanceStatus, purchaseType, poSignStep) {
  if (status === 'pending_approval' && poSignStep === 'mugesh') return 'Sign & Upload';
  if (status === 'pending_approval' && poSignStep === 'l1') return 'Pending L1 Manager Approval';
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

async function requesterHasCreatePoTask(prId, userId) {
  const [rows] = await pool.query(
    `SELECT id FROM workflow_tasks
     WHERE pr_id = ? AND status = 'pending' AND assigned_role = 'Requester'
       AND task_type = 'RFQ_POST_APPROVAL' AND assigned_user_id = ?
     LIMIT 1`,
    [prId, userId]
  );
  return Boolean(rows.length);
}

async function reopenCancelledPoAsRequesterDraft(prId, requesterUserId = null) {
  const [rows] = await pool.query(
    `SELECT id FROM purchase_orders
     WHERE pr_id = ? AND status = 'cancelled'
     ORDER BY id DESC LIMIT 1`,
    [prId]
  );
  const [draftRows] = await pool.query(
    `SELECT id FROM purchase_orders WHERE pr_id = ? AND status = 'draft' ORDER BY id DESC LIMIT 1`,
    [prId]
  );
  if (draftRows.length || !rows.length) return draftRows[0]?.id || null;
  await pool.query(
    `UPDATE purchase_orders SET
       status = 'draft',
       po_sign_step = 'requester',
       signed_at = NULL,
       signer_id = NULL,
       signature_name = NULL,
       signature_image_path = NULL,
       signer_comments = NULL,
       signer_designation = NULL,
       signed_pdf_path = NULL,
       cancellation_reason = NULL,
       cancelled_by = NULL,
       cancelled_at = NULL,
       created_by = COALESCE(?, created_by),
       updated_at = NOW()
     WHERE id = ?`,
    [requesterUserId || null, rows[0].id]
  );
  return rows[0].id;
}

export async function getPoCreateContext(user, prId) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');
  if (user.role === 'Requester') {
    if (Number(pr.requesterId) !== Number(user.id)) {
      throw new Error('Only the PR requester can create this PO');
    }
    const handedToRequester =
      pr.poCreationBy === 'requester' || (await requesterHasCreatePoTask(prId, user.id));
    if (!handedToRequester) {
      throw new Error('Only the PR requester can create this PO');
    }
    if (pr.poCreationBy !== 'requester') {
      await pool.query(`UPDATE purchase_requests SET po_creation_by = 'requester' WHERE id = ?`, [prId]);
      pr.poCreationBy = 'requester';
    }
    await reopenCancelledPoAsRequesterDraft(prId, user.id);
  } else if (user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Unauthorized');
  }

  const vendor = await getRecommendedVendor(prId);
  const [subRows] = await pool.query(
    `SELECT payment_terms, delivery_terms, quoted_price, custom_fields FROM vendor_quotation_submissions
     WHERE rfq_invitation_id = ? AND status = 'submitted' ORDER BY round DESC LIMIT 1`,
    [vendor.id]
  );
  const quote = subRows[0] || {};

  const lineItems = applyQuotePricesToLineItems(
    await lookupUnitsFromItemMaster(pr.lineItems || []),
    quoteLinesFromSubmission(quote.custom_fields)
  );

  let draftSql = `SELECT id FROM purchase_orders WHERE pr_id = ? AND status = 'draft'`;
  const draftParams = [prId];
  if (user.role !== 'Requester' && !canEditAnyScmPurchaseOrder(user)) {
    draftSql += ` AND created_by = ?`;
    draftParams.push(user.id);
  }
  draftSql += ` ORDER BY updated_at DESC, id DESC LIMIT 1`;
  const [draftRows] = await pool.query(draftSql, draftParams);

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
      poCreationBy: pr.poCreationBy === 'requester' ? 'requester' : 'scm',
      totalAmount: pr.totalAmount,
      currency: pr.currency,
      purchaseType: pr.purchaseType,
      purchaseTypeLabel: pr.purchaseTypeLabel,
      placeOfDelivery: pr.placeOfDelivery || '',
      billingAddress: pr.billingAddress || '',
      billingLocation: pr.billingLocation || '',
      billingGstNo: pr.billingGstNo || '',
      deliveryPoc: pr.deliveryPoc || '',
      deliveryPocEmail: pr.deliveryPocEmail || '',
      deliveryPocPhone: pr.deliveryPocPhone || '',
      projectManagerHo: pr.projectManagerHo || '',
      projectManagerContact: pr.projectManagerContact || '',
      projectManagerEmail: pr.projectManagerEmail || '',
      expectedDeliveryTimeline: pr.expectedDeliveryTimeline || '',
      paymentTerms: pr.paymentTerms || '',
      scopeOfWork: pr.scopeOfWork || '',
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
  };
}

function displayChoice(value, allowed, fallback) {
  const raw = String(value || '').trim().toLowerCase();
  return allowed.find((option) => option.toLowerCase() === raw) || fallback;
}

/** Manual Create PO: type a PR number and fill details plus every vendor quote round. */
export async function getManualPoPrefillByPrNumber(prNumber) {
  const number = String(prNumber || '').trim();
  if (number.length < 3) throw new Error('Enter a PR reference number');
  const [idRows] = await pool.query(
    `SELECT id FROM purchase_requests WHERE LOWER(TRIM(pr_number)) = LOWER(?) LIMIT 1`,
    [number]
  );
  if (!idRows.length) return null;

  const pr = await getPurchaseRequestById(idRows[0].id);
  if (!pr) return null;

  const [quoteRows] = await pool.query(
    `SELECT ri.id AS invitation_id, ri.vendor_name, ri.vendor_email, ri.round AS invite_round,
            vqs.id AS submission_id, vqs.round AS submission_round, vqs.quoted_price,
            vqs.lead_time_days, vqs.payment_terms, vqs.delivery_terms, vqs.quotation_file_name
     FROM rfq_invitations ri
     LEFT JOIN vendor_quotation_submissions vqs
       ON vqs.rfq_invitation_id = ri.id
      AND vqs.status IN ('submitted', 'sent_back', 'accepted')
     WHERE ri.pr_id = ?
     ORDER BY ri.id, vqs.id`,
    [pr.id]
  );
  const [cfgRows] = await pool.query(
    `SELECT recommended_invitation_id FROM rfq_configs WHERE pr_id = ? LIMIT 1`,
    [pr.id]
  );
  const recommendedId = Number(cfgRows[0]?.recommended_invitation_id || 0);

  const latest = new Map();
  for (const row of quoteRows) {
    const round = Math.max(1, Number(row.submission_round) || Number(row.invite_round) || 1);
    latest.set(`${row.invitation_id}::${round}`, { ...row, round });
  }

  const emails = [
    ...new Set(
      [...latest.values()]
        .map((row) => String(row.vendor_email || '').trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  const vendorIds = new Map();
  if (emails.length) {
    const [vendorRows] = await pool.query(
      `SELECT id, email FROM vendors WHERE LOWER(TRIM(email)) IN (${emails.map(() => '?').join(',')})`,
      emails
    );
    for (const vendor of vendorRows) {
      vendorIds.set(String(vendor.email || '').trim().toLowerCase(), String(vendor.id));
    }
  }

  let recommendedRound = 0;
  if (recommendedId) {
    for (const row of latest.values()) {
      if (Number(row.invitation_id) === recommendedId) {
        recommendedRound = Math.max(recommendedRound, row.round);
      }
    }
  }

  const byRound = new Map();
  for (const row of latest.values()) {
    if (!byRound.has(row.round)) byRound.set(row.round, []);
    const email = String(row.vendor_email || '').trim();
    const fileName = String(row.quotation_file_name || '').trim();
    byRound.get(row.round).push({
      vendorId: vendorIds.get(email.toLowerCase()) || '',
      vendorName: row.vendor_name || '',
      vendorEmail: email,
      quotedPrice: row.quoted_price != null && row.submission_id ? Number(row.quoted_price) : '',
      leadTime: row.lead_time_days != null && row.submission_id ? String(row.lead_time_days) : '',
      paymentTerms: row.payment_terms || pr.paymentTerms || 'Net 30 Days',
      recommended: recommendedId > 0 && Number(row.invitation_id) === recommendedId && row.round === recommendedRound,
      files: fileName ? [{ fileName }] : [],
    });
  }

  const comparisonRounds = [...byRound.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([round, vendorQuotes]) => ({
      round,
      label: `Round ${round}`,
      notes: '',
      vendorQuotes,
    }));

  const recommendedRow =
    [...latest.values()].find(
      (row) => Number(row.invitation_id) === recommendedId && row.round === recommendedRound && row.submission_id
    ) ||
    [...latest.values()]
      .filter((row) => row.submission_id)
      .sort((a, b) => b.round - a.round)[0] ||
    null;

  const lineItems = await lookupUnitsFromItemMaster(pr.lineItems || []);
  const vendorName = recommendedRow?.vendor_name || pr.vendorName || '';
  const vendorEmail = recommendedRow?.vendor_email || pr.vendorEmail || '';

  return {
    pr: {
      id: pr.id,
      prNumber: pr.prNumber,
      title: pr.title || '',
      department: pr.department || '',
      requester: pr.requester || '',
      justification: pr.justification || '',
      scopeOfWork: pr.scopeOfWork || '',
      paymentTerms: pr.paymentTerms || '',
      requestType: displayChoice(pr.requestType, ['Opex', 'Capex', 'Service'], 'Opex'),
      priority: displayChoice(pr.priority, ['Low', 'Medium', 'High', 'Critical'], 'Medium'),
      entityId: pr.entityId || null,
      entityName: pr.entityName || '',
      entityCode: pr.entityCode || '',
      entityCostCenter: pr.entityCostCenter || '',
      currency: pr.currency,
      purchaseType: pr.purchaseType === 'work_order' ? 'work_order' : 'purchase_order',
      purchaseTypeLabel: pr.purchaseTypeLabel || '',
      placeOfDelivery: pr.placeOfDelivery || '',
      billingAddress: pr.billingAddress || '',
      billingGstNo: pr.billingGstNo || '',
      billingLocation: pr.billingLocation || '',
      deliveryPoc: pr.deliveryPoc || '',
      deliveryPocEmail: pr.deliveryPocEmail || '',
      deliveryPocPhone: pr.deliveryPocPhone || '',
      projectManagerHo: pr.projectManagerHo || '',
      projectManagerContact: pr.projectManagerContact || '',
      projectManagerEmail: pr.projectManagerEmail || '',
      requiredDate: pr.requiredDate || '',
      lineItems,
    },
    comparisonRounds,
    vendor: vendorName
      ? {
          name: vendorName,
          email: vendorEmail,
          paymentTerms: recommendedRow?.payment_terms || pr.paymentTerms || 'Net 30 Days',
          deliveryTerms: recommendedRow?.delivery_terms || '',
          quotedPrice: recommendedRow?.quoted_price != null ? Number(recommendedRow.quoted_price) : 0,
          leadTime: Number(recommendedRow?.lead_time_days) || 0,
        }
      : null,
  };
}

async function lookupVendorMaster(vendorEmail, vendorName, extras = {}) {
  const email = String(vendorEmail || '').trim();
  const name = String(vendorName || '').trim();
  const gst = String(extras.gst || extras.gstNumber || extras.gst_number || '').trim();
  const vendorId = Number(extras.vendorId || extras.vendor_id || 0);
  const select = `SELECT id, name, email, address, gst_number, pan_number, phone FROM vendors`;

  if (vendorId > 0) {
    const [byId] = await pool.query(`${select} WHERE id = ? LIMIT 1`, [vendorId]);
    if (byId[0]) return byId[0];
  }

  // Exact name, GST, or email — prefer these over soft matches.
  if (name) {
    const [byName] = await pool.query(
      `${select} WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1`,
      [name]
    );
    if (byName[0]) return byName[0];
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

  // Same email domain + matching legal name (quote contact vs master inbox).
  const domain = email.includes('@') ? email.split('@').pop().trim().toLowerCase() : '';
  if (domain && domain.includes('.') && name) {
    const [byDomain] = await pool.query(`${select} WHERE LOWER(email) LIKE ? LIMIT 40`, [
      `%@${domain.replace(/[%_]/g, '')}`,
    ]);
    const domainHit = pickBestVendorCandidate(byDomain, name);
    if (domainHit) return domainHit;
  }

  // Pvt. Ltd. vs Private Limited / M/s — soft match on distinctive name tokens
  const key = vendorNameKey(name);
  if (key) {
    const tokens = key
      .split(' ')
      .filter((part) => part.length >= 4)
      .sort((a, b) => b.length - a.length);
    const tried = new Set();
    for (const token of tokens.slice(0, 3)) {
      const safe = token.replace(/[%_]/g, '');
      if (!safe || tried.has(safe)) continue;
      tried.add(safe);
      const [cands] = await pool.query(`${select} WHERE LOWER(name) LIKE ? LIMIT 40`, [`%${safe}%`]);
      const hit = pickBestVendorCandidate(cands, name);
      if (hit) return hit;
    }
  }
  return {};
}

async function overlayVendorMasterOnPo(po) {
  if (!po) return po;
  const master = await lookupVendorMaster(po.vendorEmail, po.vendorName, {
    gst: po.vendorGst,
    vendorId: po.vendorId || po.vendor_id,
  });
  if (!master?.id && !master?.email && !master?.name && !master?.address && !master?.gst_number) {
    return po;
  }
  const same =
    (Number(po.vendorId || po.vendor_id) > 0 &&
      Number(po.vendorId || po.vendor_id) === Number(master.id)) ||
    sameVendorName(po.vendorName, master.name) ||
    (po.vendorEmail &&
      master.email &&
      String(po.vendorEmail).trim().toLowerCase() === String(master.email).trim().toLowerCase()) ||
    (po.vendorEmail &&
      master.email &&
      String(po.vendorEmail).includes('@') &&
      String(master.email).includes('@') &&
      String(po.vendorEmail).split('@').pop().trim().toLowerCase() ===
        String(master.email).split('@').pop().trim().toLowerCase() &&
      sameVendorName(po.vendorName, master.name)) ||
    (po.vendorGst &&
      master.gst_number &&
      String(po.vendorGst).replace(/\s+/g, '').toUpperCase() ===
        String(master.gst_number).replace(/\s+/g, '').toUpperCase()) ||
    // Soft lookup already resolved a unique master row for this PO name
    (Number(master.id) > 0 && sameVendorName(po.vendorName, master.name));
  // If lookup returned a master row for this name/email, always fill missing GST/address/PAN.
  // Avoid swapping a completely unrelated vendor when names do not relate at all.
  const nameRelated =
    same ||
    (master.name &&
      po.vendorName &&
      (vendorNameKey(po.vendorName).includes(vendorNameKey(master.name).split(' ')[0] || '—') ||
        vendorNameKey(master.name).includes(vendorNameKey(po.vendorName).split(' ')[0] || '—')));
  if (!nameRelated) return po;
  return {
    ...po,
    vendorId: Number(master.id) || po.vendorId || null,
    vendorName: master.name || po.vendorName,
    vendorEmail: master.email || po.vendorEmail,
    vendorAddress: master.address || po.vendorAddress || '',
    vendorGst: master.gst_number || po.vendorGst || '',
    vendorPan: master.pan_number || po.vendorPan || '',
    vendorPhone: master.phone || po.vendorPhone || '',
  };
}

export { overlayVendorMasterOnPo };

async function resolvePoDraftContent(prId, body) {
  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');

  let vendor;
  let usingRecommendedVendor = false;
  try {
    vendor = await getRecommendedVendor(prId);
    usingRecommendedVendor = Boolean(String(vendor?.vendor_name || '').trim());
  } catch (err) {
    const name = String(body?.vendorName || '').trim();
    const email = String(body?.vendorEmail || '').trim();
    if (!name) throw err;
    vendor = {
      vendor_name: name,
      vendor_email: email || `${name.replace(/\s+/g, '.').toLowerCase()}@imported.local`,
    };
  }
  if (!usingRecommendedVendor && body?.vendorName) {
    vendor = {
      ...vendor,
      vendor_name: String(body.vendorName).trim() || vendor.vendor_name,
      vendor_email: String(body.vendorEmail || '').trim() || vendor.vendor_email,
    };
  }
  const vendorMaster = await lookupVendorMaster(vendor.vendor_email, vendor.vendor_name, {
    vendorId: vendor.vendor_id || vendor.vendorId || body?.vendorId || pr?.vendorId || pr?.vendor_id,
  });
  const masterIsSame =
    (Number(vendor.vendor_id || vendor.vendorId || body?.vendorId || pr?.vendorId || pr?.vendor_id) > 0 &&
      Number(vendor.vendor_id || vendor.vendorId || body?.vendorId || pr?.vendorId || pr?.vendor_id) ===
        Number(vendorMaster.id)) ||
    sameVendorName(vendor.vendor_name, vendorMaster.name) ||
    (vendor.vendor_email &&
      vendorMaster.email &&
      String(vendor.vendor_email).trim().toLowerCase() === String(vendorMaster.email).trim().toLowerCase());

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
  Object.assign(resolvedPoTermsDetails, quoteMerged.poTermsDetails);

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
  const { discountAmount, grandTotal } = poTotalsWithDiscount(
    subtotal,
    taxAmount,
    body?.discountAmount ?? body?.discount_amount
  );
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
    vendorName: masterIsSame ? vendorMaster.name || vendor.vendor_name : vendor.vendor_name,
    vendorEmail: masterIsSame ? vendorMaster.email || vendor.vendor_email : vendor.vendor_email,
    vendorAddress:
      String(body?.vendorAddress || body?.vendor_address || '').trim() ||
      (masterIsSame ? vendorMaster.address || '' : ''),
    vendorGst:
      String(body?.vendorGst || body?.vendor_gst || body?.gstNumber || '').trim() ||
      (masterIsSame ? vendorMaster.gst_number || '' : ''),
    vendorPan:
      String(body?.vendorPan || body?.vendor_pan || body?.panNumber || '').trim() ||
      (masterIsSame ? vendorMaster.pan_number || '' : ''),
    vendorPhone:
      String(body?.vendorPhone || body?.vendor_phone || body?.phone || '').trim() ||
      (masterIsSame ? vendorMaster.phone || '' : ''),
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms: resolvedPaymentTerms,
    incoterms,
    modeOfShipment: String(resolvedPoTermsDetails.modeOfShipment || body?.modeOfShipment || '').trim(),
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
    discountAmount,
    grandTotal,
    lineItems: mappedLineItems,
  };
}

/** Build PO draft payload without a Purchase Request (manual create). */
export async function resolveManualPoDraftContent(body = {}, options = {}) {
  const forPreview = Boolean(options.forPreview);
  const manualRecommended = recommendedQuoteFromRounds(body.comparisonRounds);
  let vendorName = String(manualRecommended?.vendor_name || body.vendorName || '').trim();
  let vendorEmail = String(manualRecommended?.vendor_email || body.vendorEmail || '').trim();
  if (!vendorName) {
    if (forPreview) vendorName = 'Vendor Name';
    else throw new Error('Vendor name is required');
  }
  if (!vendorEmail) {
    if (forPreview) vendorEmail = 'vendor@example.com';
    else throw new Error('Vendor email is required');
  }

  const vendorMaster = await lookupVendorMaster(vendorEmail, vendorName, {
    vendorId: body.vendorId || body.vendor_id,
    gst: body.vendorGst || body.gstNumber || body.gst_number,
  });
  const masterIsSame =
    (Number(body.vendorId || body.vendor_id) > 0 &&
      Number(body.vendorId || body.vendor_id) === Number(vendorMaster.id)) ||
    sameVendorName(vendorName, vendorMaster.name) ||
    (vendorEmail &&
      vendorMaster.email &&
      vendorEmail.toLowerCase() === String(vendorMaster.email).trim().toLowerCase());
  if (masterIsSame && vendorMaster.email) vendorEmail = vendorMaster.email;
  if (masterIsSame && vendorMaster.name) vendorName = vendorMaster.name;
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
  Object.assign(resolvedPoTermsDetails, quoteMerged.poTermsDetails);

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
  const { discountAmount, grandTotal } = poTotalsWithDiscount(
    subtotal,
    taxAmount,
    body?.discountAmount ?? body?.discount_amount
  );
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
    vendorName,
    vendorEmail,
    vendorAddress:
      String(body.vendorAddress || body.vendor_address || '').trim() ||
      (masterIsSame ? vendorMaster.address || '' : ''),
    vendorGst:
      String(body.vendorGst || body.vendor_gst || body.gstNumber || '').trim() ||
      (masterIsSame ? vendorMaster.gst_number || '' : ''),
    vendorPan:
      String(body.vendorPan || body.vendor_pan || body.panNumber || '').trim() ||
      (masterIsSame ? vendorMaster.pan_number || '' : ''),
    vendorPhone:
      String(body.vendorPhone || body.vendor_phone || body.phone || '').trim() ||
      (masterIsSame ? vendorMaster.phone || '' : ''),
    deliveryAddress,
    expectedDeliveryDate,
    poDate,
    paymentTerms: resolvedPaymentTerms,
    incoterms,
    modeOfShipment: String(resolvedPoTermsDetails.modeOfShipment || body?.modeOfShipment || '').trim(),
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
    discountAmount,
    grandTotal,
    lineItems: mappedLineItems,
  };
}

async function loadPrPoCreation(prId) {
  if (!prId) return null;
  const [rows] = await pool.query(
    `SELECT id, po_creation_by, requester_id FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  return rows[0] || null;
}

function prIsRequesterPo(prRow) {
  return String(prRow?.po_creation_by || 'scm') === 'requester';
}

async function markPrRequesterCreated(prId) {
  if (!prId) return;
  await pool.query(
    `UPDATE purchase_requests SET po_creation_by = 'requester', updated_at = NOW()
     WHERE id = ? AND COALESCE(po_creation_by, 'scm') <> 'requester'`,
    [prId]
  );
}

/** Owning requester may save, preview, and send this PO to Mugesh. */
async function requesterOwnsPoWork(user, prRow, poRow = null) {
  if (user?.role !== 'Requester' || !prRow) return false;
  if (Number(prRow.requester_id) !== Number(user.id)) return false;
  if (prIsRequesterPo(prRow)) return true;
  const step = String(poRow?.po_sign_step || '');
  const handed =
    ['requester', 'mugesh', 'l1', 'signed'].includes(step) ||
    Number(poRow?.created_by) === Number(user.id) ||
    (prRow.id && (await requesterHasCreatePoTask(prRow.id, user.id)));
  if (!handed) return false;
  await markPrRequesterCreated(prRow.id);
  prRow.po_creation_by = 'requester';
  return true;
}

async function assertCanPreviewRequesterPo(user, prId) {
  if (user.role !== 'Requester') return false;
  const prRow = await loadPrPoCreation(prId);
  if (!(await requesterOwnsPoWork(user, prRow))) {
    throw new Error('Unauthorized to preview purchase orders');
  }
  return true;
}

async function resolveRequesterPoL1(requesterId) {
  const [reqRows] = await pool.query(
    `SELECT id, name, email, department_id FROM users WHERE id = ? LIMIT 1`,
    [requesterId]
  );
  const requester = reqRows[0];
  if (!requester?.email) throw new Error('Requester is not configured for L1 assignment');
  const l1 = await getL1ManagerForEmail(requester.email);
  if (!l1?.email) throw new Error('L1 Manager is not configured for this requester');
  const userId = await ensureHodApproverUser(
    { email: l1.email, name: l1.name || l1.email },
    requester.department_id
  );
  const [l1Rows] = await pool.query(
    `SELECT id, name, email FROM users WHERE id = ? LIMIT 1`,
    [userId]
  );
  if (!l1Rows[0]) throw new Error('L1 Manager user is not in the system');
  return l1Rows[0];
}

async function resolveMugeshSigner() {
  return resolveRequesterPoSigner(SASS_MUGESH_EMAIL);
}

async function resolveRequesterPoSigner(preferredEmail) {
  const email = normalizeRequesterPoSignerEmail(preferredEmail);
  const isSusmitha = email === String(SUSMITHA_EMAIL).toLowerCase();
  const meta = isSusmitha
    ? { email: SUSMITHA_EMAIL, name: SUSMITHA_PO_NAME }
    : { email: SASS_MUGESH_EMAIL, name: SASS_MUGESH_NAME };
  const userId = await ensureApproverUser(meta, 'CFO');
  if (isSusmitha) {
    try {
      const { syncEmailNavPermissions } = await import('./permissionService.js');
      await syncEmailNavPermissions(userId, meta.email);
    } catch (err) {
      console.warn('Susmitha PO Approval nav sync skipped:', err?.message || err);
    }
  }
  const [rows] = await pool.query(
    `SELECT id, name, email, designation FROM users WHERE id = ? LIMIT 1`,
    [userId]
  );
  if (rows[0]) return rows[0];
  const [byEmail] = await pool.query(
    `SELECT id, name, email, designation FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1`,
    [meta.email]
  );
  if (!byEmail[0]) throw new Error(`${meta.name} is not configured as a user`);
  return byEmail[0];
}

async function designationForUser(userRow) {
  const stored = String(userRow?.designation || '').trim();
  if (stored) return stored.slice(0, 150);
  const lookedUp = await lookupEmployeeDesignation(userRow?.email);
  if (!lookedUp) return '';
  try {
    await pool.query(`UPDATE users SET designation = ? WHERE id = ? AND (designation IS NULL OR designation = '')`, [
      lookedUp,
      userRow.id,
    ]);
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR') {
      console.warn('Could not store designation:', err.message);
    }
  }
  return lookedUp.slice(0, 150);
}

async function previousRequesterPoSignerEmail(prId, conn = pool) {
  if (!prId) return '';
  const [rows] = await conn.query(
    `SELECT u.email
     FROM workflow_tasks wt
     JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ? AND wt.task_type = 'PO_MUGESH_SIGN'
     ORDER BY wt.id DESC
     LIMIT 1`,
    [prId]
  );
  const email = String(rows[0]?.email || '').trim().toLowerCase();
  if (email.includes('susmitha.s@') || email.includes('mugesh.m@')) return email;
  return '';
}

async function assignRequesterPoMugesh(conn, poRow, actor, body = {}) {
  const prRow = await loadPrPoCreation(poRow.pr_id);
  if (!prIsRequesterPo(prRow)) return null;
  const requestedEmail =
    body?.requesterPoSignerEmail ||
    body?.requester_po_signer_email ||
    body?.poSignerEmail ||
    body?.signerEmail ||
    body?.requesterPoSignerName ||
    '';
  const preferredEmail =
    requestedEmail || (await previousRequesterPoSignerEmail(poRow.pr_id, conn)) || SASS_MUGESH_EMAIL;
  const mugesh = await resolveRequesterPoSigner(preferredEmail);
  const display = requesterPoSignerDisplay(mugesh);
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  const due = dueDate.toISOString().split('T')[0];
  await conn.query(
    `UPDATE purchase_orders SET po_sign_step = 'mugesh', status = 'pending_approval', updated_at = NOW() WHERE id = ?`,
    [poRow.id]
  );
  await conn.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND status = 'pending'
       AND task_type IN ('PO_REVISION', 'PO_APPROVAL', 'PO_MUGESH_SIGN')`,
    [poRow.pr_id]
  );
  await conn.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PO_MUGESH_SIGN', 'CFO', ?, 'pending', ?)`,
    [poRow.pr_id, mugesh.id, due]
  );
  return { mugesh, actor, display };
}

function notifyRequesterPoMugesh(po, mugesh, actor) {
  if (!mugesh?.email) return;
  const display = requesterPoSignerDisplay(mugesh);
  queuePoWorkflowNotification(po, {
    action: 'assign',
    stageLabel: `${display.name} Sign & Upload`,
    recipientEmails: [mugesh.email],
    recipientName: display.name,
    actorName: actor?.name || 'Requester',
    actorRole: actor?.role || 'Requester',
    remarks: `${po.poNumber || 'PO'} sent to ${display.name} for sign and upload`,
    portalUrl: poPortalUrl('/scm/po-approval'),
    ctaLabel: 'Sign & Upload',
    bccOps: false,
    notifyWhatsApp: false,
    ccEmails: [],
  });
}

export async function buildPoPreviewDocument(user, prId, body) {
  const requesterPreview = await assertCanPreviewRequesterPo(user, prId);
  if (
    !requesterPreview &&
    user.role !== 'SCM Buyer' &&
    user.role !== 'SCM Manager' &&
    user.role !== 'Super Admin'
  ) {
    throw new Error('Unauthorized to preview purchase orders');
  }
  if (!body?.lineItems?.length) throw new Error('At least one line item is required for preview');
  const preview = await overlayVendorMasterOnPo(await resolvePoDraftContent(prId, body));
  if (requesterPreview && preview) {
    preview.poCreationBy = 'requester';
    preview.poSignStep = preview.poSignStep || 'requester';
  }
  return preview;
}

export async function buildPoPreviewForPo(user, poId, body) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const prRow = rows[0].pr_id ? await loadPrPoCreation(rows[0].pr_id) : null;
  const requesterOwns = await requesterOwnsPoWork(user, prRow, rows[0]);
  if (
    !requesterOwns &&
    user.role !== 'SCM Manager' &&
    user.role !== 'SCM Buyer' &&
    user.role !== 'Super Admin'
  ) {
    throw new Error('Unauthorized to preview PO edits');
  }
  if (!body?.lineItems?.length) throw new Error('At least one line item is required for preview');
  if (!rows[0].pr_id) {
    return attachStoredPoSignature(
      await overlayVendorMasterOnPo(
        await resolveManualPoDraftContent({
          ...body,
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
  const preview = attachStoredPoSignature(
    await overlayVendorMasterOnPo(
      await resolvePoDraftContent(rows[0].pr_id, {
        ...body,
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
  if (preview && prIsRequesterPo(prRow)) {
    preview.poCreationBy = 'requester';
    preview.poSignStep = preview.poSignStep || rows[0].po_sign_step || 'requester';
  }
  return preview;
}

export async function createPurchaseOrder(user, prId, body) {
  let prFlag = await loadPrPoCreation(prId);
  if (
    user.role === 'Requester' &&
    prFlag &&
    !prIsRequesterPo(prFlag) &&
    Number(prFlag.requester_id) === Number(user.id) &&
    (await requesterHasCreatePoTask(prId, user.id))
  ) {
    await pool.query(`UPDATE purchase_requests SET po_creation_by = 'requester' WHERE id = ?`, [prId]);
    await reopenCancelledPoAsRequesterDraft(prId, user.id);
    prFlag = await loadPrPoCreation(prId);
  }
  const requesterCreates = prIsRequesterPo(prFlag);
  if (requesterCreates) {
    const isOwner = user.role === 'Requester' && Number(prFlag.requester_id) === Number(user.id);
    if (!isOwner && user.role !== 'Super Admin') {
      throw new Error('Only the PR requester can create this PO');
    }
  } else if (user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Only SCM Buyer can create purchase orders');
  }

  const pr = await getPurchaseRequestById(prId);
  if (!pr) throw new Error('PR not found');

  const [existingRows] = await pool.query(
    `SELECT id, status, created_by FROM purchase_orders
     WHERE pr_id = ?
       AND status IN ('draft', 'pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
     ORDER BY id DESC`,
    [prId]
  );
  const existingNonDraft = existingRows.find((r) => String(r.status) !== 'draft');
  if (existingNonDraft) throw new Error('A purchase order already exists for this PR');

  // Save Draft / send-back revise → Send for Approval: promote draft to SCM Manager (Rajeev)
  const existingDraft = existingRows.find((r) => String(r.status) === 'draft');
  if (existingDraft) {
    if (
      user.role === 'SCM Buyer' &&
      Number(existingDraft.created_by) !== Number(user.id) &&
      !canEditAnyScmPurchaseOrder(user)
    ) {
      throw new Error('You can only send your own draft POs');
    }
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
    discountAmount,
    grandTotal,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

  const entityIdForNumber = Number(pr.entityId || body.entityId || 0);
  if (!entityIdForNumber) {
    throw new Error('PR has no entity. Set entity on the PR before creating a PO.');
  }
  let approvalManager = null;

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
        annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, discount_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        discountAmount || 0,
        initialStatus,
      ]
    );

    const poId = result.insertId;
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

    let requesterSign = null;
    if (!skipApproval && requesterCreates) {
      requesterSign = await assignRequesterPoMugesh(conn, { id: poId, pr_id: prId }, user, body);
    } else if (!skipApproval) {
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + 2);
      approvalManager = await assignPoApprovalManager(conn, {
        poId,
        prId,
        body,
        entityId: entityIdForNumber,
        entityName: resolvedEntity || pr.entityName || pr.entity || '',
        dueDateStr: dueDate.toISOString().split('T')[0],
      });
    }

    // Complete Create PO step and mark PR as PO created
    await conn.query(
      `UPDATE purchase_requests
       SET status = 'APPROVED', current_stage = 'PO_CREATED', updated_at = NOW()
       WHERE id = ?`,
      [prId]
    );
    await conn.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL'
         AND assigned_role IN ('SCM Buyer', 'Requester') AND status = 'pending'`,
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
          : requesterSign
            ? `PO ${poNumber} created and sent to ${requesterSign.display?.name || requesterSign.mugesh?.name || 'approver'} for sign and upload`
            : `PO ${poNumber} created and sent for SCM Manager approval`,
      ]
    );

    const [poRows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    const po = await enrichPO(poRows[0]);
    try {
    const { fileName } = await generatePoPdf(po, { fileName: `${poNumber}_draft.pdf` });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    po.pdfPath = fileName;
    } catch (pdfErr) {
      console.warn(`PO PDF after create failed for ${poNumber}:`, pdfErr.message);
    }

    if (requesterSign?.mugesh) {
      po.poSignerName = requesterSign.display?.name || requesterSign.mugesh.name || '';
      po.poSignerEmail = requesterSign.mugesh.email || '';
    }

    if (!skipApproval && requesterSign?.mugesh) {
      notifyRequesterPoMugesh(po, requesterSign.mugesh, user);
    } else if (!skipApproval) {
      await notifyScmManagerPoApproval(po, {
        actorName: user.name,
        actorRole: user.role,
        manager: approvalManager,
        remarks: `PO ${poNumber} created and sent for SCM Manager approval`,
      });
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
  if (user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Only SCM Buyer can create purchase orders');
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
      if (
        user.role === 'SCM Buyer' &&
        Number(draftRow.created_by) !== Number(user.id) &&
        !canEditAnyScmPurchaseOrder(user)
      ) {
        throw new Error('You can only send your own draft POs');
      }
      // updatePurchaseOrder (canBuyerRevise) assigns official number + pending_approval → Rajeev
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
    discountAmount,
    grandTotal,
    vendorName,
    vendorEmail,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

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
        annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, discount_amount, status, manual_context_json)
       VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        discountAmount || 0,
        initialStatus,
        null,
      ]
    );

    const poId = result.insertId;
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

    let manualManager = null;
    if (!skipApproval) {
      manualManager = await assignPoApprovalManager(conn, {
        poId,
        body,
        entityId: entityIdForNumber,
        entityName: resolvedEntity || '',
      });
    }

    await conn.commit();

    const [poRows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    const po = await enrichPO(poRows[0]);
    try {
      const { fileName } = await generatePoPdf(po, {
        fileName: `${poNumber}_draft.pdf`,
        signed: false,
      });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    po.pdfPath = fileName;
    } catch (pdfErr) {
      console.warn(`Manual PO PDF after create failed for ${poNumber}:`, pdfErr.message);
    }

    if (!skipApproval) {
      await notifyScmManagerPoApproval(po, {
        actorName: user.name,
        actorRole: user.role,
        manager: manualManager,
        remarks: `Manual ${poNumber} created and sent for approval`,
      });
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
    const priced = poTotalsWithDiscount(
      subtotal,
      taxAmount,
      payload.discountAmount ?? payload.discount_amount
    );
    draft.subtotal = subtotal;
    draft.taxAmount = taxAmount;
    draft.discountAmount = priced.discountAmount;
    draft.grandTotal = priced.grandTotal;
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

/** Save or update a draft PO / WO (PR-linked or manual). */
export async function savePurchaseOrderDraft(user, body = {}) {
  const poId = Number(body.poId || body.id || 0) || null;
  let existing = null;
  if (poId) {
    const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    existing = rows[0] || null;
    if (!existing) throw new Error('PO not found');
  }
  const amendmentSave = Boolean(
    amendmentPoNumberOrNull(body.poNumber || existing?.po_number) ||
      String(body.referencePoNumber || '').trim()
  );
  // An amendment is a new document. Do not attach the original PR — that PR already has a PO.
  let prId = amendmentSave ? null : Number(body.prId || existing?.pr_id || 0) || null;
  let prFlag = prId ? await loadPrPoCreation(prId) : null;
  if (prFlag && !(await requesterOwnsPoWork(user, prFlag, existing))) {
    if (
      user.role === 'Requester' &&
      Number(prFlag.requester_id) === Number(user.id) &&
      (await requesterHasCreatePoTask(prId, user.id))
    ) {
      await markPrRequesterCreated(prId);
      await reopenCancelledPoAsRequesterDraft(prId, user.id);
      prFlag = await loadPrPoCreation(prId);
    }
  } else if (user.role === 'Requester' && prFlag && !prIsRequesterPo(prFlag)) {
    prFlag = await loadPrPoCreation(prId);
  }
  const requesterDraft = await requesterOwnsPoWork(user, prFlag, existing);
  if (!requesterDraft && user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Only SCM Buyer can save PO drafts');
  }

  if (poId) {
    const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
    existing = rows[0] || null;
    if (!existing) throw new Error('PO not found');
    if (existing.status !== 'draft') throw new Error('Only draft POs can be saved with Save Draft');
    if (user.role === 'SCM Buyer' && existing.created_by !== user.id && !canEditAnyScmPurchaseOrder(user)) {
      throw new Error('You can only edit your own draft POs');
    }
  } else if (prId) {
    const [active] = await pool.query(
      `SELECT id FROM purchase_orders WHERE pr_id = ? AND status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor') LIMIT 1`,
      [prId]
    );
    if (active.length) throw new Error('A purchase order already exists for this PR');

    if (canEditAnyScmPurchaseOrder(user) || requesterDraft) {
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
    discountAmount,
    grandTotal,
    vendorName,
    vendorEmail,
    rfqInvitationId,
  } = resolved;

  const purchaseType = normalizePurchaseType(
    body.purchaseType || existing?.purchase_type || 'purchase_order'
  );
  let referencePoNumber =
    body.referencePoNumber !== undefined
      ? body.referencePoNumber?.trim() || null
      : existing?.reference_po_number || null;
  if (!referencePoNumber && amendmentPoNumberOrNull(body.poNumber || existing?.po_number)) {
    const base = basePoNumber(body.poNumber || existing?.po_number);
    if (base) {
      const [found] = await pool.query(
        `SELECT id FROM purchase_orders WHERE LOWER(po_number) = LOWER(?) LIMIT 1`,
        [base]
      );
      if (found.length) referencePoNumber = base;
    }
  }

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
      const requestedAmendment = !existing.pr_id ? amendmentPoNumberOrNull(body.poNumber) : null;
      const keepOfficialManualNumber =
        !existing.pr_id && existingNo && !isDraftPlaceholderPoNumber(existingNo);
      if (requestedAmendment) {
        if (requestedAmendment.toLowerCase() !== existingNo.toLowerCase()) {
          await assertPoNumberAvailable(
            requestedAmendment,
            existing.id,
            conn,
            purchaseTypeLabel(purchaseType)
          );
        }
        poNumber = requestedAmendment;
      } else {
        poNumber = keepOfficialManualNumber ? existingNo : stableDraftPoNumber(existing.id);
      }
      savedPoId = existing.id;
      await conn.query(
        `UPDATE purchase_orders SET
          po_number = ?,
          reference_po_number = ?,
          vendor_name = ?, vendor_email = ?,
          delivery_address = ?, expected_delivery_date = ?, po_date = ?, payment_terms = ?, incoterms = ?,
          special_instructions = ?, po_type = ?, purchase_type = ?, letterhead_header = ?, letterhead_id = ?, entity_id = ?, entity = ?,
          header_logo = ?, footer_logo = ?, terms_clauses = ?, annexure_clauses = ?, annexure_ii_html = ?,
          po_terms_details = ?, gst_percentage = ?, currency = ?, subtotal = ?, tax_amount = ?, grand_total = ?, discount_amount = ?,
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
          discountAmount || 0,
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
          annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, discount_amount, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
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
          discountAmount || 0,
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
      const requestedAmendment = amendmentPoNumberOrNull(body.poNumber);
      if (requestedAmendment) {
        await assertPoNumberAvailable(
          requestedAmendment,
          null,
          conn,
          purchaseTypeLabel(purchaseType)
        );
        poNumber = requestedAmendment;
      } else {
        poNumber = tempDraftPoNumber(user.id);
      }
      const [result] = await conn.query(
        `INSERT INTO purchase_orders
         (po_number, reference_po_number, pr_id, vendor_name, vendor_email, rfq_invitation_id, created_by,
          delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
          po_type, purchase_type, letterhead_header, letterhead_id, entity_id, entity, header_logo, footer_logo, terms_clauses, annexure_clauses,
          annexure_ii_html, po_terms_details, gst_percentage, currency, subtotal, tax_amount, grand_total, discount_amount, status)
         VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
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
          discountAmount || 0,
        ]
      );
      savedPoId = result.insertId;
      if (!amendmentPoNumberOrNull(poNumber)) {
        poNumber = stableDraftPoNumber(savedPoId);
        await conn.query(`UPDATE purchase_orders SET po_number = ? WHERE id = ?`, [poNumber, savedPoId]);
      }
      await persistDraftLineItems(conn, savedPoId, lineItems);
    }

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
        prDetails: manualContextInput.prDetails?.title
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

export async function listPurchaseOrders(
  user,
  { pendingOnly = false, buyerVerifyOnly = false, approvalQueue = false } = {}
) {
  let sql = `SELECT po.* FROM purchase_orders po WHERE 1=1`;
  const params = [];

  // Cloud Subscription shells are not real POs — never list in SCM PO queues
  sql += ` AND COALESCE(po.purchase_type, 'purchase_order') <> 'sass'`;
  if (isRequesterPoSignerActor(user)) {
    sql += ` AND COALESCE(po.po_sign_step, '') IN ('mugesh', 'signed')
    AND (
      po.signer_id = ?
      OR EXISTS (
        SELECT 1 FROM workflow_tasks wt
        WHERE wt.pr_id = po.pr_id
          AND wt.task_type = 'PO_MUGESH_SIGN'
          AND wt.assigned_user_id = ?
          AND (
            wt.status = 'pending'
            OR COALESCE(po.po_sign_step, '') = 'signed'
          )
      )
    )`;
    params.push(user.id, user.id);
  } else if (user.role === 'SCM Buyer' || user.role === 'SCM Manager') {
    sql += ` AND NOT EXISTS (
      SELECT 1 FROM purchase_requests pr_hide
      WHERE pr_hide.id = po.pr_id AND pr_hide.po_creation_by = 'requester'
    )`;
    if (user.role === 'SCM Manager') {
      const managerEmail = String(user.email || '').trim().toLowerCase();
      const signatureKey = managerEmail.split('@')[0] || '';
      sql += ` AND (
        po.approval_manager_id = ?
        OR po.signer_id = ?
        OR LOWER(TRIM(IFNULL(po.signature_name, ''))) = LOWER(?)
        OR (? <> '' AND LOWER(TRIM(IFNULL(po.signature_name, ''))) = ?)
        OR (
          po.approval_manager_id IS NULL
          AND (
            (
              LOWER(?) = 'rajeev.v@refex.co.in'
              AND NOT (
                LOWER(IFNULL(po.entity, '')) LIKE '%rgml%'
                OR LOWER(IFNULL(po.entity, '')) LIKE '%green mobility%'
                OR EXISTS (
                  SELECT 1 FROM entity_masters em
                  WHERE em.id = po.entity_id
                    AND (
                      UPPER(IFNULL(em.code, '')) = 'RGML'
                      OR LOWER(IFNULL(em.name, '')) LIKE '%green mobility%'
                    )
                )
              )
            )
            OR (
              LOWER(?) = 'meet.g@refex.co.in'
              AND (
                LOWER(IFNULL(po.entity, '')) LIKE '%rgml%'
                OR LOWER(IFNULL(po.entity, '')) LIKE '%green mobility%'
                OR EXISTS (
                  SELECT 1 FROM entity_masters em
                  WHERE em.id = po.entity_id
                    AND (
                      UPPER(IFNULL(em.code, '')) = 'RGML'
                      OR LOWER(IFNULL(em.name, '')) LIKE '%green mobility%'
                    )
                )
              )
            )
          )
        )
      )`;
      params.push(user.id, user.id, user.name || '', signatureKey, signatureKey, managerEmail, managerEmail);
    }
  } else if (user.role === 'Requester') {
    sql += ` AND EXISTS (
      SELECT 1 FROM purchase_requests pr_own
      WHERE pr_own.id = po.pr_id
        AND pr_own.po_creation_by = 'requester'
        AND pr_own.requester_id = ?
    )`;
    params.push(user.id);
  }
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
  } else if (user.role === 'SCM Buyer' && !canEditAnyScmPurchaseOrder(user)) {
    sql += ` AND po.created_by = ?`;
    params.push(user.id);
  }

  sql += ` ORDER BY
    CASE po.status
      WHEN 'pending_approval' THEN 0
      WHEN 'pending_buyer_verify' THEN 1
      WHEN 'approved' THEN 2
      WHEN 'rejected' THEN 3
      WHEN 'sent_to_vendor' THEN 4
      ELSE 5
    END,
    po.created_at DESC`;
  const [rows] = await pool.query(sql, params);
  return enrichPOListBatch(rows);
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
    includeStats = false,
  } = {}
) {
  if (user.role === 'Requester') {
    await ensureRequesterCreatePoTasks(user);
  }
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

  const requesterOwnPo =
    user.role === 'Requester'
      ? ` AND pr.requester_id = ? AND COALESCE(pr.po_creation_by, 'scm') = 'requester'`
      : '';
  const readyParams = [PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED];
  const poParams = [];
  if (user.role === 'Requester') {
    readyParams.push(user.id);
    poParams.push(user.id);
  }

  const detailedPoStatuses = new Set([
    'pending_approval',
    'pending_buyer_verify',
    'approved',
    'sent_to_vendor',
    'awaiting_grn',
    'grn_completed',
    'invoice_entry',
    'pending_accounts_approval',
    'approved_for_payment',
    'paid',
    'rejected',
    'draft',
    'cancelled',
    'imported',
  ]);
  const includeReady =
    statusFilter === 'all' || statusFilter === 'ready';
  const includePo =
    statusFilter !== 'ready' &&
    (statusFilter === 'all' ||
      ['pending', 'approved', 'rejected', 'sent', 'imported', 'draft', 'cancelled'].includes(statusFilter) ||
      detailedPoStatuses.has(statusFilter));

  const readyTypeFilter = typeSqlValue
    ? ` AND COALESCE(pr.purchase_type, 'purchase_order') = ?`
    : '';
  const poTypeFilter = typeSqlValue
    ? ` AND COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') = ?`
    : '';
  const readyEntityFilter = entityFilter ? ` AND pr.entity_id = ?` : '';
  const poEntityFilter = entityFilter ? ` AND COALESCE(pr.entity_id, po.entity_id) = ?` : '';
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
      CAST('' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS reference_po_number,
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
    ${
      user.role === 'SCM Buyer' || user.role === 'SCM Manager'
        ? `AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'`
        : ''
    }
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
    ${requesterOwnPo}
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
      COALESCE(po.reference_po_number, '') COLLATE utf8mb4_unicode_ci AS reference_po_number,
      COALESCE(NULLIF(pr.title, ''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(po.po_terms_details, '$.subject')), ''), CASE WHEN po.pr_id IS NULL THEN 'Manual PO' ELSE '' END) COLLATE utf8mb4_unicode_ci AS title,
      COALESCE(d.name, '') COLLATE utf8mb4_unicode_ci AS department,
      COALESCE(u.name, '') COLLATE utf8mb4_unicode_ci AS requester,
      COALESCE(po.vendor_name, '') COLLATE utf8mb4_unicode_ci AS vendor_name,
      po.grand_total AS amount,
      CAST(po.status AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS status_raw,
      CAST(COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS purchase_type,
      COALESCE(pr.entity_id, po.entity_id) AS entity_id,
      COALESCE(pr_e.name, NULLIF(po.entity, ''), e.name, '') COLLATE utf8mb4_unicode_ci AS entity_name,
      po.expected_delivery_date AS required_date,
      COALESCE(po.po_date, po.created_at) AS po_date,
      po.created_at AS sort_at
    FROM purchase_orders po
    LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
    LEFT JOIN departments d ON d.id = pr.department_id
    LEFT JOIN users u ON u.id = pr.requester_id
    LEFT JOIN entity_masters pr_e ON pr_e.id = pr.entity_id
    LEFT JOIN entity_masters e ON e.id = COALESCE(pr.entity_id, po.entity_id)
    WHERE 1=1
    AND COALESCE(po.purchase_type, pr.purchase_type, 'purchase_order') <> 'sass'
    ${
      user.role === 'SCM Buyer' || user.role === 'SCM Manager'
        ? `AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'`
        : ''
    }
    ${requesterOwnPo}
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
  } else if (detailedPoStatuses.has(statusFilter)) {
    whereExtra += ` AND t.status_raw = ?`;
    filterParams.push(statusFilter);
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

  const countPromise = pool.query(
    `SELECT COUNT(*) AS cnt FROM (${unionSql}) t ${whereExtra}`,
    listParams
  );
  const statsPromise = includeStats
    ? getTrackListStats(user)
    : Promise.resolve({
        total: 0,
        ready: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
        draft: 0,
        cancelled: 0,
      });

  const [[countRows], stats] = await Promise.all([countPromise, statsPromise]);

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
      referencePoNumber: r.reference_po_number || '',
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
  const requesterOwnPo =
    user.role === 'Requester'
      ? ` AND pr.requester_id = ? AND COALESCE(pr.po_creation_by, 'scm') = 'requester'`
      : '';
  const readySql = `
    SELECT COUNT(*) AS cnt
    FROM purchase_requests pr
    WHERE COALESCE(pr.purchase_type, 'purchase_order') <> 'sass'
    ${
      user.role === 'SCM Buyer' || user.role === 'SCM Manager'
        ? `AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'`
        : ''
    }
    ${requesterOwnPo}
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
      SUM(CASE WHEN po.status = 'pending_approval' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN po.status IN (
        'pending_buyer_verify', 'approved', 'sent_to_vendor',
        'awaiting_grn', 'grn_completed', 'invoice_entry',
        'pending_accounts_approval', 'approved_for_payment', 'paid'
      ) THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN po.status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN po.status = 'draft' THEN 1 ELSE 0 END) AS draft_count,
      SUM(CASE WHEN po.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_count
    FROM purchase_orders po
    WHERE COALESCE(po.purchase_type, 'purchase_order') <> 'sass'
    ${
      user.role === 'SCM Buyer' || user.role === 'SCM Manager'
        ? `AND NOT EXISTS (
            SELECT 1 FROM purchase_requests pr_hide
            WHERE pr_hide.id = po.pr_id AND pr_hide.po_creation_by = 'requester'
          )`
        : ''
    }
    ${
      user.role === 'Requester'
        ? `AND EXISTS (
            SELECT 1 FROM purchase_requests pr_own
            WHERE pr_own.id = po.pr_id
              AND pr_own.requester_id = ?
              AND COALESCE(pr_own.po_creation_by, 'scm') = 'requester'
          )`
        : ''
    }
  `;
  const readyParams =
    user.role === 'Requester'
      ? [user.id, PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED]
      : [PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED];
  const poParams = [];
  if (user.role === 'Requester') {
    poParams.push(user.id);
  }

  const [[readyRows], [poRows]] = await Promise.all([
    pool.query(readySql, readyParams),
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
  const po = await getPurchaseOrderById(Number(poId));
  if (!po) throw new Error('PO not found');

  const allowed =
    ['SCM Manager', 'SCM Buyer', 'Super Admin'].includes(user?.role) ||
    isRequesterPoSignerActor(user);
  if (!allowed) throw new Error('Unauthorized');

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

  const poLines = Array.isArray(po.lineItems) ? po.lineItems : [];
  const synthesizeQuoteLines = (quotedPrice) => {
    const total = Number(quotedPrice) || 0;
    if (!poLines.length) return [];
    const weights = poLines.map((li) => {
      const w = Number(li.total) || Number(li.unitPrice || li.unitCost) * Number(li.quantity) || Number(li.quantity) || 0;
      return w > 0 ? w : 1;
    });
    const weightSum = weights.reduce((s, w) => s + w, 0) || poLines.length;
    return poLines.map((li, i) => {
      const qty = Number(li.quantity) || 1;
      const share = total > 0 ? total * ((weights[i] || 1) / weightSum) : Number(li.total) || 0;
      const unit = qty > 0 ? Math.round((share / qty) * 100) / 100 : share;
      return {
        lineItemId: li.id,
        description: li.description || li.itemName || li.item || '',
        quantity: qty,
        quotedUnitPrice: unit,
        quotedTotal: Math.round(share * 100) / 100,
        gstPercent: Number(li.taxPercentage ?? li.gstPercentage) || 0,
      };
    });
  };

  const vendors = [...byVendor.values()].map((v, idx) => {
    const sorted = [...v.quotes].sort((a, b) => (Number(a.round) || 1) - (Number(b.round) || 1));
    const latest = sorted[sorted.length - 1] || {};
    const vendorId = idx + 1;
    const roundsOut = sorted.map((q, rIdx) => {
      const storedLines = Array.isArray(q.quoteLineItems) ? q.quoteLineItems : [];
      const quoteLineItems = storedLines.length
        ? storedLines
        : synthesizeQuoteLines(q.quotedPrice);
      const values = {
        quotedPrice: Number(q.quotedPrice) || 0,
        leadTime: String(q.leadTime || ''),
        paymentTerms: String(q.paymentTerms || ''),
        vendorEmail: String(q.vendorEmail || v.email || ''),
        quoteLineItems,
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
        quoteLineItems,
      };
    });
    const latestValues = roundsOut[roundsOut.length - 1]?.values || {
      quotedPrice: Number(latest.quotedPrice) || 0,
      leadTime: '',
      paymentTerms: '',
      vendorEmail: v.email,
      quoteLineItems: [],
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
      quoteLineItems: roundsOut[roundsOut.length - 1]?.quoteLineItems || [],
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

/** Statuses a requester may open on a PO they created (L1 / Mugesh path, no SCM Buyer verify). */
const REQUESTER_CREATED_PO_STATUSES = new Set([
  'draft',
  'pending_approval',
  'pending_buyer_verify',
  ...REQUESTER_PO_DOCUMENT_STATUSES,
]);

/** Requester may view a PO they raised or a PR they worked (e.g. Reginold RFQ Entry).
 *  SCM-created POs stay locked until buyer final verification / release. */
export async function assertRequesterPoDocumentAccess(user, poId) {
  const po = await getPurchaseOrderById(Number(poId));
  if (!po) throw new Error('PO not found');
  if (user.role !== 'Requester') return po;
  if (!po.prId) throw new Error('Unauthorized');

  const [prRows] = await pool.query(
    `SELECT requester_id, po_creation_by FROM purchase_requests WHERE id = ? LIMIT 1`,
    [po.prId]
  );
  if (!prRows.length) throw new Error('Unauthorized');

  const isOwner = Number(prRows[0].requester_id) === Number(user.id);
  const involved = isOwner || (await userInvolvedInPurchaseRequest(user, po.prId));
  if (!involved) {
    throw new Error('Unauthorized');
  }

  const status = String(po.statusRaw || '').trim().toLowerCase();
  let requesterCreated = String(prRows[0].po_creation_by || 'scm') === 'requester';
  if (!requesterCreated && isOwner && (await requesterHasCreatePoTask(po.prId, user.id))) {
    await pool.query(`UPDATE purchase_requests SET po_creation_by = 'requester' WHERE id = ?`, [po.prId]);
    requesterCreated = true;
  }
  if (requesterCreated && status === 'cancelled' && isOwner) {
    await reopenCancelledPoAsRequesterDraft(po.prId, user.id);
    return getPurchaseOrderById(Number(poId));
  }
  if (requesterCreated && isOwner) {
    if (!REQUESTER_CREATED_PO_STATUSES.has(status)) {
      throw new Error('This purchase order is not available yet');
    }
    return po;
  }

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
    const { attachRequesterPoSigner } = await import('./poPdfService.js');
    const signedPo = await attachRequesterPoSigner(po);
    const signature = buildSignatureRenderOptions(signedPo);
    const preferred =
      signedPo.signedPdfPath || signedPo.signed_pdf_path || `${signedPo.poNumber || 'PO'}_signed.pdf`;
    const requesterPo =
      String(signedPo.poCreationBy || signedPo.po_creation_by || '') === 'requester' ||
      ['l1', 'mugesh', 'requester', 'signed'].includes(String(signedPo.poSignStep || signedPo.po_sign_step || ''));
    const { fullPath, fileName, buffer } = await ensurePoPdf(signedPo, {
      fileName: String(preferred).replace(/\.html$/i, '.pdf'),
      signed: true,
      signature,
      forceRegenerate: requesterPo,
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
  if (
    rows[0].approval_manager_id &&
    Number(rows[0].approval_manager_id) !== Number(user.id)
  ) {
    throw new Error('This PO is assigned to another SCM Manager');
  }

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

  const signName = dscDetails?.holderName || signatureName?.trim() || user.name;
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
  const isMeetSigner = String(user.email || '').trim().toLowerCase() === 'meet.g@refex.co.in';

  if (isMeetSigner) {
    const { getDefaultMeetSignatureDataUrl, DEFAULT_MEET_SIGNATURE_FILE } = await import(
      './signatureService.js'
    );
    const defaultUrl = getDefaultMeetSignatureDataUrl();
    if (!defaultUrl) throw new Error('Meet default signature file is missing');
    imageDataUrl = defaultUrl;
    const { ext, buffer } = parseDataUrlImage(defaultUrl);
    signatureImageData = buffer;
    signatureImagePath = await saveSignatureFile(buffer, ext, `po_${poId}_${Date.now()}`);
    if (!signatureImagePath) signatureImagePath = DEFAULT_MEET_SIGNATURE_FILE;
  } else if (signatureId) {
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
    // Fall back to Rajeev default handwritten signature
    const { getDefaultScmManagerSignatureDataUrl, DEFAULT_SCM_MANAGER_SIGNATURE_FILE } =
      await import('./signatureService.js');
    const defaultUrl = getDefaultScmManagerSignatureDataUrl();
    if (!defaultUrl) {
      throw new Error('Please provide a signature (draw, upload, gallery, or Digital Signature / DSC)');
    }
    imageDataUrl = defaultUrl;
    const { ext, buffer } = parseDataUrlImage(defaultUrl);
    signatureImageData = buffer;
    signatureImagePath = await saveSignatureFile(buffer, ext, `po_${poId}_${Date.now()}`);
    if (!signatureImagePath) signatureImagePath = DEFAULT_SCM_MANAGER_SIGNATURE_FILE;
  }

  const po = await enrichPO(rows[0]);
  const signedFileName = `${po.poNumber}_signed.pdf`;
  const { fileName } = await generatePoPdf(po, {
    fileName: signedFileName,
    signed: true,
    signature: {
      name: signName,
      designation: isMeetSigner ? 'COO-RGML' : undefined,
      date: formatDateTime(new Date()),
      comments: remarks.trim(),
      imageDataUrl,
      dsc: dscDetails || undefined,
    },
  });

  await pool.query(
    `UPDATE purchase_orders SET status = 'pending_buyer_verify', signed_pdf_path = ?, signer_id = ?,
     signature_name = ?, signature_image_path = ?, signature_image_data = ?, signer_comments = ?, signed_at = NOW(),
     signature_dsc_json = ?, signer_designation = COALESCE(?, signer_designation), updated_at = NOW()
     WHERE id = ?`,
    [
      fileName,
      user.id,
      signName,
      signatureImagePath,
      signatureImageData,
      remarks.trim(),
      dscDetails ? JSON.stringify({ ...dscDetails, signedAt: new Date().toISOString() }) : null,
      isMeetSigner ? 'COO-RGML' : null,
      poId,
    ]
  );

  if (po.prId) {
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'SCM Manager' AND status = 'pending'`,
      [po.prId]
    );

    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 1);
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
       VALUES (?, 'PO_BUYER_VERIFY', 'SCM Buyer', ?, 'pending', ?)`,
      [po.prId, null, dueDate.toISOString().split('T')[0]]
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, 'PO_SIGNED', ?, 'approve', ?)`,
      [po.prId, user.id, remarks.trim() || 'Signed — sent to SCM Buyer for final verify']
    );
  }

  const scmBuyer = await resolveScmBuyerUser();
  const updated = await getPurchaseOrderById(poId);
  const buyerEmails = await getScmBuyerNotifyEmails();
  const attachments = await signedPoPdfMailAttachment(updated);
  if (buyerEmails.length) {
    queuePoWorkflowNotification(updated, {
      action: 'assign',
      stageLabel: 'SCM Buyer Final Verify',
      recipientEmails: buyerEmails,
      recipientName: scmBuyer?.name || 'SCM Buyer',
      actorName: signName || user.name,
      actorRole: isMeetSigner ? 'COO-RGML' : user.role,
      remarks: remarks.trim(),
      portalUrl: poPortalUrl('/scm/buyer-final-verify'),
      ctaLabel: 'Open Buyer Final Verify',
      bccOps: false,
      notifyWhatsApp: false,
      attachments,
    });
  }

  queueApproverActionConfirmationForUser(updated, user, 'approve', {
    remarks: remarks.trim() || 'Signed — sent to SCM Buyer for final verify',
    approverRole: user.role,
  });

  return updated;
}

/**
 * Own vendor → send PO release mail.
 * SCM vendor selection / Manual Create PO (no Own PR) → skip requester + L1 + SCM Manager release mail.
 */
async function resolveVendorSelectionForPoRelease(poRow) {
  const prId = Number(poRow?.pr_id || poRow?.prId || 0);
  if (prId > 0) {
    try {
      const [rows] = await pool.query(
        `SELECT vendor_selection FROM purchase_requests WHERE id = ? LIMIT 1`,
        [prId]
      );
      const raw = String(rows[0]?.vendor_selection || '')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_');
      if (raw === 'own') return 'own';
      return 'scm';
    } catch (err) {
      console.warn('Final-verify vendor selection lookup failed:', err.message);
    }
    try {
      const pr = await getPurchaseRequestById(prId);
      if (String(pr?.vendorSelection || '').trim().toLowerCase() === 'own') return 'own';
    } catch {
      /* ignore */
    }
  }
  // Manual Create PO (no PR) behaves like SCM vendor — no release mail
  return 'scm';
}

export async function finalVerifyPurchaseOrder(user, poId, remarks) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const prRow = rows[0].pr_id ? await loadPrPoCreation(rows[0].pr_id) : null;
  const requesterCreated = prIsRequesterPo(prRow);
  const requesterOwns =
    requesterCreated &&
    user.role === 'Requester' &&
    Number(prRow.requester_id) === Number(user.id);
  if (requesterCreated && !requesterOwns && user.role !== 'Super Admin') {
    throw new Error('Buyer final verification for this PO is assigned to the requester');
  }
  if (!requesterCreated && user.role !== 'SCM Buyer' && user.role !== 'Super Admin') {
    throw new Error('Only SCM Buyer can final-verify purchase orders');
  }
  if (rows[0].status !== 'pending_buyer_verify') {
    throw new Error('PO is not pending buyer final verification');
  }

  const verifyRemarks =
    remarks?.trim() || (requesterOwns ? 'Final verified by requester' : 'Final verified by SCM Buyer');
  const token = rows[0].vendor_acceptance_token || newVendorAcceptanceToken();

  // PO and WO both go to vendor acceptance first; PO → awaiting_grn only after accept
  await pool.query(
    `UPDATE purchase_orders SET
       status = 'sent_to_vendor',
       vendor_acceptance_status = 'pending',
       vendor_acceptance_token = ?,
       vendor_acceptance_mode = NULL,
       vendor_notified_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [token, poId]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND status = 'pending'`,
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

  // PO release mail (requester + L1 + approvers + SCM Manager):
  // Own vendor only. SCM vendor selection (and Manual Create PO without Own PR) skips it.
  const vendorSelection = await resolveVendorSelectionForPoRelease(rows[0]);
  const sendPoReleaseMail = vendorSelection === 'own';

  let parties = { emails: [], name: updated.requester || 'User' };
  if (sendPoReleaseMail) {
  try {
    parties = await collectRequesterAndApproverEmails(updated, {
      excludeEmails: [updated.vendorEmail],
    });
  } catch (err) {
    console.warn('Final-verify notify lookup failed:', err.message);
  }

  try {
    const exclude = new Set(
      [updated.vendorEmail, updated.vendor_email]
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (requesterCreated) {
      const scmBuyers = await getScmBuyerNotifyEmails();
      const scmManagers = await getScmManagerNotifyEmails();
      for (const email of [...scmBuyers, ...scmManagers]) {
        const key = String(email || '').trim().toLowerCase();
        if (key) exclude.add(key);
      }
    } else {
      const scmBuyers = await getScmBuyerNotifyEmails();
      const scmManagers = await getScmManagerNotifyEmails();
      parties.emails = [...new Set([...parties.emails, ...scmBuyers, ...scmManagers])];
    }
    parties.emails = [...new Set(parties.emails)]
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
  }

  const attachments = await signedPoPdfMailAttachment(updated);
  const signerName = requesterCreated
    ? String(updated.signatureName || rows[0].signature_name || 'Mugesh').trim()
    : String(updated.signatureName || rows[0].signature_name || '').trim() ||
      getPreferredScmManagerName() ||
      'SCM Manager';

  if (sendPoReleaseMail && parties.emails.length) {
    queuePoWorkflowNotification(updated, {
      action: 'verified',
      stageLabel: 'PO approved and signed',
      recipientEmails: parties.emails,
      recipientName: parties.name,
      actorName: signerName,
      actorRole: requesterCreated
        ? String(updated.signerDesignation || 'Approver')
        : 'SCM Manager',
      remarks: verifyRemarks,
      portalUrl: '',
      ctaLabel: false,
      bccOps: false,
      notifyWhatsApp: false,
      attachments,
    });
  } else if (sendPoReleaseMail) {
    console.warn(`No requester/approver/SCM emails for final-verify ${updated.poNumber}`);
  } else {
    console.log(
      `PO release mail skipped for ${updated.poNumber} (vendor selection: ${vendorSelection})`
    );
  }

  queueApproverActionConfirmationForUser(updated, user, 'verified', {
    remarks: verifyRemarks,
    approverRole: user.role,
  });

  // Next-step: Vendor Acceptance. IT Vendor Selection / New Joiners go to Reginold.
  // After accept → GRN → Invoice (PO).
  if (rows[0].pr_id) {
    const assignee = await resolveVendorAcceptanceAssignee(rows[0]);
    if (assignee?.userId) {
      await upsertVendorAcceptanceTask(rows[0].pr_id, assignee.userId);
      try {
        if (assignee.email) {
          queuePoWorkflowNotification(updated, {
            action: 'assign',
            stageLabel: 'Vendor PO Acceptance',
            recipientEmails: [assignee.email],
            recipientName: assignee.name || updated.requester || 'Requester',
            actorName: user.name,
            actorRole: user.role,
            remarks: verifyRemarks,
            portalUrl: poPortalUrl('/requester/vendor-po-acceptance'),
            ctaLabel: 'Open Vendor Acceptance',
            bccOps: false,
            notifyWhatsApp: false,
            // Signed PO PDF only on Own-vendor release mail — not on this next-step assign
            attachments: undefined,
          });
        }
      } catch (err) {
        console.warn('Post final-verify acceptance notify failed:', err.message);
      }
    }
  }

  // Vendor mail is a separate optional step — never sent from final verify
  return { ...updated, poReleaseMailSent: sendPoReleaseMail, vendorSelection };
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
  const managers = await resolveRoleEmails('SCM Manager');
  const recipientEmails = [...new Set([...parties.emails, ...managers.map((m) => m.email)])];
  queuePoWorkflowNotification(updated, {
    action: 'reject',
    stageLabel: 'SCM Buyer Final Verify — Rejected',
    recipientEmails,
    recipientName: parties.name || managers[0]?.name || 'Team',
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

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  const sentBackManager = await assignPoApprovalManager(pool, {
    poId,
    prId: rows[0].pr_id || null,
    entityId: rows[0].entity_id,
    entityName: rows[0].entity,
    managerId: rows[0].approval_manager_id,
    dueDateStr: dueDate.toISOString().split('T')[0],
  });

  if (rows[0].pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_BUYER_SENT_BACK', ?, 'return', ?)`,
      [rows[0].pr_id, user.id, remarks.trim()]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const managerEmails = [String(sentBackManager?.email || getPreferredScmManagerEmail() || '').trim()].filter(Boolean);
  queuePoWorkflowNotification(updated, {
    action: 'sendback',
    stageLabel: 'SCM Manager PO Approval — Sent Back',
    recipientEmails: managerEmails,
    recipientName: sentBackManager?.name || getPreferredScmManagerName() || 'SCM Manager',
    actorName: user.name,
    actorRole: user.role,
    remarks: remarks.trim(),
    portalUrl: poPortalUrl('/scm/po-approval'),
    ctaLabel: 'Review & Re-sign PO',
    // To = managers (incl. Rajeev); no extra CC / ops BCC on send-back
    ccEmails: [],
    bccOps: false,
  });

  queueApproverActionConfirmationForUser(updated, user, 'return', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails: [],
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
      // Create PO send-back: CC mapped SCM Manager (Rajeev) only — no ops BCC
      ccEmails: rajeevEmail ? [rajeevEmail] : [],
      bccOps: false,
    });
  }

  queueApproverActionConfirmationForUser(updated, user, 'return', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails: [],
  });

  return updated;
}

const ADMIN_SEND_BACK_BUYER_VERIFY_STATUSES = [
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
];

async function clearPoFulfillmentForBuyerVerifyReset(poId) {
  const id = Number(poId);
  if (!id) return;

  await pool.query(`DELETE FROM payments WHERE po_id = ?`, [id]).catch(() => {});
  await pool.query(`DELETE FROM invoices WHERE po_id = ?`, [id]).catch(() => {});

  const [grns] = await pool.query(`SELECT id FROM grn_headers WHERE po_id = ?`, [id]);
  const grnIds = (grns || []).map((g) => Number(g.id)).filter((n) => n > 0);
  if (grnIds.length) {
    const ph = grnIds.map(() => '?').join(',');
    const [grnLines] = await pool.query(
      `SELECT id FROM grn_line_items WHERE grn_id IN (${ph})`,
      grnIds
    );
    const lineIds = (grnLines || []).map((r) => Number(r.id)).filter((n) => n > 0);
    if (lineIds.length) {
      const lph = lineIds.map(() => '?').join(',');
      await pool
        .query(`DELETE FROM grn_line_attachments WHERE grn_line_item_id IN (${lph})`, lineIds)
        .catch(() => {});
    }
    await pool.query(`DELETE FROM grn_line_items WHERE grn_id IN (${ph})`, grnIds);
    await pool.query(`DELETE FROM grn_headers WHERE po_id = ?`, [id]);
  }
}

/**
 * Super Admin (Track PO): send PO back to SCM Buyer Final Verify from
 * vendor acceptance / GRN / invoice steps. Clears acceptance + fulfillment
 * so the Accept → GRN → Invoice path can run again after re-verify.
 */
export async function adminSendBackToBuyerVerify(user, poId, remarks) {
  if (user.role !== 'Super Admin') {
    throw new Error('Only Super Admin can send PO back to Buyer Verify from Track PO');
  }
  if (!remarks?.trim()) throw new Error('Send-back remarks are required');

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  const status = String(row.status || '');
  if (!ADMIN_SEND_BACK_BUYER_VERIFY_STATUSES.includes(status)) {
    throw new Error(
      'PO can only be sent back to Buyer Verify from vendor acceptance, GRN, or invoice stages'
    );
  }

  await clearPoFulfillmentForBuyerVerifyReset(poId);

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'pending_buyer_verify',
       vendor_acceptance_status = NULL,
       vendor_acceptance_mode = NULL,
       vendor_acceptance_remarks = NULL,
       vendor_acceptance_file_name = NULL,
       vendor_acceptance_file_path = NULL,
       vendor_delivery_confirmed_date = NULL,
       vendor_accepted_at = NULL,
       vendor_notified_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [poId]
  );

  if (row.pr_id) {
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending'
         AND task_type IN ('PO_VENDOR_ACCEPTANCE', 'PO_BUYER_VERIFY', 'PO_REVISION')`,
      [row.pr_id]
    );

    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 1);
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
       VALUES (?, 'PO_BUYER_VERIFY', 'SCM Buyer', ?, 'pending', ?)`,
      [row.pr_id, null, dueDate.toISOString().split('T')[0]]
    );

    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_ADMIN_SENT_BACK_BUYER_VERIFY', ?, 'return', ?)`,
      [
        row.pr_id,
        user.id,
        `Admin sent back to Buyer Verify from ${status}: ${remarks.trim()}`,
      ]
    );
  }

  const updated = await getPurchaseOrderById(poId);
  const buyerEmails = await getScmBuyerNotifyEmails();
  const buyer = await resolveScmBuyerUser();
  if (buyerEmails.length) {
    queuePoWorkflowNotification(updated, {
      action: 'sendback',
      stageLabel: 'Approved PO verification — Sent Back by Admin',
      recipientEmails: buyerEmails,
      recipientName: buyer?.name || 'SCM Buyer',
      actorName: user.name,
      actorRole: user.role,
      remarks: remarks.trim(),
      portalUrl: poPortalUrl('/scm/buyer-final-verify'),
      ctaLabel: 'Open Buyer Verify',
      bccOps: false,
      notifyWhatsApp: false,
    });
  }

  queueApproverActionConfirmationForUser(updated, user, 'return', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails: [],
  });

  return updated;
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

/** Restore a cancelled PO as an editable draft (keeps PO number + line items). */
export async function retrieveCancelledPurchaseOrder(user, poId) {
  const [ownerRows] = await pool.query(
    `SELECT po.pr_id, pr.requester_id, pr.po_creation_by
     FROM purchase_orders po
     LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE po.id = ? LIMIT 1`,
    [poId]
  );
  const owner = ownerRows[0];
  const requesterOwns =
    user.role === 'Requester' &&
    owner &&
    Number(owner.requester_id) === Number(user.id) &&
    (String(owner.po_creation_by || 'scm') === 'requester' ||
      (owner.pr_id && (await requesterHasCreatePoTask(owner.pr_id, user.id))));
  if (!['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role) && !requesterOwns) {
    throw new Error('You are not allowed to retrieve cancelled purchase orders');
  }

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  if (row.status !== 'cancelled') {
    throw new Error('Only cancelled POs can be retrieved as draft');
  }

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
    const [active] = await pool.query(
      `SELECT id, po_number FROM purchase_orders
       WHERE pr_id = ?
         AND status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
         AND id <> ?
       LIMIT 1`,
      [row.pr_id, poId]
    );
    if (active.length) {
      throw new Error(`An active PO already exists for this PR (${active[0].po_number}).`);
    }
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

  if (row.pr_id && requesterOwns) {
    await pool.query(
      `UPDATE purchase_orders SET po_sign_step = 'requester', created_by = ? WHERE id = ?`,
      [user.id, poId]
    );
    await pool.query(
      `UPDATE purchase_requests
       SET po_creation_by = 'requester', status = 'PENDING_SCM_PO', current_stage = 'SCM_PO_CREATE', updated_at = NOW()
       WHERE id = ?`,
      [row.pr_id]
    );
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending'
         AND assigned_role IN ('SCM Buyer', 'SCM Manager')
         AND task_type IN ('PO_REVISION', 'PO_BUYER_VERIFY', 'PO_APPROVAL', 'RFQ_ENTRY', 'RFQ_POST_APPROVAL')`,
      [row.pr_id]
    );
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 2);
    const [openCreate] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND status = 'pending' AND assigned_role = 'Requester' AND task_type = 'RFQ_POST_APPROVAL'
       LIMIT 1`,
      [row.pr_id]
    );
    if (!openCreate.length) {
      await pool.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'RFQ_POST_APPROVAL', 'Requester', ?, 'pending', ?)`,
        [row.pr_id, user.id, dueDate.toISOString().split('T')[0]]
      );
    }
  } else if (row.pr_id) {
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
        `Cancelled PO ${row.po_number} retrieved as draft for revision`,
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
    // Reject: no CC / ops BCC
    ccEmails: [],
    bccOps: false,
  });

  queueApproverActionConfirmationForUser(updated, user, 'reject', {
    remarks: remarks.trim(),
    approverRole: user.role,
    ccEmails: [],
  });

  return updated;
}

export async function updatePurchaseOrder(user, poId, body) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const existing = rows[0];
  let resubmitManager = null;

  const canManagerEdit = user.role === 'SCM Manager' && existing.status === 'pending_approval';
  const canBuyerEdit = user.role === 'SCM Buyer' && existing.status === 'pending_buyer_verify';
  // Draft after send-back, or rejected after manager/buyer reject: Save → SCM Manager for sign
  const isRejectedPo = String(existing.status || '').toLowerCase() === 'rejected';
  const wantsManagerResubmit =
    Boolean(body?.resubmitForApproval) ||
    (existing.status === 'draft' && !Boolean(body?.adminEdit) && !Boolean(body?.saveAsDraft));
  const canBuyerRevise =
    wantsManagerResubmit &&
    (existing.status === 'draft' || isRejectedPo) &&
    ['SCM Buyer', 'Super Admin', 'SCM Manager'].includes(user.role);
  const requesterPr = existing.pr_id ? await loadPrPoCreation(existing.pr_id) : null;
  const requesterOwns = await requesterOwnsPoWork(user, requesterPr, existing);
  const canRequesterRevise =
    wantsManagerResubmit &&
    (existing.status === 'draft' || isRejectedPo) &&
    (requesterOwns ||
      (user.role === 'Super Admin' && prIsRequesterPo(requesterPr)));
  // Track PO / admin correction: edit existing PO without changing workflow status
  const canAdminEdit =
    existing.status !== 'cancelled' &&
    (user.role === 'Super Admin' || user.role === 'SCM Manager' || user.role === 'SCM Buyer');
  if (!canManagerEdit && !canBuyerEdit && !canBuyerRevise && !canRequesterRevise && !canAdminEdit) {
    throw new Error('You are not allowed to edit this purchase order');
  }
  const forceAdminContentEdit =
    Boolean(body?.adminEdit) &&
    existing.status !== 'draft' &&
    existing.status !== 'cancelled' &&
    // Explicit resubmit from rejected must take workflow path, not silent admin save
    !(isRejectedPo && Boolean(body?.resubmitForApproval));
  // Prefer workflow-aware paths when they apply; otherwise treat as admin content edit
  const isAdminContentEdit =
    forceAdminContentEdit ||
    (canAdminEdit && !canManagerEdit && !canBuyerEdit && !canBuyerRevise && !canRequesterRevise);

  const draft = existing.pr_id
    ? await resolvePoDraftContent(existing.pr_id, {
        ...body,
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
    discountAmount,
    grandTotal,
  } = draft;

  if (!lineItems.length) throw new Error('At least one line item is required');
  if (!deliveryAddress?.trim()) throw new Error('Delivery address is required');
  if (!expectedDeliveryDate) throw new Error('Expected delivery date is required');

  const changeSummary =
    body.changeSummary?.trim() ||
    (isAdminContentEdit
      ? `PO updated by ${user.role || 'admin'} from Track PO`
      : canBuyerRevise
      ? isRejectedPo
        ? 'PO revised by SCM Buyer after rejection — resubmitted for sign'
        : 'PO revised by SCM Buyer after manager send-back — resubmitted for sign'
      : canBuyerEdit
        ? 'PO updated by SCM Buyer during final verify'
        : 'PO updated by SCM Manager before approval');

  let requesterL1Assigned = null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const referencePoNumber =
      body.referencePoNumber !== undefined
        ? body.referencePoNumber?.trim() || null
        : existing.reference_po_number;

    const purchaseTypeForNumber = normalizePurchaseType(body.purchaseType || existing.purchase_type);
    const docLabelForNumber = purchaseTypeLabel(purchaseTypeForNumber);

    // When buyer sends draft → SCM Manager, assign official PO/WO number (draft placeholders only)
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
        annexure_clauses = ?, annexure_ii_html = ?, po_terms_details = ?, gst_percentage = ?, currency = ?, subtotal = ?, tax_amount = ?, grand_total = ?, discount_amount = ?,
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
        discountAmount || 0,
        poId,
      ]
    );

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
          prDetails: manualContextInput.prDetails?.title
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

    if (canRequesterRevise) {
      requesterL1Assigned = await assignRequesterPoMugesh(conn, existing, user, body);
    } else if (canBuyerRevise) {
      // Clear prior reject/sign state when reopening rejected or send-back draft
      await conn.query(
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
      if (existing.pr_id) {
        await conn.query(
          `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
           WHERE pr_id = ? AND task_type = 'PO_REVISION' AND assigned_role = 'SCM Buyer' AND status = 'pending'`,
          [existing.pr_id]
        );
        // Drop any stale pending manager-sign tasks, then assign Rajeev
        await conn.query(
          `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
           WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'SCM Manager' AND status = 'pending'`,
          [existing.pr_id]
        );
        if (isRejectedPo) {
          await conn.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
             VALUES (?, 'PO_RESUBMITTED', ?, 'resubmitted', ?)`,
            [
              existing.pr_id,
              user.id,
              changeSummary || 'Rejected PO edited and resent for SCM Manager approval',
            ]
          );
        }
        const dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + 2);
        resubmitManager = await assignPoApprovalManager(conn, {
          poId,
          prId: existing.pr_id,
          body,
          entityId: (await resolveEntityIdFromPoBody(body, existing)) || existing.entity_id,
          entityName: resolvedEntity || existing.entity || '',
          dueDateStr: dueDate.toISOString().split('T')[0],
        });
      } else if (existing.manual_context_json) {
        resubmitManager = await assignPoApprovalManager(conn, {
          poId,
          body,
          entityId: (await resolveEntityIdFromPoBody(body, existing)) || existing.entity_id,
          entityName: resolvedEntity || existing.entity || '',
        });
        // Clear send-back marker on manual PO after resubmit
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
    (canBuyerEdit || isAdminContentEdit) &&
    (existing.signed_at || existing.signature_image_path || existing.signature_image_data);
  try {
    if (shouldRefreshSignedPdf) {
      const safeNo = String(updatedPo.poNumber || 'PO')
        .replace(/[^\w.-]+/g, '_')
        .replace(/_+/g, '_');
      const signedFileName = `${safeNo}_signed.pdf`;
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
      const safeNo = String(updatedPo.poNumber || 'PO')
        .replace(/[^\w.-]+/g, '_')
        .replace(/_+/g, '_');
      const { fileName } = await generatePoPdf(updatedPo, {
        fileName: `${safeNo}_draft.pdf`,
      });
    await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, poId]);
    updatedPo.pdfPath = fileName;
    }
  } catch (pdfErr) {
    // Never block SCM Manager approval mail on PDF path issues (e.g. PO…/R1).
    console.warn(`PO PDF after update failed for ${updatedPo?.poNumber || poId}:`, pdfErr.message);
  }

  if (requesterL1Assigned?.mugesh) {
    updatedPo.poSignerName =
      requesterL1Assigned.display?.name || requesterL1Assigned.mugesh.name || '';
    updatedPo.poSignerEmail = requesterL1Assigned.mugesh.email || '';
    notifyRequesterPoMugesh(updatedPo, requesterL1Assigned.mugesh, user);
  } else if (canBuyerRevise && !canRequesterRevise) {
    await notifyScmManagerPoApproval(updatedPo, {
        actorName: user.name,
        actorRole: user.role,
      manager: resubmitManager,
      remarks:
        isRejectedPo
          ? `Revised after rejection — resent to SCM Manager for sign`
          : body?.resubmitForApproval || body?.changeSummary
            ? `Revised after send-back — sent to SCM Manager for sign`
            : `PO submitted to SCM Manager for sign`,
    });
  }

  return updatedPo;
}

export async function decideRequesterPoL1(user, poId, action, remarks) {
  if (!remarks?.trim()) throw new Error('Remarks are required');
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const po = rows[0];
  if (po.status !== 'pending_approval' || String(po.po_sign_step || '') !== 'l1') {
    throw new Error('PO is not waiting for L1 Manager approval');
  }
  const [taskRows] = await pool.query(
    `SELECT id, assigned_user_id FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND assigned_role = 'HOD Approver' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [po.pr_id]
  );
  const task = taskRows[0];
  if (user.role !== 'Super Admin' && Number(task?.assigned_user_id) !== Number(user.id)) {
    throw new Error('Only the assigned L1 Manager can act on this PO');
  }
  const act = String(action || '').trim().toLowerCase();
  const requesterId = await getPoRequesterId(po);

  if (act === 'approve') {
    const chosenEmail = (await previousRequesterPoSignerEmail(po.pr_id)) || SASS_MUGESH_EMAIL;
    const mugesh = await resolveRequesterPoSigner(chosenEmail);
    await pool.query(
      `UPDATE purchase_orders SET po_sign_step = 'mugesh', updated_at = NOW() WHERE id = ?`,
      [poId]
    );
    if (task?.id) {
      await pool.query(
        `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW() WHERE id = ?`,
        [task.id]
      );
    }
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 2);
    await pool.query(
      `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
       VALUES (?, 'PO_MUGESH_SIGN', 'CFO', ?, 'pending', ?)`,
      [po.pr_id, mugesh.id, dueDate.toISOString().split('T')[0]]
    );
    if (po.pr_id) {
      await pool.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'PO_L1_APPROVED', ?, 'approve', ?)`,
        [po.pr_id, user.id, remarks.trim()]
      );
    }
    const updated = await getPurchaseOrderById(poId);
    queuePoWorkflowNotification(updated, {
      action: 'assign',
      stageLabel: `${requesterPoSignerDisplay(mugesh).name} Sign & Upload`,
      recipientEmails: [mugesh.email],
      recipientName: requesterPoSignerDisplay(mugesh).name,
      actorName: user.name,
      actorRole: user.role,
      remarks: remarks.trim(),
      portalUrl: poPortalUrl('/tasks'),
      ctaLabel: 'Sign & Upload',
    });
    return updated;
  }

  if (act === 'send_back' || act === 'return') {
    await pool.query(
      `UPDATE purchase_orders SET
         status = 'draft',
         po_sign_step = 'requester',
         signed_pdf_path = NULL,
         signer_id = NULL,
         signature_name = NULL,
         signature_image_path = NULL,
         signer_comments = NULL,
         signer_designation = NULL,
         signed_at = NULL,
         updated_at = NOW()
       WHERE id = ?`,
      [poId]
    );
    if (task?.id) {
      await pool.query(
        `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW() WHERE id = ?`,
        [task.id]
      );
    }
    if (po.pr_id && requesterId) {
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + 2);
      await pool.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'PO_REVISION', 'Requester', ?, 'pending', ?)`,
        [po.pr_id, requesterId, dueDate.toISOString().split('T')[0]]
      );
      await pool.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'PO_L1_SENT_BACK', ?, 'return', ?)`,
        [po.pr_id, user.id, remarks.trim()]
      );
    }
    const updated = await getPurchaseOrderById(poId);
    const [reqRows] = requesterId
      ? await pool.query(`SELECT email, name FROM users WHERE id = ?`, [requesterId])
      : [[]];
    if (reqRows[0]?.email) {
      queuePoWorkflowNotification(updated, {
        action: 'sendback',
        stageLabel: 'Requester PO — Sent Back',
        recipientEmails: [reqRows[0].email],
        recipientName: reqRows[0].name || updated.requester || 'Requester',
        actorName: user.name,
        actorRole: user.role,
        remarks: remarks.trim(),
        portalUrl: poPortalUrl(`/scm/create-po?poId=${poId}&from=tasks`),
        ctaLabel: 'Revise PO',
      });
    }
    return updated;
  }

  if (act === 'reject') {
    await pool.query(
      `UPDATE purchase_orders SET status = 'rejected', po_sign_step = NULL, updated_at = NOW() WHERE id = ?`,
      [poId]
    );
    if (task?.id) {
      await pool.query(
        `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW() WHERE id = ?`,
        [task.id]
      );
    }
    if (po.pr_id) {
      await pool.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'PO_L1_REJECTED', ?, 'reject', ?)`,
        [po.pr_id, user.id, remarks.trim()]
      );
    }
    return getPurchaseOrderById(poId);
  }

  throw new Error('Unsupported action');
}

export async function sendBackMugeshPoToRequester(user, poId, remarks) {
  if (!isRequesterPoSignerActor(user) && user.role !== 'Super Admin') {
    throw new Error('Only the assigned PO signer can send this PO back');
  }
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const po = rows[0];
  if (po.status !== 'pending_approval' || String(po.po_sign_step || '') !== 'mugesh') {
    throw new Error('PO is not waiting for sign and upload');
  }
  const prRow = po.pr_id ? await loadPrPoCreation(po.pr_id) : null;
  if (!prIsRequesterPo(prRow)) {
    throw new Error('Send back is only for a requester-created PO');
  }
  if (!remarks?.trim()) throw new Error('Send-back remarks are required');
  const [taskRows] = await pool.query(
    `SELECT assigned_user_id FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'PO_MUGESH_SIGN' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [po.pr_id]
  );
  const assignedId = Number(taskRows[0]?.assigned_user_id || 0);
  if (user.role !== 'Super Admin' && assignedId && assignedId !== Number(user.id)) {
    throw new Error('This PO is assigned to another approver');
  }
  const actorDisplay = requesterPoSignerDisplay(user);

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'draft',
       po_sign_step = 'requester',
       signed_pdf_path = NULL,
       signer_id = NULL,
       signature_name = NULL,
       signature_image_path = NULL,
       signature_image_data = NULL,
       signer_comments = NULL,
       signer_designation = NULL,
       signed_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    [poId]
  );
  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND status = 'pending'
       AND task_type IN ('PO_MUGESH_SIGN', 'PO_APPROVAL', 'PO_BUYER_VERIFY')`,
    [po.pr_id]
  );
  await pool.query(
    `UPDATE purchase_requests SET status = 'PENDING_SCM_PO', current_stage = 'SCM_PO_CREATE', updated_at = NOW()
     WHERE id = ?`,
    [po.pr_id]
  );
  const requesterId = Number(prRow.requester_id);
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PO_REVISION', 'Requester', ?, 'pending', ?)`,
    [po.pr_id, requesterId, dueDate.toISOString().split('T')[0]]
  );
  await pool.query(
    `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
     VALUES (?, 'PO_MUGESH_SENT_BACK', ?, 'return', ?)`,
    [po.pr_id, user.id, remarks.trim()]
  );

  const updated = await getPurchaseOrderById(poId);
  const [reqRows] = await pool.query(`SELECT email, name FROM users WHERE id = ?`, [requesterId]);
  if (reqRows[0]?.email) {
    queuePoWorkflowNotification(updated, {
      action: 'sendback',
      stageLabel: `${actorDisplay.name} Sign — Sent Back`,
      recipientEmails: [reqRows[0].email],
      recipientName: reqRows[0].name || updated.requester || 'Requester',
      actorName: actorDisplay.name,
      actorRole: actorDisplay.designation || user.role,
      remarks: remarks.trim(),
      portalUrl: poPortalUrl(`/scm/create-po?poId=${poId}&from=tasks`),
      ctaLabel: 'Revise PO',
      bccOps: false,
      notifyWhatsApp: false,
      ccEmails: [],
    });
  }
  return updated;
}

export async function uploadMugeshSignedPo(user, poId, body = {}) {
  if (!isRequesterPoSignerActor(user) && user.role !== 'Super Admin') {
    throw new Error('Only the assigned PO signer can sign and upload this PO');
  }
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const po = rows[0];
  if (po.status !== 'pending_approval' || String(po.po_sign_step || '') !== 'mugesh') {
    throw new Error('PO is not waiting for sign and upload');
  }
  const [taskRows] = await pool.query(
    `SELECT assigned_user_id FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'PO_MUGESH_SIGN' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [po.pr_id]
  );
  const assignedId = Number(taskRows[0]?.assigned_user_id || 0);
  if (user.role !== 'Super Admin' && assignedId && assignedId !== Number(user.id)) {
    throw new Error('This PO is assigned to another approver');
  }

  let signerId = isRequesterPoSignerActor(user) ? user.id : assignedId;
  if (!signerId) {
    signerId = (await resolveMugeshSigner()).id;
  }
  const [signerRows] = await pool.query(
    `SELECT id, name, email, designation FROM users WHERE id = ? LIMIT 1`,
    [signerId]
  );
  const signer = signerRows[0];
  if (!signer) throw new Error('Signer user was not found');
  const display = requesterPoSignerDisplay(signer);
  const defaultSig = display.defaultSignature() || getDefaultRequesterPoSignerSignatureDataUrl(signer);
  const fileData = body.fileData || body.file_data || body.signatureImage || defaultSig;
  if (!fileData) throw new Error(`Default signature for ${display.name} is not configured`);
  const parsed = parseDataUrlImage(String(fileData));

  const lookedUpDesignation = await designationForUser(signer);
  const designation = lookedUpDesignation || display.designation || '';
  const signatureImagePath = await saveSignatureFile(
    parsed.buffer,
    parsed.ext,
    `po_signer_${poId}_${Date.now()}`
  );

  await pool.query(
    `UPDATE purchase_orders SET
       status = 'pending_buyer_verify',
       po_sign_step = 'signed',
       signer_id = ?,
       signature_name = ?,
       signature_image_path = ?,
       signature_image_data = ?,
       signer_designation = ?,
       signer_comments = ?,
       signed_at = NOW(),
       updated_at = NOW()
     WHERE id = ?`,
    [
      signer.id,
      display.name,
      signatureImagePath,
      parsed.buffer,
      designation || null,
      String(body.remarks || '').trim() || null,
      poId,
    ]
  );

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND task_type = 'PO_MUGESH_SIGN' AND status = 'pending'`,
    [po.pr_id]
  );
  if (po.pr_id) {
    await pool.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending'
         AND assigned_role IN ('SCM Buyer', 'SCM Manager')
         AND task_type IN ('PO_BUYER_VERIFY', 'PO_APPROVAL', 'RFQ_ENTRY', 'RFQ_POST_APPROVAL')`,
      [po.pr_id]
    );
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_MUGESH_SIGNED', ?, 'approve', ?)`,
      [po.pr_id, user.id, String(body.remarks || '').trim() || 'Signed PO uploaded — sent to requester for buyer final verify']
    );
  }

  const updated = await getPurchaseOrderById(poId);
  try {
    const safeNo = String(updated.poNumber || 'PO').replace(/[^\w.-]+/g, '_').replace(/_+/g, '_');
    const { fileName } = await generatePoPdf(
      {
        ...updated,
        poCreationBy: 'requester',
        poSignStep: 'signed',
        signatureName: display.name,
        signerEmail: signer.email,
        signerName: display.name,
        signerDesignation: designation || display.designation,
        signatureImagePath,
        signatureImageData: parsed.buffer,
      },
      {
        fileName: `${safeNo}_signed.pdf`,
        signed: true,
        signature: {
          name: display.name,
          designation: designation || display.designation,
          email: signer.email,
          imageDataUrl: parsed.dataUrl,
          date: updated.signedAt || '',
        },
      }
    );
    await pool.query(
      `UPDATE purchase_orders SET pdf_path = ?, signed_pdf_path = ?, updated_at = NOW() WHERE id = ?`,
      [fileName, fileName, poId]
    );
    updated.pdfPath = fileName;
    updated.signedPdfPath = fileName;
  } catch (pdfErr) {
    console.warn(`PO signer PDF failed for ${updated?.poNumber || poId}:`, pdfErr.message);
  }
  const requesterId = await getPoRequesterId(po);
  if (po.pr_id && requesterId) {
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 1);
    const [openVerify] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND assigned_role = 'Requester' AND status = 'pending'
       LIMIT 1`,
      [po.pr_id]
    );
    if (!openVerify.length) {
      await pool.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'PO_BUYER_VERIFY', 'Requester', ?, 'pending', ?)`,
        [po.pr_id, requesterId, dueDate.toISOString().split('T')[0]]
      );
    }
    const [reqRows] = await pool.query(`SELECT email, name FROM users WHERE id = ?`, [requesterId]);
    const attachments = await signedPoPdfMailAttachment(updated).catch(() => []);
    if (reqRows[0]?.email) {
      queuePoWorkflowNotification(updated, {
        action: 'assign',
        stageLabel: 'Buyer Final Verify',
        recipientEmails: [reqRows[0].email],
        recipientName: reqRows[0].name || updated.requester || 'Requester',
        actorName: display.name,
        actorRole: designation || display.designation || user.role,
        remarks: String(body.remarks || '').trim() || 'Signed PO is ready for buyer final verification',
        portalUrl: poPortalUrl('/scm/buyer-final-verify'),
        ctaLabel: 'Open Buyer Final Verify',
        bccOps: false,
        notifyWhatsApp: false,
        ccEmails: [],
        attachments,
      });
    }
  }
  return updated;
}

async function getPoRequesterId(poRow) {
  const prId = Number(poRow?.pr_id ?? poRow?.prId ?? 0);
  if (!prId) return null;
  const [rows] = await pool.query(`SELECT requester_id FROM purchase_requests WHERE id = ? LIMIT 1`, [prId]);
  return rows[0]?.requester_id ? Number(rows[0].requester_id) : null;
}

async function loadPoFulfillmentPr(poRow) {
  const prId = Number(poRow?.pr_id ?? poRow?.prId ?? 0);
  if (!prId) return null;
  const [rows] = await pool.query(
    `SELECT id, requester_id, vendor_selection, purchase_type, department_id
     FROM purchase_requests WHERE id = ? LIMIT 1`,
    [prId]
  );
  return rows[0] || null;
}

async function resolveVendorAcceptanceAssignee(poRow) {
  const pr = await loadPoFulfillmentPr(poRow);
  if (!pr) return null;
  if (isReginoldFulfillmentPr(pr)) {
    const reginold = await resolveNewJoinersRfqAssignee(pr.department_id);
    if (!reginold?.userId) return null;
    return {
      userId: Number(reginold.userId),
      email: reginold.email || '',
      name: reginold.name || 'Reginold J',
      reginold: true,
    };
  }
  const requesterId = pr.requester_id ? Number(pr.requester_id) : 0;
  if (!requesterId) return null;
  const [users] = await pool.query(`SELECT email, name FROM users WHERE id = ? LIMIT 1`, [requesterId]);
  return {
    userId: requesterId,
    email: users[0]?.email || '',
    name: users[0]?.name || 'Requester',
    reginold: false,
  };
}

export async function assertVendorAcceptanceActor(user, poRow) {
  if (!user?.id) throw new Error('Unauthorized');
  if (user.role === 'Super Admin' || user.role === 'SCM Manager') return;
  if (user.role === 'SCM Buyer' && canEditAnyScmPurchaseOrder(user)) return;

  if (user.role === 'SCM Buyer') {
    const prId = Number(poRow?.pr_id ?? poRow?.prId ?? 0);
    if (!prId && Number(poRow?.created_by) === user.id) return;
    throw new Error('Vendor acceptance is assigned to the PR requester');
  }

  const pr = await loadPoFulfillmentPr(poRow);
  const reginoldFlow = isReginoldFulfillmentPr(pr || {});
  if (
    await userOwnsFulfillment(user, Number(poRow?.id), {
      excludeReginoldFlow: reginoldFlow,
      taskTypes: ['PO_VENDOR_ACCEPTANCE'],
      pendingTasksOnly: true,
    })
  ) {
    return;
  }
  throw new Error(
    reginoldFlow
      ? 'This vendor acceptance task is assigned to Reginold'
      : 'This vendor acceptance task is assigned to another person'
  );
}

async function upsertVendorAcceptanceTask(prId, assigneeId) {
  if (!prId || !assigneeId) return;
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
      [assigneeId, dueStr, existing[0].id]
    );
    return;
  }

  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PO_VENDOR_ACCEPTANCE', 'Requester', ?, 'pending', ?)`,
    [prId, assigneeId, dueStr]
  );
}

async function upsertGrnEntryTask(prId, assigneeId) {
  if (!prId || !assigneeId) return;
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 2);
  const dueStr = dueDate.toISOString().split('T')[0];
  const [existing] = await pool.query(
    `SELECT id FROM workflow_tasks
     WHERE pr_id = ? AND task_type = 'GRN_ENTRY' AND status = 'pending'
     ORDER BY id DESC LIMIT 1`,
    [prId]
  );
  if (existing.length) {
    await pool.query(
      `UPDATE workflow_tasks
       SET assigned_role = 'Requester', assigned_user_id = ?, due_date = ?
       WHERE id = ?`,
      [assigneeId, dueStr, existing[0].id]
    );
    return;
  }
  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'GRN_ENTRY', 'Requester', ?, 'pending', ?)`,
    [prId, assigneeId, dueStr]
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

const VENDOR_ACCEPTANCE_LATER_STATUSES = [
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
];

function resolveStatusAfterVendorAcceptance(poRow, acceptanceStatus) {
  if (!['accepted', 'partial'].includes(acceptanceStatus)) return poRow.status;
  const resume = String(poRow.vendor_acceptance_resume_status || '').trim().toLowerCase();
  if (VENDOR_ACCEPTANCE_LATER_STATUSES.includes(resume)) return resume;
  // Work Orders skip GRN → invoice entry. Purchase Orders → GRN, then invoice after GRN submit.
  if (isWorkOrderPo(poRow)) return 'invoice_entry';
  if (VENDOR_ACCEPTANCE_LATER_STATUSES.includes(String(poRow.status || '').toLowerCase())) {
    return poRow.status;
  }
  return 'awaiting_grn';
}

/** After vendor accepts: PO → GRN next; WO → Invoice next. */
async function notifyPostVendorAcceptanceNextStep(poRow, acceptanceStatus, actor = {}) {
  if (!['accepted', 'partial'].includes(acceptanceStatus)) return;
  if (!poRow?.pr_id) return;
  const isWo = isWorkOrderPo(poRow);
  let assignee = null;
  if (isWo) {
    const requesterId = await getPoRequesterId(poRow);
    if (requesterId) {
      const [reqRows] = await pool.query(`SELECT email, name FROM users WHERE id = ? LIMIT 1`, [requesterId]);
      assignee = {
        userId: requesterId,
        email: reqRows[0]?.email || '',
        name: reqRows[0]?.name || 'Requester',
        reginold: false,
      };
    }
  } else {
    assignee = await resolveVendorAcceptanceAssignee(poRow);
  }
  if (!assignee?.userId) return;
  if (!isWo && assignee.reginold) {
    await upsertGrnEntryTask(poRow.pr_id, assignee.userId);
  }
  try {
    const updated = await getPurchaseOrderById(poRow.id);
    if (!assignee.email) return;
    queuePoWorkflowNotification(updated, {
      action: 'assign',
      stageLabel: isWo ? 'Vendor Invoice' : 'GRN — Goods Receipt',
      recipientEmails: [assignee.email],
      recipientName: assignee.name || updated.requester || 'Requester',
      actorName: actor.name || 'System',
      actorRole: actor.role || 'System',
      remarks: isWo
        ? 'Vendor acceptance recorded — proceed to invoice entry'
        : 'Vendor acceptance recorded — proceed to GRN, then invoice',
      portalUrl: poPortalUrl(isWo ? '/requester/vendor-invoice' : '/grn'),
      ctaLabel: isWo ? 'Open Invoice' : 'Open GRN',
      bccOps: false,
      notifyWhatsApp: false,
    });
  } catch (err) {
    console.warn('Post vendor-acceptance next-step notify failed:', err.message);
  }
}

/**
 * Legacy helper — acceptance now runs before GRN.
 * No-op if acceptance already finished; never move a PO backward from GRN/invoice.
 */
export async function openVendorAcceptanceStageForPo(poId) {
  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) return null;
  const row = rows[0];
  if (isWorkOrderPo(row)) return null;
  const pt = String(row.purchase_type || '').toLowerCase();
  if (pt === 'sass' || pt === 'saas' || pt === 'cloud_subscription') return null;
  const vaStatus = String(row.vendor_acceptance_status || '').toLowerCase();
  if (vaStatus && vaStatus !== 'pending') return null;
  // Do not reopen acceptance after GRN / invoice — flow is Accept → GRN → Invoice
  if (
    [
      'awaiting_grn',
      'grn_completed',
      'invoice_entry',
      'pending_accounts_approval',
      'approved_for_payment',
      'paid',
    ].includes(String(row.status || ''))
  ) {
    return null;
  }
  if (row.status !== 'sent_to_vendor') return null;

  const token = row.vendor_acceptance_token || newVendorAcceptanceToken();
  await pool.query(
    `UPDATE purchase_orders SET
       vendor_acceptance_status = 'pending',
       vendor_acceptance_token = ?,
       updated_at = NOW()
     WHERE id = ?`,
    [token, poId]
  );

  if (row.pr_id) {
    const assignee = await resolveVendorAcceptanceAssignee(row);
    if (assignee?.userId) {
      await upsertVendorAcceptanceTask(row.pr_id, assignee.userId);
    }
  }

  return getPurchaseOrderById(poId);
}

const ADMIN_MOVE_TO_ACCEPTANCE_STATUSES = [
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
];

/**
 * Super Admin: put approved orders that skipped vendor acceptance onto that screen.
 * The previous stage is stored and restored when acceptance is recorded.
 */
export async function adminMovePurchaseOrdersToVendorAcceptance(user, poNumbers) {
  if (user?.role !== 'Super Admin') throw new Error('Unauthorized');
  const numbers = [...new Set(
    (Array.isArray(poNumbers) ? poNumbers : String(poNumbers || '').split(/[\s,;]+/))
      .map((value) => String(value || '').trim())
      .filter(Boolean)
  )];
  if (!numbers.length) throw new Error('Enter at least one PO number');

  const moved = [];
  const skipped = [];
  for (const poNumber of numbers) {
    const [rows] = await pool.query(
      `SELECT * FROM purchase_orders WHERE po_number = ? LIMIT 1`,
      [poNumber]
    );
    if (!rows.length) {
      skipped.push({ poNumber, reason: 'PO not found' });
      continue;
    }
    const row = rows[0];
    const status = String(row.status || '').toLowerCase();
    const acceptance = String(row.vendor_acceptance_status || '').toLowerCase();
    if (['accepted', 'rejected', 'partial'].includes(acceptance)) {
      skipped.push({ poNumber, reason: 'Vendor acceptance is already recorded' });
      continue;
    }
    if (status === 'sent_to_vendor') {
      skipped.push({ poNumber, reason: 'Already on vendor PO acceptance' });
      continue;
    }
    if (status === 'pending_buyer_verify' || status === 'approved') {
      skipped.push({
        poNumber,
        reason: 'Still at buyer final verify or not released. Left there. Vendor acceptance starts only after release.',
      });
      continue;
    }
    if (!ADMIN_MOVE_TO_ACCEPTANCE_STATUSES.includes(status)) {
      skipped.push({ poNumber, reason: `Current stage ${status || 'unknown'} cannot move to vendor acceptance` });
      continue;
    }

    const token = row.vendor_acceptance_token || newVendorAcceptanceToken();
    await pool.query(
      `UPDATE purchase_orders SET
         vendor_acceptance_resume_status = ?,
         status = 'sent_to_vendor',
         vendor_acceptance_status = 'pending',
         vendor_acceptance_token = ?,
         updated_at = NOW()
       WHERE id = ?`,
      [status, token, row.id]
    );

    if (row.pr_id) {
      const assignee = await resolveVendorAcceptanceAssignee(row);
      if (assignee?.userId) await upsertVendorAcceptanceTask(row.pr_id, assignee.userId);
      await pool.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, 'PO_VENDOR_ACCEPTANCE', ?, 'reopened', ?)`,
        [
          row.pr_id,
          user.id,
          `Moved back to vendor PO acceptance from ${status} by ${user.name || 'Super Admin'}. Returns to ${status} after acceptance is recorded.`,
        ]
      );
    }

    moved.push({ poNumber: row.po_number, fromStatus: status });
  }

  return { moved, skipped };
}

/** Backfill vendor acceptance and GRN tasks. IT / New Joiners go to Reginold. */
export async function reassignVendorAcceptanceTasksToRequesters() {
  const [rows] = await pool.query(
    `SELECT po.id AS po_id, po.pr_id, po.status, pr.requester_id
     FROM purchase_orders po
     JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE (
         (po.status = 'sent_to_vendor' AND COALESCE(po.vendor_acceptance_status, 'pending') = 'pending')
         OR po.status = 'awaiting_grn'
       )
       AND pr.requester_id IS NOT NULL`
  );
  let updated = 0;
  for (const row of rows) {
    const assignee = await resolveVendorAcceptanceAssignee(row);
    if (!assignee?.userId) continue;
    if (String(row.status || '') === 'awaiting_grn') {
      if (assignee.reginold) await upsertGrnEntryTask(row.pr_id, assignee.userId);
    } else {
      await upsertVendorAcceptanceTask(row.pr_id, assignee.userId);
    }
    updated += 1;
  }
  return { updated };
}

export async function listVendorAcceptancePOs(user) {
  if (!user?.id) throw new Error('Unauthorized');

  let sql = `
    SELECT po.* FROM purchase_orders po
    LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
    WHERE (
      po.status = 'sent_to_vendor'
      OR COALESCE(po.vendor_acceptance_status, 'pending') IN ('accepted', 'rejected', 'partial')
    )
  `;
  const params = [];
  if (user.role === 'SCM Buyer') {
    if (!canEditAnyScmPurchaseOrder(user)) {
      sql += ` AND (pr.requester_id IS NOT NULL OR po.created_by = ?)`;
      params.push(user.id);
    }
  } else if (user.role !== 'SCM Manager' && user.role !== 'Super Admin') {
    const scope = await withReginoldFulfillmentScope(user, {
      excludeReginoldFlow: true,
      taskTypes: ['PO_VENDOR_ACCEPTANCE'],
      pendingTasksOnly: true,
    });
    sql += ownFulfillmentSql('pr', 'po', scope);
    params.push(user.id, user.id);
  }
  sql += ` ORDER BY
    CASE COALESCE(po.vendor_acceptance_status, 'pending')
      WHEN 'pending' THEN 0
      WHEN 'partial' THEN 1
      WHEN 'accepted' THEN 2
      WHEN 'rejected' THEN 3
      ELSE 4
    END,
    po.updated_at DESC
    LIMIT 200`;

  const [rows] = await pool.query(sql, params);
  return enrichPOListBatch(rows);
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

export async function sendVendorAcceptanceMail(user, poId, body = {}) {
  if (!user?.id) throw new Error('Unauthorized');

  const scmComments = String(body.comments || body.remarks || body.scmComments || '').trim();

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
  const portalUrl = wrapPortalUrlWithSso(`${base}/requester/vendor-po-acceptance`);

  // To = Requester only (never the vendor). CC = L1 + SCM Manager + user approvers.
  let requesterEmail = '';
  let requesterName = updatedPo.requester || 'Requester';
  if (updatedPo.prId) {
    const pr = await getPurchaseRequestById(updatedPo.prId);
    if (pr?.requesterId) {
      const [reqRows] = await pool.query(
        `SELECT email, name FROM users WHERE id = ? AND is_active = 1`,
        [pr.requesterId]
      );
      if (reqRows[0]?.email) {
        requesterEmail = String(reqRows[0].email).trim();
        requesterName = reqRows[0].name || requesterName;
      }
    }
  }
  if (!requesterEmail) {
    throw new Error('Requester email not found — cannot send Vendor Signed PO upload mail');
  }

  const { emails: approverEmails } = await collectRequesterAndApproverEmails(updatedPo, {
    excludeEmails: [requesterEmail, updatedPo.vendorEmail],
  });
  const scmManagerEmails = await getScmManagerNotifyEmails();
  const ccEmails = [
    ...new Set(
      [...approverEmails, ...scmManagerEmails]
        .map((e) => String(e || '').trim())
        .filter((e) => e && e.toLowerCase() !== requesterEmail.toLowerCase())
    ),
  ];

  await sendPoVendorNotification(updatedPo, {
    signerName: updatedPo.signatureName || 'SCM Manager',
    signerComments: updatedPo.signerComments || '',
    scmComments,
    toEmail: requesterEmail,
    toName: requesterName,
    ccEmails,
    pdfPath,
    portalUrl,
  });

  if (updatedPo.prId) {
    const remarkParts = [
      `Vendor Signed PO upload mail sent to requester ${requesterEmail}`,
      ccEmails.length ? `(CC: ${ccEmails.join(', ')})` : '',
      scmComments ? `SCM comments: ${scmComments}` : '',
    ].filter(Boolean);
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_VENDOR_MAIL', ?, 'notified', ?)`,
      [updatedPo.prId, user.id, remarkParts.join(' ')]
    );
  }

  return {
    ...updatedPo,
    mailTo: requesterEmail,
    mailCc: ccEmails,
    requesterEmail,
    scmComments,
  };
}

export async function submitManualVendorAcceptance(user, poId, body = {}) {
  if (!user?.id) throw new Error('Unauthorized');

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
       vendor_acceptance_resume_status = NULL,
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

  await notifyPostVendorAcceptanceNextStep(row, acceptanceStatus, {
    name: user.name,
    role: user.role,
  });

  return getPurchaseOrderById(poId);
}

/** Requester replaces the uploaded vendor PO document after acceptance is already recorded. */
export async function updateVendorAcceptanceDocument(user, poId, body = {}) {
  if (['SCM Buyer', 'SCM Manager'].includes(user.role)) {
    throw new Error('Only the requester can edit the vendor PO document');
  }

  const [rows] = await pool.query(`SELECT * FROM purchase_orders WHERE id = ?`, [poId]);
  if (!rows.length) throw new Error('PO not found');
  const row = rows[0];
  const acceptanceStatus = String(row.vendor_acceptance_status || '').toLowerCase();
  if (!['accepted', 'rejected', 'partial'].includes(acceptanceStatus)) {
    throw new Error('Vendor acceptance is not completed yet');
  }
  await assertVendorAcceptanceActor(user, row);

  const fileInfo = await saveVendorAcceptanceFile(poId, body.fileName, body.fileData);
  if (!fileInfo.filePath) throw new Error('Upload the replacement vendor PO document');

  const remarks = String(body.remarks || '').trim();
  await pool.query(
    `UPDATE purchase_orders SET
       vendor_acceptance_file_name = ?,
       vendor_acceptance_file_path = ?,
       vendor_acceptance_remarks = COALESCE(NULLIF(?, ''), vendor_acceptance_remarks),
       updated_at = NOW()
     WHERE id = ?`,
    [fileInfo.fileName, fileInfo.filePath, remarks, poId]
  );

  if (row.pr_id) {
    await pool.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
       VALUES (?, 'PO_VENDOR_ACCEPTANCE', ?, 'updated', ?)`,
      [
        row.pr_id,
        user.id,
        `Vendor PO document replaced by ${user.name || user.role}: ${fileInfo.fileName}`,
      ]
    );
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
       vendor_acceptance_resume_status = NULL,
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

  await notifyPostVendorAcceptanceNextStep(row, acceptanceStatus, {
    name: 'Vendor',
    role: 'Vendor',
  });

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
const CFO_PO_PENDING_STATUSES = ['pending_approval', 'pending_buyer_verify'];
const CFO_PO_APPROVED_STATUSES = [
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
export async function getCfoPoInsights(user = null, filters = {}) {
  const scope = await resolveUserEntityScope(user);
  const poScope = poEntityScopeSql(scope.entityId);
  const excludedSql = sqlInList(CFO_PO_EXCLUDED_STATUSES);
  const pendingSql = sqlInList(CFO_PO_PENDING_STATUSES);
  const approvedSql = sqlInList(CFO_PO_APPROVED_STATUSES);

  const department = String(filters.department || '').trim();
  const category = String(filters.category || '').trim();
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

  const [[kpi]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN po.status NOT IN (${excludedSql}) THEN po.grand_total ELSE 0 END), 0) AS total_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_po_amount,
       COUNT(CASE WHEN po.status NOT IN (${excludedSql}) THEN 1 END) AS total_po_count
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
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_amount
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

  const prAlreadyJoined = Boolean(poScope.join) || needsPrJoin;
  const departmentJoin = prAlreadyJoined
    ? 'LEFT JOIN departments d_ent ON d_ent.id = pr.department_id'
    : `LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
       LEFT JOIN departments d_ent ON d_ent.id = pr.department_id`;
  const [departmentRows] = await pool.query(
    `SELECT
       COALESCE(e.id, 0) AS entity_id,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned') AS entity_name,
       CASE
         WHEN NULLIF(TRIM(d_ent.name), '') IS NOT NULL THEN TRIM(d_ent.name)
         WHEN UPPER(TRIM(COALESCE(e.code, ''))) = 'RGML'
           OR LOWER(COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '')) LIKE '%green mobility%'
         THEN 'IT & Technology'
         ELSE 'CBG'
       END AS department_name,
       COUNT(*) AS total_po_count,
       COALESCE(SUM(po.grand_total), 0) AS total_po_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_amount
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${joinSql}
     ${departmentJoin}
     WHERE po.status NOT IN (${excludedSql})${whereSql}
     GROUP BY COALESCE(e.id, 0),
              COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned'),
              CASE
                WHEN NULLIF(TRIM(d_ent.name), '') IS NOT NULL THEN TRIM(d_ent.name)
                WHEN UPPER(TRIM(COALESCE(e.code, ''))) = 'RGML'
                  OR LOWER(COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '')) LIKE '%green mobility%'
                THEN 'IT & Technology'
                ELSE 'CBG'
              END
     ORDER BY total_po_amount DESC`,
    queryParams
  );
  const departmentsByEntity = new Map();
  for (const row of departmentRows) {
    const key = `${Number(row.entity_id) || 0}|${row.entity_name}`;
    const list = departmentsByEntity.get(key) || [];
    list.push({
      departmentName: row.department_name,
      totalPOCount: Number(row.total_po_count || 0),
      totalPOAmount: Number(row.total_po_amount || 0),
      approvedAmount: Number(row.approved_amount || 0),
      pendingAmount: Number(row.pending_amount || 0),
    });
    departmentsByEntity.set(key, list);
  }

  const entityWisePOSummary = entityRows.map((row, idx) => ({
    entityId: Number(row.entity_id) || null,
    entityName: row.entity_name,
    code: row.entity_code,
    totalPOCount: Number(row.total_po_count || 0),
    totalPOAmount: Number(row.total_po_amount || 0),
    approvedAmount: Number(row.approved_amount || 0),
    pendingAmount: Number(row.pending_amount || 0),
    color: CFO_PO_ENTITY_COLORS[idx % CFO_PO_ENTITY_COLORS.length],
    departments: departmentsByEntity.get(`${Number(row.entity_id) || 0}|${row.entity_name}`) || [],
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

  const poPageSize = Math.min(50, Math.max(1, Number(filters.poPageSize) || 5));
  const poPage = Math.max(1, Number(filters.poPage) || 1);
  const poOffset = (poPage - 1) * poPageSize;
  const listWhere = [];
  const listParams = [...queryParams];
  const poStatus = String(filters.poStatus || '').trim();
  if (poStatus === 'Approved') {
    listWhere.push(` AND po.status IN (${approvedSql})`);
  } else if (poStatus === 'Pending Approval' || poStatus === 'Pending') {
    listWhere.push(` AND po.status IN (${pendingSql})`);
  } else if (poStatus === 'Rejected') {
    listWhere.push(` AND po.status = 'rejected'`);
  }
  const vendorName = String(filters.vendor || '').trim();
  if (vendorName) {
    listWhere.push(' AND po.vendor_name = ?');
    listParams.push(vendorName);
  }
  const entityId = Number(filters.entityId);
  if (entityId) {
    listWhere.push(' AND po.entity_id = ?');
    listParams.push(entityId);
  }
  const amountMin = String(filters.amountMin ?? '').trim();
  const amountMax = String(filters.amountMax ?? '').trim();
  if (amountMin !== '' && Number.isFinite(Number(amountMin))) {
    listWhere.push(' AND po.grand_total >= ?');
    listParams.push(Number(amountMin));
  }
  if (amountMax !== '' && Number.isFinite(Number(amountMax))) {
    listWhere.push(' AND po.grand_total <= ?');
    listParams.push(Number(amountMax));
  }
  const listSql = listWhere.join('');
  const poFromSql = `
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     LEFT JOIN purchase_requests pr_recent ON pr_recent.id = po.pr_id
     LEFT JOIN departments d_recent ON d_recent.id = pr_recent.department_id
     ${joinSql}
     WHERE po.status NOT IN ('draft', 'cancelled')${whereSql}${listSql}`;

  const [[poCountRow]] = await pool.query(
    `SELECT COUNT(*) AS total ${poFromSql}`,
    listParams
  );
  const purchaseOrderTotal = Number(poCountRow?.total || 0);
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
     ${poFromSql}
     ORDER BY COALESCE(po.po_date, po.created_at) DESC, po.id DESC
     LIMIT ? OFFSET ?`,
    [...listParams, poPageSize, poOffset]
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
      entityCount: entityWisePOSummary.length,
    },
    entityWisePOSummary,
    monthlyPOTrend,
    monthlySeries: seriesKeys.map(({ key, label, color }) => ({ key, label, color })),
    recentPurchaseOrders,
    purchaseOrderTotal,
    purchaseOrderPage: poPage,
    purchaseOrderPageSize: poPageSize,
    topVendorsByPOAmount,
  };
}
