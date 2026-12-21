import pool from '../config/db.js';
import {
  queuePrRaisedNotification,
  queuePrApprovalPendingNotification,
  queuePostRfqActionNotification,
  queueRequesterStepProgressNotification,
  queueStakeholderStepProgressNotifications,
  queueApproverActionConfirmationForUser,
  queueSassInvoiceUploadedNotification,
} from './emailService.js';
import {
  getL1ManagerForEmail,
  getL2ManagerForEmail,
  ensureApproverUser,
} from './refexOneService.js';
import { buildActionUrl } from '../templates/prApprovalPendingEmail.js';
import {
  getTaskSlaHoursRemaining,
  isTaskSlaBreached,
  getTaskSlaDeadlineMs,
  APPROVAL_SLA_HOURS,
} from '../utils/sla.js';
import {
  PR_STATUS,
  STAGE,
  ROLE_STAGE_MAP,
  POST_RFQ_ROLE_MAP,
  mapStatusToFrontend,
  mapStatusToManagerUI,
  mapPriorityToFrontend,
  resolveRequesterPrDisplay,
  formatDate,
  formatDateTime,
  isItVendorSelection,
  normalizeVendorSelection,
} from '../utils/constants.js';
import {
  nextDocumentNumber,
  normalizePurchaseType,
  purchaseTypeLabel,
  tempDraftPrNumber,
  stableDraftPrNumber,
  assignOfficialPrNumberIfNeeded,
} from './documentNumberService.js';
import {
  isSassPr,
  isSassPurchaseType,
  isOnlinePurchasePr,
  isOnlinePurchaseType,
  isInvoiceFlowPr,
  isInvoiceFlowPurchaseType,
  purchaseFlowLabel,
  isSassMugeshRequester,
  sassL1WasSrivaths,
  hasApprovedStage,
  createSassL2ApprovalTask,
  createSassMugeshApprovalTask,
  openSassInvoiceStage,
  applySassMugeshInvoiceUpload,
  resolveSassInvoiceUploadedRecipients,
  resolveSassVendorFromBody,
  resolveSassL2Assignment,
  resolveSassMugeshAssignment,
  appendCloudSubscriptionApproverIds,
  SASS_MUGESH_NAME,
  SASS_MUGESH_EMAIL,
  SASS_L2_EMAIL,
  SASS_L2_NAME,
} from './sassWorkflow.js';
import {
  isNewJoinersLaptopType,
  isNewJoinersLaptopPr,
  parseJoinerDetails,
  assertJoinerDetailsForSubmit,
  lineItemsFromJoiners,
  createMugeshApprovalTaskForNewJoiners,
  createNewJoinersRfqEntryTask,
  ensureReginoldRfqEntryTasks,
  resolveNewJoinersRfqAssignee,
  saveJoinerDetails,
  stampJoinerCreator,
  lineItemsFromNewPurchaseJoiners,
  syncNewJoinersRfqEntryTasks,
  NEW_JOINERS_RFQ_EMAIL,
} from './newJoinersLaptopWorkflow.js';
import { resolveScmBuyerUser, getScmBuyerNotifyEmails, resolveScmManagerUser } from '../utils/scmAssignee.js';
import { resolveUserEntityScope, poEntityScopeSql } from '../utils/entityScope.js';
import { deletePurchaseRequestCascade } from './adminDeleteService.js';

async function fetchLatestPoMetaByPrIds(prIds) {
  if (!Array.isArray(prIds) || !prIds.length) return new Map();
  const [poRows] = await pool.query(
    `SELECT po.id, po.pr_id, po.po_number, po.status, po.signed_at, po.signed_pdf_path, po.pdf_path
     FROM purchase_orders po
     INNER JOIN (
       SELECT pr_id, MAX(id) AS max_id FROM purchase_orders GROUP BY pr_id
     ) latest ON latest.max_id = po.id
     WHERE po.pr_id IN (?)`,
    [prIds]
  );
  const [reviseRows] = await pool.query(
    `SELECT DISTINCT pr_id FROM workflow_tasks
     WHERE pr_id IN (?) AND task_type = 'PO_REVISION' AND status = 'pending'`,
    [prIds]
  );
  const reviseSet = new Set(reviseRows.map((r) => Number(r.pr_id)));
  const map = new Map();
  for (const po of poRows) {
    const prId = Number(po.pr_id);
    map.set(prId, {
      id: po.id,
      poNumber: po.po_number,
      status: po.status,
      signedAt: po.signed_at,
      signedPdfPath: po.signed_pdf_path,
      pdfPath: po.pdf_path,
      poSentBack: reviseSet.has(prId) && po.status === 'draft',
    });
  }
  return map;
}

function applyRequesterDisplay(pr, poMeta = null) {
  const purchaseType = pr.purchaseType || pr.purchase_type || 'purchase_order';
  const isInvoiceFlow = isInvoiceFlowPurchaseType(purchaseType);
  // Cloud / Online use an internal invoice shell only � never expose as a PO
  const display = resolveRequesterPrDisplay(
    pr.status,
    pr.prFlow === 'functional' ? 'functional' : 'standard',
    normalizeVendorSelection(pr.vendorSelection || pr.vendor_selection),
    isInvoiceFlow ? null : poMeta,
    purchaseType,
    pr.currentStage || pr.current_stage || null
  );
  const requesterPo = String(pr.poCreationBy || pr.po_creation_by || 'scm') === 'requester';
  const poStatusNow = String(poMeta?.status || pr.poStatus || '');
  if (requesterPo && poStatusNow === 'pending_approval') {
    const pendingName = String(
      pr.pendingAssigneeName || pr.currentApprover?.name || ''
    ).trim();
    const pendingEmail = String(
      pr.pendingAssigneeEmail || pr.currentApprover?.email || ''
    ).toLowerCase();
    const signerName = pendingEmail.includes('susmitha') || /susmitha/i.test(pendingName)
      ? pendingName || 'Susmitha S'
      : pendingEmail.includes('mugesh') || /mugesh/i.test(pendingName)
        ? pendingName || 'Mugesh'
        : pendingName || 'PO Approver';
    return {
      ...pr,
      statusFrontend: 'pending_approval',
      statusUI: `Pending ${signerName} Sign & Upload`,
      poId: poMeta?.id ? Number(poMeta.id) : pr.poId || null,
      poNumber: poMeta?.poNumber || pr.poNumber || '',
      poStatus: poStatusNow,
      poDocumentAvailable: false,
      poSentBack: false,
      hasPurchaseOrder: Boolean(poMeta?.id || pr.hasPurchaseOrder || pr.poId),
    };
  }
  if (isInvoiceFlow) {
    let statusUI = mapStatusToManagerUI(
      pr.status,
      pr.prFlow === 'functional' ? 'functional' : 'standard',
      normalizeVendorSelection(pr.vendorSelection),
      purchaseType
    );
    if (isSassPurchaseType(purchaseType) && pr.status === PR_STATUS.PENDING_HOD_APPROVAL) {
      const pendingName = pr.pendingAssigneeName || pr.currentApprover?.name || pr.approvalUserName;
      const pendingEmail = pr.pendingAssigneeEmail || pr.currentApprover?.email || pr.approvalUserEmail;
      const hint = latestApprovalHint(pr);
      const routed = cloudRoutedApproverName(hint.remarks, hint.approver, pendingName);
      statusUI = cloudSubscriptionPendingLabel(routed ? '' : pendingEmail, routed || pendingName);
      if (routed) {
        pr = {
          ...pr,
          currentApprover: {
            ...(pr.currentApprover || {}),
            name: routed,
            email: '',
            role: '',
          },
        };
      }
    }
    return {
      ...pr,
      statusFrontend: display.statusFrontend,
      statusUI,
      poId: null,
      poNumber: '',
      poStatus: '',
      poDocumentAvailable: false,
      poSentBack: false,
      hasPurchaseOrder: false,
    };
  }
  return {
    ...pr,
    statusFrontend: display.statusFrontend,
    statusUI: display.statusUI,
    poId: display.poId,
    poNumber: display.poNumber,
    poStatus: display.poStatus || '',
    poDocumentAvailable: Boolean(display.poDocumentAvailable),
    poSentBack: Boolean(display.poSentBack),
    hasPurchaseOrder: Boolean(display.poId || pr.hasPurchaseOrder),
  };
}
import { applySendBackToTarget, queueSendBackNotifications } from './sendBackService.js';
import { canUseAdminSendBackCatalog, ADMIN_SEND_BACK_ROLES } from '../utils/sendBackTargets.js';
import { listPrAttachments, savePrAttachments } from './prAttachmentService.js';
import { getUserPermissionCodes, isSuperAdmin } from './permissionService.js';

function clipText(value, max) {
  return String(value || '').trim().slice(0, max);
}

function personToken(value) {
  return (
    String(value || '')
      .toLowerCase()
      .split(/[\s.@]+/)
      .filter(Boolean)[0] || ''
  );
}

function samePersonName(a, b) {
  const left = personToken(a);
  const right = personToken(b);
  return Boolean(left && right && left === right);
}

/** "user approval → Mugesh" when the open task is still the person who just approved. */
function cloudRoutedApproverName(remarks, lastApproverName, pendingName) {
  const match = String(remarks || '').match(/→\s*([^[\]]+)/);
  const next = match ? String(match[1]).trim() : '';
  if (!next || samePersonName(next, lastApproverName)) return '';
  if (pendingName && !samePersonName(pendingName, lastApproverName)) return '';
  return next;
}

function latestApprovalHint(pr) {
  if (pr.lastApprovalRemarks) {
    return { remarks: pr.lastApprovalRemarks, approver: pr.lastApproverName || '' };
  }
  const history = Array.isArray(pr.approvalHistory) ? pr.approvalHistory : [];
  const last = [...history].reverse().find((entry) => /approve/i.test(String(entry?.status || entry?.action || '')));
  return { remarks: last?.remarks || '', approver: last?.user || last?.approver || '' };
}

function cloudSubscriptionPendingLabel(email, name) {
  const who = String(email || '').trim().toLowerCase();
  if (who === SASS_MUGESH_EMAIL.toLowerCase() || personToken(name) === 'mugesh') return 'Pending Mugesh Approval';
  if (who === SASS_L2_EMAIL.toLowerCase() || personToken(name) === 'srivaths') return 'Pending Srivaths Approval';
  const full = String(name || '').trim();
  if (!full) return 'Pending User Approval';
  const label = `Pending ${full} Approval`;
  if (label.length <= 28) return label;
  return `Pending ${full.split(' ')[0]} Approval`;
}

function normalizeRequestCategory(value) {
  const s = String(value || '').trim().toLowerCase();
  if (s === 'product') return 'Product';
  if (s === 'service') return 'Service';
  return '';
}

function parseRequisitionExtras(body = {}, fallback = {}) {
  const pick = (keys, max = 255) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
        return max > 255 ? String(body[key] || '').trim() : clipText(body[key], max);
      }
    }
    return fallback[keys[0]] || '';
  };
  return {
    deliveryPoc: pick(['deliveryPoc', 'pocForDelivery']),
    placeOfDelivery: pick(['placeOfDelivery'], 4000),
    billingAddress: pick(['billingAddress'], 4000),
    expectedDeliveryTimeline: pick(['expectedDeliveryTimeline']),
    paymentTerms: pick(['paymentTerms'], 4000),
    projectDetail: pick(['projectDetail', 'project_detail']),
    specialNotes: pick(['specialNotes', 'special_notes'], 4000),
    scopeOfWork: pick(['scopeOfWork', 'scope_of_work'], 8000),
    deliveryPocEmail: pick(['deliveryPocEmail', 'delivery_poc_email']),
    deliveryPocPhone: pick(['deliveryPocPhone', 'delivery_poc_phone']),
    projectManagerHo: pick(['projectManagerHo', 'project_manager_ho']),
    projectManagerContact: pick(['projectManagerContact', 'project_manager_contact']),
    projectManagerEmail: pick(['projectManagerEmail', 'project_manager_email']),
  };
}

async function resolvePrBilling(entityId, body = {}, fallback = {}) {
  const hasBilling =
    Object.prototype.hasOwnProperty.call(body, 'billingLocationId') ||
    Object.prototype.hasOwnProperty.call(body, 'billingLocation') ||
    Object.prototype.hasOwnProperty.call(body, 'billingGstNo');

  if (!hasBilling) {
    return {
      billingLocationId: fallback.billingLocationId ?? fallback.billing_location_id ?? null,
      billingLocation: fallback.billingLocation ?? fallback.billing_location ?? '',
      billingGstNo: fallback.billingGstNo ?? fallback.billing_gst_no ?? '',
    };
  }

  const requestedId =
    body.billingLocationId != null && body.billingLocationId !== ''
      ? Number(body.billingLocationId)
      : null;
  const requestedName = String(body.billingLocation || '').trim();
  const requestedGst = String(body.billingGstNo || '').trim().toUpperCase();

  if (!entityId) {
    return {
      billingLocationId: requestedId || null,
      billingLocation: requestedName,
      billingGstNo: requestedGst,
    };
  }

  const [locations] = await pool.query(
    `SELECT id, location, gst_no FROM entity_locations WHERE entity_id = ? ORDER BY sort_order ASC, id ASC`,
    [entityId]
  );

  if (!locations.length) {
    return {
      billingLocationId: requestedId || null,
      billingLocation: requestedName,
      billingGstNo: requestedGst,
    };
  }

  const loc =
    (requestedId && locations.find((row) => Number(row.id) === requestedId)) ||
    (requestedName &&
      locations.find(
        (row) => String(row.location || '').trim().toLowerCase() === requestedName.toLowerCase()
      )) ||
    null;

  if (!loc) {
    // Free-text / custom region (e.g. RFQ Entry when master has no match, or no regions loaded)
    if (!requestedId && (requestedName || requestedGst)) {
      return {
        billingLocationId: null,
        billingLocation: requestedName,
        billingGstNo: requestedGst,
      };
    }
    // Client sent empty location fields while updating address/delivery � keep existing
    if (!requestedId && !requestedName && !requestedGst) {
      return {
        billingLocationId: fallback.billingLocationId ?? fallback.billing_location_id ?? null,
        billingLocation: fallback.billingLocation ?? fallback.billing_location ?? '',
        billingGstNo: fallback.billingGstNo ?? fallback.billing_gst_no ?? '',
      };
    }
    if (requestedId || requestedName || requestedGst) {
      throw new Error('Billing GST must be selected from the entity region list');
    }
    return { billingLocationId: null, billingLocation: '', billingGstNo: '' };
  }

  return {
    billingLocationId: loc.id,
    billingLocation: loc.location,
    billingGstNo: requestedGst || String(loc.gst_no || '').trim().toUpperCase(),
  };
}

function normalizeCurrency(value) {
  const code = String(value || '')
    .trim()
    .toUpperCase();
  if (code === 'EUR' || code === 'USD' || code === 'INR') return code;
  return 'INR';
}

async function getLineItems(prId) {
  const [rows] = await pool.query('SELECT * FROM pr_line_items WHERE pr_id = ? ORDER BY id', [prId]);
  return rows;
}

function normalizeLineUnit(value) {
  const s = String(value || '').trim();
  if (!s || /^\d+(\.\d+)?$/.test(s)) return 'Nos';
  return s.slice(0, 50) || 'Nos';
}

function lineQuantity(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return n;
}

function lineGstPercent(item) {
  const raw = item?.gstPercentage ?? item?.gst_percentage ?? item?.gstPercent;
  if (raw === '' || raw == null) return 18;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 18;
  return Math.min(100, n);
}

function lineInclusiveTotal(qty, cost, gstPct) {
  const q = Number(qty) || 0;
  const c = Number(cost) || 0;
  const g = Number(gstPct) || 0;
  return Math.round(q * c * (1 + g / 100) * 100) / 100;
}

function lineItemsEstimatedTotal(lineItems = []) {
  return lineItems.reduce((sum, item) => {
    const qty = Number(item.quantity) || 0;
    const cost = Number(item.unitCost ?? item.estimatedCost ?? 0);
    return sum + lineInclusiveTotal(qty, cost, lineGstPercent(item));
  }, 0);
}

async function insertPrLineItem(db, prId, item) {
  const qty = Number(item.quantity);
  const cost = Number(item.unitCost ?? item.estimatedCost ?? 0);
  const gstPct = lineGstPercent(item);
  const total = lineInclusiveTotal(qty, cost, gstPct);
  const unit = normalizeLineUnit(item.unit || item.uom);
  const description = String(item.description || '').trim();
  const itemName = String(item.itemName || item.item_name || item.item || '').trim() || description;
  try {
    await db.query(
      `INSERT INTO pr_line_items (pr_id, category, item_name, description, quantity, unit, unit_cost, gst_percentage, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [prId, item.category || '', itemName, description, qty, unit, cost, gstPct, total]
    );
  } catch (err) {
    const msg = String(err?.message || '');
    if (err?.code === 'ER_BAD_FIELD_ERROR' && msg.includes('item_name')) {
      try {
        await db.query(
          `INSERT INTO pr_line_items (pr_id, category, description, quantity, unit, unit_cost, gst_percentage, total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [prId, item.category || '', description, qty, unit, cost, gstPct, total]
        );
        return;
      } catch (err2) {
        if (err2?.code !== 'ER_BAD_FIELD_ERROR' && !String(err2?.message || '').includes('gst_percentage')) {
          throw err2;
        }
      }
    } else if (err?.code !== 'ER_BAD_FIELD_ERROR' && !msg.includes('gst_percentage')) {
      throw err;
    }
    await db.query(
      `INSERT INTO pr_line_items (pr_id, category, description, quantity, unit, unit_cost, total)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [prId, item.category || '', description, qty, unit, cost, total]
    );
  }
}

function assertPrSubmitRequirements(_extras = {}, _lineItems) {
  return;
}

/** Resolve department for draft saves when the form field is still empty. */
async function resolveDepartmentIdForSave(departmentName, userId, { requireNamed = false } = {}) {
  const name = String(departmentName || '').trim();
  if (name) {
    const [deptRows] = await pool.query('SELECT id FROM departments WHERE name = ? LIMIT 1', [name]);
    if (deptRows.length) return deptRows[0].id;
    if (requireNamed) throw new Error('Invalid department');
  } else if (requireNamed) {
    throw new Error('Department is required');
  }

  const [userRows] = await pool.query('SELECT department_id FROM users WHERE id = ? LIMIT 1', [userId]);
  if (userRows[0]?.department_id) return userRows[0].department_id;

  const [any] = await pool.query('SELECT id FROM departments ORDER BY id ASC LIMIT 1');
  if (any.length) return any[0].id;

  throw new Error('No department available � add a department in master data first');
}

function isPrAdminEditStage(stage) {
  return (
    String(stage || '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_') === 'PR_ADMIN_EDIT'
  );
}

/** Keep every approval / return / submit row; fold back-to-back admin saves into one. */
function collapseConsecutiveAdminEdits(history) {
  const out = [];
  for (const entry of history) {
    const last = out[out.length - 1];
    if (last && isPrAdminEditStage(entry.stage) && isPrAdminEditStage(last.stage)) {
      last.editCount = (last.editCount || 1) + 1;
      last.date = entry.date;
      last.sortAt = entry.sortAt;
      last.user = entry.user;
      last.role = entry.role;
      last.status = entry.status;
      last.remarks = entry.remarks;
      continue;
    }
    out.push({
      ...entry,
      editCount: isPrAdminEditStage(entry.stage) ? 1 : 0,
    });
  }
  return out.map((entry) => {
    const { editCount, ...rest } = entry;
    if (editCount > 1) {
      const base = String(rest.remarks || '').trim();
      rest.remarks = base ? `${base} (${editCount} saves)` : `${editCount} admin saves`;
    }
    return rest;
  });
}

function formatPrApprovalStage(stage, prFlow = 'standard', purchaseType = 'purchase_order') {
  if (isOnlinePurchaseType(purchaseType)) {
    const onlineLabels = {
      SUBMITTED: 'PR Submitted',
      HOD_REVIEW: 'User Approval',
      CFO_REVIEW: 'Mugesh L1 Approval',
      PR_MANAGER_REVIEW: 'Srivaths L2 Approval',
      SASS_INVOICE_UPLOAD: 'Mugesh Invoice Upload',
    };
    if (onlineLabels[stage]) return onlineLabels[stage];
  }
  if (isSassPurchaseType(purchaseType)) {
    const sassLabels = {
      SUBMITTED: 'PR Submitted',
      HOD_REVIEW: 'User Approval',
      PR_MANAGER_REVIEW: 'Srivaths Approval',
      CFO_REVIEW: 'Mugesh Approval',
      SASS_INVOICE_UPLOAD: 'Mugesh Invoice Upload',
    };
    if (sassLabels[stage]) return sassLabels[stage];
  }
  if (prFlow === 'functional') {
    const functionalLabels = {
      SUBMITTED: 'PR Submitted',
      HOD_REVIEW: 'User Approval',
      RFQ_SCM_BUYER_SELECTION: 'SCM Final RFQ',
      BUSINESS_REVIEW: 'SCM Manager Approval',
      SCM_PO_CREATE: 'PO Create',
      PO_BUYER_VERIFIED: 'SCM Buyer Final Verify',
      PO_CREATED: 'PO Create',
      PO_SIGNED: 'SCM Manager Sign',
    };
    if (functionalLabels[stage]) return functionalLabels[stage];
  }
  const labels = {
    SUBMITTED: 'PR Submitted',
    HOD_REVIEW: 'L1 Manager Approval',
    PR_MANAGER_REVIEW: 'L2 Manager Approval',
    CFO_REVIEW: 'Mugesh Approval',
    RFQ_REQUESTER_SUBMIT: 'RFQ Submitted - Vendor Final',
    RFQ_MANAGER_REVIEW: 'Vendor Final Approval (Manager)',
    RFQ_L2_REVIEW: 'Vendor Final - L2 Manager',
    RFQ_CFO_REVIEW: 'Vendor Final - Mugesh Approval',
    RFQ_SCM_BUYER_SELECTION: 'SCM Vendor Selection',
    BUSINESS_REVIEW: 'SCM Manager Approval',
    SCM_PO_CREATE: 'PO Create',
    PO_CREATED: 'PO Create',
    PO_SIGNED: 'SCM Manager Sign',
    PO_BUYER_VERIFIED: 'SCM Buyer Final Verify',
    PO_BUYER_REJECTED: 'SCM Buyer Final Verify',
    PO_BUYER_SENT_BACK: 'SCM Buyer Final Verify',
    PO_REJECTED: 'SCM Manager Approval',
    PO_SENT_BACK: 'SCM Manager Approval',
    PO_UPDATED: 'PO Updated',
    PO_CANCELLED: 'PO Cancellation',
    PO_RETRIEVED: 'PO Retrieved as Draft',
    PO_VENDOR_ACCEPTANCE: 'Vendor PO Acceptance',
    GRN_SUBMITTED: 'GRN Submitted',
    VENDOR_INVOICE_MAIL: 'Vendor Invoice Requested',
    VENDOR_INVOICE_UPLOAD: 'Vendor Invoice Upload',
    SASS_INVOICE_UPLOAD: 'Invoice Upload',
    PAYMENT_COMPLETED: 'Payment Completed',
  };
  return (
    labels[stage] ||
    String(stage || '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

async function getApprovalHistory(prId, prFlow = 'functional', purchaseType = 'purchase_order') {
  const [rows] = await pool.query(
    `SELECT pa.*, u.name AS approver_name, u.role AS approver_role, u.email AS approver_email
     FROM pr_approvals pa
     LEFT JOIN users u ON u.id = pa.approver_id
     WHERE pa.pr_id = ?
     ORDER BY pa.created_at ASC`,
    [prId]
  );
  const history = rows.map((r) => {
    const stageLabel = formatPrApprovalStage(r.stage, prFlow, purchaseType);
    const isMugeshActor =
      isSassMugeshRequester({ email: r.approver_email, name: r.approver_name }) ||
      (isSassPurchaseType(purchaseType) &&
        (r.stage === STAGE.CFO_REVIEW || r.stage === STAGE.SASS_INVOICE_UPLOAD));
    // Mugesh is not CFO � never expose designation (CFO / Group CEO) in history UI
    const role = isMugeshActor ? '' : r.approver_role || stageLabel;
    return {
      stage: stageLabel,
    user: r.approver_name || 'System',
      role,
    date: formatDateTime(r.created_at),
    status: r.action === 'submitted' ? 'Completed' : r.action.charAt(0).toUpperCase() + r.action.slice(1),
    remarks: r.remarks || '',
    sortAt: new Date(r.created_at).getTime(),
    };
  });

  const stages = new Set(rows.map((r) => r.stage));
  const [cfgRows] = await pool.query(
    `SELECT rc.requester_submitted_at, rc.finalized_at, ri.vendor_name
     FROM rfq_configs rc
     LEFT JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
     WHERE rc.pr_id = ?
     LIMIT 1`,
    [prId]
  );
  const cfg = cfgRows[0];
  if (cfg?.requester_submitted_at && !stages.has(STAGE.RFQ_REQUESTER_SUBMIT)) {
    history.push({
      stage: formatPrApprovalStage(STAGE.RFQ_REQUESTER_SUBMIT),
      user: 'Requester',
      role: 'Requester',
      date: formatDateTime(cfg.requester_submitted_at),
      status: 'Submitted',
      remarks: `RFQ submitted for Vendor Final Approval${cfg.vendor_name ? `. Recommended vendor: ${cfg.vendor_name}` : ''}`,
      sortAt: new Date(cfg.requester_submitted_at).getTime(),
    });
  }
  if (cfg?.finalized_at && !stages.has(STAGE.RFQ_SCM_BUYER_SELECTION)) {
    history.push({
      stage: formatPrApprovalStage(STAGE.RFQ_SCM_BUYER_SELECTION),
      user: 'SCM Buyer',
      role: 'SCM Buyer',
      date: formatDateTime(cfg.finalized_at),
      status: 'Approved',
      remarks: `SCM Buyer Vendor Selection${cfg.vendor_name ? ` - recommended vendor: ${cfg.vendor_name}` : ''}`,
      sortAt: new Date(cfg.finalized_at).getTime(),
    });
  }

  // Vendor invoice upload on the PO path is stored on the invoice, not in pr_approvals
  if (!stages.has('VENDOR_INVOICE_UPLOAD') && !stages.has(STAGE.SASS_INVOICE_UPLOAD)) {
    const [invRows] = await pool
      .query(
        `SELECT i.invoice_number, i.submitted_at, i.vendor_invoice_mode, i.approval_history
         FROM invoices i
         JOIN purchase_orders po ON po.id = i.po_id
         WHERE po.pr_id = ? AND i.submitted_at IS NOT NULL
         ORDER BY i.submitted_at ASC`,
        [prId]
      )
      .catch(() => [[]]);
    for (const inv of invRows) {
      let uploader = inv.vendor_invoice_mode === 'email' ? 'Vendor' : '';
      let uploaderRole = inv.vendor_invoice_mode === 'email' ? 'Vendor' : '';
      try {
        const log = typeof inv.approval_history === 'string' ? JSON.parse(inv.approval_history) : inv.approval_history;
        const hit = Array.isArray(log)
          ? [...log].reverse().find((h) => /invoice (uploaded|entry)/i.test(String(h?.action || '')))
          : null;
        if (hit?.performedBy) {
          uploader = hit.performedBy;
          uploaderRole = hit.role || uploaderRole;
        }
      } catch {
        /* keep defaults */
      }
      history.push({
        stage: formatPrApprovalStage('VENDOR_INVOICE_UPLOAD'),
        user: uploader || 'Requester',
        role: uploaderRole || 'Requester',
        date: formatDateTime(inv.submitted_at),
        status: 'Submitted',
        remarks: `Invoice ${inv.invoice_number || ''} uploaded`.replace(/\s+/g, ' ').trim(),
        sortAt: new Date(inv.submitted_at).getTime(),
      });
    }
  }

  history.sort((a, b) => a.sortAt - b.sortAt);
  return collapseConsecutiveAdminEdits(history);
}

async function loadRfqBundleTrackContext(prId, ownHistory, prFlow, purchaseType) {
  const id = Number(prId);
  let memberRows = [];
  try {
    const [rows] = await pool.query(
      `SELECT bm.pr_id, bm.is_primary, b.primary_pr_id, pr.pr_number, pr.title, pr.status,
              pr.pr_flow, pr.purchase_type, pr.vendor_selection, pr.current_stage, pr.po_creation_by
       FROM rfq_bundle_members bm
       JOIN rfq_bundles b ON b.id = bm.bundle_id
       JOIN purchase_requests pr ON pr.id = bm.pr_id
       WHERE bm.bundle_id = (
         SELECT bundle_id FROM rfq_bundle_members WHERE pr_id = ? LIMIT 1
       )
       ORDER BY bm.is_primary DESC, bm.pr_id ASC`,
      [id]
    );
    memberRows = rows;
  } catch {
    memberRows = [];
  }
  const own = ownHistory.map(({ sortAt: _s, ...entry }) => entry);
  if (memberRows.length < 2) {
    return { history: own, rfqBundle: null };
  }

  const members = [];
  for (const member of memberRows) {
    const memberId = Number(member.pr_id);
    const history = (
      memberId === id
        ? ownHistory
        : await getApprovalHistory(memberId, member.pr_flow, member.purchase_type)
    ).map(({ sortAt: _s, ...entry }) => entry);
    const [taskRows] = await pool.query(
      `SELECT u.name AS user_name, u.email AS user_email, wt.task_type
       FROM workflow_tasks wt
       LEFT JOIN users u ON u.id = wt.assigned_user_id
       WHERE wt.pr_id = ? AND wt.status = 'pending'
       ORDER BY wt.id DESC
       LIMIT 1`,
      [memberId]
    );
    const statusUI = mapStatusToManagerUI(
      member.status,
      member.pr_flow,
      member.vendor_selection,
      member.purchase_type,
      member.po_creation_by,
      member.current_stage
    );
    members.push({
      prId: memberId,
      prNumber: member.pr_number,
      title: member.title || '',
      status: member.status,
      statusUI,
      isPrimary: Boolean(member.is_primary) || Number(member.pr_id) === Number(member.primary_pr_id),
      currentApprover: taskRows[0]?.user_name || taskRows[0]?.user_email || '',
      currentTask: taskRows[0]?.task_type || '',
      approvalHistory: history,
    });
  }
  return {
    history: own,
    rfqBundle: {
      primaryPrId: Number(memberRows[0].primary_pr_id),
      members,
    },
  };
}

let cachedScmBuyer = null;
let cachedScmBuyerAt = 0;

async function getCachedScmBuyer() {
  const now = Date.now();
  if (cachedScmBuyer && now - cachedScmBuyerAt < 60_000) return cachedScmBuyer;
  const emails = await getScmBuyerNotifyEmails();
  const primary = await resolveScmBuyerUser();
  cachedScmBuyer = primary
    ? {
        ...primary,
        email: emails.join(', ') || primary.email,
        name: emails.length > 1 ? 'SCM Buyer' : primary.name,
      }
    : emails.length
      ? { email: emails.join(', '), name: 'SCM Buyer' }
      : null;
  cachedScmBuyerAt = now;
  return cachedScmBuyer;
}

async function getTimelineAssignees(prId, requesterId, prStatus = null) {
  const [taskRows] = await pool.query(
    `SELECT wt.assigned_role, wt.task_type, u.name AS user_name, u.email AS user_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ? AND wt.status = 'pending'
     ORDER BY wt.id DESC
     LIMIT 5`,
    [prId]
  );

  const byRole = (role) =>
    taskRows.find((t) => String(t.assigned_role || '') === role && (t.user_name || t.user_email));

  let l1Name = null;
  let l1Email = null;
  const hodTask = byRole('HOD Approver');
  if (hodTask) {
    l1Name = hodTask.user_name || null;
    l1Email = hodTask.user_email || null;
  }
  if (!l1Email && requesterId) {
    const [reqRows] = await pool.query(
      `SELECT supervisor_name, supervisor_email FROM users WHERE id = ? LIMIT 1`,
      [requesterId]
    );
    if (reqRows[0]?.supervisor_email) {
      l1Email = reqRows[0].supervisor_email;
      l1Name = reqRows[0].supervisor_name || reqRows[0].supervisor_email.split('@')[0];
    }
  }

  let scmName = null;
  let scmEmail = null;
  const scmTask = byRole('SCM Buyer');
  if (scmTask?.user_name || scmTask?.user_email) {
    scmName = scmTask.user_name || null;
    scmEmail = scmTask.user_email || null;
  } else if (
    prStatus === PR_STATUS.PENDING_SCM_PO ||
    prStatus === PR_STATUS.APPROVED ||
    !prStatus
  ) {
    const buyer = await getCachedScmBuyer();
    if (buyer) {
      scmName = buyer.name || null;
      scmEmail = buyer.email || null;
    }
  }

  let scmManagerName = null;
  let scmManagerEmail = null;
  const scmMgrTask = byRole('SCM Manager');
  if (scmMgrTask?.user_name || scmMgrTask?.user_email) {
    scmManagerName = scmMgrTask.user_name || null;
    scmManagerEmail = scmMgrTask.user_email || null;
  } else if (prStatus === PR_STATUS.PENDING_BUSINESS_APPROVAL) {
    const mgr = await resolveScmManagerUser();
    if (mgr) {
      scmManagerName = mgr.name || null;
      scmManagerEmail = mgr.email || null;
    }
  }

  const pendingTask = taskRows[0];
  const pendingRole = String(pendingTask?.assigned_role || '').trim() || null;
  const currentApproverName =
    pendingTask?.user_name ||
    (pendingRole === 'HOD Approver' ? l1Name : null) ||
    (pendingRole === 'SCM Buyer' ? scmName : null) ||
    (pendingRole === 'SCM Manager' ? scmManagerName : null) ||
    pendingRole ||
    null;
  const currentApproverEmail =
    pendingTask?.user_email ||
    (pendingRole === 'HOD Approver' ? l1Email : null) ||
    (pendingRole === 'SCM Buyer' ? scmEmail : null) ||
    (pendingRole === 'SCM Manager' ? scmManagerEmail : null) ||
    null;

  // Resolve requester name when the pending task is owned by the requester
  let requesterNameForTask = null;
  if (pendingRole === 'Requester' && requesterId && !pendingTask?.user_name) {
    const [rq] = await pool.query(`SELECT name, email FROM users WHERE id = ? LIMIT 1`, [requesterId]);
    requesterNameForTask = rq[0]?.name || rq[0]?.email?.split('@')[0] || 'Requester';
  }
  const resolvedOwnerName =
    (pendingRole === 'Requester' ? pendingTask?.user_name || requesterNameForTask : null) ||
    currentApproverName;

  return {
    currentApprover: pendingTask || resolvedOwnerName
      ? {
          name: resolvedOwnerName || pendingRole || 'Pending owner',
          email: currentApproverEmail,
          // Never surface CFO designation for Mugesh (or CFO queue assignee) in timeline UIs
          role:
            isSassMugeshRequester({ email: currentApproverEmail, name: resolvedOwnerName }) ||
            pendingRole === 'CFO'
              ? ''
              : pendingRole,
          taskType: pendingTask?.task_type || null,
        }
      : null,
    l1Manager: l1Name || l1Email ? { name: l1Name, email: l1Email } : null,
    scmBuyer: scmName || scmEmail ? { name: scmName, email: scmEmail } : null,
    scmManager:
      scmManagerName || scmManagerEmail
        ? { name: scmManagerName, email: scmManagerEmail }
        : null,
  };
}

function mapVendorQuoteRounds(rows = []) {
  const byInv = new Map();
  for (const row of rows) {
    const id = Number(row.invitation_id);
    if (!id) continue;
    if (!byInv.has(id)) {
      byInv.set(id, {
        invitationId: id,
        vendorName: row.vendor_name || 'Vendor',
        isRecommended: Number(row.recommended_invitation_id) === id,
        recommendationJustification: row.recommendation_justification || '',
        rounds: [],
      });
    }
    if (!row.submission_id) continue;
    byInv.get(id).rounds.push({
      submissionId: Number(row.submission_id),
      round: Number(row.round) || 1,
      quotedPrice: Number(row.quoted_price) || 0,
      leadTime: row.lead_time_days == null ? null : Number(row.lead_time_days),
      paymentTerms: row.payment_terms || '',
      quotationFileName: row.quotation_file_name || '',
    });
  }
  return [...byInv.values()].filter((vendor) => vendor.rounds.length);
}

async function enrichPR(row) {
  const [lineItems, approvalBundle, assignees, vendorRows, poRows, rfqMetaRows, attachments, sassInvoiceRows, scmRfqEntryRows, vendorQuoteRows] = await Promise.all([
    getLineItems(row.id),
    getApprovalHistory(row.id, row.pr_flow, row.purchase_type).then((history) =>
      loadRfqBundleTrackContext(row.id, history, row.pr_flow, row.purchase_type)
    ),
    getTimelineAssignees(row.id, row.requester_id, row.status),
    pool
      .query(
        `SELECT ri.vendor_name
         FROM rfq_configs rc
         JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
         WHERE rc.pr_id = ?
         LIMIT 1`,
        [row.id]
      )
      .then(([rows]) => rows),
    pool
      .query(
        `SELECT id, po_number, status, created_at
         FROM purchase_orders
         WHERE pr_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [row.id]
      )
      .then(([rows]) => rows),
    pool
      .query(
        `SELECT finalized_at, send_back_remarks FROM rfq_configs WHERE pr_id = ? LIMIT 1`,
        [row.id]
      )
      .then(([rows]) => rows),
    listPrAttachments(row.id),
    pool
      .query(
        `SELECT i.id, i.invoice_number, i.invoice_file_name, i.invoice_file_path, i.status
         FROM invoices i
         JOIN purchase_orders po ON po.id = i.po_id
         WHERE po.pr_id = ?
           AND (
             po.purchase_type IN ('sass', 'saas', 'cloud_subscription')
             OR po.po_number LIKE 'CS-%'
           )
         ORDER BY i.id DESC
         LIMIT 1`,
        [row.id]
      )
      .then(([rows]) => rows)
      .catch(() => []),
    // Date PR first landed in SCM RFQ Entry / SCM Verify queue
    pool
      .query(
        `SELECT COALESCE(
           (SELECT MIN(wt.created_at)
            FROM workflow_tasks wt
            WHERE wt.pr_id = ?
              AND wt.task_type = 'RFQ_ENTRY'
              AND wt.assigned_role = 'SCM Buyer'),
           (SELECT MIN(wt2.created_at)
            FROM workflow_tasks wt2
            WHERE wt2.pr_id = ?
              AND wt2.task_type = 'RFQ_ENTRY')
         ) AS entered_at`,
        [row.id, row.id]
      )
      .then(([rows]) => rows)
      .catch(() => []),
    pool
      .query(
        `SELECT ri.id AS invitation_id, ri.vendor_name,
                vqs.id AS submission_id, vqs.round, vqs.quoted_price, vqs.lead_time_days,
                vqs.payment_terms, vqs.quotation_file_name,
                rc.recommended_invitation_id, rc.recommendation_justification
         FROM rfq_invitations ri
         LEFT JOIN vendor_quotation_submissions vqs ON vqs.rfq_invitation_id = ri.id
         LEFT JOIN rfq_configs rc ON rc.pr_id = ri.pr_id
         WHERE ri.pr_id = ?
         ORDER BY ri.id ASC, vqs.round ASC, vqs.id ASC`,
        [row.id]
      )
      .then(([rows]) => rows)
      .catch(() => []),
  ]);
  const po = poRows[0] || null;
  const sassInvoiceRow = sassInvoiceRows[0] || null;
  const sassInvoice = sassInvoiceRow
    ? {
        id: Number(sassInvoiceRow.id),
        invoiceNumber: sassInvoiceRow.invoice_number || null,
        fileName: sassInvoiceRow.invoice_file_name || null,
        hasFile: Boolean(sassInvoiceRow.invoice_file_path),
        status: sassInvoiceRow.status || null,
      }
    : null;
  const poMeta = po
    ? {
        id: po.id,
        poNumber: po.po_number,
        status: po.status,
        signedAt: po.signed_at,
        signedPdfPath: po.signed_pdf_path,
        pdfPath: po.pdf_path,
        poSentBack: false,
      }
    : null;
  if (poMeta) {
    const [reviseRows] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND task_type = 'PO_REVISION' AND status = 'pending' LIMIT 1`,
      [row.id]
    );
    poMeta.poSentBack = Boolean(reviseRows.length) && po.status === 'draft';
  }
  const base = {
    id: row.id,
    prNumber: row.pr_number,
    title: row.title,
    requestType: row.request_type,
    purchaseType: row.purchase_type || 'purchase_order',
    purchaseTypeLabel: purchaseTypeLabel(row.purchase_type),
    department: row.department_name,
    departmentId: row.department_id,
    entityId: row.entity_id || null,
    entityName: row.entity_name || '',
    entityCode: row.entity_code || '',
    entityCostCenter: row.entity_cost_center || '',
    requester: row.requester_name,
    requesterId: row.requester_id,
    priority: row.priority,
    priorityLower: mapPriorityToFrontend(row.priority),
    justification: row.justification,
    requiredDate: formatDate(row.required_date),
    workStartDate: formatDate(row.work_start_date),
    workEndDate: formatDate(row.work_end_date),
    currency: normalizeCurrency(row.currency),
    totalAmount: Number(row.total_amount),
    status: row.status,
    statusFrontend: mapStatusToFrontend(row.status),
    statusUI: mapStatusToManagerUI(row.status, row.pr_flow, row.vendor_selection, row.purchase_type, row.po_creation_by, row.current_stage),
    vendorSelection: normalizeVendorSelection(row.vendor_selection),
    prFlow: row.pr_flow === 'functional' ? 'functional' : 'standard',
    poCreationBy: row.po_creation_by === 'requester' ? 'requester' : 'scm',
    approvalUserId: row.approval_user_id || null,
    approvalUserIds: functionalApprovalChainFromPr(row),
    approvalUserName: row.approval_user_name || '',
    billingLocationId: row.billing_location_id || null,
    billingLocation: row.billing_location || '',
    billingGstNo: row.billing_gst_no || '',
    billingAddress: row.billing_address || '',
    deliveryPoc: row.delivery_poc || '',
    deliveryPocEmail: row.delivery_poc_email || '',
    deliveryPocPhone: row.delivery_poc_phone || '',
    projectManagerHo: row.project_manager_ho || '',
    projectManagerContact: row.project_manager_contact || '',
    projectManagerEmail: row.project_manager_email || '',
    placeOfDelivery: row.place_of_delivery || '',
    expectedDeliveryTimeline: row.expected_delivery_timeline || '',
    paymentTerms: row.payment_terms || '',
    requestCategory: normalizeRequestCategory(row.request_category),
    projectDetail: row.project_detail || '',
    specialNotes: row.special_notes || '',
    scopeOfWork: row.scope_of_work || '',
    vendorId: row.vendor_id || null,
    vendorName: row.vendor_name || '',
    vendorEmail: row.vendor_email || '',
    sassSubscriptionMode: row.sass_subscription_mode || null,
    sassBillingFrequency: row.sass_billing_frequency || null,
    sassSubscriptionStartDate: formatDate(row.sass_subscription_start_date) || null,
    joinerDetails: parseJoinerDetails(row.joiner_details_json),
    isNewJoinersLaptop: isNewJoinersLaptopType(row.purchase_type),
    recommendedVendor: row.vendor_name || vendorRows[0]?.vendor_name || '',
    currentStage: row.current_stage,
    currentApprover: assignees.currentApprover,
    l1Manager: assignees.l1Manager,
    scmBuyer: assignees.scmBuyer,
    scmManager: assignees.scmManager,
    hasPurchaseOrder: Boolean(po),
    poNumber: po?.po_number || '',
    poId: po?.id || null,
    poStatus: po?.status || '',
    rfqFinalized: Boolean(rfqMetaRows[0]?.finalized_at),
    sendBackRemarks: rfqMetaRows[0]?.send_back_remarks || '',
    vendorQuoteRounds: mapVendorQuoteRounds(vendorQuoteRows),
    submittedDate: formatDate(row.submitted_at || row.created_at),
    createdAt: formatDate(row.created_at),
    /** When PR entered SCM RFQ Entry / SCM Verify (SCM Buyer RFQ_ENTRY task). */
    scmRfqEntryDate: formatDate(scmRfqEntryRows[0]?.entered_at) || '',
    prDate: formatDate(scmRfqEntryRows[0]?.entered_at) || '',
    lineItems: lineItems.map((li) => ({
      id: li.id,
      category: li.category,
      itemName: li.item_name || li.description,
      description: li.description,
      item: li.item_name || li.description,
      quantity: lineQuantity(li.quantity),
      unit: normalizeLineUnit(li.unit || li.uom),
      unitCost: Number(li.unit_cost),
      unitPrice: Number(li.unit_cost),
      gstPercentage: Number.isFinite(Number(li.gst_percentage)) ? Number(li.gst_percentage) : 18,
      total: Number(li.total),
    })),
    approvalHistory: approvalBundle.history,
    rfqBundle: approvalBundle.rfqBundle,
    attachments,
    sassInvoice,
    items: lineItems.length,
  };
  return applyRequesterDisplay(base, poMeta);
}

export async function previewL1Manager(user, departmentName) {
  let departmentId = null;
  if (departmentName) {
    const [deptRows] = await pool.query('SELECT id FROM departments WHERE name = ? LIMIT 1', [departmentName]);
    departmentId = deptRows[0]?.id || null;
  }
  const assignment = await resolveHodAssignment(user.email, departmentId, user.id);
  return {
    nextStep: 'L1 Manager Approval',
    l1Manager: {
      name: assignment.hodName || null,
      email: assignment.hodEmail || null,
    },
  };
}

async function supervisorMailbox(rawEmail, rawName) {
  const email = String(rawEmail || '').trim().toLowerCase();
  const name = String(rawName || '').trim();
  if (email.includes('@')) {
    return { email, name: name || email.split('@')[0] };
  }
  const local = (email || name).toLowerCase().replace(/\s+/g, '');
  if (!local) return null;
  const [rows] = await pool.query(
    `SELECT email, name FROM users
     WHERE is_active = 1 AND LOWER(SUBSTRING_INDEX(email, '@', 1)) = ?
     LIMIT 1`,
    [local]
  );
  if (!rows[0]?.email || !String(rows[0].email).includes('@')) return null;
  return {
    email: String(rows[0].email).trim().toLowerCase(),
    name: name || rows[0].name || local,
  };
}

async function resolveHodAssignment(requesterEmail, departmentId, requesterId = null) {
  let l1Manager = null;
  const email = (requesterEmail || '').toLowerCase().trim();

  // Prefer the saved supervisor. Match by login email, then by user id, so a
  // requester whose session email differs from users.email still notifies L1.
  const lookups = [];
  if (email) lookups.push(['LOWER(TRIM(email)) = ?', email]);
  if (requesterId) lookups.push(['id = ?', requesterId]);
  for (const [whereSql, param] of lookups) {
    if (l1Manager?.email) break;
    const [localRows] = await pool.query(
      `SELECT supervisor_email, supervisor_name FROM users WHERE ${whereSql} LIMIT 1`,
      [param]
    );
    if (localRows[0]?.supervisor_email || localRows[0]?.supervisor_name) {
      l1Manager = await supervisorMailbox(
        localRows[0].supervisor_email,
        localRows[0].supervisor_name
      );
    }
  }

  if (!l1Manager?.email && email) {
    try {
      const lookedUp = await getL1ManagerForEmail(requesterEmail);
      if (lookedUp?.email) {
        l1Manager = (await supervisorMailbox(lookedUp.email, lookedUp.name)) || lookedUp;
      }
    } catch (err) {
      console.warn('RefexOne L1 manager lookup failed:', err.message);
    }
  }

  if (!l1Manager?.email) {
    return { hodUserId: null, hodEmail: null, hodName: null };
  }

  const hodUserId = await ensureApproverUser(l1Manager, 'HOD Approver', departmentId);
  return {
    hodUserId,
    hodEmail: l1Manager.email,
    hodName: l1Manager.name,
  };
}

async function createHodApprovalTask(conn, prId, requesterEmail, departmentId, requesterId = null) {
  const { hodUserId, hodEmail, hodName } = await resolveHodAssignment(
    requesterEmail,
    departmentId,
    requesterId
  );
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 1);

  await conn.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PR_APPROVAL', 'HOD Approver', ?, 'pending', ?)`,
    [prId, hodUserId, dueDate.toISOString().split('T')[0]]
  );

  return { hodUserId, hodEmail, hodName };
}

const MAX_FUNCTIONAL_APPROVERS = 5;

function parsePrFlow(value, fallback = 'standard') {
  const raw = String(value || '').toLowerCase().trim();
  if (raw === 'standard') return 'standard';
  if (raw === 'functional') return 'functional';
  return fallback === 'functional' ? 'functional' : 'standard';
}

function parseApprovalUserIdList(value) {
  if (value == null || value === '') return [];
  let raw = value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
    raw = raw.toString('utf8');
  }
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      list = Array.isArray(parsed) ? parsed : [];
    } catch {
      const n = Number(trimmed);
      if (n > 0) list = [n];
    }
  }
  const seen = new Set();
  const ids = [];
  for (const item of list) {
    const id = Number(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function functionalApprovalChainFromPr(pr = {}) {
  const chain = parseApprovalUserIdList(pr.approval_user_ids);
  if (chain.length) return chain;
  const current = Number(pr.approval_user_id);
  return current ? [current] : [];
}

function resolveFlowAndVendor(body, pr = {}) {
  const prFlow = parsePrFlow(body.prFlow ?? body.pr_flow, pr.pr_flow || 'standard');
  const purchaseType = normalizePurchaseType(
    body.purchaseType ?? body.purchase_type ?? pr.purchase_type
  );
  const isSass = purchaseType === 'sass';
  const isNewJoiners = isNewJoinersLaptopType(purchaseType);
  const incomingVendor = body.vendorSelection ?? body.vendor_selection;
  const vendorMode = isSass
    ? 'own'
    : isItVendorSelection(incomingVendor)
      ? 'it'
      : incomingVendor === 'own' || incomingVendor === 'scm'
        ? incomingVendor
        : normalizeVendorSelection(pr.vendor_selection);
  const effectiveFlow = vendorMode === 'it' ? 'functional' : prFlow;
  const needsSelectedApprover = effectiveFlow === 'functional' || isSass || isNewJoiners;
  if (!needsSelectedApprover) {
    return { prFlow: effectiveFlow, vendorMode, approvalUserId: null, approvalUserIds: [] };
  }

  const bodyHasChain = body.approvalUserIds !== undefined || body.approval_user_ids !== undefined;
  const bodyHasSingle = body.approvalUserId !== undefined || body.approval_user_id !== undefined;
  let approvalUserIds = [];
  if (bodyHasChain) {
    approvalUserIds = parseApprovalUserIdList(body.approvalUserIds ?? body.approval_user_ids);
  } else if (bodyHasSingle) {
    const id = Number(body.approvalUserId ?? body.approval_user_id) || null;
    approvalUserIds = id ? [id] : [];
  } else {
    approvalUserIds = functionalApprovalChainFromPr(pr);
  }
  if (approvalUserIds.length > MAX_FUNCTIONAL_APPROVERS) {
    approvalUserIds = approvalUserIds.slice(0, MAX_FUNCTIONAL_APPROVERS);
  }
  return {
    prFlow: effectiveFlow,
    vendorMode,
    approvalUserId: approvalUserIds[0] || null,
    approvalUserIds,
  };
}

async function resolveSelectedApprovalUser(approvalUserId, requesterId) {
  const id = Number(approvalUserId);
  if (!id) throw new Error('Select a user for Functional Flow approval');
  if (requesterId && id === Number(requesterId)) {
    throw new Error('Select another user � you cannot approve your own Functional Flow PR');
  }
  const [rows] = await pool.query(
    `SELECT id, name, email, role FROM users
     WHERE id = ? AND is_active = 1 AND role <> 'Super Admin'`,
    [id]
  );
  if (!rows.length) throw new Error('Selected approval user is invalid or inactive');
  return rows[0];
}

async function resolveSelectedApprovalUsers(ids, requesterId) {
  const unique = parseApprovalUserIdList(ids);
  if (!unique.length) throw new Error('Select at least one user for Functional Flow approval');
  if (unique.length > MAX_FUNCTIONAL_APPROVERS) {
    throw new Error('Select up to 5 users for Functional Flow approval');
  }
  const resolved = [];
  for (const id of unique) {
    resolved.push(await resolveSelectedApprovalUser(id, requesterId));
  }
  return resolved;
}

async function nextIdInApprovalChain(pr, actingUser) {
  const chain = functionalApprovalChainFromPr(pr);
  if (chain.length <= 1) return null;
  const actingUserId = Number(actingUser?.id ?? actingUser);
  let idx = chain.indexOf(Number(pr.approval_user_id) || actingUserId);
  if (idx < 0) idx = chain.indexOf(actingUserId);
  if (idx < 0 && actingUser?.email && chain.length) {
    const [rows] = await pool.query(
      `SELECT id, email FROM users WHERE id IN (${chain.map(() => '?').join(',')})`,
      chain
    );
    const email = String(actingUser.email || '').toLowerCase().trim();
    const match = rows.find((row) => String(row.email || '').toLowerCase().trim() === email);
    if (match) idx = chain.indexOf(Number(match.id));
  }
  if (idx < 0) return null;
  return chain[idx + 1] || null;
}

function approvalStepIndex(pr, actingUserId) {
  const chain = functionalApprovalChainFromPr(pr);
  if (!chain.length) return { step: 1, total: 1 };
  const current = Number(pr.approval_user_id) || Number(actingUserId);
  let idx = chain.indexOf(current);
  if (idx < 0) idx = chain.indexOf(Number(actingUserId));
  return { step: (idx >= 0 ? idx : 0) + 1, total: chain.length };
}

async function createSelectedUserApprovalTask(conn, prId, approvalUserId) {
  const approver = await resolveSelectedApprovalUser(approvalUserId);
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 1);
  await conn.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PR_APPROVAL', 'HOD Approver', ?, 'pending', ?)`,
    [prId, approver.id, dueDate.toISOString().split('T')[0]]
  );
  return { hodUserId: approver.id, hodEmail: approver.email, hodName: approver.name };
}

async function persistFunctionalOwnRfq(user, prId, body, { markSubmitted }) {
  const vendors = body.rfqVendors || body.rfq_vendors;
  if (!Array.isArray(vendors) || !vendors.length) {
    if (!markSubmitted) return;
    const [existing] = await pool.query(
      `SELECT vqs.id
       FROM rfq_invitations ri
       JOIN vendor_quotation_submissions vqs ON vqs.rfq_invitation_id = ri.id
       WHERE ri.pr_id = ? AND vqs.round = 1 AND vqs.quoted_price >= 0
         AND vqs.quotation_file_name IS NOT NULL AND vqs.quotation_file_name <> ''
       LIMIT 1`,
      [prId]
    );
    if (!existing.length) {
      throw new Error('Add at least one vendor with a round-1 quotation and file');
    }
    await pool.query(
      `UPDATE rfq_configs
       SET requester_submitted_at = COALESCE(requester_submitted_at, NOW()), updated_at = NOW()
       WHERE pr_id = ?`,
      [prId]
    );
    return;
  }
  const { seedFunctionalOwnRfq } = await import('./rfqService.js');
  await seedFunctionalOwnRfq(user, prId, vendors, {
    markSubmitted,
    maxRounds: body.maxRounds ?? body.max_rounds ?? 1,
    recommendedVendorEmail: body.rfqRecommendedVendorEmail || body.recommendedVendorEmail,
    recommendedVendorName: body.rfqRecommendedVendorName || body.recommendedVendorName,
    recommendationJustification:
      body.rfqRecommendationJustification || body.recommendationJustification,
  });
}

async function loadFunctionalOwnRfqMailPack(prFlow, vendorMode, prId, purchaseType = null) {
  if (!prId) return { rfqSummary: null, attachments: [] };
  const wantsQuotes =
    isSassPurchaseType(purchaseType) || (prFlow === 'functional' && vendorMode === 'own');
  if (wantsQuotes) {
  try {
    const { getRfqEmailPack } = await import('./rfqService.js');
    return await getRfqEmailPack(prId);
  } catch (err) {
      console.warn('RFQ email pack failed:', err.message);
    }
  }
  try {
    const { loadPrAttachmentsForMail } = await import('./prAttachmentService.js');
    return { rfqSummary: null, attachments: await loadPrAttachmentsForMail(prId) };
  } catch (err) {
    console.warn('PR attachments for mail skipped:', err.message);
    return { rfqSummary: null, attachments: [] };
  }
}

function approvalStepDisplayLabel(actingAsHod, actingRole, isFunctional = false) {
  if (isFunctional) return 'User Approval';
  if (actingAsHod) return 'L1 Manager Approval';
  if (actingRole === 'PR Manager') return 'L2 Manager Approval';
  if (actingRole === 'CFO') return 'Mugesh Approval';
  return `${actingRole} Approval`;
}

async function queuePrSubmitNotifications({
  pr,
  user,
  departmentId,
  prFlow,
  vendorMode,
  hodAssignment,
  nextStep,
  isResubmit = false,
}) {
  // Submit/resubmit must return immediately — load quote pack + SMTP in background.
  const prId = pr?.id || pr?.prId;
  const isNewJoinersSubmit = isNewJoinersLaptopPr(pr);
  const njlUserChain = isNewJoinersSubmit && functionalApprovalChainFromPr(pr).length > 0;
  const firstApproverRole = isNewJoinersSubmit && !njlUserChain ? 'CFO' : 'HOD Approver';
  const defaultNextStep = njlUserChain
    ? 'User Approval'
    : isNewJoinersSubmit
      ? 'Mugesh Approval'
      : prFlow === 'functional'
        ? 'Selected Approver'
        : 'L1 Manager Approval';
  const mugeshEmail =
    hodAssignment?.hodEmail || hodAssignment?.email || null;
  const mugeshName =
    hodAssignment?.hodName || hodAssignment?.name || (isNewJoinersSubmit ? 'Mugesh' : null);
  setImmediate(() => {
    (async () => {
      let mailPack = { rfqSummary: null, attachments: [] };
      try {
        mailPack = await loadFunctionalOwnRfqMailPack(
          prFlow,
          vendorMode,
          prId,
          pr?.purchaseType || pr?.purchase_type
        );
      } catch (err) {
        console.warn('PR submit mail pack failed:', err.message);
      }

      const wantsQuoteMail =
        isSassPurchaseType(pr?.purchaseType || pr?.purchase_type) ||
        (prFlow === 'functional' && vendorMode === 'own');
      if (
        wantsQuoteMail &&
        !(mailPack.rfqSummary?.vendors?.length) &&
        !(mailPack.attachments || []).length
      ) {
        console.warn(
          `PR submit mail pack empty for ${pr?.prNumber || prId} — vendor comparison / quotation files may be missing`
        );
      }

      queuePrApprovalPendingNotification(
        pr,
        firstApproverRole,
        { name: user.name, email: user.email },
        departmentId,
        {
          approverEmails: mugeshEmail ? [mugeshEmail] : undefined,
          approverName: mugeshName || undefined,
          stageLabel: nextStep || defaultNextStep,
          roleDisplayName: njlUserChain
            ? 'Selected Approver'
            : isNewJoinersSubmit
              ? 'Mugesh'
              : prFlow === 'functional'
                ? 'Selected Approver'
                : undefined,
          rfqSummary: mailPack.rfqSummary,
          attachments: mailPack.attachments,
        }
      );

      queuePrRaisedNotification(
        pr,
        { name: user.name, email: user.email },
        isResubmit ? { isResubmit: true } : {}
      );
      queueRequesterStepProgressNotification(pr, {
        action: isResubmit ? 'submitted' : 'raised',
        actorRole: 'Requester',
        actorName: user.name,
        completedStepLabel: isResubmit ? 'PR Resubmitted' : 'PR Raised',
        nextStepLabel: nextStep || defaultNextStep,
        requesterEmail: user.email,
        requesterName: user.name,
      });
      if (mugeshEmail) {
        queueStakeholderStepProgressNotifications(pr, {
          action: isResubmit ? 'submitted' : 'raised',
          actorRole: 'Requester',
          actorName: user.name,
          completedStepLabel: isResubmit ? 'PR Resubmitted' : 'PR Raised',
          nextStepLabel: nextStep || defaultNextStep,
          fyiRecipients: [
            {
              email: mugeshEmail,
              name:
                mugeshName ||
                (njlUserChain
                  ? 'Approver'
                  : isNewJoinersSubmit
                    ? 'Mugesh'
                    : prFlow === 'functional'
                      ? 'Approver'
                      : 'L1 Manager'),
              perspective: 'next_approver',
              actionUrl: buildActionUrl(
                prId,
                'approve',
                firstApproverRole,
                false,
                false,
                false
              ),
            },
          ],
        });
      }
    })().catch((err) => {
      console.error('PR submit notification failed (save already committed):', err.message);
    });
  });
}

export async function listApprovalUsers(user) {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.email, u.role, d.name AS department
     FROM users u
     LEFT JOIN departments d ON d.id = u.department_id
     WHERE u.is_active = 1
       AND u.role <> 'Super Admin'
       AND u.id <> ?
     ORDER BY u.name ASC, u.email ASC`,
    [user.id]
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.role,
    department: r.department || '',
  }));
}

async function resolveL2Assignment(requesterEmail, departmentId) {
  let l2Manager = null;
  const email = (requesterEmail || '').toLowerCase().trim();

  if (email) {
    const [localRows] = await pool.query(
      `SELECT l2_manager_email FROM users WHERE email = ? LIMIT 1`,
      [email]
    );
    if (localRows[0]?.l2_manager_email) {
      const mgr = localRows[0].l2_manager_email;
      l2Manager = { email: mgr, name: mgr.split('@')[0] };
    }
  }

  if (!l2Manager?.email) {
    try {
      l2Manager = await getL2ManagerForEmail(requesterEmail);
    } catch (err) {
      console.warn('RefexOne L2 manager lookup failed:', err.message);
    }
  }

  if (!l2Manager?.email) {
    return { userId: null, email: null, name: null };
  }

  const userId = await ensureApproverUser(l2Manager, 'PR Manager', departmentId);
  return { userId, email: l2Manager.email, name: l2Manager.name };
}

async function createL2ApprovalTask(conn, prId, requesterEmail, departmentId) {
  const assignee = await resolveL2Assignment(requesterEmail, departmentId);
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 1);

  await conn.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'PR_APPROVAL', 'PR Manager', ?, 'pending', ?)`,
    [prId, assignee.userId, dueDate.toISOString().split('T')[0]]
  );

  return assignee;
}

function resolvePoCreationBy(body, { prFlow, purchaseType, existing } = {}) {
  if (isItVendorSelection(body?.vendorSelection ?? body?.vendor_selection)) return 'scm';
  const flow = prFlow === 'functional' ? 'functional' : 'standard';
  const type = String(purchaseType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const invoiceFlow =
    type === 'sass' ||
    type === 'saas' ||
    type === 'cloud_subscription' ||
    type === 'online_purchase';
  if (flow !== 'standard' || invoiceFlow) return 'scm';
  const raw = body?.poCreationBy ?? body?.po_creation_by;
  if (raw == null || String(raw).trim() === '') {
    return existing === 'requester' ? 'requester' : 'scm';
  }
  return String(raw).trim().toLowerCase() === 'requester' ? 'requester' : 'scm';
}

async function persistPoCreationBy(db, prId, value) {
  try {
    await db.query(`UPDATE purchase_requests SET po_creation_by = ? WHERE id = ?`, [value, prId]);
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
  }
}

export async function createPurchaseRequest(user, body) {
  const {
    title,
    requestType = 'Opex',
    purchaseType = 'purchase_order',
    department,
    priority = 'Medium',
    justification,
    requiredDate,
    vendorSelection = 'scm',
    prFlow: prFlowRaw,
    approvalUserId,
    approvalUserIds,
    entityId,
    currency = 'INR',
    lineItems = [],
    attachments = [],
    submit = false,
    workStartDate,
    workEndDate,
  } = body;
  const extras = parseRequisitionExtras(body);
  const requestCategory = normalizeRequestCategory(body.requestCategory ?? body.request_category);
  const billing = await resolvePrBilling(entityId ? Number(entityId) : null, body);

  let prFlow = parsePrFlow(prFlowRaw, 'standard');
  const joinerDetailsInput = body.joinerDetails || body.joiner_details || body.joiners || [];
  const parsedJoinersPreview = parseJoinerDetails(joinerDetailsInput);
  const forceNewJoiners =
    String(user?.role || '') === 'HR' ||
    parsedJoinersPreview.some((j) => j.firstName || j.lastName) ||
    /new\s*joiners?\s*laptop/i.test(String(title || body.title || ''));
  let normalizedPurchaseType = normalizePurchaseType(purchaseType);
  if (forceNewJoiners) normalizedPurchaseType = 'new_joiners_laptop';
  const isSass = normalizedPurchaseType === 'sass';
  const isOnline = normalizedPurchaseType === 'online_purchase';
  const isNewJoiners = isNewJoinersLaptopType(normalizedPurchaseType);
  const isInvoiceFlow = isSass || isOnline;
  // Invoice-flow types (Cloud / Online): known vendor path, never SCM RFQ
  // New Joiners: selected users → Mugesh → Reginold RFQ → L1 → L2 → SCM RFQ / PO
  const vendorMode = isInvoiceFlow || isNewJoiners
    ? 'own'
    : isItVendorSelection(vendorSelection)
      ? 'it'
      : vendorSelection === 'own'
        ? 'own'
        : 'scm';
  if (vendorMode === 'it') prFlow = 'functional';
  const normalizedCurrency = normalizeCurrency(currency);
  let joinerDetails = isNewJoiners
    ? stampJoinerCreator(joinerDetailsInput, user)
    : parseJoinerDetails(joinerDetailsInput);
  if (isNewJoiners && submit) {
    joinerDetails = assertJoinerDetailsForSubmit(joinerDetails, user);
  }
  let effectiveLineItems = Array.isArray(lineItems) ? lineItems : [];
  if (isNewJoiners) {
    effectiveLineItems = lineItemsFromJoiners(joinerDetails, effectiveLineItems);
  }
  const sassVendor = isSass ? await resolveSassVendorFromBody(body) : null;
  if (isSass && submit && !sassVendor?.vendorName) {
    throw new Error('Add vendors, enter quotes, and pick one recommended vendor for Cloud Subscription');
  }
  if (isSass && submit) {
    const rfqVendors = body.rfqVendors || body.rfq_vendors;
    if (!Array.isArray(rfqVendors) || !rfqVendors.length) {
      throw new Error('Add at least one vendor with a round-1 quotation and file for Cloud Subscription');
    }
    const recEmail = String(body.rfqRecommendedVendorEmail || body.recommendedVendorEmail || '').trim();
    const recName = String(body.rfqRecommendedVendorName || body.recommendedVendorName || '').trim();
    if (!recEmail && !recName) {
      throw new Error('Pick one recommended vendor for Cloud Subscription');
    }
  }
  const workStart =
    normalizedPurchaseType === 'work_order'
      ? String(workStartDate || body.work_start_date || '').trim().slice(0, 10) || null
      : null;
  const workEnd =
    normalizedPurchaseType === 'work_order'
      ? String(workEndDate || body.work_end_date || '').trim().slice(0, 10) || null
      : null;
  if (submit && normalizedPurchaseType === 'work_order') {
    if (!workStart) throw new Error('Work start date is required for Work Order');
    if (!workEnd) throw new Error('Work end date is required for Work Order');
    if (workEnd < workStart) throw new Error('Work end date must be on or after the start date');
  }

  if (submit && !effectiveLineItems.length) {
    throw new Error(
      isNewJoiners
        ? 'Add at least one new joiner (line items are created from the roster)'
        : 'At least one line item is required'
    );
  }
  if (!entityId) {
    throw new Error('Entity is required');
  }

  let selectedApprovers = [];
  const requestedApproverIds = parseApprovalUserIdList(approvalUserIds).length
    ? parseApprovalUserIdList(approvalUserIds)
    : approvalUserId
      ? [Number(approvalUserId)]
      : [];
  if (isNewJoiners && (submit || requestedApproverIds.length)) {
    if (submit && !requestedApproverIds.length) {
      throw new Error('Select at least one approval person');
    }
    if (requestedApproverIds.length) {
      selectedApprovers = await resolveSelectedApprovalUsers(requestedApproverIds, user.id);
    }
  } else if ((prFlow === 'functional' || isSass || isOnline) && (submit || requestedApproverIds.length)) {
    selectedApprovers = await resolveSelectedApprovalUsers(requestedApproverIds, user.id);
  }
  if (isSass && submit && !selectedApprovers.length) {
    throw new Error('Select L1 Manager / User Approver for Cloud Subscription');
  }
  if (isOnline && submit && !selectedApprovers.length) {
    throw new Error('Select L1 Manager / User Approver for Online Purchase');
  }
  if (vendorMode === 'it' && submit && !selectedApprovers.length) {
    throw new Error('Select at least one user approver for IT Vendor Selection');
  }
  if ((isSass || isOnline) && selectedApprovers.length > 1) {
    selectedApprovers = [selectedApprovers[0]];
  }

  // Cloud Subscription: One-Time (default) vs Recurring + frequency
  let sassSubscriptionMode = null;
  let sassBillingFrequency = null;
  let sassSubscriptionStartDate = null;
  if (isSass) {
    const { normalizeSubscriptionMode, normalizeBillingFrequency } = await import(
      './cloudSubscriptionService.js'
    );
    sassSubscriptionMode =
      normalizeSubscriptionMode(body.sassSubscriptionMode || body.subscriptionMode) || 'one_time';
    if (sassSubscriptionMode === 'recurring') {
      sassBillingFrequency = normalizeBillingFrequency(
        body.sassBillingFrequency || body.billingFrequency
      );
      sassSubscriptionStartDate =
        String(body.sassSubscriptionStartDate || body.subscriptionStartDate || '')
          .trim()
          .slice(0, 10) || null;
      if (submit) {
        if (!sassBillingFrequency) {
          throw new Error('Select subscription frequency (Monthly / Quarterly / Yearly)');
        }
        if (!sassSubscriptionStartDate) {
          throw new Error('Subscription start date is required for recurring Cloud Subscription');
        }
      }
    }
  }
  let selectedApprover = selectedApprovers[0] || null;
  let selectedApproverIds = selectedApprovers.map((u) => u.id);
  if (prFlow === 'functional' && submit && vendorMode === 'own' && !isInvoiceFlow) {
    const rfqVendors = body.rfqVendors || body.rfq_vendors;
    if (!Array.isArray(rfqVendors) || !rfqVendors.length) {
      throw new Error('Add at least one vendor with a round-1 quotation and file');
    }
  }
  if (submit && !isNewJoiners) {
    assertPrSubmitRequirements(extras, effectiveLineItems);
  }

  const departmentId = await resolveDepartmentIdForSave(department, user.id, {
    requireNamed: Boolean(submit),
  });

  if (isSass && submit && selectedApproverIds.length) {
    const extendedIds = await appendCloudSubscriptionApproverIds(
      selectedApproverIds,
      departmentId,
      user
    );
    if (extendedIds.length > selectedApproverIds.length) {
      selectedApprovers = await resolveSelectedApprovalUsers(extendedIds, user.id);
      selectedApprover = selectedApprovers[0] || null;
      selectedApproverIds = selectedApprovers.map((u) => u.id);
    }
  }

  const [entityRows] = await pool.query(
    `SELECT id FROM entity_masters WHERE id = ? AND status = 'active'`,
    [Number(entityId)]
  );
  if (!entityRows.length) throw new Error('Invalid or inactive entity');

  const totalAmount = lineItemsEstimatedTotal(effectiveLineItems);
  const joinerCount = joinerDetails.filter((j) => j.firstName || j.lastName).length || joinerDetails.length;
  const prTitle = isNewJoiners
    ? `New Joiners Laptop Purchase (${joinerCount || 1})`
    : title || effectiveLineItems[0]?.description || `${requestType} Request`;
  const njlStartsWithUsers = isNewJoiners && selectedApprovers.length > 0;
  const status = submit
    ? njlStartsWithUsers
      ? PR_STATUS.PENDING_HOD_APPROVAL
      : isNewJoiners
        ? PR_STATUS.PENDING_CFO_APPROVAL
        : PR_STATUS.PENDING_HOD_APPROVAL
    : PR_STATUS.DRAFT;
  const currentStage = submit
    ? njlStartsWithUsers
      ? STAGE.HOD_REVIEW
      : isNewJoiners
        ? STAGE.CFO_REVIEW
        : STAGE.HOD_REVIEW
    : null;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let prNumber;
    let result;
    let prId;

    const insertPrRow = async (number) => {
      try {
        const [res] = await conn.query(
          `INSERT INTO purchase_requests
         (pr_number, title, request_type, purchase_type, department_id, entity_id, requester_id, priority, justification, required_date, currency, total_amount, status, vendor_selection, pr_flow, approval_user_id, approval_user_ids, current_stage, submitted_at,
          billing_location_id, billing_location, billing_gst_no, billing_address, delivery_poc, place_of_delivery, expected_delivery_timeline, payment_terms,
          request_category, project_detail, special_notes,
          delivery_poc_email, delivery_poc_phone, project_manager_ho, project_manager_contact, project_manager_email,
          vendor_id, vendor_name, vendor_email)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            number,
            prTitle,
            requestType,
            normalizedPurchaseType,
            departmentId,
            Number(entityId),
            user.id,
            priority,
            justification,
            requiredDate || null,
            normalizedCurrency,
            totalAmount,
            status,
            vendorMode,
            prFlow,
            selectedApprover?.id || null,
            selectedApproverIds.length ? JSON.stringify(selectedApproverIds) : null,
            currentStage,
            submit ? new Date() : null,
            billing.billingLocationId,
            billing.billingLocation || null,
            billing.billingGstNo || null,
            extras.billingAddress || null,
            extras.deliveryPoc || null,
            extras.placeOfDelivery || null,
            extras.expectedDeliveryTimeline || null,
            extras.paymentTerms || null,
            requestCategory || null,
            extras.projectDetail || null,
            extras.specialNotes || null,
            extras.deliveryPocEmail || null,
            extras.deliveryPocPhone || null,
            extras.projectManagerHo || null,
            extras.projectManagerContact || null,
            extras.projectManagerEmail || null,
            sassVendor?.vendorId || null,
            sassVendor?.vendorName || null,
            sassVendor?.vendorEmail || null,
          ]
        );
        return res;
      } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
        const [res] = await conn.query(
      `INSERT INTO purchase_requests
       (pr_number, title, request_type, purchase_type, department_id, entity_id, requester_id, priority, justification, required_date, currency, total_amount, status, vendor_selection, pr_flow, approval_user_id, approval_user_ids, current_stage, submitted_at,
        billing_location_id, billing_location, billing_gst_no, billing_address, delivery_poc, place_of_delivery, expected_delivery_timeline, payment_terms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
            number,
        prTitle,
        requestType,
        normalizedPurchaseType,
        departmentId,
        Number(entityId),
        user.id,
        priority,
        justification,
        requiredDate || null,
        normalizedCurrency,
        totalAmount,
        status,
        vendorMode,
        prFlow,
        selectedApprover?.id || null,
        selectedApproverIds.length ? JSON.stringify(selectedApproverIds) : null,
        currentStage,
        submit ? new Date() : null,
        billing.billingLocationId,
        billing.billingLocation || null,
        billing.billingGstNo || null,
        extras.billingAddress || null,
        extras.deliveryPoc || null,
        extras.placeOfDelivery || null,
        extras.expectedDeliveryTimeline || null,
        extras.paymentTerms || null,
      ]
    );
        return res;
      }
    };

    if (submit) {
      let lastErr;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        prNumber = await nextDocumentNumber('PR', Number(entityId), conn, {
          purchaseType: normalizedPurchaseType,
        });
        try {
          result = await insertPrRow(prNumber);
          prId = result.insertId;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (err?.code === 'ER_DUP_ENTRY' || /Duplicate entry/i.test(String(err?.message || ''))) {
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
    } else {
      prNumber = tempDraftPrNumber(user.id);
      result = await insertPrRow(prNumber);
      prId = result.insertId;
      prNumber = stableDraftPrNumber(prId);
      await conn.query(`UPDATE purchase_requests SET pr_number = ? WHERE id = ?`, [prNumber, prId]);
    }

    if (extras.scopeOfWork) {
      await conn.query(`UPDATE purchase_requests SET scope_of_work = ? WHERE id = ?`, [
        extras.scopeOfWork,
        prId,
      ]);
    }

    for (const item of effectiveLineItems) {
      await insertPrLineItem(conn, prId, item);
    }

    if (isNewJoiners) {
      await saveJoinerDetails(conn, prId, joinerDetails);
    }

    if (attachments.length) {
      await savePrAttachments(prId, user.id, attachments, conn);
    }

    try {
      await conn.query(
        `UPDATE purchase_requests SET work_start_date = ?, work_end_date = ?, updated_at = NOW() WHERE id = ?`,
        [workStart, workEnd, prId]
      );
    } catch (err) {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    await persistPoCreationBy(
      conn,
      prId,
      resolvePoCreationBy(body, { prFlow, purchaseType: normalizedPurchaseType })
    );

    if (isSass && sassVendor) {
      try {
        await conn.query(
          `UPDATE purchase_requests
           SET vendor_id = ?, vendor_name = ?, vendor_email = ?, updated_at = NOW()
           WHERE id = ?`,
          [sassVendor.vendorId || null, sassVendor.vendorName, sassVendor.vendorEmail || null, prId]
        );
      } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
      }
    }

    let hodAssignment = null;

    if (submit) {
      const pathLabel = isNewJoiners
        ? njlStartsWithUsers
          ? `New Joiners Laptop Purchase — user approvals (${selectedApprovers.map((u) => u.name || u.email).join(' → ')}) → Mugesh → RFQ Entry (${NEW_JOINERS_RFQ_EMAIL}) → L1 → L2 → SCM RFQ → SCM PO`
          : `New Joiners Laptop Purchase — Mugesh approval → RFQ Entry (${NEW_JOINERS_RFQ_EMAIL}) → vendor rounds → L1 → L2 → SCM RFQ → SCM PO`
        : isOnline
        ? `Online Purchase � User Approver: ${selectedApprover?.name || selectedApprover?.email || '�'} ? Mugesh L1 ? Srivaths L2 ? Mugesh Invoice Upload ? Completed (SCM skipped)`
        : isSass
        ? isSassMugeshRequester(user)
          ? `Cloud Subscription — Mugesh requester — user approver: ${selectedApprover?.name || selectedApprover?.email || '—'} → Mugesh Invoice Upload → Accounts`
          : `Cloud Subscription — user approvals: ${selectedApprovers.map((u) => u.name || u.email).join(' → ')} → Mugesh Invoice Upload → Accounts (no CFO approval)`
        : prFlow === 'functional'
          ? `Functional Flow � User Approval (${selectedApprovers.length}): ${selectedApprovers.map((u) => u.name || u.email).join(' ? ')} � then SCM Final RFQ / RFQ Entry ? Buyer Final Verify ? Create PO ? SCM Manager approval � Vendor path: ${vendorMode === 'own' ? 'Own Vendor (quotes on Create PR)' : 'SCM Vendor Selection'}`
          : vendorMode === 'it'
            ? `IT Vendor Selection — Functional user approval (${selectedApprovers.map((u) => u.name || u.email).join(' → ')}) → RFQ Entry (${NEW_JOINERS_RFQ_EMAIL}) → Reginold L1 → L2 → SCM RFQ Entry → Create PO → SCM Manager approval`
            : `Vendor path: ${vendorMode === 'own' ? 'Own Vendor' : 'SCM Vendor Selection'}`;
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
         VALUES (?, ?, ?, ?, ?)`,
        [
          prId,
          STAGE.SUBMITTED,
          user.id,
          'submitted',
          `PR submitted for approval � ${pathLabel}`,
        ]
      );

      if (isNewJoiners) {
        hodAssignment = njlStartsWithUsers
          ? await createSelectedUserApprovalTask(conn, prId, selectedApprover.id)
          : await createMugeshApprovalTaskForNewJoiners(conn, prId, departmentId);
      } else if (isOnline || isSass || prFlow === 'functional') {
        hodAssignment = await createSelectedUserApprovalTask(conn, prId, selectedApprover.id);
      } else {
        hodAssignment = await createHodApprovalTask(conn, prId, user.email, departmentId, user.id);
        if (hodAssignment.hodEmail) {
          await conn.query(
            `UPDATE users SET supervisor_email = ?, supervisor_name = ? WHERE id = ?`,
            [hodAssignment.hodEmail, hodAssignment.hodName, user.id]
          );
        }
      }
    }

    if (isSass) {
      try {
        await conn.query(
          `UPDATE purchase_requests
           SET sass_subscription_mode = ?, sass_billing_frequency = ?, sass_subscription_start_date = ?
           WHERE id = ?`,
          [sassSubscriptionMode, sassBillingFrequency, sassSubscriptionStartDate, prId]
        );
      } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
      }
      if (
        sassSubscriptionMode === 'recurring' &&
        sassBillingFrequency &&
        sassSubscriptionStartDate
      ) {
        const { upsertPendingCloudSubscription } = await import('./cloudSubscriptionService.js');
        await upsertPendingCloudSubscription(
          conn,
          {
            id: prId,
            requester_id: user.id,
            title: prTitle,
            vendor_name: sassVendor?.vendorName || body.vendorName,
            vendor_id: sassVendor?.vendorId || body.vendorId,
          },
          {
            subscriptionMode: sassSubscriptionMode,
            billingFrequency: sassBillingFrequency,
            subscriptionStartDate: sassSubscriptionStartDate,
            title: prTitle,
            vendorName: sassVendor?.vendorName || body.vendorName,
            vendorId: sassVendor?.vendorId || body.vendorId,
          }
        );
      }
    }

    await conn.commit();
    if ((prFlow === 'functional' || isSass) && vendorMode === 'own') {
      try {
      await persistFunctionalOwnRfq(user, prId, body, { markSubmitted: Boolean(submit) });
      } catch (err) {
        console.warn('Own-vendor RFQ persist after PR save failed:', err.message);
        if (submit) throw err;
      }
    }
    const pr = await getPurchaseRequestById(prId);
    if (submit) {
      const nextStep = isNewJoiners
        ? njlStartsWithUsers
          ? selectedApprovers.length > 1
            ? `User Approval 1 of ${selectedApprovers.length}`
            : 'User Approval'
          : 'Mugesh Approval'
        : isSass
          ? cloudSubscriptionPendingLabel(selectedApprover?.email, selectedApprover?.name).replace(
              /^Pending /,
              ''
            )
          : prFlow === 'functional'
            ? selectedApprovers.length > 1
              ? `User Approval 1 of ${selectedApprovers.length}`
              : 'User Approval'
            : 'L1 Manager Approval';
      // Fire-and-forget — do not await SMTP / quotation pack (keeps Submit fast)
      void queuePrSubmitNotifications({
        pr: { ...pr, joinerDetails: pr.joinerDetails || joinerDetails },
        user,
        departmentId,
        prFlow,
        vendorMode,
        hodAssignment,
        nextStep,
      });
      return {
        ...pr,
        nextStep,
        l1Manager: {
          name: hodAssignment?.hodName || null,
          email: hodAssignment?.hodEmail || null,
        },
      };
    }
    return pr;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function getPurchaseRequestById(id) {
  const [rows] = await pool.query(
    `SELECT pr.*, d.name AS department_name, u.name AS requester_name,
            au.name AS approval_user_name, au.email AS approval_user_email,
            e.name AS entity_name, e.code AS entity_code, e.cost_center AS entity_cost_center
     FROM purchase_requests pr
     JOIN departments d ON d.id = pr.department_id
     JOIN users u ON u.id = pr.requester_id
     LEFT JOIN users au ON au.id = pr.approval_user_id
     LEFT JOIN entity_masters e ON e.id = pr.entity_id
     WHERE pr.id = ?`,
    [id]
  );
  if (!rows.length) return null;
  const pr = await enrichPR(rows[0]);
  try {
    pr.approvalProgress = await buildApprovalProgress(rows[0], pr);
  } catch (err) {
    console.warn('approvalProgress skipped:', err.message);
    pr.approvalProgress = null;
  }
  return pr;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Where the PR is pending now, since when, and which stages are still ahead (with owner names).
 * Only used on the single-PR view so list endpoints stay lean.
 */
async function buildApprovalProgress(row, pr) {
  const status = String(row.status || '').toUpperCase();
  const purchaseType = row.purchase_type || 'purchase_order';
  const isSass = isSassPurchaseType(purchaseType);
  const isOnline = isOnlinePurchaseType(purchaseType);
  const isFunctional = row.pr_flow === 'functional';
  const isOwn = row.vendor_selection === 'own';
  const isWorkOrder = String(purchaseType).toLowerCase() === 'work_order';
  const requesterName = row.requester_name || 'Requester';

  const [taskRows] = await pool.query(
    `SELECT wt.id, wt.task_type, wt.assigned_role, wt.assigned_user_id, wt.created_at,
            u.name AS user_name, u.email AS user_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ? AND wt.status = 'pending'
     ORDER BY wt.id DESC
     LIMIT 5`,
    [row.id]
  );
  const task = taskRows[0] || null;

  const chainIds = functionalApprovalChainFromPr(row);
  const chainUsers = new Map();
  if (chainIds.length) {
    const [userRows] = await pool.query(
      `SELECT id, name, email FROM users WHERE id IN (${chainIds.map(() => '?').join(',')})`,
      chainIds
    );
    for (const u of userRows) chainUsers.set(Number(u.id), u);
  }
  const chainName = (id) => {
    const u = chainUsers.get(Number(id));
    return u?.name || u?.email?.split('@')[0] || 'Selected approver';
  };

  const scmBuyerName = pr.scmBuyer?.name || 'SCM Buyer';
  let scmManagerName = pr.scmManager?.name || '';
  if (!scmManagerName) {
    const mgr = await resolveScmManagerUser().catch(() => null);
    scmManagerName = mgr?.name || 'SCM Manager';
  }
  const l1Name = pr.l1Manager?.name || 'L1 Manager';

  /** Planned path in order. key is used to find the current step. */
  const plan = [];
  const add = (key, stage, owner) => plan.push({ key, stage, owner: owner || '—' });
  const addChain = (labelFirst) => {
    chainIds.forEach((id, i) => {
      const name = chainName(id);
      const stage =
        i === 0 && labelFirst
          ? labelFirst
          : name === SASS_MUGESH_NAME || chainUsers.get(Number(id))?.email === SASS_MUGESH_EMAIL
            ? 'Mugesh Approval'
            : chainUsers.get(Number(id))?.email === SASS_L2_EMAIL
              ? 'L2 Approval (Srivaths)'
              : `User Approval ${chainIds.length > 1 ? i + 1 : ''}`.trim();
      add(`chain:${id}`, stage, name);
    });
  };

  const isNewJoiners = isNewJoinersLaptopType(purchaseType);
  if (isNewJoiners) {
    addChain('User Approval');
    add('cfo', 'Mugesh Approval', SASS_MUGESH_NAME);
    add('rfq_entry', 'RFQ Entry (Reginold)', 'Reginold');
    add('njl_l1', 'L1 Approval', 'L1');
    add('njl_l2', 'L2 Approval', 'L2');
    add('scm_rfq', 'SCM RFQ', scmBuyerName);
    add('create_po', 'SCM PO Create', scmBuyerName);
  } else if (isSass) {
    addChain('L1 Manager Approval');
    const chainEmails = [...chainUsers.values()].map((u) => String(u.email || '').toLowerCase());
    if (!isSassMugeshRequester({ requester_name: requesterName })) {
      if (!chainEmails.includes(SASS_MUGESH_EMAIL.toLowerCase())) add('cfo', 'Mugesh Approval', SASS_MUGESH_NAME);
      if (!chainEmails.includes(SASS_L2_EMAIL.toLowerCase())) add('l2', 'L2 Approval (Srivaths)', SASS_L2_NAME);
    }
    add('invoice', 'Invoice Upload', SASS_MUGESH_NAME);
    add('accounts', 'Accounts Verification', 'Accounts Team');
  } else if (isOnline) {
    addChain('User Approval');
    add('cfo', 'Mugesh L1 Approval', SASS_MUGESH_NAME);
    add('l2', 'Srivaths L2 Approval', SASS_L2_NAME);
    add('invoice', 'Invoice Upload', SASS_MUGESH_NAME);
  } else {
    if (isFunctional) {
      addChain('User Approval');
      add('scm_rfq', 'SCM Final RFQ', scmBuyerName);
    } else if (isOwn) {
      add('hod', 'L1 Manager Approval', l1Name);
      add('rfq_entry', 'RFQ Entry (Requester)', requesterName);
      add('vendor_final', 'Vendor Final Approval', l1Name);
    } else {
      add('hod', 'L1 Manager Approval', l1Name);
      add('l2', 'L2 Manager Approval', 'L2 Manager');
      if (row.require_cfo_approval == null || Number(row.require_cfo_approval) === 1) {
        add('cfo', 'CFO Approval', 'CFO');
      }
      add('scm_rfq', 'SCM Vendor Selection', scmBuyerName);
      add('scm_manager', 'SCM Manager Approval', scmManagerName);
    }
    add(
      'create_po',
      'Create PO',
      row.po_creation_by === 'requester' ? requesterName : scmBuyerName
    );
    if (row.po_creation_by === 'requester') {
      const signerEmail = String(task?.user_email || '').toLowerCase();
      const signerName = String(task?.user_name || '').trim();
      const susmitha = signerEmail.includes('susmitha.s@') || /susmitha/i.test(signerName);
      add(
        'po_sign',
        susmitha ? 'Susmitha Sign & Upload' : 'Mugesh Sign & Upload',
        signerName || (susmitha ? 'Susmitha S' : 'Mugesh')
      );
      add('buyer_verify', 'Requester Buyer Final Verify', requesterName);
    } else {
      add('po_sign', 'SCM Manager PO Sign', scmManagerName);
      add('buyer_verify', 'Buyer Final Verify', scmBuyerName);
    }
    add('vendor_acceptance', 'Vendor PO Acceptance', requesterName);
    if (!isWorkOrder) add('grn', 'GRN (Goods Receipt)', requesterName);
    add('invoice_entry', 'Vendor Invoice Upload', requesterName);
    add('po_accounts', 'Accounts Verification', 'Accounts Team');
  }

  // Post-PO facts: when each of acceptance / GRN / invoice landed (used for "pending since")
  let poFacts = null;
  if (pr.poId) {
    const [[poRow]] = await pool.query(
      `SELECT status, vendor_acceptance_status, vendor_accepted_at, updated_at, created_at
       FROM purchase_orders WHERE id = ? LIMIT 1`,
      [pr.poId]
    );
    const [[grnRow]] = await pool
      .query(`SELECT MAX(created_at) AS at FROM grn_headers WHERE po_id = ?`, [pr.poId])
      .catch(() => [[{}]]);
    const [[invRow]] = await pool
      .query(
        `SELECT status, submitted_at, created_at FROM invoices WHERE po_id = ? ORDER BY id DESC LIMIT 1`,
        [pr.poId]
      )
      .catch(() => [[null]]);
    poFacts = { po: poRow || null, grnAt: grnRow?.at || null, inv: invRow || null };
  }

  const taskType = String(task?.task_type || '').toUpperCase();
  const taskRole = String(task?.assigned_role || '');
  let currentKey = null;

  if (status === 'PENDING_HOD_APPROVAL') {
    const byUser = task?.assigned_user_id && plan.find((p) => p.key === `chain:${task.assigned_user_id}`);
    const taskEmail = String(task?.user_email || '').toLowerCase();
    if (byUser) currentKey = byUser.key;
    else if (taskEmail === SASS_MUGESH_EMAIL.toLowerCase() && plan.some((p) => p.key === 'cfo')) currentKey = 'cfo';
    else if (taskEmail === SASS_L2_EMAIL.toLowerCase() && plan.some((p) => p.key === 'l2')) currentKey = 'l2';
    else currentKey = plan.find((p) => p.key.startsWith('chain:'))?.key || 'hod';
  } else if (status === 'PENDING_PR_MANAGER_APPROVAL') {
    currentKey = 'l2';
  } else if (status === 'PENDING_CFO_APPROVAL') {
    currentKey = 'cfo';
  } else if (status === 'AWAITING_INVOICE') {
    currentKey = 'invoice';
  } else if (
    status === 'PENDING_RFQ_MANAGER_APPROVAL' ||
    status === 'PENDING_RFQ_L2_APPROVAL' ||
    status === 'PENDING_RFQ_CFO_APPROVAL'
  ) {
    currentKey = isNewJoinersLaptopType(purchaseType)
      ? status === 'PENDING_RFQ_L2_APPROVAL'
        ? 'njl_l2'
        : 'njl_l1'
      : 'vendor_final';
  } else if (status === 'PENDING_BUSINESS_APPROVAL') {
    currentKey = plan.some((p) => p.key === 'scm_manager') ? 'scm_manager' : 'create_po';
  } else if (status === 'PENDING_SCM_PO') {
    currentKey = 'create_po';
  } else if (status === 'APPROVED') {
    if (isSass || isOnline) {
      const inv = pr.sassInvoice;
      const invStatus = String(inv?.status || '').toLowerCase();
      if (isSass && inv?.id && !['approved', 'approved_for_payment', 'paid', 'verified'].includes(invStatus)) {
        currentKey = 'accounts';
      }
    } else if (taskType === 'RFQ_ENTRY') {
      currentKey = taskRole === 'Requester' && plan.some((p) => p.key === 'rfq_entry') ? 'rfq_entry' : 'scm_rfq';
    } else if (taskType === 'RFQ_POST_APPROVAL') {
      currentKey = taskRole === 'SCM Buyer' ? 'create_po' : plan.some((p) => p.key === 'vendor_final') ? 'vendor_final' : 'create_po';
    } else if (taskType === 'PO_REVISION') {
      currentKey = 'create_po';
    } else if (taskType === 'PO_MUGESH_SIGN' || taskType === 'PO_SIGN') {
      currentKey = 'po_sign';
    } else if (taskType === 'PO_BUYER_VERIFY') {
      currentKey = 'buyer_verify';
    } else if (taskType === 'PO_VENDOR_ACCEPTANCE') {
      currentKey = 'vendor_acceptance';
    } else if (pr.poId) {
      const poStatus = String(poFacts?.po?.status || pr.poStatus || '').toLowerCase();
      const invStatus = String(poFacts?.inv?.status || '').toLowerCase();
      if (['draft', 'pending_approval', 'pending_sign', 'pending'].includes(poStatus)) currentKey = 'po_sign';
      else if (poStatus === 'signed' || poStatus === 'pending_buyer_verify') currentKey = 'buyer_verify';
      else if (poStatus === 'sent_to_vendor') currentKey = 'vendor_acceptance';
      else if (poStatus === 'awaiting_grn') currentKey = isWorkOrder ? 'invoice_entry' : 'grn';
      else if (poStatus === 'grn_completed' || poStatus === 'invoice_entry') {
        currentKey =
          poFacts?.inv?.submitted_at && ['pending_verification', 'pending_manager_approval', 'on_hold', 'discrepancy'].includes(invStatus)
            ? 'po_accounts'
            : 'invoice_entry';
      } else if (poStatus === 'pending_accounts_approval') currentKey = 'po_accounts';
    } else if (isFunctional || !isOwn) {
      currentKey = 'scm_rfq';
    }
  }

  const terminal = ['REJECTED', 'RETURNED', 'DRAFT'].includes(status);
  const currentIdx = currentKey ? plan.findIndex((p) => p.key === currentKey) : -1;

  let current = null;
  if (terminal) {
    current =
      status === 'DRAFT'
        ? null
        : {
            stage: status === 'REJECTED' ? 'Rejected' : 'Sent back to requester',
            owner: requesterName,
            role: 'Requester',
            pendingSince: toIsoOrNull(row.updated_at),
          };
  } else if (currentIdx >= 0) {
    const step = plan[currentIdx];
    const ownerFromTask = task?.user_name || '';
    const factSince = {
      grn: poFacts?.po?.vendor_accepted_at,
      invoice_entry: poFacts?.grnAt || poFacts?.po?.vendor_accepted_at,
      po_accounts: poFacts?.inv?.submitted_at,
    }[step.key];
    current = {
      stage: step.stage,
      owner: ownerFromTask || step.owner,
      role: taskRole || '',
      pendingSince: toIsoOrNull(task?.created_at || factSince || poFacts?.po?.updated_at || row.updated_at),
    };
  } else if (task) {
    current = {
      stage: pr.statusUI || taskType.replace(/_/g, ' ') || 'Pending',
      owner: task.user_name || taskRole || 'Pending owner',
      role: taskRole || '',
      pendingSince: toIsoOrNull(task.created_at),
    };
  }

  const remaining =
    terminal || currentIdx < 0
      ? []
      : plan.slice(currentIdx + 1).map((p) => ({ stage: p.stage, owner: p.owner }));

  return {
    current,
    remaining,
    completed: !terminal && !current,
  };
}

function hodAssignedTaskSql(user) {
  // Pre-RFQ HOD + post-RFQ L1 vendor final � by assigned user or requester supervisor email
  return {
    clause: ` AND pr.status IN (?, ?) AND EXISTS (
      SELECT 1 FROM workflow_tasks wt
      WHERE wt.pr_id = pr.id
        AND wt.status = 'pending'
        AND wt.task_type IN ('PR_APPROVAL', 'RFQ_POST_APPROVAL')
        AND (
          wt.assigned_user_id = ?
          OR (
            wt.assigned_user_id IS NULL
            AND wt.assigned_role = 'HOD Approver'
            AND EXISTS (
              SELECT 1 FROM users ru
              WHERE ru.id = pr.requester_id
                AND ru.supervisor_email IS NOT NULL
                AND LOWER(ru.supervisor_email) = LOWER(?)
            )
          )
        )
    )`,
    params: [
      PR_STATUS.PENDING_HOD_APPROVAL,
      PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL,
      user.id,
      user.email,
    ],
  };
}

/** True when this user raised the PR, approved it, or holds / held a workflow task on it. */
export async function userInvolvedInPurchaseRequest(user, prId) {
  const id = Number(prId);
  if (!user?.id || !id) return false;
  const inv = buildPrInvolvementFilterSql(user);
  const [rows] = await pool.query(
    `SELECT pr.id FROM purchase_requests pr WHERE pr.id = ? ${inv.clause} LIMIT 1`,
    [id, ...inv.params]
  );
  return Boolean(rows.length);
}

/** Track PR / my PRs: user submitted, approved, or appears in workflow / approval chain. */
function buildPrInvolvementFilterSql(user) {
  const userId = user.id;
  const userEmail = String(user.email || '').toLowerCase().trim();
  const userIdJson = JSON.stringify(Number(userId));

  return {
    clause: ` AND (
      pr.requester_id = ?
      OR pr.approval_user_id = ?
      OR (
        pr.approval_user_ids IS NOT NULL
        AND JSON_CONTAINS(pr.approval_user_ids, ?, '$')
      )
      OR EXISTS (
        SELECT 1 FROM pr_approvals pa
        LEFT JOIN users pau ON pau.id = pa.approver_id
        WHERE pa.pr_id = pr.id
          AND (
            pa.approver_id = ?
            OR (? <> '' AND LOWER(TRIM(pau.email)) = ?)
          )
      )
      OR EXISTS (
        SELECT 1 FROM workflow_tasks wt
        LEFT JOIN users wau ON wau.id = wt.assigned_user_id
        WHERE wt.pr_id = pr.id
          AND (
            wt.assigned_user_id = ?
            OR (? <> '' AND LOWER(TRIM(wau.email)) = ?)
          )
      )
      OR EXISTS (
        SELECT 1 FROM users ru
        WHERE ru.id = pr.requester_id
          AND ru.supervisor_email IS NOT NULL
          AND ? <> ''
          AND LOWER(TRIM(ru.supervisor_email)) = ?
      )
    )`,
    params: [
      userId,
      userId,
      userIdJson,
      userId,
      userEmail,
      userEmail,
      userId,
      userEmail,
      userEmail,
      userEmail,
      userEmail,
    ],
  };
}

const REQUESTER_PENDING_STATUSES = [
  PR_STATUS.PENDING_HOD_APPROVAL,
  PR_STATUS.PENDING_PR_MANAGER_APPROVAL,
  PR_STATUS.PENDING_CFO_APPROVAL,
  PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL,
  PR_STATUS.PENDING_RFQ_L2_APPROVAL,
  PR_STATUS.PENDING_RFQ_CFO_APPROVAL,
  PR_STATUS.PENDING_BUSINESS_APPROVAL,
  PR_STATUS.PENDING_SCM_PO,
];

/** Fast requester list � no line items / approval history / assignee N+1. */
export async function listRequesterPurchaseRequests(user, filters = {}) {
  const page = Math.max(1, parseInt(filters.page, 10) || 1);
  const pageSize = Math.min(50, Math.max(1, parseInt(filters.pageSize, 10) || 10));
  const offset = (page - 1) * pageSize;
  const search = String(filters.search || '').trim();
  const statusGroup = String(filters.status || 'all').toLowerCase();
  const requestType = String(filters.requestType || 'all');
  const requesterId = Number(filters.requesterId) || 0;
  const combinedOnly =
    filters.combined === true ||
    filters.combined === 'true' ||
    filters.combined === '1' ||
    String(filters.combined || '').toLowerCase() === 'combined';
  const dateFrom = String(filters.dateFrom || '').trim();
  const dateTo = String(filters.dateTo || '').trim();
  const involvedOnly =
    filters.involvedOnly === true ||
    filters.involvedOnly === 'true' ||
    String(filters.involvedOnly || '').toLowerCase() === '1';

  let where = 'WHERE 1=1';
  const params = [];

  if (involvedOnly && !isSuperAdmin(user.role)) {
    const inv = buildPrInvolvementFilterSql(user);
    where += inv.clause;
    params.push(...inv.params);
  } else if (user.role === 'Requester' || user.role === 'HR') {
    where += ' AND pr.requester_id = ?';
    params.push(user.id);
  }

  if (statusGroup === 'draft') {
    where += ' AND pr.status = ?';
    params.push(PR_STATUS.DRAFT);
  } else if (statusGroup === 'returned') {
    where += ` AND (
      pr.status = ?
      OR EXISTS (
        SELECT 1 FROM workflow_tasks wt
        WHERE wt.pr_id = pr.id AND wt.task_type = 'PO_REVISION' AND wt.status = 'pending'
      )
    )`;
    params.push(PR_STATUS.RETURNED);
  } else if (statusGroup === 'approved' || statusGroup === 'po_issued') {
    where += ' AND pr.status = ?';
    params.push(PR_STATUS.APPROVED);
  } else if (statusGroup === 'rejected') {
    where += ' AND pr.status = ?';
    params.push(PR_STATUS.REJECTED);
  } else if (statusGroup === 'pending_approval' || statusGroup === 'pending') {
    where += ` AND pr.status IN (${REQUESTER_PENDING_STATUSES.map(() => '?').join(',')})`;
    params.push(...REQUESTER_PENDING_STATUSES);
  }

  if (requestType && requestType !== 'all') {
    where += ' AND pr.request_type = ?';
    params.push(requestType);
  }

  if (requesterId) {
    where += ' AND pr.requester_id = ?';
    params.push(requesterId);
  }

  if (combinedOnly) {
    where += ` AND EXISTS (
      SELECT 1
      FROM rfq_bundle_members bm
      JOIN rfq_bundle_members other
        ON other.bundle_id = bm.bundle_id AND other.pr_id <> bm.pr_id
      WHERE bm.pr_id = pr.id
    )`;
  }

  if (search) {
    const like = `%${search}%`;
    where += ` AND (
      pr.pr_number LIKE ? OR pr.title LIKE ?
      OR IFNULL(e.name, '') LIKE ? OR IFNULL(e.code, '') LIKE ?
      OR d.name LIKE ?
    )`;
    params.push(like, like, like, like, like);
  }

  if (dateFrom) {
    where += ' AND DATE(COALESCE(pr.submitted_at, pr.created_at)) >= ?';
    params.push(dateFrom);
  }
  if (dateTo) {
    where += ' AND DATE(COALESCE(pr.submitted_at, pr.created_at)) <= ?';
    params.push(dateTo);
  }

  const fromSql = `
    FROM purchase_requests pr
    JOIN departments d ON d.id = pr.department_id
    JOIN users u ON u.id = pr.requester_id
    LEFT JOIN users au ON au.id = pr.approval_user_id
    LEFT JOIN entity_masters e ON e.id = pr.entity_id
    ${where}
  `;

  const [[countRow]] = await pool.query(`SELECT COUNT(*) AS total ${fromSql}`, params);
  const total = Number(countRow?.total || 0);

  const [rows] = await pool.query(
    `SELECT pr.id, pr.pr_number, pr.title, pr.request_type, pr.purchase_type, pr.priority, pr.status, pr.requester_id,
            pr.total_amount, pr.justification, pr.required_date, pr.vendor_selection,
            pr.pr_flow, pr.current_stage, pr.submitted_at, pr.created_at, pr.entity_id,
            d.name AS department_name, u.name AS requester_name,
            au.name AS approval_user_name, au.email AS approval_user_email,
            e.name AS entity_name, e.code AS entity_code, e.cost_center AS entity_cost_center,
            (SELECT COUNT(*) FROM pr_line_items pli WHERE pli.pr_id = pr.id) AS item_count,
            (SELECT pa.remarks FROM pr_approvals pa
              WHERE pa.pr_id = pr.id AND pa.action = 'approve'
              ORDER BY pa.id DESC LIMIT 1) AS last_approval_remarks,
            (SELECT ua.name FROM pr_approvals pa
              JOIN users ua ON ua.id = pa.approver_id
              WHERE pa.pr_id = pr.id AND pa.action = 'approve'
              ORDER BY pa.id DESC LIMIT 1) AS last_approver_name,
            (SELECT pu.name FROM workflow_tasks wt
              JOIN users pu ON pu.id = wt.assigned_user_id
              WHERE wt.pr_id = pr.id AND wt.status = 'pending'
                AND wt.task_type IN ('PR_APPROVAL', 'RFQ_ENTRY', 'RFQ_POST_APPROVAL', 'INVOICE_UPLOAD', 'PO_MUGESH_SIGN', 'PO_APPROVAL', 'PO_BUYER_VERIFY', 'PO_VENDOR_ACCEPTANCE', 'GRN_ENTRY')
              ORDER BY wt.id DESC LIMIT 1) AS pending_assignee_name,
            (SELECT pu.email FROM workflow_tasks wt
              JOIN users pu ON pu.id = wt.assigned_user_id
              WHERE wt.pr_id = pr.id AND wt.status = 'pending'
                AND wt.task_type IN ('PR_APPROVAL', 'RFQ_ENTRY', 'RFQ_POST_APPROVAL', 'INVOICE_UPLOAD', 'PO_MUGESH_SIGN', 'PO_APPROVAL', 'PO_BUYER_VERIFY', 'PO_VENDOR_ACCEPTANCE', 'GRN_ENTRY')
              ORDER BY wt.id DESC LIMIT 1) AS pending_assignee_email
     ${fromSql}
     ORDER BY COALESCE(pr.submitted_at, pr.created_at) DESC, pr.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const poMetaByPrId = await fetchLatestPoMetaByPrIds(rows.map((row) => row.id));

  const data = rows.map((row) => {
    const poMeta = poMetaByPrId.get(row.id) || null;
    const enriched = applyRequesterDisplay(
      {
      id: row.id,
      prNumber: row.pr_number,
      title: row.title,
      department: row.department_name,
      entityId: row.entity_id || null,
      entityName: row.entity_name || '',
      entityCode: row.entity_code || '',
      entityCostCenter: row.entity_cost_center || '',
      totalAmount: Number(row.total_amount || 0),
      status: row.status,
      statusFrontend: mapStatusToFrontend(row.status),
        statusUI: mapStatusToManagerUI(row.status, row.pr_flow, row.vendor_selection, row.purchase_type, row.po_creation_by, row.current_stage),
      priorityLower: mapPriorityToFrontend(row.priority),
      submittedDate: formatDate(row.submitted_at || row.created_at),
      createdAt: formatDate(row.created_at),
      requiredDate: formatDate(row.required_date),
      justification: row.justification || '',
      lineItems: [],
      approvalHistory: [],
      requester: row.requester_name,
      requesterId: row.requester_id,
      purchaseType: row.purchase_type || 'purchase_order',
      approvalUserEmail: row.approval_user_email || '',
      approvalUserName: row.approval_user_name || '',
      vendorSelection: normalizeVendorSelection(row.vendor_selection),
      prFlow: row.pr_flow === 'functional' ? 'functional' : 'standard',
      poCreationBy: row.po_creation_by === 'requester' ? 'requester' : 'scm',
      currentStage: row.current_stage,
      items: Number(row.item_count || 0),
      requestType: row.request_type,
      lastApprovalRemarks: row.last_approval_remarks || '',
      lastApproverName: row.last_approver_name || '',
      pendingAssigneeName: row.pending_assignee_name || '',
      pendingAssigneeEmail: row.pending_assignee_email || '',
      currentApprover: row.pending_assignee_name
        ? { name: row.pending_assignee_name, email: row.pending_assignee_email || '', role: '' }
        : null,
      l1Manager: null,
      scmBuyer: null,
      },
      poMeta
  );
    return toRequesterDashboardFormat(enriched);
  });

  let requesterWhere = 'WHERE 1=1';
  const requesterParams = [];
  if (involvedOnly && !isSuperAdmin(user.role)) {
    const inv = buildPrInvolvementFilterSql(user);
    requesterWhere += inv.clause;
    requesterParams.push(...inv.params);
  } else if (user.role === 'Requester' || user.role === 'HR') {
    requesterWhere += ' AND pr.requester_id = ?';
    requesterParams.push(user.id);
  }
  const [requesterRows] = await pool.query(
    `SELECT DISTINCT u.id, u.name
     FROM purchase_requests pr
     JOIN users u ON u.id = pr.requester_id
     ${requesterWhere}
     ORDER BY u.name ASC`,
    requesterParams
  );

  return {
    data,
    meta: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize) || 1),
      requesters: requesterRows.map((row) => ({ id: Number(row.id), name: row.name || '' })),
    },
  };
}

export async function listPurchaseRequests(user, filters = {}) {
  try {
    await ensureReginoldRfqEntryTasks();
  } catch (err) {
    console.warn('ensureReginoldRfqEntryTasks skipped:', err.message);
  }
  // Requester / HR lists use the lean paginated path — never N+1 enrich every PR
  if (
    (user.role === 'Requester' || user.role === 'HR') &&
    !filters.pendingOnly &&
    filters.bucket !== 'scm'
  ) {
    const result = await listRequesterPurchaseRequests(user, {
      ...filters,
      page: filters.page || 1,
      pageSize: filters.pageSize || 50,
    });
    return result.data;
  }

  let sql = `
    SELECT pr.*, d.name AS department_name, u.name AS requester_name,
           e.name AS entity_name, e.code AS entity_code, e.cost_center AS entity_cost_center
    FROM purchase_requests pr
    JOIN departments d ON d.id = pr.department_id
    JOIN users u ON u.id = pr.requester_id
    LEFT JOIN entity_masters e ON e.id = pr.entity_id
    WHERE 1=1
  `;
  const params = [];

  if (user.role === 'Requester' || user.role === 'HR') {
    sql += ' AND pr.requester_id = ?';
    params.push(user.id);
  } else if (user.role === 'HOD Approver') {
    const hodFilter = hodAssignedTaskSql(user);
    sql += hodFilter.clause;
    params.push(...hodFilter.params);
  } else if (user.role === 'PR Manager') {
    if (filters.pendingOnly) {
      // Only PRs with a real pending L2 task for this user (or unassigned role queue).
      // Do NOT use "no pending task" � that kept stuck-status PRs visible after approval.
      const prMgrEmail = String(user.email || '').toLowerCase().trim();
      sql += ` AND pr.status IN (?, ?)
        AND EXISTS (
            SELECT 1 FROM workflow_tasks wt
          LEFT JOIN users au ON au.id = wt.assigned_user_id
            WHERE wt.pr_id = pr.id
              AND wt.status = 'pending'
            AND wt.task_type IN ('PR_APPROVAL', 'RFQ_POST_APPROVAL')
              AND wt.assigned_role = 'PR Manager'
            AND (
              wt.assigned_user_id = ?
              OR wt.assigned_user_id IS NULL
              OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
          )
        )`;
      params.push(
        PR_STATUS.PENDING_PR_MANAGER_APPROVAL,
        PR_STATUS.PENDING_RFQ_L2_APPROVAL,
        user.id,
        prMgrEmail,
        prMgrEmail
      );
    }
  } else if (user.role === 'CFO') {
    if (filters.pendingOnly) {
      // Only PRs assigned to this CFO (Mugesh for Cloud Subscription) � never dump
      // every pending CFO queue onto every CFO / wrong login.
      const cfoEmail = String(user.email || '').toLowerCase().trim();
      sql += ` AND pr.status IN (?, ?)
        AND EXISTS (
          SELECT 1 FROM workflow_tasks wt
          LEFT JOIN users au ON au.id = wt.assigned_user_id
          WHERE wt.pr_id = pr.id
            AND wt.status = 'pending'
            AND wt.task_type IN ('PR_APPROVAL', 'RFQ_POST_APPROVAL')
            AND wt.assigned_role = 'CFO'
            AND (
              wt.assigned_user_id = ?
              OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
            )
        )`;
      params.push(
        PR_STATUS.PENDING_CFO_APPROVAL,
        PR_STATUS.PENDING_RFQ_CFO_APPROVAL,
        user.id,
        cfoEmail,
        cfoEmail
      );
    }
  } else if (user.role === 'SCM Manager') {
    sql += ` AND NOT (COALESCE(pr.po_creation_by, 'scm') = 'requester' AND pr.status = ?)`;
    params.push(PR_STATUS.PENDING_SCM_PO);
    if (filters.pendingOnly) {
      sql += ' AND pr.status = ?';
      params.push(PR_STATUS.PENDING_BUSINESS_APPROVAL);
    }
  } else if (user.role === 'SCM Buyer') {
    sql += ` AND NOT (COALESCE(pr.po_creation_by, 'scm') = 'requester' AND pr.status IN (?, ?))`;
    params.push(PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED);
    if (filters.pendingOnly) {
      sql += ' AND pr.status = ?';
      params.push(PR_STATUS.PENDING_SCM_PO);
    } else if (filters.bucket === 'scm') {
      // Ready for PO: pending SCM PO, or orphan APPROVED (RFQ done) with no active PO
      sql += ` AND (
        pr.status = ?
        OR (
          pr.status = ?
          AND EXISTS (
            SELECT 1 FROM rfq_configs rc
            WHERE rc.pr_id = pr.id AND rc.finalized_at IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM purchase_orders po
            WHERE po.pr_id = pr.id
              AND po.status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
          )
        )
      )`;
      params.push(PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED);
    }
  }

  if (filters.status) {
    sql += ' AND pr.status = ?';
    params.push(filters.status);
  }

  // Newest created/submitted first (HOD / approval queues)
  sql += ' ORDER BY COALESCE(pr.submitted_at, pr.created_at) DESC, pr.id DESC';

  // SCM bucket list is for dashboards only � skip heavy enrichPR (line items + approval history N+1)
  if (filters.bucket === 'scm') {
    const scmSql = `
    SELECT pr.*, d.name AS department_name, u.name AS requester_name,
           e.name AS entity_name, e.code AS entity_code, e.cost_center AS entity_cost_center,
           COALESCE((
             SELECT ri.vendor_name
             FROM rfq_configs rc
             JOIN rfq_invitations ri ON ri.id = rc.recommended_invitation_id
             WHERE rc.pr_id = pr.id
             LIMIT 1
           ), '') AS recommended_vendor_name
    FROM purchase_requests pr
    JOIN departments d ON d.id = pr.department_id
    JOIN users u ON u.id = pr.requester_id
    LEFT JOIN entity_masters e ON e.id = pr.entity_id
    WHERE 1=1
      AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'
      AND (
        pr.status = ?
        OR (
          pr.status = ?
          AND EXISTS (
            SELECT 1 FROM rfq_configs rc
            WHERE rc.pr_id = pr.id AND rc.finalized_at IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM purchase_orders po
            WHERE po.pr_id = pr.id
              AND po.status IN ('pending_approval', 'pending_buyer_verify', 'approved', 'sent_to_vendor')
          )
        )
      )
    ORDER BY COALESCE(pr.submitted_at, pr.created_at) DESC, pr.id DESC
  `;
    const [rows] = await pool.query(scmSql, [PR_STATUS.PENDING_SCM_PO, PR_STATUS.APPROVED]);
    return rows.map((row) => mapScmBucketSummary(row));
  }

  const [rows] = await pool.query(sql, params);
  return Promise.all(rows.map(enrichPR));
}

/** Lean PR row for SCM bucket lists � no line items / approval history queries. */
function mapScmBucketSummary(row) {
  return {
    id: row.id,
    prNumber: row.pr_number,
    title: row.title,
    requestType: row.request_type,
    purchaseType: row.purchase_type || 'purchase_order',
    purchaseTypeLabel: purchaseTypeLabel(row.purchase_type),
    department: row.department_name,
    departmentId: row.department_id,
    entityId: row.entity_id || null,
    entityName: row.entity_name || '',
    entityCode: row.entity_code || '',
    entityCostCenter: row.entity_cost_center || '',
    requester: row.requester_name,
    requesterId: row.requester_id,
    priority: row.priority,
    priorityLower: mapPriorityToFrontend(row.priority),
    justification: row.justification,
    requiredDate: formatDate(row.required_date),
    workStartDate: formatDate(row.work_start_date),
    workEndDate: formatDate(row.work_end_date),
    currency: normalizeCurrency(row.currency),
    totalAmount: Number(row.total_amount),
    status: row.status,
    statusFrontend: mapStatusToFrontend(row.status),
    statusUI: mapStatusToManagerUI(row.status, row.pr_flow, row.vendor_selection, row.purchase_type, row.po_creation_by, row.current_stage),
    vendorSelection: normalizeVendorSelection(row.vendor_selection),
    prFlow: row.pr_flow === 'functional' ? 'functional' : 'standard',
    recommendedVendor: row.recommended_vendor_name || '',
    currentStage: row.current_stage,
    submittedDate: formatDate(row.submitted_at || row.created_at),
    createdAt: formatDate(row.created_at),
    lineItems: [],
    approvalHistory: [],
  };
}

export async function getRequesterStats(user) {
  const userId = typeof user === 'object' ? user.id : user;
  const scopeAll = typeof user === 'object' && isSuperAdmin(user.role);

  const whereOwner = scopeAll ? '1=1' : 'requester_id = ?';
  const ownerParams = scopeAll ? [] : [userId];

  const [rows] = await pool.query(
    `SELECT status, COUNT(*) AS cnt FROM purchase_requests WHERE ${whereOwner} GROUP BY status`,
    ownerParams
  );
  const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.cnt) || 0]));
  const pendingStatuses = [
    PR_STATUS.PENDING_HOD_APPROVAL,
    PR_STATUS.PENDING_PR_MANAGER_APPROVAL,
    PR_STATUS.PENDING_CFO_APPROVAL,
    PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL,
    PR_STATUS.PENDING_RFQ_L2_APPROVAL,
    PR_STATUS.PENDING_RFQ_CFO_APPROVAL,
    PR_STATUS.PENDING_BUSINESS_APPROVAL,
    PR_STATUS.PENDING_SCM_PO,
  ];
  const pending = pendingStatuses.reduce((sum, s) => sum + (counts[s] || 0), 0);

  // Pending PRs past 1-day SLA from submit/create time
  const [overdueRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM purchase_requests
     WHERE ${whereOwner}
       AND status IN (${pendingStatuses.map(() => '?').join(',')})
       AND COALESCE(submitted_at, created_at) < (NOW() - INTERVAL 1 DAY)`,
    [...ownerParams, ...pendingStatuses]
  );

  return {
    myPRCount: rows.reduce((s, r) => s + (Number(r.cnt) || 0), 0),
    pendingApprovals: pending,
    approved: counts[PR_STATUS.APPROVED] || 0,
    rejected: counts[PR_STATUS.REJECTED] || 0,
    draft: counts[PR_STATUS.DRAFT] || 0,
    overdueSla: Number(overdueRows[0]?.cnt || 0),
    returnedForRework: counts[PR_STATUS.RETURNED] || 0,
    poIssued: counts[PR_STATUS.APPROVED] || 0,
    rfqEntryPending: scopeAll ? 0 : await countRequesterRfqTasks(user),
  };
}

function requesterIdentityParams(userOrId) {
  const userId = typeof userOrId === 'object' ? userOrId.id : userOrId;
  const userEmail =
    typeof userOrId === 'object' ? String(userOrId.email || '').toLowerCase().trim() : '';
  return { userId, userEmail };
}

/** Same person may have more than one user row after SSO. Match id or email. */
function requesterOwnsPrSql(ruAlias = 'ru') {
  return `(pr.requester_id = ? OR (? <> '' AND LOWER(TRIM(${ruAlias}.email)) = ?))`;
}

async function countRequesterRfqTasks(userOrId) {
  const { userId, userEmail } = requesterIdentityParams(userOrId);
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM workflow_tasks wt
     JOIN purchase_requests pr ON pr.id = wt.pr_id
     JOIN users ru ON ru.id = pr.requester_id
     LEFT JOIN users au ON au.id = wt.assigned_user_id
     WHERE wt.assigned_role = 'Requester' AND wt.task_type = 'RFQ_ENTRY' AND wt.status = 'pending'
       AND (
         ${requesterOwnsPrSql('ru')}
         OR wt.assigned_user_id = ?
         OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
       )
       AND COALESCE(pr.purchase_type, '') NOT IN ('sass', 'saas', 'cloud_subscription', 'online_purchase')`,
    [userId, userEmail, userEmail, userId, userEmail, userEmail]
  );
  return rows[0].cnt;
}

/**
 * L1 (standard own vendor) leaves the PR approved with no requester RFQ task when the
 * insert was skipped. Put that task back so RFQ Entry shows for this requester.
 */
async function ensureOwnVendorRequesterRfqTasks(userOrId) {
  const { userId, userEmail } = requesterIdentityParams(userOrId);
  if (!userId) return;
  await pool.query(
    `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     SELECT pr.id, 'RFQ_ENTRY', 'Requester', pr.requester_id, 'pending', DATE_ADD(CURDATE(), INTERVAL 5 DAY)
     FROM purchase_requests pr
     JOIN users ru ON ru.id = pr.requester_id
     LEFT JOIN rfq_configs rc ON rc.pr_id = pr.id
     WHERE pr.status = ?
       AND COALESCE(pr.pr_flow, 'standard') <> 'functional'
       AND pr.vendor_selection = 'own'
       AND COALESCE(pr.purchase_type, '') NOT IN ('sass', 'saas', 'cloud_subscription', 'online_purchase', 'new_joiners_laptop')
       AND rc.requester_submitted_at IS NULL
       AND rc.finalized_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM purchase_orders po_done
         WHERE po_done.pr_id = pr.id
           AND po_done.status NOT IN ('draft', 'cancelled', 'rejected')
       )
       AND ${requesterOwnsPrSql('ru')}
       AND NOT EXISTS (
         SELECT 1 FROM workflow_tasks wt
         WHERE wt.pr_id = pr.id
           AND wt.task_type = 'RFQ_ENTRY'
           AND wt.assigned_role = 'Requester'
           AND wt.status = 'pending'
       )`,
    [PR_STATUS.APPROVED, userId, userEmail, userEmail]
  );
}

export async function getManagerStats() {
  const [rows] = await pool.query(
    `SELECT status, COUNT(*) AS cnt FROM purchase_requests GROUP BY status`
  );
  const counts = Object.fromEntries(rows.map((r) => [r.status, r.cnt]));
  return {
    totalPRs: rows.reduce((s, r) => s + r.cnt, 0),
    pendingApproval:
      (counts[PR_STATUS.PENDING_PR_MANAGER_APPROVAL] || 0) +
      (counts[PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL] || 0),
    approvedThisMonth: counts[PR_STATUS.APPROVED] || 0,
    rejected: counts[PR_STATUS.REJECTED] || 0,
    overdueCount: 0,
    totalSpend: 0,
  };
}

const CFO_HIGH_VALUE_THRESHOLD = 5_000_000; // ?50L � matches CFO dashboard label
const ENTITY_CARD_COLORS = ['#14B8A6', '#8B5CF6', '#F59E0B', '#3B82F6', '#EC4899', '#10B981', '#6366F1', '#F97316'];
const CFO_PO_EXCLUDED = ['draft', 'cancelled', 'rejected'];
const CFO_PO_PENDING = ['pending_approval', 'pending_buyer_verify'];
const CFO_PO_APPROVED = [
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
const CFO_PO_REJECTED = ['rejected', 'cancelled'];

function sqlInList(values) {
  return values.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(',');
}

function cfoDashboardPoStatusLabel(status) {
  const s = String(status || '').toLowerCase();
  if (CFO_PO_PENDING.includes(s)) return 'Pending Approval';
  if (s === 'rejected') return 'Rejected';
  if (s === 'cancelled') return 'Cancelled';
  if (CFO_PO_APPROVED.includes(s)) return 'Approved';
  return status || 'Unknown';
}

function relativeTimeLabel(dateValue) {
  if (!dateValue) return '';
  const then = new Date(dateValue).getTime();
  if (Number.isNaN(then)) return '';
  const diffMs = Date.now() - then;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  return formatDate(dateValue);
}

/**
 * Live CFO dashboard: PO KPIs, entity PO spend, PO list, high-value POs, recent PO activity.
 */
export async function getCfoDashboard(user = null) {
  const poScope = { join: '', where: '', params: [] };
  const excludedSql = sqlInList(CFO_PO_EXCLUDED);
  const pendingSql = sqlInList(CFO_PO_PENDING);
  const approvedSql = sqlInList(CFO_PO_APPROVED);
  const rejectedSql = sqlInList(CFO_PO_REJECTED);

  const [[pendingAgg]] = await pool.query(
    `SELECT
       COUNT(*) AS pending_count,
       COALESCE(SUM(CASE WHEN po.grand_total >= ? THEN 1 ELSE 0 END), 0) AS high_value_count,
       COALESCE(SUM(po.grand_total), 0) AS pending_amount
     FROM purchase_orders po
     ${poScope.join}
     WHERE po.status IN (${pendingSql})${poScope.where}`,
    [CFO_HIGH_VALUE_THRESHOLD, ...poScope.params]
  );

  const [[monthActions]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN 1 ELSE 0 END), 0) AS approved_cnt,
       COALESCE(SUM(CASE WHEN po.status IN (${rejectedSql}) THEN 1 ELSE 0 END), 0) AS rejected_cnt,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_amount
     FROM purchase_orders po
     ${poScope.join}
     WHERE YEAR(COALESCE(po.signed_at, po.po_date, po.updated_at, po.created_at)) = YEAR(CURDATE())
       AND MONTH(COALESCE(po.signed_at, po.po_date, po.updated_at, po.created_at)) = MONTH(CURDATE())
       AND po.status NOT IN ('draft')${poScope.where}`,
    poScope.params
  );

  const [[spendRow]] = await pool.query(
    `SELECT COALESCE(SUM(po.grand_total), 0) AS total_spend
     FROM purchase_orders po
     ${poScope.join}
     WHERE po.status NOT IN (${excludedSql})${poScope.where}`,
    poScope.params
  );

  const [entityRows] = await pool.query(
    `SELECT
       COALESCE(e.id, 0) AS entity_id,
       COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned') AS entity_name,
       COALESCE(NULLIF(TRIM(e.code), ''), 'N/A') AS entity_code,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN 1 ELSE 0 END), 0) AS pending_count,
       COALESCE(SUM(CASE WHEN po.status IN (${pendingSql}) THEN po.grand_total ELSE 0 END), 0) AS pending_amount,
       COALESCE(SUM(CASE WHEN po.status IN (${approvedSql}) THEN po.grand_total ELSE 0 END), 0) AS approved_amount,
       COALESCE(SUM(po.grand_total), 0) AS utilized_amount
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${poScope.join}
     WHERE po.status NOT IN (${excludedSql})${poScope.where}
     GROUP BY COALESCE(e.id, 0),
              COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), 'Unassigned'),
              COALESCE(NULLIF(TRIM(e.code), ''), 'N/A')
     ORDER BY utilized_amount DESC`,
    poScope.params
  );

  const entities = entityRows.map((row, idx) => {
    const pendingCount = Number(row.pending_count || 0);
    const pendingAmount = Number(row.pending_amount || 0);
    const approvedAmount = Number(row.approved_amount || 0);
    const utilizedBudget = Number(row.utilized_amount || 0);
    const allocatedBudget = Math.max(utilizedBudget + pendingAmount, utilizedBudget, 1);
    const utilizationPercentage = Math.min(
      100,
      Math.round((utilizedBudget / allocatedBudget) * 100)
    );
    return {
      id: String(row.entity_id || 'unassigned'),
      name: row.entity_name,
      code: row.entity_code || 'N/A',
      allocatedBudget,
      utilizedBudget,
      utilizationPercentage,
      pendingPRsCount: pendingCount,
      pendingAmount,
      approvedAmount,
      color: ENTITY_CARD_COLORS[idx % ENTITY_CARD_COLORS.length],
    };
  });

  const [alertRows] = await pool.query(
    `SELECT po.id, po.po_number, po.vendor_name, po.grand_total, po.status,
            COALESCE(po.po_date, po.created_at) AS started_at,
            COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '�') AS entity_name
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${poScope.join}
     WHERE po.status IN (${pendingSql})
       AND po.grand_total >= ?${poScope.where}
     ORDER BY po.grand_total DESC, COALESCE(po.po_date, po.created_at) ASC
     LIMIT 10`,
    [CFO_HIGH_VALUE_THRESHOLD, ...poScope.params]
  );

  const highValueAlerts = alertRows.map((row) => {
    const started = new Date(row.started_at);
    const daysWaiting = Number.isNaN(started.getTime())
      ? 0
      : Math.max(0, Math.floor((Date.now() - started.getTime()) / 86400000));
    return {
      id: row.po_number,
      prId: row.po_number,
      title: row.vendor_name || 'Purchase Order',
      entity: row.entity_name,
      amount: Number(row.grand_total),
      priority: Number(row.grand_total) >= 10_000_000 ? 'Critical' : 'High',
      daysWaiting,
      isOverdue: daysWaiting > 5,
    };
  });

  const [activityRows] = await pool.query(
    `SELECT po.id, po.po_number, po.vendor_name, po.grand_total, po.status,
            COALESCE(po.signed_at, po.updated_at, po.created_at) AS acted_at,
            COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '�') AS entity_name
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${poScope.join}
     WHERE po.status NOT IN ('draft')${poScope.where}
     ORDER BY COALESCE(po.signed_at, po.updated_at, po.created_at) DESC, po.id DESC
     LIMIT 12`,
    poScope.params
  );

  const recentActivity = activityRows.map((row) => {
    const status = String(row.status || '').toLowerCase();
    let type = 'Created';
    if (CFO_PO_APPROVED.includes(status)) type = 'Approved';
    else if (status === 'rejected' || status === 'cancelled') type = 'Rejected';
    else if (CFO_PO_PENDING.includes(status)) type = 'Submitted';
    return {
      id: String(row.id),
      type,
      prId: row.po_number,
      entity: row.entity_name,
      amount: Number(row.grand_total || 0),
      user: row.vendor_name || '�',
      timestamp: relativeTimeLabel(row.acted_at),
    };
  });

  const [poRows] = await pool.query(
    `SELECT po.id, po.po_number, po.vendor_name, po.grand_total, po.status,
            COALESCE(po.po_date, po.created_at) AS po_date,
            po.entity_id,
            COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(po.entity), ''), '�') AS entity_name,
            COALESCE(NULLIF(TRIM(e.code), ''), 'N/A') AS entity_code
     FROM purchase_orders po
     LEFT JOIN entity_masters e ON e.id = po.entity_id
     ${poScope.join}
     WHERE po.status NOT IN ('draft')${poScope.where}
     ORDER BY COALESCE(po.po_date, po.created_at) DESC, po.id DESC
     LIMIT 200`,
    poScope.params
  );

  const purchaseOrders = poRows.map((row) => ({
    id: row.po_number,
    poId: Number(row.id),
    poNumber: row.po_number,
    vendorName: row.vendor_name || '�',
    amount: Number(row.grand_total || 0),
    status: cfoDashboardPoStatusLabel(row.status),
    statusRaw: row.status,
    entity: String(row.entity_id || 'unassigned'),
    entityName: row.entity_name,
    entityCode: row.entity_code,
    poDate: formatDate(row.po_date),
    isHighValue: Number(row.grand_total || 0) >= CFO_HIGH_VALUE_THRESHOLD,
  }));

  return {
    stats: {
      totalPendingApprovals: Number(pendingAgg?.pending_count || 0),
      highValuePRs: Number(pendingAgg?.high_value_count || 0),
      approvedThisMonth: Number(monthActions?.approved_cnt || 0),
      rejectedThisMonth: Number(monthActions?.rejected_cnt || 0),
      totalSpendAllEntities: Number(spendRow?.total_spend || 0),
      pendingAmount: Number(pendingAgg?.pending_amount || 0),
      approvedAmountThisMonth: Number(monthActions?.approved_amount || 0),
    },
    entities,
    highValueAlerts,
    recentActivity,
    purchaseOrders,
  };
}

/**
 * HOD / L1 can act when My Tasks would show the PR:
 * - pending task assigned to this user id, OR
 * - pending task assigned to same email (SSO / re-synced user id), OR
 * - unassigned HOD role-queue task and this user is the requester's L1 (supervisor), OR
 * - unassigned HOD role-queue task (same visibility as listTasks)
 */
async function assertHodCanActOnPr(user, prId) {
  const userEmail = String(user.email || '').toLowerCase().trim();
  const [taskRows] = await pool.query(
    `SELECT wt.assigned_user_id, u.email AS assigned_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ?
       AND wt.status = 'pending'
       AND wt.task_type IN ('PR_APPROVAL', 'RFQ_POST_APPROVAL')
       AND (
         wt.assigned_user_id = ?
         OR wt.assigned_role = 'HOD Approver'
       )
     ORDER BY wt.id DESC
     LIMIT 1`,
    [prId, user.id]
  );

  if (!taskRows.length) {
    throw new Error('This PR is not assigned to you for approval');
  }

  const assignedUserId = taskRows[0].assigned_user_id;
  const assignedEmail = String(taskRows[0].assigned_email || '').toLowerCase().trim();

  if (assignedUserId) {
    if (assignedUserId === user.id) return;
    // Same person, different user row after SSO / RefexOne re-sync
    if (assignedEmail && userEmail && assignedEmail === userEmail) return;
    throw new Error('This PR is assigned to another L1 manager for approval');
  }

  // Unassigned HOD role-queue � same visibility as My Tasks (listTasks)
}

async function assertAssignedUserCanActOnPr(user, prId) {
  const userEmail = String(user.email || '').toLowerCase().trim();
  const [taskRows] = await pool.query(
    `SELECT wt.assigned_user_id, u.email AS assigned_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ?
       AND wt.status = 'pending'
       AND wt.task_type = 'PR_APPROVAL'
       AND wt.assigned_user_id IS NOT NULL
     ORDER BY wt.id DESC
     LIMIT 1`,
    [prId]
  );
  if (!taskRows.length) {
    throw new Error('This PR is not assigned to you for approval');
  }
  if (taskRows[0].assigned_user_id === user.id) return;
  const assignedEmail = String(taskRows[0].assigned_email || '').toLowerCase().trim();
  if (assignedEmail && userEmail && assignedEmail === userEmail) return;
  throw new Error('This PR is assigned to another person for approval');
}

const PRE_RFQ_STATUS_ACTING_ROLE = {
  [PR_STATUS.PENDING_HOD_APPROVAL]: 'HOD Approver',
  [PR_STATUS.PENDING_PR_MANAGER_APPROVAL]: 'PR Manager',
  [PR_STATUS.PENDING_CFO_APPROVAL]: 'CFO',
};

async function getPendingPrApprovalTask(prId) {
  const [rows] = await pool.query(
    `SELECT wt.assigned_user_id, wt.assigned_role, u.email AS assigned_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ?
       AND wt.status = 'pending'
       AND wt.task_type = 'PR_APPROVAL'
     ORDER BY wt.id DESC
     LIMIT 1`,
    [prId]
  );
  return rows[0] || null;
}

function userMatchesTaskAssignment(user, task) {
  if (!task) return false;
  if (task.assigned_user_id != null && Number(task.assigned_user_id) === Number(user.id)) return true;
  const userEmail = String(user.email || '').toLowerCase().trim();
  const assignedEmail = String(task.assigned_email || '').toLowerCase().trim();
  if (task.assigned_user_id != null && assignedEmail && userEmail && assignedEmail === userEmail) return true;
  return false;
}

export async function processApproval(user, prId, action, remarks, options = {}) {
  const maxAttempts = 3;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await processApprovalOnce(user, prId, action, remarks, options);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const isLockWait =
        err?.errno === 1205 ||
        err?.code === 'ER_LOCK_WAIT_TIMEOUT' ||
        /lock wait timeout/i.test(msg);
      if (!isLockWait || attempt === maxAttempts) throw err;
      console.warn(
        `processApproval lock wait on PR ${prId} (attempt ${attempt}/${maxAttempts}) � retrying`
      );
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
  throw lastErr;
}

async function processApprovalOnce(user, prId, action, remarks, options = {}) {
  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');

  const pr = prRows[0];
  const isFunctional = pr.pr_flow === 'functional';
  const isSass = isSassPr(pr);
  const isOnline = isOnlinePurchasePr(pr);
  const isNewJoiners = isNewJoinersLaptopPr(pr);
  const isInvoiceFlow = isSass || isOnline;
  const flowLabel = isNewJoiners
    ? 'New Joiners Laptop Purchase'
    : purchaseFlowLabel(pr.purchase_type);
  let sassRequesterIsMugesh = false;
  if (isSass) {
    const [reqUserRows] = await pool.query(
      `SELECT email, name FROM users WHERE id = ? LIMIT 1`,
      [pr.requester_id]
    );
    sassRequesterIsMugesh = isSassMugeshRequester({
      requester_email: reqUserRows[0]?.email,
      requester_name: reqUserRows[0]?.name,
    });
  }

  // Resolve Mugesh / L2 / Reginold users BEFORE the approval transaction (ensureApproverUser uses
  // the pool and must not run while we hold row locks on purchase_requests).
  let preMugeshAssignee = null;
  let preL2Assignee = null;
  let preReginoldAssignee = null;
  if (
    action === 'approve' &&
    (isNewJoiners || isItVendorSelection(pr.vendor_selection))
  ) {
    try {
      preReginoldAssignee = await resolveNewJoinersRfqAssignee(pr.department_id);
    } catch (err) {
      console.warn('Pre-resolve Reginold RFQ assignee failed:', err.message);
    }
  }
  if (isInvoiceFlow && action === 'approve') {
    try {
      preMugeshAssignee = await resolveSassMugeshAssignment(pr.department_id);
    } catch (err) {
      console.warn('Pre-resolve Mugesh assignee failed:', err.message);
    }
    try {
      preL2Assignee = await resolveSassL2Assignment(pr.department_id);
    } catch (err) {
      console.warn('Pre-resolve L2 assignee failed:', err.message);
    }
  }

  const isFunctionalUserStep =
    (isFunctional || isSass || isOnline || (isNewJoiners && functionalApprovalChainFromPr(pr).length > 0)) &&
    pr.status === PR_STATUS.PENDING_HOD_APPROVAL;
  const pendingTask = await getPendingPrApprovalTask(prId);
  const assignedToMe = userMatchesTaskAssignment(user, pendingTask);

  let actingRole = user.role;
  let roleConfig = ROLE_STAGE_MAP[user.role];
  let actingAsHod = user.role === 'HOD Approver';

  if (user.role === 'Super Admin' && PRE_RFQ_STATUS_ACTING_ROLE[pr.status]) {
    actingRole = PRE_RFQ_STATUS_ACTING_ROLE[pr.status];
    roleConfig = ROLE_STAGE_MAP[actingRole];
    actingAsHod = actingRole === 'HOD Approver';
  } else if (isFunctionalUserStep) {
    if (user.role !== 'Super Admin') {
      await assertAssignedUserCanActOnPr(user, prId);
    }
    actingRole = 'HOD Approver';
    roleConfig = ROLE_STAGE_MAP['HOD Approver'];
    actingAsHod = true;
  } else if (assignedToMe) {
    // Assigned person may approve / reject / send back regardless of JWT role
    // (Admin can assign menus + tasks to any user).
    const fromTask =
      (pendingTask.assigned_role && ROLE_STAGE_MAP[pendingTask.assigned_role]
        ? pendingTask.assigned_role
        : null) || PRE_RFQ_STATUS_ACTING_ROLE[pr.status];
    if (!fromTask || !ROLE_STAGE_MAP[fromTask]) {
      throw new Error('Role cannot approve PRs');
    }
    if (pr.status !== ROLE_STAGE_MAP[fromTask].status) {
      throw new Error(`PR is not pending your approval (current: ${pr.status})`);
    }
    actingRole = fromTask;
    roleConfig = ROLE_STAGE_MAP[fromTask];
    actingAsHod = fromTask === 'HOD Approver';
  } else {
    if (!roleConfig) throw new Error('Role cannot approve PRs');
    if (pr.status !== roleConfig.status) {
      throw new Error(`PR is not pending your approval (current: ${pr.status})`);
    }
    if (user.role === 'HOD Approver') {
      await assertHodCanActOnPr(user, prId);
    } else if (
      pendingTask?.assigned_user_id &&
      Number(pendingTask.assigned_user_id) !== Number(user.id)
    ) {
      const userEmail = String(user.email || '').toLowerCase().trim();
      const assignedEmail = String(pendingTask.assigned_email || '').toLowerCase().trim();
      if (!(assignedEmail && userEmail && assignedEmail === userEmail)) {
        throw new Error('This PR is assigned to another person for approval');
      }
    }
    actingRole = user.role;
    actingAsHod = user.role === 'HOD Approver';
  }

  if (!remarks?.trim()) throw new Error('Remarks are required');

  const conn = await pool.getConnection();
  let deferredOpenSassInvoice = false;
  let deferredInvoiceRouteRemark = '';
  try {
    await conn.beginTransaction();

    let newStatus;
    let newStage = null;
    let nextRole = null;

    let nextAssignee = null;

    let requireCfoApproval = pr.require_cfo_approval;
    let skipToScmRfq = false;
    let nextFunctionalApprover = null;

    if (action === 'approve') {
      if (actingAsHod) {
        if (isOnline) {
          // Online Purchase: User Approval ? Mugesh L1 (never go back if Mugesh already approved)
          if (await hasApprovedStage(prId, STAGE.CFO_REVIEW, conn)) {
            if (await hasApprovedStage(prId, STAGE.PR_MANAGER_REVIEW, conn)) {
              newStatus = PR_STATUS.AWAITING_INVOICE;
              newStage = STAGE.SASS_INVOICE_UPLOAD;
              nextRole = null;
            } else {
              newStatus = PR_STATUS.PENDING_PR_MANAGER_APPROVAL;
              newStage = STAGE.PR_MANAGER_REVIEW;
              nextRole = 'PR Manager';
            }
            remarks = `${remarks.trim()} [Online Purchase � Mugesh L1 already done � advanced without duplicate]`;
          } else {
            newStatus = PR_STATUS.PENDING_CFO_APPROVAL;
            newStage = STAGE.CFO_REVIEW;
            nextRole = 'CFO';
            skipToScmRfq = false;
            remarks = `${remarks.trim()} [Online Purchase � User Approval complete ? Mugesh L1]`;
          }
        } else if (isSass) {
          if (sassRequesterIsMugesh) {
            // Mugesh raised the PR � after L1 go straight to Mugesh invoice upload
            // (skip Mugesh self-approval and Srivaths L2)
            newStatus = PR_STATUS.AWAITING_INVOICE;
            newStage = STAGE.SASS_INVOICE_UPLOAD;
            nextRole = null;
            skipToScmRfq = false;
            remarks = `${remarks.trim()} [Cloud Subscription � Mugesh requester � routed to Mugesh Invoice Upload]`;
          } else {
            // User approvals only: next person in Mugesh → Srivaths, then invoice. Never CFO.
            let nextApproverId = await nextIdInApprovalChain(pr, user);
            const actorEmail = String(user.email || '').trim().toLowerCase();
            if (!nextApproverId && actorEmail !== SASS_L2_EMAIL.toLowerCase()) {
              if (actorEmail === SASS_MUGESH_EMAIL.toLowerCase()) {
                const skipL2 = await sassL1WasSrivaths(prId, conn);
                if (!skipL2) nextApproverId = Number(preL2Assignee?.userId) || null;
              } else {
                nextApproverId = Number(preMugeshAssignee?.userId) || null;
                if (!nextApproverId || nextApproverId === Number(user.id)) {
                  nextApproverId = Number(preL2Assignee?.userId) || null;
                }
              }
            }
            if (nextApproverId && nextApproverId === Number(user.id)) nextApproverId = null;
            if (nextApproverId) {
              nextFunctionalApprover = await resolveSelectedApprovalUser(nextApproverId);
              newStatus = PR_STATUS.PENDING_HOD_APPROVAL;
              newStage = STAGE.HOD_REVIEW;
              nextRole = null;
              skipToScmRfq = false;
              remarks = `${remarks.trim()} [Cloud Subscription user approval → ${nextFunctionalApprover.name || nextFunctionalApprover.email}]`;
            } else {
              newStatus = PR_STATUS.AWAITING_INVOICE;
              newStage = STAGE.SASS_INVOICE_UPLOAD;
              nextRole = null;
              skipToScmRfq = false;
              remarks = `${remarks.trim()} [Cloud Subscription user approvals complete → Mugesh Invoice Upload]`;
            }
          }
        } else if (isNewJoiners) {
          const nextApproverId = await nextIdInApprovalChain(pr, user);
          if (nextApproverId) {
            nextFunctionalApprover = await resolveSelectedApprovalUser(nextApproverId);
            newStatus = PR_STATUS.PENDING_HOD_APPROVAL;
            newStage = STAGE.HOD_REVIEW;
            nextRole = null;
            skipToScmRfq = false;
            const { step, total } = approvalStepIndex(pr, user.id);
            remarks = `${remarks.trim()} [New Joiners user approval ${step} of ${total} → ${nextFunctionalApprover.name || nextFunctionalApprover.email}]`;
          } else {
            newStatus = PR_STATUS.PENDING_CFO_APPROVAL;
            newStage = STAGE.CFO_REVIEW;
            nextRole = 'CFO';
            skipToScmRfq = false;
            const { step, total } = approvalStepIndex(pr, user.id);
            remarks = `${remarks.trim()} [New Joiners user approval ${step} of ${total} complete → Mugesh]`;
          }
        } else if (isFunctional) {
          const nextApproverId = await nextIdInApprovalChain(pr, user);
          if (nextApproverId) {
            nextFunctionalApprover = await resolveSelectedApprovalUser(nextApproverId);
            newStatus = PR_STATUS.PENDING_HOD_APPROVAL;
            newStage = STAGE.HOD_REVIEW;
            nextRole = null;
            skipToScmRfq = false;
            const { step, total } = approvalStepIndex(pr, user.id);
            remarks = `${remarks.trim()} [User Approval ${step} of ${total} � next: ${nextFunctionalApprover.name || nextFunctionalApprover.email}]`;
          } else if (isItVendorSelection(pr.vendor_selection)) {
            newStatus = PR_STATUS.APPROVED;
            newStage = null;
            nextRole = null;
            skipToScmRfq = false;
            const { step, total } = approvalStepIndex(pr, user.id);
            remarks = `${remarks.trim()} [User Approval ${step} of ${total} complete → RFQ Entry ${NEW_JOINERS_RFQ_EMAIL}]`;
          } else {
            newStatus = PR_STATUS.APPROVED;
            newStage = null;
            nextRole = null;
            skipToScmRfq = true;
            const { step, total } = approvalStepIndex(pr, user.id);
            if (total > 1) {
              remarks = `${remarks.trim()} [User Approval ${step} of ${total} � chain complete]`;
            }
          }
        } else if (isItVendorSelection(pr.vendor_selection)) {
          // IT: user (L1) approval → Reginold RFQ Entry. L1/L2 happen after RFQ.
          newStatus = PR_STATUS.APPROVED;
          newStage = null;
          nextRole = null;
          remarks = `${remarks.trim()} [IT Vendor Selection — User Approval complete → RFQ Entry ${NEW_JOINERS_RFQ_EMAIL}]`;
        } else if (pr.vendor_selection === 'own') {
          // Own: HOD ? Requester RFQ Entry
          newStatus = PR_STATUS.APPROVED;
          newStage = null;
          nextRole = null;
        } else {
          // SCM: L1 chooses Business/CFO. Always go to L2 first.
          let goToBusiness = null;
          if (typeof options.goToBusinessApproval === 'boolean') {
            goToBusiness = options.goToBusinessApproval;
          } else if (options.goToBusinessApproval === 'yes' || options.goToBusinessApproval === 'true') {
            goToBusiness = true;
          } else if (options.goToBusinessApproval === 'no' || options.goToBusinessApproval === 'false') {
            goToBusiness = false;
          }
          if (goToBusiness === null) {
            throw new Error('Select Yes or No for Business / CFO Approval');
          }
          requireCfoApproval = goToBusiness ? 1 : 0;
          remarks = `${remarks.trim()} [${
            goToBusiness ? 'Go to Business: Yes � L2 ? CFO if available' : 'Go to Business: No � L2 ? SCM RFQ (skip CFO)'
          }]`;
          newStatus = PR_STATUS.PENDING_PR_MANAGER_APPROVAL;
          newStage = STAGE.PR_MANAGER_REVIEW;
          nextRole = 'PR Manager';
        }
      } else if (actingRole === 'PR Manager') {
        if (isInvoiceFlow) {
          // SASS / Online Purchase L2 Srivaths ? Mugesh invoice upload
          newStatus = PR_STATUS.AWAITING_INVOICE;
          newStage = STAGE.SASS_INVOICE_UPLOAD;
          nextRole = null;
          skipToScmRfq = false;
        } else {
        const wantCfo = pr.require_cfo_approval == null || Number(pr.require_cfo_approval) === 1;
        const [cfoRows] = await conn.query(
          `SELECT id, email, name FROM users WHERE role = 'CFO' AND is_active = 1 ORDER BY id ASC LIMIT 1`
        );
        const cfoUser = wantCfo ? cfoRows[0] || null : null;
        if (cfoUser) {
          newStatus = PR_STATUS.PENDING_CFO_APPROVAL;
          newStage = STAGE.CFO_REVIEW;
          nextRole = 'CFO';
        } else {
          // No ? skip CFO. Yes but no CFO user ? also skip to SCM RFQ.
          newStatus = PR_STATUS.APPROVED;
          newStage = null;
          nextRole = null;
          skipToScmRfq = pr.vendor_selection !== 'own';
          }
        }
      } else if (actingRole === 'CFO') {
        if (isNewJoiners) {
          // Mugesh approve → Reginold RFQ Entry (own-vendor path after RFQ)
          newStatus = PR_STATUS.APPROVED;
          newStage = null;
          nextRole = null;
          skipToScmRfq = false;
          remarks = `${remarks.trim()} [New Joiners Laptop — Mugesh approved → RFQ Entry ${NEW_JOINERS_RFQ_EMAIL}]`;
        } else if (isSass) {
          const l1WasSrivaths = await sassL1WasSrivaths(prId, conn);
          const l2Id = Number(preL2Assignee?.userId) || null;
          if (l1WasSrivaths || !l2Id) {
            newStatus = PR_STATUS.AWAITING_INVOICE;
            newStage = STAGE.SASS_INVOICE_UPLOAD;
            nextRole = null;
            skipToScmRfq = false;
            remarks = `${remarks.trim()} [Cloud Subscription → Mugesh Invoice Upload]`;
          } else {
            nextFunctionalApprover = await resolveSelectedApprovalUser(l2Id);
            newStatus = PR_STATUS.PENDING_HOD_APPROVAL;
            newStage = STAGE.HOD_REVIEW;
            nextRole = null;
            skipToScmRfq = false;
            remarks = `${remarks.trim()} [Cloud Subscription user approval → ${nextFunctionalApprover.name || nextFunctionalApprover.email}]`;
          }
        } else if (isInvoiceFlow) {
          // Online Purchase: Mugesh L1 approve → Srivaths L2, unless L2 already done
          const l2AlreadyDone = await hasApprovedStage(prId, STAGE.PR_MANAGER_REVIEW, conn);
          const l1WasSrivaths = false;
          if (l2AlreadyDone || l1WasSrivaths) {
            newStatus = PR_STATUS.AWAITING_INVOICE;
            newStage = STAGE.SASS_INVOICE_UPLOAD;
            nextRole = null;
            skipToScmRfq = false;
            remarks = l2AlreadyDone
              ? `${remarks.trim()} [${flowLabel} � Srivaths L2 already done � routed to invoice]`
              : `${remarks.trim()} [Cloud Subscription � L1 was Srivaths � L2 skipped]`;
          } else {
            newStatus = PR_STATUS.PENDING_PR_MANAGER_APPROVAL;
            newStage = STAGE.PR_MANAGER_REVIEW;
            nextRole = 'PR Manager';
            skipToScmRfq = false;
          }
        } else {
        // SCM path only (pre-RFQ): after CFO ? SCM RFQ queue
        newStatus = PR_STATUS.APPROVED;
        newStage = null;
        nextRole = null;
        }
      }
    } else if (action === 'reject') {
      newStatus = PR_STATUS.REJECTED;
    } else if (action === 'return' || action === 'rework') {
      const returnTo = options.returnTo || 'REQUESTER';
      // Admin / Super Admin may send back to any step (Edit PR, RFQ Entry, �);
      // managers without admin catalog stay limited to previous stages.
      const applyResult = await applySendBackToTarget(conn, pr, returnTo, remarks, user, {
        admin: canUseAdminSendBackCatalog(user),
      });
      await conn.query(
        `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
        [prId, roleConfig.stage, user.id, action, applyResult.remarksLine]
      );
      await conn.commit();
      const updatedPr = await getPurchaseRequestById(prId);
      queueSendBackNotifications(updatedPr, { ...applyResult, actorRole: actingRole });
      queueApproverActionConfirmationForUser(prId, user, action, {
        remarks: applyResult.remarksLine || remarks,
        approverRole: actingRole,
      });
      return updatedPr;
    } else {
      throw new Error('Invalid action');
    }

    await conn.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
      [prId, roleConfig.stage, user.id, action, remarks]
    );

    await conn.query(
      `UPDATE purchase_requests
       SET status = ?, current_stage = ?, require_cfo_approval = ?, approval_user_id = ?, updated_at = NOW()
       WHERE id = ?`,
      [
        newStatus,
        newStage,
        requireCfoApproval,
        nextFunctionalApprover?.id || pr.approval_user_id || null,
        prId,
      ]
    );

    // Close every pending PR approval task for this PR before creating the next stage.
    // Matching only by current user id/role left stale tasks (SSO duplicate users / prior
    // stage) so Mugesh/L1 still saw "Pending" after the PR moved to Srivaths (L2).
    await conn.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending' AND task_type = 'PR_APPROVAL'`,
      [prId]
    );

    if (nextFunctionalApprover && action === 'approve') {
      nextAssignee = await createSelectedUserApprovalTask(conn, prId, nextFunctionalApprover.id);
    } else if (nextRole === 'PR Manager' && action === 'approve') {
      if (isInvoiceFlow) {
        nextAssignee = await createSassL2ApprovalTask(
          conn,
          prId,
          pr.department_id,
          preL2Assignee
        );
      } else {
      const [reqRows] = await conn.query(
        `SELECT u.email FROM users u WHERE u.id = ?`,
        [pr.requester_id]
      );
      nextAssignee = await createL2ApprovalTask(
        conn,
        prId,
        reqRows[0]?.email || '',
        pr.department_id
      );
      }
    } else if (nextRole === 'CFO' && action === 'approve' && isNewJoiners) {
      nextAssignee = await createMugeshApprovalTaskForNewJoiners(conn, prId, pr.department_id);
    } else if (nextRole === 'CFO' && action === 'approve' && isInvoiceFlow) {
      nextAssignee = await createSassMugeshApprovalTask(
        conn,
        prId,
        pr.department_id,
        preMugeshAssignee
      );
    } else if (nextRole && action === 'approve') {
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + 1);
      // Prefer a particular active user for role-queued steps (e.g. CFO)
      const [roleUsers] = await conn.query(
        `SELECT id, email, name FROM users WHERE role = ? AND is_active = 1 ORDER BY id ASC LIMIT 1`,
        [nextRole]
      );
      const roleUser = roleUsers[0] || null;
      await conn.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'PR_APPROVAL', ?, ?, 'pending', ?)`,
        [prId, nextRole, roleUser?.id || null, dueDate.toISOString().split('T')[0]]
      );
      if (roleUser?.email) {
        nextAssignee = { email: roleUser.email, name: roleUser.name, userId: roleUser.id };
      }
    }

    const openSassInvoice =
      isInvoiceFlow &&
      action === 'approve' &&
      newStatus === PR_STATUS.AWAITING_INVOICE &&
      ((actingRole === 'PR Manager') ||
        (actingAsHod && sassRequesterIsMugesh) ||
        (actingAsHod && isSass) ||
        (actingRole === 'CFO') ||
        (actingAsHod && isOnline && newStatus === PR_STATUS.AWAITING_INVOICE));
    if (openSassInvoice) {
      // Defer PO/invoice shell creation until AFTER commit � holding locks while
      // inserting many rows caused Mugesh approve "Lock wait timeout exceeded".
      deferredOpenSassInvoice = true;
      deferredInvoiceRouteRemark = `Routed to Mugesh for invoice upload (SCM skipped � ${flowLabel})`;
      if (sassRequesterIsMugesh && actingAsHod) {
        deferredInvoiceRouteRemark =
          'Routed to Mugesh for invoice upload (Mugesh requester � L2/Mugesh approval skipped)';
      } else if (actingRole === 'CFO' && isSass) {
        deferredInvoiceRouteRemark =
          'Routed to Mugesh for invoice upload (L1 was Srivaths � L2 skipped)';
      }
      if (preMugeshAssignee) {
        nextAssignee = preMugeshAssignee;
      }
    }

    if (isFunctional && actingAsHod && action === 'approve' && skipToScmRfq) {
      await conn.query(
        `UPDATE rfq_configs SET requester_submitted_at = COALESCE(requester_submitted_at, NOW()), updated_at = NOW()
         WHERE pr_id = ?`,
        [prId]
      );
    }

    // Own vendor: Requester RFQ Entry immediately after HOD approval (Standard only)
    let rfqEntryRequester = null;
    let newJoinersRfqAssignee = null;
    if (isNewJoiners && actingRole === 'CFO' && action === 'approve') {
      newJoinersRfqAssignee = await createNewJoinersRfqEntryTask(
        conn,
        prId,
        pr.department_id,
        parseJoinerDetails(pr.joiner_details_json),
        preReginoldAssignee
      );
      rfqEntryRequester = {
        id: newJoinersRfqAssignee.userId,
        email: newJoinersRfqAssignee.email,
        name: newJoinersRfqAssignee.name,
        assignees: newJoinersRfqAssignee.assignees || [newJoinersRfqAssignee],
      };
    } else if (
      !isInvoiceFlow &&
      !isNewJoiners &&
      actingAsHod &&
      action === 'approve' &&
      !nextFunctionalApprover &&
      isItVendorSelection(pr.vendor_selection)
    ) {
      const itAssignee = await createNewJoinersRfqEntryTask(
        conn,
        prId,
        pr.department_id,
        null,
        preReginoldAssignee
      );
      rfqEntryRequester = {
        id: itAssignee.userId,
        email: itAssignee.email,
        name: itAssignee.name,
        assignees: itAssignee.assignees || [itAssignee],
      };
    } else if (
      !isFunctional &&
      !isInvoiceFlow &&
      !isNewJoiners &&
      actingAsHod &&
      action === 'approve' &&
      pr.vendor_selection === 'own'
    ) {
      const rfqDue = new Date();
      rfqDue.setDate(rfqDue.getDate() + 5);
      await conn.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'RFQ_ENTRY', 'Requester', ?, 'pending', ?)`,
        [prId, pr.requester_id, rfqDue.toISOString().split('T')[0]]
      );
      const [reqRows] = await conn.query(`SELECT id, email, name FROM users WHERE id = ?`, [
        pr.requester_id,
      ]);
      rfqEntryRequester = reqRows[0] || null;
    }

    // SCM vendor: after CFO pre-RFQ, or L2 skip-CFO → SCM Buyer RFQ Entry
    // New Joiners already got Reginold RFQ above — do not also queue SCM Buyer.
    let scmRfqBuyerEmails = [];
    if (
      (actingRole === 'CFO' || skipToScmRfq) &&
      action === 'approve' &&
      !isInvoiceFlow &&
      !isNewJoiners &&
      !isItVendorSelection(pr.vendor_selection)
    ) {
      const rfqDue = new Date();
      rfqDue.setDate(rfqDue.getDate() + 5);
      scmRfqBuyerEmails = await getScmBuyerNotifyEmails(conn);
      await conn.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'RFQ_ENTRY', 'SCM Buyer', ?, 'pending', ?)`,
        [prId, null, rfqDue.toISOString().split('T')[0]]
      );
    }

    await conn.commit();

    let sassInvoiceStageMeta = null;
    if (deferredOpenSassInvoice) {
      const invConn = await pool.getConnection();
      try {
        await invConn.beginTransaction();
        sassInvoiceStageMeta = await openSassInvoiceStage(invConn, pr, user, {
          createMugeshInvoiceTask: true,
          preMugeshAssignee,
        });
        nextAssignee = sassInvoiceStageMeta?.mugeshAssignee || nextAssignee || preMugeshAssignee;
        await invConn.query(
          `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
          [prId, STAGE.SASS_INVOICE_UPLOAD, user.id, 'routed', deferredInvoiceRouteRemark]
        );
        await invConn.commit();
      } catch (err) {
        await invConn.rollback();
        console.error(
          `openSassInvoiceStage after approve failed for PR ${prId}:`,
          err.message
        );
      } finally {
        invConn.release();
      }
    }

    const updatedPr = await getPurchaseRequestById(prId);

    const notifyWorkflowStepProgress = (nextStepLabel, completedStepLabel) => {
      if (action !== 'approve') return;

      const completed =
        completedStepLabel ||
        approvalStepDisplayLabel(actingAsHod, actingRole, isFunctional);

      const remarksClean =
        typeof remarks === 'string' ? remarks.replace(/\s*\[User Approval[^\]]*\]\s*/g, ' ').trim() : '';

      const progressOptions = {
        action: 'approve',
        actorRole: actingAsHod ? 'HOD Approver' : actingRole,
        actorName: user.name,
        completedStepLabel: completed,
        nextStepLabel,
        remarks: remarksClean,
      };

      queueRequesterStepProgressNotification(updatedPr, {
        ...progressOptions,
        requesterName: updatedPr.requester,
      });

      const fyiRecipients = [];
      const prIdNum = updatedPr.id || prId;
      const postRfq = String(updatedPr.status || '').toUpperCase().includes('RFQ');

      if (nextRole === 'PR Manager' && nextAssignee?.email) {
        fyiRecipients.push({
          email: nextAssignee.email,
          name: nextAssignee.name || 'L2 Manager',
          perspective: 'next_approver',
          actionUrl: buildActionUrl(prIdNum, 'approve', 'PR Manager', postRfq, false, false),
        });
      }

      if (actingAsHod && user.email) {
        fyiRecipients.push({
          email: user.email,
          name: user.name || 'L1 Manager',
          perspective: 'actor',
        });
      }

      if (actingRole === 'PR Manager' && user.email) {
        fyiRecipients.push({
          email: user.email,
          name: user.name || 'L2 Manager',
          perspective: 'actor',
        });
      }

      if (fyiRecipients.length) {
        queueStakeholderStepProgressNotifications(updatedPr, {
          ...progressOptions,
          fyiRecipients,
        });
      }

      if (actingRole === 'PR Manager' && action === 'approve') {
        const l1Progress = { ...progressOptions };
        const requesterId = updatedPr.requesterId;
        const departmentId = updatedPr.departmentId;
        setImmediate(() => {
          (async () => {
            try {
              const [reqRows] = await pool.query(`SELECT email FROM users WHERE id = ?`, [requesterId]);
              const hod = await resolveHodAssignment(reqRows[0]?.email, departmentId);
              if (!hod.hodEmail) return;
              queueStakeholderStepProgressNotifications(updatedPr, {
                ...l1Progress,
                fyiRecipients: [
                  {
                    email: hod.hodEmail,
                    name: hod.hodName || 'L1 Manager',
                    perspective: 'fyi',
                    actionUrl: buildActionUrl(prIdNum, 'approve', 'HOD Approver', postRfq, false, false),
                  },
                ],
              });
            } catch (err) {
              console.error('L1 step progress FYI failed:', err.message);
            }
          })();
        });
      }
    };

    if (nextFunctionalApprover && action === 'approve') {
      const { step, total } = approvalStepIndex(
        { ...pr, approval_user_id: nextFunctionalApprover.id },
        nextFunctionalApprover.id
      );
      const nextLabel = total > 1 ? `User Approval ${step} of ${total}` : 'User Approval';
      const wantQuotePack = isSass || (isFunctional && pr.vendor_selection === 'own');
      const nextApproverEmails = nextAssignee?.hodEmail || nextAssignee?.email
        ? [nextAssignee.hodEmail || nextAssignee.email]
        : undefined;
      const nextApproverName = nextAssignee?.hodName || nextAssignee?.name || undefined;
      // Pack load + SMTP must not block Approve
      setImmediate(() => {
        (async () => {
          let functionalMailExtras = {};
          if (wantQuotePack) {
            try {
              const { getRfqEmailPack } = await import('./rfqService.js');
              const pack = await getRfqEmailPack(updatedPr.id);
              functionalMailExtras = {
                rfqSummary: pack.rfqSummary,
                attachments: pack.attachments,
              };
            } catch (err) {
              console.warn('Quote pack for next-approver mail skipped:', err.message);
            }
          }
          queuePrApprovalPendingNotification(
            updatedPr,
            'HOD Approver',
            { name: updatedPr.requester, email: '' },
            updatedPr.departmentId,
            {
              approverEmails: nextApproverEmails,
              approverName: nextApproverName,
              stageLabel: nextLabel,
              roleDisplayName: 'Selected Approver',
              ...functionalMailExtras,
            }
          );
        })().catch((err) => console.error('Next functional approver mail failed:', err.message));
      });
      const { step: doneStep, total: doneTotal } = approvalStepIndex(pr, user.id);
      notifyWorkflowStepProgress(
        nextLabel,
        doneTotal > 1 ? `User Approval ${doneStep} of ${doneTotal}` : 'User Approval'
      );
    } else if (nextRole && action === 'approve') {
      const nextLabel =
        (isSass || isNewJoiners) && nextRole === 'CFO'
          ? 'Mugesh Approval'
          : isSass && nextRole === 'PR Manager'
            ? 'L2 Manager Approval'
            : nextRole === 'PR Manager'
              ? 'L2 Manager Approval'
              : `${nextRole} Approval`;
      const nextRoleEmails = nextAssignee?.email ? [nextAssignee.email] : undefined;
      const nextRoleName = nextAssignee?.name || undefined;
      setImmediate(() => {
        (async () => {
          let sassMailExtras = {};
          if (isSass) {
            try {
              const { getRfqEmailPack } = await import('./rfqService.js');
              const pack = await getRfqEmailPack(updatedPr.id);
              sassMailExtras = {
                rfqSummary: pack.rfqSummary,
                attachments: pack.attachments,
              };
            } catch (err) {
              console.warn('Cloud Subscription quote pack for approval mail skipped:', err.message);
            }
          }
          queuePrApprovalPendingNotification(
            updatedPr,
            nextRole,
            { name: updatedPr.requester, email: '' },
            updatedPr.departmentId,
            {
              approverEmails: nextRoleEmails,
              approverName: nextRoleName,
              stageLabel: nextLabel,
              roleDisplayName:
                (isSass || isNewJoiners) && nextRole === 'CFO'
                  ? 'Mugesh'
                  : isSass && nextRole === 'PR Manager'
                    ? 'L2 Manager'
                    : undefined,
              ...sassMailExtras,
            }
          );
        })().catch((err) => console.error('Next-role approval mail failed:', err.message));
      });
      notifyWorkflowStepProgress(nextLabel);
    } else if (rfqEntryRequester?.email) {
      // Particular requester(s) — RFQ entry step (one task/set per linked requester)
      const rfqAssignees =
        Array.isArray(rfqEntryRequester.assignees) && rfqEntryRequester.assignees.length
          ? rfqEntryRequester.assignees
          : [{ name: rfqEntryRequester.name, email: rfqEntryRequester.email }];
      const rfqEmails = rfqAssignees.map((a) => a.email).filter(Boolean);
      const rfqEntryTo = {
        name: rfqAssignees.map((a) => a.name).filter(Boolean).join(', ') || rfqEntryRequester.name,
        email: rfqEmails[0] || rfqEntryRequester.email,
      };
      setImmediate(() => {
        (async () => {
          let attachments = [];
          try {
            const { loadPrAttachmentsForMail } = await import('./prAttachmentService.js');
            attachments = await loadPrAttachmentsForMail(updatedPr.id);
          } catch (err) {
            console.warn('PR/FSD attachments for RFQ Entry mail skipped:', err.message);
          }
          queuePrApprovalPendingNotification(
            updatedPr,
            'Requester',
            rfqEntryTo,
            updatedPr.departmentId,
            {
              approverEmails: rfqEmails,
              approverName: rfqEntryTo.name,
              stageLabel:
                rfqEmails.length > 1
                  ? `RFQ Entry Required (${rfqEmails.length} sets)`
                  : 'RFQ Entry Required',
              attachments,
            }
          );
        })().catch((err) => console.error('RFQ Entry mail failed:', err.message));
      });
      notifyWorkflowStepProgress(
        isItVendorSelection(pr.vendor_selection) || isNewJoiners
          ? 'RFQ Entry (Reginold)'
          : 'RFQ Entry (Own Vendor)',
        isNewJoiners
          ? 'Mugesh Approval'
          : isItVendorSelection(pr.vendor_selection)
            ? 'User Approval'
            : 'L1 Manager Approval'
      );
    } else if ((actingRole === 'CFO' || skipToScmRfq) && action === 'approve' && !isSass) {
      // Functional Own (and any PR that already has quotation rounds) → SCM Buyer with files attached
      // SASS never notifies SCM — Mugesh uploads invoice on the same approval step
      const scmLabel =
        isFunctional && pr.vendor_selection === 'own' ? 'SCM Final RFQ' : 'SCM RFQ Entry';
      const scmBuyerEmails = scmRfqBuyerEmails.length ? scmRfqBuyerEmails : undefined;
      setImmediate(() => {
        (async () => {
          try {
            const { queuePostQuotationApprovalMail } = await import('./rfqService.js');
            await queuePostQuotationApprovalMail(updatedPr, 'SCM Buyer', {
              rfqEntry: true,
              stageLabel: scmLabel,
              approverEmails: scmBuyerEmails,
              approverName: 'SCM Buyer',
            });
          } catch (err) {
            console.warn('SCM Buyer RFQ mail pack failed, sending with PR docs only:', err.message);
            let attachments = [];
            try {
              const { loadPrAttachmentsForMail } = await import('./prAttachmentService.js');
              attachments = await loadPrAttachmentsForMail(updatedPr.id);
            } catch (attErr) {
              console.warn('PR/FSD attachments for SCM RFQ mail skipped:', attErr.message);
            }
            queuePrApprovalPendingNotification(
              updatedPr,
              'SCM Buyer',
              { name: updatedPr.requester, email: '' },
              updatedPr.departmentId,
              {
                rfqEntry: true,
                stageLabel: scmLabel,
                approverEmails: scmBuyerEmails,
                approverName: 'SCM Buyer',
                attachments,
              }
            );
          }
        })().catch((err) => console.error('SCM RFQ Entry mail failed:', err.message));
      });
      notifyWorkflowStepProgress(
        scmLabel,
        isFunctional ? 'User Approval (chain complete)' : `${actingRole} Approval`
      );
    } else if (
      isSass &&
      action === 'approve' &&
      updatedPr.status === PR_STATUS.AWAITING_INVOICE &&
      ((actingRole === 'PR Manager') ||
        (actingAsHod && sassRequesterIsMugesh) ||
        actingRole === 'CFO')
    ) {
      // Routed to Mugesh invoice upload (after Srivaths, after L1 when Mugesh is requester,
      // or after Mugesh when L1 was already Srivaths)
      queuePrApprovalPendingNotification(
        updatedPr,
        'CFO',
        { name: updatedPr.requester, email: '' },
        updatedPr.departmentId,
        {
          approverEmails: nextAssignee?.email
            ? [nextAssignee.email]
            : [SASS_MUGESH_EMAIL],
          approverName: nextAssignee?.name || SASS_MUGESH_NAME,
          stageLabel: 'Mugesh Invoice Upload',
          roleDisplayName: 'Mugesh',
        }
      );
      notifyWorkflowStepProgress(
        'Mugesh Invoice Upload',
        actingAsHod && sassRequesterIsMugesh
          ? 'User Approval'
          : actingRole === 'CFO'
            ? 'Mugesh Approval'
            : 'L2 Manager Approval'
      );
    } else if (isSass && actingRole === 'CFO' && action === 'approve') {
      notifyWorkflowStepProgress('L2 Manager Approval', 'Mugesh Approval');
    } else if (action === 'reject' || action === 'return' || action === 'rework') {
      // Particular requester � return / reject
      queuePostRfqActionNotification(updatedPr, actingRole, action, remarks, {
        name: updatedPr.requester,
      });
    }

    if (action === 'approve' || action === 'reject') {
      const sassApproverRole = isSass
        ? actingRole === 'CFO'
          ? 'Mugesh'
          : actingRole === 'PR Manager'
            ? 'L2 Manager (Srivaths)'
            : 'User Approver'
        : actingAsHod
          ? 'HOD Approver'
          : actingRole;
      // Always confirm to the person who just approved/rejected (incl. Cloud Subscription)
      queueApproverActionConfirmationForUser(updatedPr || prId, user, action, {
        remarks,
        approverRole: sassApproverRole,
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

/**
 * Mugesh Cloud Subscription invoice-upload task (after Srivaths approval).
 * Completes INVOICE_UPLOAD workflow task and marks PR APPROVED ? Accounts.
 */
export async function submitSassInvoiceUpload(user, prId, invoiceBody = {}) {
  const id = Number(prId);
  if (!id) throw new Error('PR id is required');
  if (!invoiceBody?.fileName || !invoiceBody?.fileData) {
    throw new Error('Invoice file is required');
  }

  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [id]);
  if (!prRows.length) throw new Error('PR not found');
  const pr = prRows[0];
  if (!isInvoiceFlowPr(pr)) {
    throw new Error('Not a Cloud Subscription or Online Purchase request');
  }
  if (pr.status !== PR_STATUS.AWAITING_INVOICE) {
    throw new Error(`PR is not awaiting invoice upload (current: ${pr.status})`);
  }

  const userEmail = String(user.email || '').toLowerCase().trim();
  const [taskRows] = await pool.query(
    `SELECT wt.id, wt.assigned_user_id, u.email AS assigned_email
     FROM workflow_tasks wt
     LEFT JOIN users u ON u.id = wt.assigned_user_id
     WHERE wt.pr_id = ? AND wt.task_type = 'INVOICE_UPLOAD' AND wt.status = 'pending'
     ORDER BY wt.id DESC LIMIT 1`,
    [id]
  );
  const task = taskRows[0];
  if (!task) throw new Error('No pending invoice upload task');
  const assignedEmail = String(task.assigned_email || '').toLowerCase().trim();
  const isAssignee =
    Number(task.assigned_user_id) === Number(user.id) ||
    (assignedEmail && userEmail && assignedEmail === userEmail) ||
    userEmail === 'mugesh.m@refex.co.in' ||
    user.role === 'Super Admin';
  if (!isAssignee) throw new Error('Invoice upload is assigned to Mugesh');

  const conn = await pool.getConnection();
  let uploadMeta = null;
  try {
    await conn.beginTransaction();
    const [invRows] = await conn.query(
      `SELECT i.id FROM invoices i
       JOIN purchase_orders po ON po.id = i.po_id
       WHERE po.pr_id = ?
       ORDER BY i.id DESC LIMIT 1`,
      [id]
    );
    let invoiceId = invRows[0]?.id || null;
    if (!invoiceId) {
      const opened = await openSassInvoiceStage(conn, pr, user, { createMugeshInvoiceTask: false });
      invoiceId = opened.invoiceId;
    }
    uploadMeta = await applySassMugeshInvoiceUpload(conn, invoiceId, user, {
      ...invoiceBody,
      remarks: invoiceBody.remarks || 'Invoice uploaded by Mugesh',
    });
    await conn.query(
      `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND task_type = 'INVOICE_UPLOAD' AND status = 'pending'`,
      [id]
    );
    await conn.query(
      `UPDATE purchase_requests
       SET status = ?, current_stage = NULL, updated_at = NOW()
       WHERE id = ?`,
      [PR_STATUS.APPROVED, id]
    );
    await conn.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
      [
        id,
        STAGE.SASS_INVOICE_UPLOAD,
        user.id,
        'submitted',
        'Invoice uploaded by Mugesh � completed, routed to Accounts (SCM skipped)',
      ]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const updatedPr = await getPurchaseRequestById(id);
  try {
    const { pr: notifyPr, recipients, to, cc } = await resolveSassInvoiceUploadedRecipients(id);
    const attachments = [];
    if (uploadMeta?.buffer?.length) {
      attachments.push({
        filename: uploadMeta.fileName || 'invoice.pdf',
        content: uploadMeta.buffer,
      });
    }
    if (notifyPr && (to?.email || recipients.length)) {
      queueSassInvoiceUploadedNotification({
        pr: {
          ...notifyPr,
          title: notifyPr.title || updatedPr.title,
          currency: notifyPr.currency || updatedPr.currency || 'INR',
          totalAmount: notifyPr.totalAmount ?? updatedPr.totalAmount,
          requesterName:
            notifyPr.requesterName || updatedPr.requester || updatedPr.requesterName,
        },
        invoice: {
          invoiceNumber: uploadMeta?.invoiceNumber,
          invoiceFileName: uploadMeta?.fileName,
          invoiceGrandTotal: uploadMeta?.grandTotal ?? updatedPr.totalAmount,
        },
        to,
        cc,
        recipients,
        uploaderName: user?.name || SASS_MUGESH_NAME,
        requesterName:
          notifyPr.requesterName || updatedPr.requester || updatedPr.requesterName,
        attachments,
      });
    }
  } catch (mailErr) {
    console.warn('Cloud Subscription Mugesh invoice mail failed:', mailErr.message);
  }

  // Activate recurring Cloud Subscription (if configured on this PR)
  try {
    const { activateCloudSubscriptionForPr } = await import('./cloudSubscriptionService.js');
    await activateCloudSubscriptionForPr(id);
  } catch (subErr) {
    console.warn('Cloud Subscription activation skipped:', subErr.message);
  }

  // Confirmation to Mugesh (the person who uploaded / completed this step)
  queueApproverActionConfirmationForUser(updatedPr || id, user, 'submitted', {
    remarks: invoiceBody.remarks || 'Invoice uploaded � Cloud Subscription completed',
    approverRole: 'Mugesh',
  });

  return updatedPr;
}

export async function updateJoinerDetails(user, prId, body = {}) {
  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');
  const pr = prRows[0];
  if (!isNewJoinersLaptopPr(pr)) {
    throw new Error('Joiner details are only for New Joiners Laptop Purchase');
  }
  const isOwner = Number(pr.requester_id) === Number(user.id);
  const isHrEditor = user.role === 'HR';
  const isRfqEditor = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'].includes(user.role);
  if (!isOwner && !isRfqEditor && !isHrEditor) throw new Error('Unauthorized');
  if (!isOwner && user.role === 'Requester') {
    const email = String(user.email || '').trim().toLowerCase();
    const [tasks] = await pool.query(
      `SELECT wt.id
       FROM workflow_tasks wt
       LEFT JOIN users au ON au.id = wt.assigned_user_id
       WHERE wt.pr_id = ?
         AND wt.task_type = 'RFQ_ENTRY'
         AND wt.assigned_role = 'Requester'
         AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         )
       LIMIT 1`,
      [prId, user.id, email, email]
    );
    if (!tasks.length) throw new Error('Unauthorized');
  }
  const rawList = Array.isArray(body)
    ? body
    : body.joinerDetails || body.joiner_details || body.joiners || [];
  const savedJoiners = stampJoinerCreator(rawList, user);
  const linkedIds = [
    ...new Set(
      savedJoiners
        .map((j) => Number(j.linkedRequesterId || 0))
        .filter((id) => id > 0)
    ),
  ];
  const requesterLabelById = {};
  if (linkedIds.length) {
    const [uRows] = await pool.query(
      `SELECT id, name FROM users WHERE id IN (${linkedIds.map(() => '?').join(',')})`,
      linkedIds
    );
    for (const u of uRows) requesterLabelById[u.id] = u.name;
  }
  // One RFQ line per device type (or per linked-requester set when multiple)
  const purchaseLines = lineItemsFromNewPurchaseJoiners(savedJoiners, requesterLabelById);
  const newPurchaseCount = savedJoiners.filter((j) => {
    const status = String(j.inventoryStatus || '').trim().toLowerCase();
    if (status === 'from_inventory') return false;
    return status === 'new_purchase' || !status;
  }).length;
  const inventoryCount = savedJoiners.filter(
    (j) => String(j.inventoryStatus || '').toLowerCase() === 'from_inventory'
  ).length;
  const conn = await pool.getConnection();
  let rfqTasksSynced = { created: 0, assignees: [] };
  try {
    await conn.beginTransaction();
    await saveJoinerDetails(conn, prId, savedJoiners);
    await conn.query('DELETE FROM pr_line_items WHERE pr_id = ?', [prId]);
    for (const item of purchaseLines) {
      await insertPrLineItem(conn, prId, item);
    }
    const total = purchaseLines.reduce(
      (sum, item) => sum + Number(item.quantity || 0) * Number(item.unitCost || 0),
      0
    );
    await conn.query(`UPDATE purchase_requests SET total_amount = ?, updated_at = NOW() WHERE id = ?`, [
      total,
      prId,
    ]);
    rfqTasksSynced = await syncNewJoinersRfqEntryTasks(
      conn,
      prId,
      pr.department_id,
      savedJoiners
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const updated = await getPurchaseRequestById(prId);
  return {
    joinerDetails: updated?.joinerDetails || savedJoiners,
    lineItems: updated?.lineItems || purchaseLines,
    newPurchaseCount,
    inventoryCount,
    laptopQty: purchaseLines.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    rfqEntryTasksCreated: rfqTasksSynced.created,
    rfqEntryAssignees: rfqTasksSynced.assignees,
  };
}

/** RFQ Entry: edit PR line item name / category (keeps qty & cost). */
export async function updatePrLineItemFields(user, prId, body = {}) {
  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');
  const pr = prRows[0];
  const isOwner = Number(pr.requester_id) === Number(user.id);
  const isRfqEditor = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'].includes(user.role);
  if (!isOwner && !isRfqEditor) throw new Error('Unauthorized');
  if (!isOwner && user.role === 'Requester') {
    const email = String(user.email || '').trim().toLowerCase();
    const [tasks] = await pool.query(
      `SELECT wt.id
       FROM workflow_tasks wt
       LEFT JOIN users au ON au.id = wt.assigned_user_id
       WHERE wt.pr_id = ?
         AND wt.task_type = 'RFQ_ENTRY'
         AND wt.assigned_role = 'Requester'
         AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         )
       LIMIT 1`,
      [prId, user.id, email, email]
    );
    if (!tasks.length) throw new Error('Unauthorized');
  }

  const items = Array.isArray(body.lineItems) ? body.lineItems : Array.isArray(body) ? body : [];
  if (!items.length) throw new Error('No line items to update');

  for (const item of items) {
    const id = Number(item.id || item.lineItemId || 0);
    if (!id) continue;
    const [owned] = await pool.query(
      `SELECT id FROM pr_line_items WHERE id = ? AND pr_id = ? LIMIT 1`,
      [id, prId]
    );
    if (!owned.length) throw new Error(`Line item #${id} not found on this PR`);

    const itemName = String(item.itemName || item.item_name || item.item || '').trim();
    const description = String(
      item.description || itemName || item.itemName || item.item_name || ''
    ).trim();
    const category = String(item.category || '').trim();
    if (!itemName && !description && !category) {
      throw new Error('Enter item name or category');
    }

    const nameVal = itemName || description;
    const descVal = description || itemName;
    try {
      await pool.query(
        `UPDATE pr_line_items
         SET item_name = COALESCE(?, item_name),
             description = COALESCE(?, description),
             category = COALESCE(?, category)
         WHERE id = ? AND pr_id = ?`,
        [
          nameVal || null,
          descVal || null,
          category || null,
          id,
          prId,
        ]
      );
    } catch (err) {
      if (err?.code === 'ER_BAD_FIELD_ERROR' && String(err.message || '').includes('item_name')) {
        await pool.query(
          `UPDATE pr_line_items SET description = COALESCE(?, description), category = COALESCE(?, category)
           WHERE id = ? AND pr_id = ?`,
          [descVal || null, category || null, id, prId]
        );
      } else {
        throw err;
      }
    }
  }

  const updated = await getPurchaseRequestById(prId);
  return { lineItems: updated?.lineItems || [] };
}

export async function updatePrBillingDelivery(user, prId, body = {}) {
  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');
  const pr = prRows[0];
  const isOwner = Number(pr.requester_id) === Number(user.id);
  const isRfqEditor = ['SCM Buyer', 'SCM Manager', 'Super Admin'].includes(user.role);
  const isRfqAgent =
    !isOwner &&
    !isRfqEditor &&
    user.role === 'Requester' &&
    (await userHasRequesterRfqEntryAssignment(user, prId));
  if (!isOwner && !isRfqEditor && !isRfqAgent) throw new Error('Unauthorized');

  const extras = parseRequisitionExtras(body, {
    deliveryPoc: pr.delivery_poc,
    placeOfDelivery: pr.place_of_delivery,
    billingAddress: pr.billing_address,
    expectedDeliveryTimeline: pr.expected_delivery_timeline,
    paymentTerms: pr.payment_terms,
    deliveryPocEmail: pr.delivery_poc_email,
    deliveryPocPhone: pr.delivery_poc_phone,
    projectManagerHo: pr.project_manager_ho,
    projectManagerContact: pr.project_manager_contact,
    projectManagerEmail: pr.project_manager_email,
    scopeOfWork: pr.scope_of_work,
  });
  const billing = await resolvePrBilling(pr.entity_id, body, pr);

  await pool.query(
    `UPDATE purchase_requests
     SET billing_location_id = ?, billing_location = ?, billing_gst_no = ?, billing_address = ?,
         delivery_poc = ?, place_of_delivery = ?, expected_delivery_timeline = ?, payment_terms = ?,
         delivery_poc_email = ?, delivery_poc_phone = ?,
         project_manager_ho = ?, project_manager_contact = ?, project_manager_email = ?,
         scope_of_work = ?,
         updated_at = NOW()
     WHERE id = ?`,
    [
      billing.billingLocationId,
      billing.billingLocation || null,
      billing.billingGstNo || null,
      extras.billingAddress || null,
      extras.deliveryPoc || null,
      extras.placeOfDelivery || null,
      extras.expectedDeliveryTimeline || null,
      extras.paymentTerms || null,
      extras.deliveryPocEmail || null,
      extras.deliveryPocPhone || null,
      extras.projectManagerHo || null,
      extras.projectManagerContact || null,
      extras.projectManagerEmail || null,
      extras.scopeOfWork || null,
      prId,
    ]
  );
  return getPurchaseRequestById(prId);
}

export async function updatePurchaseRequest(user, prId, body, conn = null, options = {}) {
  const [prRows] = await pool.query(
    'SELECT * FROM purchase_requests WHERE id = ? AND requester_id = ?',
    [prId, user.id]
  );
  if (!prRows.length) throw new Error('PR not found');

  const pr = prRows[0];
  const requesterEditable = new Set([
    PR_STATUS.DRAFT,
    PR_STATUS.RETURNED,
    PR_STATUS.PENDING_HOD_APPROVAL,
    PR_STATUS.PENDING_PR_MANAGER_APPROVAL,
    PR_STATUS.PENDING_CFO_APPROVAL,
  ]);
  // HR may update New Joiners roster anytime (incl. after RFQ approval) — does not restart workflow
  const hrMayEditNewJoinersAnytime =
    user.role === 'HR' &&
    isNewJoinersLaptopPr(pr) &&
    pr.status !== PR_STATUS.REJECTED &&
    String(pr.status || '').toUpperCase() !== 'CANCELLED';
  if (!requesterEditable.has(pr.status) && !hrMayEditNewJoinersAnytime) {
    throw new Error('This PR can no longer be edited. Ask an approver to send it back if changes are needed.');
  }

  const {
    title,
    requestType,
    purchaseType,
    department,
    entityId,
    priority,
    justification,
    requiredDate,
    vendorSelection,
    currency,
    lineItems = [],
    attachments = [],
    workStartDate,
    workEndDate,
  } = body;
  const extras = parseRequisitionExtras(body, {
    deliveryPoc: pr.delivery_poc,
    placeOfDelivery: pr.place_of_delivery,
    billingAddress: pr.billing_address,
    expectedDeliveryTimeline: pr.expected_delivery_timeline,
    paymentTerms: pr.payment_terms,
    projectDetail: pr.project_detail,
    specialNotes: pr.special_notes,
    deliveryPocEmail: pr.delivery_poc_email,
    deliveryPocPhone: pr.delivery_poc_phone,
    projectManagerHo: pr.project_manager_ho,
    projectManagerContact: pr.project_manager_contact,
    projectManagerEmail: pr.project_manager_email,
  });
  const requestCategory = normalizeRequestCategory(
    body.requestCategory ?? body.request_category ?? pr.request_category
  );

  const isDraftLike = pr.status === PR_STATUS.DRAFT || pr.status === PR_STATUS.RETURNED;
  let nextDepartmentId = await resolveDepartmentIdForSave(department, user.id, {
    requireNamed: !isDraftLike,
  }).catch((err) => {
    if (isDraftLike && pr.department_id) return pr.department_id;
    throw err;
  });
  if (isDraftLike && !String(department || '').trim() && pr.department_id) {
    nextDepartmentId = pr.department_id;
  }

  let nextEntityId = pr.entity_id;
  if (entityId !== undefined && entityId !== null && entityId !== '') {
    nextEntityId = Number(entityId) || null;
  }

  const joinerDetailsInput = body.joinerDetails || body.joiner_details || body.joiners;
  const hasJoinerPayload = joinerDetailsInput !== undefined;
  const forceNewJoinersUpdate =
    String(user?.role || '') === 'HR' ||
    isNewJoinersLaptopType(purchaseType || pr.purchase_type) ||
    (hasJoinerPayload &&
      parseJoinerDetails(joinerDetailsInput).some((j) => j.firstName || j.lastName)) ||
    /new\s*joiners?\s*laptop/i.test(String(title || pr.title || ''));
  let nextJoiners = null;
  if (hasJoinerPayload) {
    nextJoiners = stampJoinerCreator(joinerDetailsInput, user);
  } else if (forceNewJoinersUpdate) {
    nextJoiners = parseJoinerDetails(pr.joiner_details_json);
  }
  if (forceNewJoinersUpdate && nextJoiners && !isDraftLike && hasJoinerPayload) {
    nextJoiners = assertJoinerDetailsForSubmit(nextJoiners, user);
  }

  // New Joiners: catalogue line items are optional — roster becomes Laptop × qty on save
  if (
    !lineItems.length &&
    !forceNewJoinersUpdate &&
    pr.status !== PR_STATUS.DRAFT &&
    pr.status !== PR_STATUS.RETURNED
  ) {
    throw new Error('At least one line item is required');
  }
  if (forceNewJoinersUpdate && hasJoinerPayload && !(nextJoiners || []).length && !isDraftLike) {
    throw new Error('Add at least one new joiner (line items are created from the roster)');
  }

  let effectiveUpdateLineItems = Array.isArray(lineItems) ? lineItems : [];
  if (forceNewJoinersUpdate && nextJoiners?.length) {
    effectiveUpdateLineItems = lineItemsFromJoiners(nextJoiners, effectiveUpdateLineItems);
  }

  const totalAmount = lineItemsEstimatedTotal(
    forceNewJoinersUpdate && nextJoiners?.length ? effectiveUpdateLineItems : lineItems
  );
  const joinerCountForTitle = nextJoiners
    ? nextJoiners.filter((j) => j.firstName || j.lastName).length || nextJoiners.length
    : 0;
  const prTitle = forceNewJoinersUpdate
    ? `New Joiners Laptop Purchase (${joinerCountForTitle || 1})`
    : title || lineItems[0]?.description || `${requestType || pr.request_type} Request`;
  const { prFlow, vendorMode, approvalUserId, approvalUserIds } = resolveFlowAndVendor(body, pr);
  const needsSelectedApprover =
    prFlow === 'functional' ||
    isSassPurchaseType(purchaseType || pr.purchase_type) ||
    forceNewJoinersUpdate ||
    isNewJoinersLaptopType(purchaseType || pr.purchase_type);
  if (needsSelectedApprover && approvalUserIds.length) {
    await resolveSelectedApprovalUsers(approvalUserIds, pr.requester_id);
  }
  const currentPendingId = Number(pr.approval_user_id) || null;
  const nextCurrentApproverId =
    needsSelectedApprover && currentPendingId && approvalUserIds.includes(currentPendingId)
      ? currentPendingId
      : approvalUserId;
  let normalizedPurchaseType = purchaseType
    ? normalizePurchaseType(purchaseType)
    : normalizePurchaseType(pr.purchase_type);
  if (forceNewJoinersUpdate) normalizedPurchaseType = 'new_joiners_laptop';
  const normalizedCurrency = normalizeCurrency(currency ?? pr.currency);
  const billing = await resolvePrBilling(nextEntityId, body, pr);
  const workStart =
    normalizedPurchaseType === 'work_order'
      ? String(workStartDate || body.work_start_date || '').trim().slice(0, 10) || null
      : null;
  const workEnd =
    normalizedPurchaseType === 'work_order'
      ? String(workEndDate || body.work_end_date || '').trim().slice(0, 10) || null
      : null;
  if (!isDraftLike && normalizedPurchaseType === 'work_order') {
    if (!workStart) throw new Error('Work start date is required for Work Order');
    if (!workEnd) throw new Error('Work end date is required for Work Order');
    if (workEnd < workStart) throw new Error('Work end date must be on or after the start date');
  }

  // Draft: never wipe existing line items with an accidental empty payload (autosave / race).
  // New Joiners: always refresh lines from joiner roster when we have joiners.
  const shouldReplaceLineItems =
    (forceNewJoinersUpdate && nextJoiners?.length > 0) ||
    !isDraftLike ||
    (Array.isArray(lineItems) && lineItems.length > 0);
  const linesForReplace =
    forceNewJoinersUpdate && nextJoiners?.length
      ? effectiveUpdateLineItems
      : lineItems;
  const nextTotalAmount = shouldReplaceLineItems
    ? totalAmount
    : Number(pr.total_amount) || 0;
  const nextTitle = forceNewJoinersUpdate
    ? prTitle
    : title ||
      (shouldReplaceLineItems ? lineItems[0]?.description : null) ||
      pr.title ||
      `${requestType || pr.request_type} Request`;
  const nextVendorMode = forceNewJoinersUpdate ? 'own' : vendorMode;
  const nextPrFlow = forceNewJoinersUpdate ? 'standard' : prFlow;

  const run = async (db) => {
    await db.query(
      `UPDATE purchase_requests
       SET title = ?, request_type = ?, purchase_type = ?, department_id = ?, entity_id = ?, priority = ?, justification = ?,
           required_date = ?, currency = ?, total_amount = ?, vendor_selection = ?, pr_flow = ?, approval_user_id = ?, approval_user_ids = ?,
           billing_location_id = ?, billing_location = ?, billing_gst_no = ?, billing_address = ?,
           delivery_poc = ?, place_of_delivery = ?, expected_delivery_timeline = ?, payment_terms = ?,
           request_category = ?, project_detail = ?, special_notes = ?, scope_of_work = ?,
           delivery_poc_email = ?, delivery_poc_phone = ?,
           project_manager_ho = ?, project_manager_contact = ?, project_manager_email = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        nextTitle,
        requestType || pr.request_type,
        normalizedPurchaseType,
        nextDepartmentId,
        nextEntityId,
        priority || pr.priority,
        justification,
        requiredDate || null,
        normalizedCurrency,
        nextTotalAmount,
        nextVendorMode,
        nextPrFlow,
        nextCurrentApproverId,
        approvalUserIds.length ? JSON.stringify(approvalUserIds) : null,
        billing.billingLocationId,
        billing.billingLocation || null,
        billing.billingGstNo || null,
        extras.billingAddress || null,
        extras.deliveryPoc || null,
        extras.placeOfDelivery || null,
        extras.expectedDeliveryTimeline || null,
        extras.paymentTerms || null,
        requestCategory || null,
        extras.projectDetail || null,
        extras.specialNotes || null,
        extras.scopeOfWork || null,
        extras.deliveryPocEmail || null,
        extras.deliveryPocPhone || null,
        extras.projectManagerHo || null,
        extras.projectManagerContact || null,
        extras.projectManagerEmail || null,
        prId,
      ]
    );

    if (nextPrFlow === 'functional' && nextCurrentApproverId && pr.status === PR_STATUS.PENDING_HOD_APPROVAL) {
      await db.query(
        `UPDATE workflow_tasks
         SET assigned_user_id = ?
         WHERE pr_id = ? AND task_type = 'PR_APPROVAL' AND status = 'pending'`,
        [nextCurrentApproverId, prId]
      );
    }

    if (hasJoinerPayload || (forceNewJoinersUpdate && nextJoiners)) {
      await saveJoinerDetails(db, prId, nextJoiners || []);
    }

    if (shouldReplaceLineItems) {
      await db.query('DELETE FROM pr_line_items WHERE pr_id = ?', [prId]);
      for (const item of linesForReplace) {
        await insertPrLineItem(db, prId, item);
      }
    }

    if (attachments.length) {
      await savePrAttachments(prId, user.id, attachments, db);
    }

    try {
      await db.query(
        `UPDATE purchase_requests SET work_start_date = ?, work_end_date = ?, updated_at = NOW() WHERE id = ?`,
        [workStart, workEnd, prId]
      );
    } catch (err) {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    await persistPoCreationBy(
      db,
      prId,
      resolvePoCreationBy(body, {
        prFlow: nextPrFlow,
        purchaseType: normalizedPurchaseType,
        existing: pr.po_creation_by,
      })
    );

    if (normalizedPurchaseType === 'sass') {
      const { normalizeSubscriptionMode, normalizeBillingFrequency, upsertPendingCloudSubscription } =
        await import('./cloudSubscriptionService.js');
      const mode =
        normalizeSubscriptionMode(body.sassSubscriptionMode || body.subscriptionMode) ||
        normalizeSubscriptionMode(pr.sass_subscription_mode) ||
        'one_time';
      let frequency = null;
      let startDate = null;
      if (mode === 'recurring') {
        frequency =
          normalizeBillingFrequency(body.sassBillingFrequency || body.billingFrequency) ||
          normalizeBillingFrequency(pr.sass_billing_frequency);
        startDate =
          String(body.sassSubscriptionStartDate || body.subscriptionStartDate || '')
            .trim()
            .slice(0, 10) ||
          (pr.sass_subscription_start_date
            ? String(pr.sass_subscription_start_date).slice(0, 10)
            : null);
      }
      try {
        await db.query(
          `UPDATE purchase_requests
           SET sass_subscription_mode = ?, sass_billing_frequency = ?, sass_subscription_start_date = ?
           WHERE id = ?`,
          [mode, frequency, startDate, prId]
        );
      } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
      }
      if (mode === 'recurring' && frequency && startDate) {
        await upsertPendingCloudSubscription(
          db,
          {
            id: prId,
            requester_id: pr.requester_id,
            title: nextTitle,
            vendor_name: pr.vendor_name,
            vendor_id: pr.vendor_id,
          },
          {
            subscriptionMode: mode,
            billingFrequency: frequency,
            subscriptionStartDate: startDate,
            title: nextTitle,
            vendorName: pr.vendor_name,
            vendorId: pr.vendor_id,
          }
        );
      }
    }
  };

  if (conn) {
    await run(conn);
  } else {
    const ownConn = await pool.getConnection();
    try {
      await ownConn.beginTransaction();
      await run(ownConn);
      await ownConn.commit();
    } catch (err) {
      await ownConn.rollback();
      throw err;
    } finally {
      ownConn.release();
    }
  }

  // Skip when caller (e.g. resubmit) will persist RFQ once with markSubmitted � avoids double delete/recreate + BLOB I/O.
  if (
    !options.skipRfqPersist &&
    (prFlow === 'functional' || isSassPurchaseType(purchaseType || pr.purchase_type)) &&
    vendorMode === 'own' &&
    (body.rfqVendors || body.rfq_vendors)
  ) {
    await persistFunctionalOwnRfq(user, prId, body, {
      markSubmitted: pr.status !== PR_STATUS.DRAFT,
    });
  }

  return getPurchaseRequestById(prId);
}

/**
 * Post-RFQ / admin edit of any PR header + line items (not limited to draft/returned).
 * Used from RFQ Approval detail so approvers can correct PR details before decision.
 */
export async function adminUpdatePurchaseRequest(user, prId, body = {}) {
  const allowed = [
    'Super Admin',
    'SCM Manager',
    'SCM Buyer',
    'HOD Approver',
    'PR Manager',
    'CFO',
    'Requester',
  ];
  const allowedByRole = allowed.includes(user.role) || isSuperAdmin(user.role);
  if (!allowedByRole) {
    const codes = await getUserPermissionCodes(user.id, user.role);
    const ok = [
      'nav.rfq_approval',
      'nav.track_pr',
      'nav.tasks',
      'nav.pr_manager_dashboard',
      'nav.rfq_entry',
      'nav.scm_rfq_entry',
    ].some((c) => codes.includes(c));
    if (!ok) throw new Error('Unauthorized');
  }

  const [prRows] = await pool.query('SELECT * FROM purchase_requests WHERE id = ?', [prId]);
  if (!prRows.length) throw new Error('PR not found');
  const pr = prRows[0];
  if (user.role === 'Requester' && Number(pr.requester_id) !== Number(user.id) && !isSuperAdmin(user.role)) {
    throw new Error('Unauthorized');
  }

  const {
    title,
    requestType,
    purchaseType,
    department,
    entityId,
    priority,
    justification,
    requiredDate,
    vendorSelection,
    currency,
    lineItems = [],
    workStartDate,
    workEndDate,
  } = body;
  const extras = parseRequisitionExtras(body, {
    deliveryPoc: pr.delivery_poc,
    placeOfDelivery: pr.place_of_delivery,
    billingAddress: pr.billing_address,
    expectedDeliveryTimeline: pr.expected_delivery_timeline,
    paymentTerms: pr.payment_terms,
    projectDetail: pr.project_detail,
    specialNotes: pr.special_notes,
    deliveryPocEmail: pr.delivery_poc_email,
    deliveryPocPhone: pr.delivery_poc_phone,
    projectManagerHo: pr.project_manager_ho,
    projectManagerContact: pr.project_manager_contact,
    projectManagerEmail: pr.project_manager_email,
  });
  const requestCategory = normalizeRequestCategory(
    body.requestCategory ?? body.request_category ?? pr.request_category
  );

  const joinerDetailsInputAdmin = body.joinerDetails || body.joiner_details || body.joiners;
  const hasJoinerPayloadAdmin = joinerDetailsInputAdmin !== undefined;
  const forceNewJoinersAdmin =
    String(user?.role || '') === 'HR' ||
    isNewJoinersLaptopType(purchaseType || pr.purchase_type) ||
    (hasJoinerPayloadAdmin &&
      parseJoinerDetails(joinerDetailsInputAdmin).some((j) => j.firstName || j.lastName)) ||
    /new\s*joiners?\s*laptop/i.test(String(title || pr.title || ''));
  let nextJoinersAdmin = hasJoinerPayloadAdmin
    ? stampJoinerCreator(joinerDetailsInputAdmin, user)
    : forceNewJoinersAdmin
      ? parseJoinerDetails(pr.joiner_details_json)
      : null;
  let effectiveAdminLineItems = Array.isArray(lineItems) ? lineItems : [];
  if (forceNewJoinersAdmin && nextJoinersAdmin?.length) {
    effectiveAdminLineItems = lineItemsFromJoiners(nextJoinersAdmin, effectiveAdminLineItems);
  }
  if (!effectiveAdminLineItems.length && !forceNewJoinersAdmin) {
    throw new Error('At least one line item is required');
  }
  if (forceNewJoinersAdmin && !(nextJoinersAdmin || []).length) {
    throw new Error('Add at least one new joiner (line items are created from the roster)');
  }

  let departmentId = pr.department_id;
  if (department) {
    const [deptRows] = await pool.query('SELECT id FROM departments WHERE name = ? LIMIT 1', [
      department,
    ]);
    if (!deptRows.length) throw new Error('Invalid department');
    departmentId = deptRows[0].id;
  } else if (!departmentId) {
    throw new Error('Department is required');
  }

  let nextEntityId = pr.entity_id;
  if (entityId !== undefined && entityId !== null && entityId !== '') {
    nextEntityId = Number(entityId) || null;
  }

  const totalAmount = lineItemsEstimatedTotal(effectiveAdminLineItems);
  const joinerCountAdmin = nextJoinersAdmin
    ? nextJoinersAdmin.filter((j) => j.firstName || j.lastName).length || nextJoinersAdmin.length
    : 0;
  const prTitle = forceNewJoinersAdmin
    ? `New Joiners Laptop Purchase (${joinerCountAdmin || 1})`
    : title || effectiveAdminLineItems[0]?.description || `${requestType || pr.request_type} Request`;
  const { prFlow, vendorMode, approvalUserId, approvalUserIds } = resolveFlowAndVendor(body, pr);
  const needsSelectedApprover =
    prFlow === 'functional' ||
    isSassPurchaseType(purchaseType || pr.purchase_type) ||
    forceNewJoinersAdmin ||
    isNewJoinersLaptopType(purchaseType || pr.purchase_type);
  if (needsSelectedApprover && approvalUserIds.length) {
    await resolveSelectedApprovalUsers(approvalUserIds, pr.requester_id);
  }
  const currentPendingId = Number(pr.approval_user_id) || null;
  const nextCurrentApproverId =
    needsSelectedApprover && currentPendingId && approvalUserIds.includes(currentPendingId)
      ? currentPendingId
      : approvalUserId;
  let normalizedPurchaseType = purchaseType
    ? normalizePurchaseType(purchaseType)
    : normalizePurchaseType(pr.purchase_type);
  if (forceNewJoinersAdmin) normalizedPurchaseType = 'new_joiners_laptop';
  const nextVendorModeAdmin = forceNewJoinersAdmin ? 'own' : vendorMode;
  const nextPrFlowAdmin = forceNewJoinersAdmin ? 'standard' : prFlow;
  const normalizedCurrency = normalizeCurrency(currency ?? pr.currency);
  const billing = await resolvePrBilling(nextEntityId, body, pr);
  const workStart =
    normalizedPurchaseType === 'work_order'
      ? String(workStartDate || body.work_start_date || '').trim().slice(0, 10) || null
      : null;
  const workEnd =
    normalizedPurchaseType === 'work_order'
      ? String(workEndDate || body.work_end_date || '').trim().slice(0, 10) || null
      : null;
  const isSassUpdate = isSassPurchaseType(normalizedPurchaseType);
  const sassVendor =
    isSassUpdate &&
    (body.vendorId != null ||
      body.vendorName ||
      body.sassVendorId ||
      body.rfqRecommendedVendorEmail ||
      body.rfqRecommendedVendorName ||
      body.rfqVendors ||
      body.rfq_vendors)
      ? await resolveSassVendorFromBody(body)
      : isSassUpdate
        ? {
            vendorId: pr.vendor_id || null,
            vendorName: pr.vendor_name || '',
            vendorEmail: pr.vendor_email || '',
          }
        : null;
  if (isSassUpdate && body.submit && !sassVendor?.vendorName) {
    throw new Error('Add vendors, enter quotes, and pick one recommended vendor for Cloud Subscription');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query(
      `UPDATE purchase_requests
       SET title = ?, request_type = ?, purchase_type = ?, department_id = ?, entity_id = ?,
           priority = ?, justification = ?, required_date = ?, currency = ?, total_amount = ?,
           vendor_selection = ?, pr_flow = ?, approval_user_id = ?, approval_user_ids = ?,
           billing_location_id = ?, billing_location = ?, billing_gst_no = ?, billing_address = ?,
           delivery_poc = ?, place_of_delivery = ?, expected_delivery_timeline = ?, payment_terms = ?,
           request_category = ?, project_detail = ?, special_notes = ?, scope_of_work = ?,
           delivery_poc_email = ?, delivery_poc_phone = ?,
           project_manager_ho = ?, project_manager_contact = ?, project_manager_email = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        prTitle,
        requestType || pr.request_type,
        normalizedPurchaseType,
        departmentId,
        nextEntityId,
        priority || pr.priority,
        justification ?? pr.justification,
        requiredDate || null,
        normalizedCurrency,
        totalAmount,
        nextVendorModeAdmin,
        nextPrFlowAdmin,
        nextCurrentApproverId,
        approvalUserIds.length ? JSON.stringify(approvalUserIds) : null,
        billing.billingLocationId,
        billing.billingLocation || null,
        billing.billingGstNo || null,
        extras.billingAddress || null,
        extras.deliveryPoc || null,
        extras.placeOfDelivery || null,
        extras.expectedDeliveryTimeline || null,
        extras.paymentTerms || null,
        requestCategory || null,
        extras.projectDetail || null,
        extras.specialNotes || null,
        extras.scopeOfWork || null,
        extras.deliveryPocEmail || null,
        extras.deliveryPocPhone || null,
        extras.projectManagerHo || null,
        extras.projectManagerContact || null,
        extras.projectManagerEmail || null,
        prId,
      ]
    );

    if (isSassUpdate && sassVendor?.vendorName) {
      try {
        await conn.query(
          `UPDATE purchase_requests
           SET vendor_id = ?, vendor_name = ?, vendor_email = ?
           WHERE id = ?`,
          [sassVendor.vendorId || null, sassVendor.vendorName, sassVendor.vendorEmail || null, prId]
        );
      } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
      }
    }

    try {
      await conn.query(
        `UPDATE purchase_requests SET work_start_date = ?, work_end_date = ? WHERE id = ?`,
        [workStart, workEnd, prId]
      );
    } catch (err) {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    await persistPoCreationBy(
      conn,
      prId,
      resolvePoCreationBy(body, {
        prFlow: nextPrFlowAdmin,
        purchaseType: normalizedPurchaseType,
        existing: pr.po_creation_by,
      })
    );

    if (forceNewJoinersAdmin && nextJoinersAdmin) {
      await saveJoinerDetails(conn, prId, nextJoinersAdmin);
    }

    await conn.query('DELETE FROM pr_line_items WHERE pr_id = ?', [prId]);
    for (const item of effectiveAdminLineItems) {
      await insertPrLineItem(conn, prId, item);
    }

    // Leave/autosave must not spam PR_ADMIN_EDIT rows � that hides real approvals.
    if (!body.silent) {
      const remarks = `PR details updated by ${user.name || user.role} (${user.role})`;
      const [lastRows] = await conn.query(
        `SELECT id, stage, approver_id, created_at
         FROM pr_approvals
         WHERE pr_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [prId]
      );
      const last = lastRows[0];
      const sameBurst =
        last &&
        last.stage === 'PR_ADMIN_EDIT' &&
        Number(last.approver_id) === Number(user.id) &&
        Date.now() - new Date(last.created_at).getTime() < 15 * 60 * 1000;
      if (sameBurst) {
        await conn.query(
          `UPDATE pr_approvals SET remarks = ?, created_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [remarks, last.id]
        );
      } else {
        await conn.query(
          `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
           VALUES (?, 'PR_ADMIN_EDIT', ?, 'updated', ?)`,
          [prId, user.id, remarks]
        );
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  // Track PR / admin Edit PR: persist quotation file replacements (header-only update used to drop them).
  if (
    (prFlow === 'functional' || isSassPurchaseType(normalizedPurchaseType)) &&
    vendorMode === 'own' &&
    (body.rfqVendors || body.rfq_vendors)
  ) {
    await persistFunctionalOwnRfq(user, prId, body, {
      markSubmitted: pr.status !== PR_STATUS.DRAFT,
    });
  }

  return getPurchaseRequestById(prId);
}

const ADMIN_SEND_BACK_ROLES_LOCAL = ADMIN_SEND_BACK_ROLES;

async function reopenPurchaseOrderForAdminSendBack(conn, poId, poStatus, poSignStep = null) {
  try {
    await conn.query(`DELETE FROM payments WHERE po_id = ?`, [poId]);
    await conn.query(`DELETE FROM invoices WHERE po_id = ?`, [poId]);
    const [grns] = await conn.query(`SELECT id FROM grn_headers WHERE po_id = ?`, [poId]);
    const grnIds = (grns || []).map((row) => Number(row.id)).filter((id) => id > 0);
    if (grnIds.length) {
      const ph = grnIds.map(() => '?').join(',');
      const [lines] = await conn.query(
        `SELECT id FROM grn_line_items WHERE grn_id IN (${ph})`,
        grnIds
      );
      const lineIds = (lines || []).map((row) => Number(row.id)).filter((id) => id > 0);
      if (lineIds.length) {
        const linePh = lineIds.map(() => '?').join(',');
        await conn.query(
          `DELETE FROM grn_line_attachments WHERE grn_line_item_id IN (${linePh})`,
          lineIds
        );
      }
      await conn.query(`DELETE FROM grn_line_items WHERE grn_id IN (${ph})`, grnIds);
      await conn.query(`DELETE FROM grn_headers WHERE po_id = ?`, [poId]);
    }
  } catch (err) {
    console.warn('Admin send-back fulfillment clear:', err.message);
  }

  const clearSign = poStatus === 'pending_approval';
  const signStepSql = poSignStep ? ', po_sign_step = ?' : '';
  await conn.query(
    `UPDATE purchase_orders SET
       status = ?,
       signed_at = ${clearSign ? 'NULL' : 'signed_at'},
       signer_id = ${clearSign ? 'NULL' : 'signer_id'},
       signature_name = ${clearSign ? 'NULL' : 'signature_name'},
       signer_comments = ${clearSign ? 'NULL' : 'signer_comments'},
       signed_pdf_path = ${clearSign ? 'NULL' : 'signed_pdf_path'}
       ${signStepSql},
       vendor_acceptance_status = NULL,
       vendor_acceptance_mode = NULL,
       vendor_acceptance_remarks = NULL,
       vendor_notified_at = NULL,
       vendor_accepted_at = NULL,
       cancellation_reason = NULL,
       cancelled_by = NULL,
       cancelled_at = NULL,
       updated_at = NOW()
     WHERE id = ?`,
    poSignStep ? [poStatus, poSignStep, poId] : [poStatus, poId]
  );
}

/**
 * Admin override: send PR back to any workflow step (Track PR).
 * Does not require the actor to hold the current approval task.
 */
export async function adminSendBackPurchaseRequest(user, prId, returnTo, remarks) {
  if (!ADMIN_SEND_BACK_ROLES_LOCAL.includes(user.role) && !isSuperAdmin(user.role)) {
    const codes = await getUserPermissionCodes(user.id, user.role);
    const ok = ['nav.rfq_approval', 'nav.track_pr', 'nav.tasks', 'nav.pr_manager_dashboard'].some((c) =>
      codes.includes(c)
    );
    if (!ok) throw new Error('Unauthorized');
  }
  const remarksText = String(remarks || '').trim();
  if (!remarksText) throw new Error('Remarks are required to move this PR');
  if (!returnTo) throw new Error('Select a workflow step to move to');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [prRows] = await conn.query('SELECT * FROM purchase_requests WHERE id = ? FOR UPDATE', [
      prId,
    ]);
    if (!prRows.length) throw new Error('PR not found');
    const pr = prRows[0];

    if (pr.status === PR_STATUS.DRAFT) {
      throw new Error('Cannot move a draft PR. Submit it first, or edit the draft.');
    }

    const applyResult = await applySendBackToTarget(conn, pr, returnTo, remarksText, user, {
      admin: true,
    });

    const poStepStatus = applyResult.target?.poStatus || '';
    if (poStepStatus) {
      const [livePo] = await conn.query(
        `SELECT id FROM purchase_orders
         WHERE pr_id = ? AND status NOT IN ('cancelled', 'rejected')
         ORDER BY id DESC LIMIT 1`,
        [prId]
      );
      const [anyPo] = livePo.length
        ? [livePo]
        : await conn.query(
            `SELECT id FROM purchase_orders WHERE pr_id = ? ORDER BY id DESC LIMIT 1`,
            [prId]
          );
      const poId = Number(anyPo[0]?.id || 0);
      if (!poId) {
        const requesterPo = String(pr.po_creation_by || 'scm') === 'requester';
        throw new Error(
          requesterPo
            ? 'This PR has no purchase order. Move it to Requester Create PO or an earlier step first.'
            : 'This PR has no purchase order. Move it to SCM Buyer Create PO or an earlier step first.'
        );
      }
      await reopenPurchaseOrderForAdminSendBack(conn, poId, poStepStatus, applyResult.target?.poSignStep || null);
    } else if (applyResult.target?.key === 'REQUESTER_PO' || applyResult.target?.key === 'SCM_PO') {
      const [anyPo] = await conn.query(
        `SELECT id FROM purchase_orders
         WHERE pr_id = ? AND status <> 'rejected'
         ORDER BY id DESC LIMIT 1`,
        [prId]
      );
      const poId = Number(anyPo[0]?.id || 0);
      if (poId) {
        const requesterPo = applyResult.target?.key === 'REQUESTER_PO';
        await conn.query(
          `UPDATE purchase_orders SET
             status = 'draft',
             po_sign_step = ?,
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
          [
            requesterPo ? 'requester' : 'draft',
            requesterPo ? pr.requester_id || null : null,
            poId,
          ]
        );
      }
    } else {
      await conn.query(
        `UPDATE purchase_orders
         SET status = 'cancelled',
             cancellation_reason = ?,
             cancelled_by = ?,
             cancelled_at = NOW(),
             updated_at = NOW()
         WHERE pr_id = ?
           AND status NOT IN ('cancelled', 'rejected')`,
        [`Moved from workflow: ${remarksText.slice(0, 450)}`, user.id, prId]
      );
    }

    await conn.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
      [
        prId,
        pr.current_stage || 'ADMIN_MOVE_STEP',
        user.id,
        'rework',
        `[Workflow moved to ${applyResult.target?.label || returnTo}] ${remarksText}`,
      ]
    );

    await conn.commit();
    const updatedPr = await getPurchaseRequestById(prId);
    // Recipient mail looks like a normal step handoff — no “Admin / Sent back” wording
    queueSendBackNotifications(updatedPr, {
      ...applyResult,
      actorRole: user.role,
      normalHandoff: true,
      userRemarks: remarksText,
      remarksLine: remarksText,
    });
    const movedTo = applyResult.movedTo || {
      key: applyResult.target?.key,
      label: applyResult.target?.label,
      assignedRole: applyResult.target?.assignedRole || null,
    };
    return {
      pr: updatedPr,
      movedTo,
      taskCreated: Boolean(applyResult.taskCreated),
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function resubmitPurchaseRequest(user, prId, body = {}) {
  const { remarks, ...updateFields } = body;
  const hasUpdates = Object.keys(updateFields).length > 0;

  const [prRows] = await pool.query(
    'SELECT * FROM purchase_requests WHERE id = ? AND requester_id = ?',
    [prId, user.id]
  );
  if (!prRows.length) throw new Error('PR not found');

  const pr = prRows[0];
  if (pr.status !== PR_STATUS.RETURNED && pr.status !== PR_STATUS.DRAFT) {
    throw new Error('Only returned or draft PRs can be resubmitted');
  }

  const extrasForSubmit = parseRequisitionExtras(updateFields, {
    deliveryPoc: pr.delivery_poc,
    placeOfDelivery: pr.place_of_delivery,
    expectedDeliveryTimeline: pr.expected_delivery_timeline,
  });
  const lineItemsForSubmit = Array.isArray(updateFields.lineItems) ? updateFields.lineItems : undefined;
  assertPrSubmitRequirements(extrasForSubmit, lineItemsForSubmit);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (hasUpdates) {
      await updatePurchaseRequest(user, prId, updateFields, conn, { skipRfqPersist: true });
    }

    const [numberRows] = await conn.query(
      `SELECT entity_id, pr_number, purchase_type, title, joiner_details_json FROM purchase_requests WHERE id = ?`,
      [prId]
    );
    const numberRow = numberRows[0] || pr;
    const joinerFromBody = body.joinerDetails || body.joiner_details || body.joiners;
    const forceNewJoinersResubmit =
      String(user?.role || '') === 'HR' ||
      isNewJoinersLaptopType(numberRow.purchase_type) ||
      isNewJoinersLaptopType(body.purchaseType || body.purchase_type) ||
      parseJoinerDetails(joinerFromBody || numberRow.joiner_details_json).some(
        (j) => j.firstName || j.lastName
      ) ||
      /new\s*joiners?\s*laptop/i.test(String(body.title || numberRow.title || ''));
    if (forceNewJoinersResubmit && !isNewJoinersLaptopType(numberRow.purchase_type)) {
      await conn.query(
        `UPDATE purchase_requests SET purchase_type = 'new_joiners_laptop', vendor_selection = 'own', pr_flow = 'standard' WHERE id = ?`,
        [prId]
      );
      numberRow.purchase_type = 'new_joiners_laptop';
    }
    const isNewJoinersResubmit = isNewJoinersLaptopType(numberRow.purchase_type);
    await assignOfficialPrNumberIfNeeded(
      prId,
      numberRow.entity_id,
      numberRow.pr_number,
      conn,
      numberRow.purchase_type
    );

    if (isNewJoinersResubmit) {
      const joinerCount =
        parseJoinerDetails(joinerFromBody || numberRow.joiner_details_json).filter(
          (j) => j.firstName || j.lastName
        ).length || 1;
      await conn.query(
        `UPDATE purchase_requests
         SET title = ?, status = ?, current_stage = ?, submitted_at = NOW(), updated_at = NOW()
         WHERE id = ?`,
        [
          `New Joiners Laptop Purchase (${joinerCount})`,
          PR_STATUS.PENDING_CFO_APPROVAL,
          STAGE.CFO_REVIEW,
          prId,
        ]
      );
    } else {
      await conn.query(
        `UPDATE purchase_requests
         SET status = ?, current_stage = ?, submitted_at = NOW(), updated_at = NOW()
         WHERE id = ?`,
        [PR_STATUS.PENDING_HOD_APPROVAL, STAGE.HOD_REVIEW, prId]
      );
    }

    await conn.query(
      `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks) VALUES (?, ?, ?, ?, ?)`,
      [
        prId,
        STAGE.SUBMITTED,
        user.id,
        'resubmitted',
        remarks?.trim() ||
          (isNewJoinersResubmit
            ? 'New Joiners Laptop PR resubmitted for approval'
            : 'PR resubmitted after rework'),
      ]
    );

    await conn.query(
      `UPDATE workflow_tasks SET status = 'cancelled', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending'`,
      [prId]
    );

    const [freshRows] = await conn.query(
      `SELECT pr_flow, approval_user_id, approval_user_ids, department_id, vendor_selection, purchase_type FROM purchase_requests WHERE id = ?`,
      [prId]
    );
    const current = freshRows[0] || pr;
    const isFunctional = current.pr_flow === 'functional';
    const isSass = isSassPurchaseType(current.purchase_type);
    const isNewJoiners = isNewJoinersLaptopType(current.purchase_type);
    let chain = functionalApprovalChainFromPr(current);
    if (isSass) {
      const extended = await appendCloudSubscriptionApproverIds(
        chain.length ? chain : [current.approval_user_id],
        current.department_id,
        user
      );
      if (extended.length) {
        chain = extended;
        await conn.query(
          `UPDATE purchase_requests SET approval_user_ids = ?, approval_user_id = ? WHERE id = ?`,
          [JSON.stringify(extended), extended[0], prId]
        );
      }
    }
    const firstApproverId = chain[0] || current.approval_user_id;
    const njlChainFirst = isNewJoiners && chain.length ? chain[0] : null;
    if (njlChainFirst) {
      await conn.query(
        `UPDATE purchase_requests
         SET status = ?, current_stage = ?, approval_user_id = ?, updated_at = NOW()
         WHERE id = ?`,
        [PR_STATUS.PENDING_HOD_APPROVAL, STAGE.HOD_REVIEW, njlChainFirst, prId]
      );
    } else if ((isFunctional || isSass) && firstApproverId && Number(firstApproverId) !== Number(current.approval_user_id)) {
      await conn.query(`UPDATE purchase_requests SET approval_user_id = ? WHERE id = ?`, [
        firstApproverId,
        prId,
      ]);
    }

    let hodAssignment;
    if (isNewJoiners) {
      hodAssignment = njlChainFirst
        ? await createSelectedUserApprovalTask(conn, prId, njlChainFirst)
        : await createMugeshApprovalTaskForNewJoiners(conn, prId, current.department_id);
    } else if (isSass || isFunctional) {
      if (!firstApproverId) throw new Error('Select L1 Manager / User Approver before resubmitting');
      hodAssignment = await createSelectedUserApprovalTask(conn, prId, firstApproverId);
    } else {
      hodAssignment = await createHodApprovalTask(
        conn,
        prId,
        user.email,
        current.department_id,
        user.id
      );
      if (hodAssignment.hodEmail) {
        await conn.query(
          `UPDATE users SET supervisor_email = ?, supervisor_name = ? WHERE id = ?`,
          [hodAssignment.hodEmail, hodAssignment.hodName, user.id]
        );
      }
    }

    await conn.commit();
    if ((isFunctional || isSass) && current.vendor_selection === 'own') {
      await persistFunctionalOwnRfq(user, prId, body, { markSubmitted: true });
    }
    const updatedPr = await getPurchaseRequestById(prId);
    const chainLen = functionalApprovalChainFromPr(current).length;
    const nextStep = isNewJoiners
      ? chainLen > 1
        ? `User Approval 1 of ${chainLen}`
        : chainLen === 1
          ? 'User Approval'
          : 'Mugesh Approval'
      : isSass
      ? 'L1 Manager Approval'
      : isFunctional
      ? chainLen > 1
        ? `User Approval 1 of ${chainLen}`
        : 'User Approval'
      : isItVendorSelection(current.vendor_selection)
        ? 'User Approval'
        : 'L1 Manager Approval';
    // Fire-and-forget — do not await SMTP / quotation pack (keeps Resubmit fast)
    void queuePrSubmitNotifications({
      pr: updatedPr,
      user,
      departmentId: current.department_id,
      prFlow: isFunctional ? 'functional' : 'standard',
      vendorMode: current.vendor_selection,
      hodAssignment,
      nextStep,
      isResubmit: true,
    });
    return {
      ...updatedPr,
      nextStep,
      l1Manager: {
        name: hodAssignment?.hodName || hodAssignment?.name || null,
        email: hodAssignment?.hodEmail || hodAssignment?.email || null,
      },
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** L2 already approved a requester-created PO, but the next step was SCM Final RFQ. Hand it to Create PO. */
export async function ensureRequesterCreatePoTasks(userOrId) {
  const { userId } = requesterIdentityParams(userOrId);
  if (!userId) return;
  const [rows] = await pool.query(
    `SELECT pr.id
     FROM purchase_requests pr
     WHERE pr.requester_id = ?
       AND COALESCE(pr.po_creation_by, 'scm') = 'requester'
       AND pr.status = ?
       AND NOT EXISTS (SELECT 1 FROM purchase_orders po WHERE po.pr_id = pr.id)
       AND EXISTS (
         SELECT 1 FROM workflow_tasks wt
         WHERE wt.pr_id = pr.id
           AND wt.status = 'pending'
           AND wt.task_type = 'RFQ_ENTRY'
           AND wt.assigned_role = 'SCM Buyer'
       )
       AND EXISTS (
         SELECT 1 FROM pr_approvals a
         WHERE a.pr_id = pr.id AND a.stage = 'RFQ_L2_REVIEW' AND a.action = 'approve'
       )`,
    [userId, PR_STATUS.APPROVED]
  );
  for (const row of rows) {
    await pool.query(
      `UPDATE workflow_tasks
       SET status = 'completed', completed_at = NOW()
       WHERE pr_id = ? AND status = 'pending' AND task_type = 'RFQ_ENTRY' AND assigned_role = 'SCM Buyer'`,
      [row.id]
    );
    await pool.query(
      `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
      [PR_STATUS.PENDING_SCM_PO, STAGE.SCM_PO_CREATE, row.id]
    );
    const [open] = await pool.query(
      `SELECT id FROM workflow_tasks
       WHERE pr_id = ? AND task_type = 'RFQ_POST_APPROVAL' AND assigned_role = 'Requester' AND status = 'pending'
       LIMIT 1`,
      [row.id]
    );
    if (!open.length) {
      const due = new Date();
      due.setDate(due.getDate() + 2);
      await pool.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, 'RFQ_POST_APPROVAL', 'Requester', ?, 'pending', ?)`,
        [row.id, userId, due.toISOString().split('T')[0]]
      );
    }
  }
}

export async function listRequesterTasks(userOrId) {
  await ensureRequesterCreatePoTasks(userOrId);
  await ensureOwnVendorRequesterRfqTasks(userOrId);
  try {
    await ensureReginoldRfqEntryTasks();
  } catch (err) {
    console.warn('ensureReginoldRfqEntryTasks skipped:', err.message);
  }
  const { userId, userEmail } = requesterIdentityParams(userOrId);
  const [rows] = await pool.query(
    `SELECT wt.id, wt.pr_id, wt.task_type, wt.due_date, wt.created_at,
            pr.pr_number, pr.title, pr.total_amount, pr.status AS pr_status, pr.request_type,
            pr.purchase_type, pr.currency, pr.vendor_selection,
            d.name AS department_name,
            ru.name AS requester_name,
            po.id AS po_id, po.po_number
     FROM workflow_tasks wt
     JOIN purchase_requests pr ON pr.id = wt.pr_id
     JOIN departments d ON d.id = pr.department_id
     JOIN users ru ON ru.id = pr.requester_id
     LEFT JOIN users au ON au.id = wt.assigned_user_id
     LEFT JOIN purchase_orders po ON po.pr_id = pr.id AND po.status IN ('sent_to_vendor', 'awaiting_grn')
     WHERE wt.status = 'pending'
       AND (
         (wt.assigned_role = 'Requester'
           AND (
             ${requesterOwnsPrSql('ru')}
             OR (wt.task_type = 'RFQ_ENTRY' AND (
               wt.assigned_user_id = ?
               OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
             ))
           )
           AND wt.task_type NOT IN ('PO_VENDOR_ACCEPTANCE', 'GRN_ENTRY')
           AND NOT (wt.task_type = 'RFQ_ENTRY' AND pr.purchase_type IN ('sass', 'saas', 'cloud_subscription', 'online_purchase')))
         OR (wt.task_type = 'PR_APPROVAL' AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         ))
         OR (wt.task_type = 'PO_VENDOR_ACCEPTANCE' AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         ))
         OR (wt.task_type = 'GRN_ENTRY' AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         ))
       )
     ORDER BY wt.created_at DESC`,
    [
      userId,
      userEmail,
      userEmail,
      userId,
      userEmail,
      userEmail,
      userId,
      userEmail,
      userEmail,
      userId,
      userEmail,
      userEmail,
      userId,
      userEmail,
      userEmail,
    ]
  );

  return rows.map((r) => {
    const isUserApproval = r.task_type === 'PR_APPROVAL';
    const isVendorAcceptance = r.task_type === 'PO_VENDOR_ACCEPTANCE';
    const isGrnEntry = r.task_type === 'GRN_ENTRY';
    const isInvoiceUpload = r.task_type === 'INVOICE_UPLOAD';
    const isCreatePo =
      r.task_type === 'RFQ_POST_APPROVAL' || r.task_type === 'PO_REVISION';
    const isBuyerVerify = r.task_type === 'PO_BUYER_VERIFY';
    const isSass = isSassPurchaseType(r.purchase_type);
    const isOnline = isOnlinePurchaseType(r.purchase_type);
    const isInvoiceFlow = isSass || isOnline;
    return {
      id: String(r.id),
      taskId: r.id,
      prId: r.pr_id,
      poId: r.po_id || null,
      taskType: r.task_type,
      purchaseType: r.purchase_type || 'purchase_order',
      purchaseTypeLabel: purchaseTypeLabel(r.purchase_type),
      isSass: isInvoiceFlow,
      isOnlinePurchase: isOnline,
      prNumber: (isVendorAcceptance || isGrnEntry) && r.po_number ? r.po_number : r.pr_number,
      title: isVendorAcceptance
        ? `${r.title} � Vendor PO Acceptance`
        : isBuyerVerify
          ? `${r.title} � Buyer Final Verify`
          : isInvoiceUpload
          ? `${r.title} � Invoice Upload`
          : r.title,
      requester: r.requester_name || '',
      department: r.department_name,
      totalAmount: Number(r.total_amount),
      currency: r.currency || 'INR',
      vendorSelection: r.vendor_selection || 'scm',
      requestType: r.request_type,
      prStatus: r.pr_status,
      dueDate: formatDate(r.due_date),
      label: isSass
        ? isInvoiceUpload
          ? 'Cloud Subscription � Invoice Upload'
          : isUserApproval
            ? 'Cloud Subscription � User Approval'
            : `Cloud Subscription � ${r.task_type.replace(/_/g, ' ')}`
        : isUserApproval
        ? 'User Approval'
          : isVendorAcceptance
            ? 'Vendor PO Acceptance'
            : isGrnEntry
              ? 'GRN'
            : isBuyerVerify
              ? 'Buyer Final Verify'
            : isInvoiceUpload
              ? 'Invoice Upload'
        : isCreatePo
          ? 'Create PO'
          : r.task_type === 'RFQ_ENTRY'
          ? 'RFQ Entry'
          : r.task_type.replace(/_/g, ' '),
      actionPath: isUserApproval
        ? `/tasks?prId=${r.pr_id}`
        : isVendorAcceptance
          ? '/requester/vendor-po-acceptance'
          : isGrnEntry
            ? '/grn'
          : isBuyerVerify
            ? '/scm/buyer-final-verify'
          : isInvoiceUpload
            ? '/requester/vendor-invoice'
            : isCreatePo
              ? r.po_id
                ? `/scm/create-po?poId=${r.po_id}&prId=${r.pr_id}&from=tasks`
                : `/scm/create-po?prId=${r.pr_id}&from=tasks`
        : `/requester/rfq-entry/${r.pr_id}?taskId=${r.id}`,
      cta: isUserApproval
        ? 'Review & Approve'
        : isVendorAcceptance
          ? 'Open Vendor Acceptance'
          : isBuyerVerify
            ? 'Open Buyer Final Verify'
          : isInvoiceUpload
            ? 'Upload Invoice'
            : isCreatePo
              ? 'Create PO'
            : 'Start RFQ Entry',
    };
  });
}

/** PR owner or assigned RFQ Entry agent (e.g. Reginold on New Joiners Laptop). */
async function userHasRequesterRfqEntryAssignment(user, prId) {
  if (!user?.id || !prId) return false;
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

export async function completeRequesterTask(user, taskId) {
  const [rows] = await pool.query(
    `SELECT wt.*, pr.requester_id FROM workflow_tasks wt
     JOIN purchase_requests pr ON pr.id = wt.pr_id
     WHERE wt.id = ? AND wt.assigned_role = 'Requester' AND wt.status = 'pending'`,
    [taskId]
  );
  if (!rows.length) throw new Error('Task not found');
  const task = rows[0];
  const isPrOwner = Number(task.requester_id) === Number(user.id);
  const isDirectAssignee = Number(task.assigned_user_id) === Number(user.id);
  const isRfqAgent =
    isDirectAssignee || (await userHasRequesterRfqEntryAssignment(user, task.pr_id));
  if (!isPrOwner && !isRfqAgent) throw new Error('Unauthorized');

  await pool.query(
    `UPDATE workflow_tasks SET status = 'completed', completed_at = NOW() WHERE id = ?`,
    [taskId]
  );
  return { success: true };
}

function mapApproverActionToTaskStatus(action) {
  if (action === 'approve') return 'approved';
  if (action === 'reject') return 'rejected';
  if (action === 'return' || action === 'rework') return 'returned';
  return 'pending_approval';
}

/**
 * Latest submitted quote for the recommended vendor (post-RFQ amount).
 * Returns Map<prId, number>.
 */
export async function getRecommendedQuotedAmounts(prIds = []) {
  const ids = [...new Set((prIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const map = new Map();
  if (!ids.length) return map;

  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT rc.pr_id AS pr_id,
            (
              SELECT vqs.quoted_price
              FROM vendor_quotation_submissions vqs
              WHERE vqs.rfq_invitation_id = rc.recommended_invitation_id
                AND vqs.status IN ('submitted', 'sent_back')
                AND vqs.quoted_price IS NOT NULL
                AND vqs.quoted_price > 0
              ORDER BY vqs.round DESC, vqs.id DESC
              LIMIT 1
            ) AS quoted_price
     FROM rfq_configs rc
     WHERE rc.pr_id IN (${placeholders})
       AND rc.recommended_invitation_id IS NOT NULL`,
    ids
  );

  for (const row of rows) {
    const amount = Number(row.quoted_price);
    if (Number.isFinite(amount) && amount > 0) {
      map.set(Number(row.pr_id), amount);
    }
  }
  return map;
}

async function getPendingTaskSlaByPrIds(prIds = []) {
  const ids = [...new Set((prIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT wt.pr_id, wt.created_at, wt.due_date
     FROM workflow_tasks wt
     INNER JOIN (
       SELECT pr_id, MAX(id) AS max_id
       FROM workflow_tasks
       WHERE pr_id IN (${placeholders}) AND status = 'pending'
       GROUP BY pr_id
     ) latest ON latest.max_id = wt.id`,
    ids
  );
  for (const row of rows) {
    map.set(Number(row.pr_id), { createdAt: row.created_at, dueDate: row.due_date });
  }
  return map;
}

function buildPoTaskSlaFields(createdAt, dueDate, fallbackHours = APPROVAL_SLA_HOURS) {
  const started = createdAt || new Date();
  const deadlineMs = getTaskSlaDeadlineMs(started, dueDate);
  const hoursLeft = getTaskSlaHoursRemaining(started, dueDate);
  return {
    submittedDate: formatDate(started),
    dueDate: formatDate(new Date(deadlineMs)),
    slaRemaining: hoursLeft || fallbackHours,
    isOverdue: isTaskSlaBreached(started, dueDate),
  };
}

function buildTaskRow(pr, { status, isPostRfq = false, decidedAt = null, displayAmount = null, taskSla = null }) {
  const pending = status === 'pending_approval';
  let hoursLeft = 0;
  let due = new Date();
  let isOverdue = false;
  let stageStartedDate = pr.submittedDate;

  if (pending && taskSla?.createdAt) {
    hoursLeft = getTaskSlaHoursRemaining(taskSla.createdAt, taskSla.dueDate);
    due = new Date(getTaskSlaDeadlineMs(taskSla.createdAt, taskSla.dueDate));
    isOverdue = isTaskSlaBreached(taskSla.createdAt, taskSla.dueDate);
    stageStartedDate = formatDate(taskSla.createdAt);
  } else if (pending) {
    due = new Date(pr.submittedDate || Date.now());
    due.setDate(due.getDate() + 1);
    hoursLeft = Math.max(0, Math.round((due.getTime() - Date.now()) / 3600000));
    isOverdue = hoursLeft <= 0;
  }
  const amount =
    displayAmount != null && Number.isFinite(Number(displayAmount))
      ? Number(displayAmount)
      : Number(pr.totalAmount) || 0;

  return {
    id: String(pr.id),
    taskId: pr.id,
    prId: pr.id,
    prNumber: pr.prNumber,
    title: pr.title,
    requester: pr.requester,
    department: pr.department,
    entityId: pr.entityId || null,
    entityName: pr.entityName || '',
    entityCode: pr.entityCode || '',
    totalAmount: amount,
    priority: pr.priorityLower || mapPriorityToFrontend(pr.priority),
    status,
    statusUI: pr.statusUI,
    submittedDate: decidedAt ? formatDate(decidedAt) : pending && taskSla?.createdAt ? stageStartedDate : pr.submittedDate,
    dueDate: formatDate(due),
    slaRemaining: pending ? hoursLeft || APPROVAL_SLA_HOURS : 0,
    isOverdue: pending && isOverdue,
    lineItems: Array.isArray(pr.lineItems) ? pr.lineItems.length : (pr.items || 0),
    requestType: pr.requestType,
    requesterRole: 'Requester',
    requesterAvatar: (pr.requester || 'R').charAt(0).toUpperCase(),
    justification: pr.justification,
    isPostRfq,
    actionPath: isPostRfq ? `/rfq-approval/${pr.id}` : undefined,
    vendorSelection: normalizeVendorSelection(pr.vendorSelection),
    prFlow: pr.prFlow === 'functional' ? 'functional' : 'standard',
    currency: pr.currency || 'INR',
    purchaseType: pr.purchaseType || 'purchase_order',
    purchaseTypeLabel: pr.purchaseTypeLabel || purchaseTypeLabel(pr.purchaseType),
    isSass: isInvoiceFlowPurchaseType(pr.purchaseType),
    askBusinessApproval: Boolean(
      pending &&
        !isPostRfq &&
        pr.prFlow !== 'functional' &&
        normalizeVendorSelection(pr.vendorSelection) === 'scm' &&
        !isInvoiceFlowPurchaseType(pr.purchaseType) &&
        pr.status === PR_STATUS.PENDING_HOD_APPROVAL
    ),
    requireInvoiceUpload: false,
  };
}

/** Latest approve/reject/return decisions by this user (any stage they acted on). */
async function listMyApprovalDecisions(user) {
  const userEmail = String(user.email || '').toLowerCase().trim();
  // L2 (PR Manager) can also be the Functional "User Approval" performer.
  // That decision is stored as HOD_REVIEW, not PR_MANAGER_REVIEW � include it
  // so Approved on My Tasks is not empty after they approve.
  const stages = [
    ...new Set(
      [
        ROLE_STAGE_MAP[user.role]?.stage,
        POST_RFQ_ROLE_MAP[user.role]?.stage,
        STAGE.HOD_REVIEW,
        STAGE.PR_MANAGER_REVIEW,
        STAGE.RFQ_MANAGER_REVIEW,
        STAGE.RFQ_L2_REVIEW,
        STAGE.CFO_REVIEW,
        STAGE.RFQ_CFO_REVIEW,
      ].filter(Boolean)
    ),
  ];

  const placeholders = stages.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT pr.*, d.name AS department_name, u.name AS requester_name,
            e.name AS entity_name, e.code AS entity_code, e.cost_center AS entity_cost_center,
            pa.action AS my_action, pa.created_at AS decided_at, pa.stage AS my_stage
     FROM pr_approvals pa
     INNER JOIN (
       SELECT pa2.pr_id, MAX(pa2.id) AS max_id
       FROM pr_approvals pa2
       LEFT JOIN users au ON au.id = pa2.approver_id
       WHERE pa2.action IN ('approve', 'reject', 'return', 'rework')
         AND pa2.stage IN (${placeholders})
         AND (
           pa2.approver_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         )
       GROUP BY pa2.pr_id
     ) latest ON latest.max_id = pa.id
     JOIN purchase_requests pr ON pr.id = pa.pr_id
     JOIN departments d ON d.id = pr.department_id
     JOIN users u ON u.id = pr.requester_id
     LEFT JOIN entity_masters e ON e.id = pr.entity_id
     ORDER BY pa.created_at DESC`,
    [...stages, user.id, userEmail, userEmail]
  );

  return rows.map((row) => {
    const summary = mapScmBucketSummary(row);
    return {
      ...summary,
      items: 0,
      myAction: row.my_action,
      decidedAt: row.decided_at,
      myStage: row.my_stage,
    };
  });
}

export async function listTasks(user) {
  if (user.role === 'Requester') {
    await ensureRequesterCreatePoTasks(user);
  }
  const roleConfig = ROLE_STAGE_MAP[user.role];
  const postRfqConfig = POST_RFQ_ROLE_MAP[user.role];
  const postRfqStatuses = new Set(Object.values(POST_RFQ_ROLE_MAP).map((c) => c.status));
  const allowedStatuses = new Set(
    [roleConfig?.status, postRfqConfig?.status].filter(Boolean)
  );

  // Heal leftover Cloud Subscription PR_APPROVAL rows runs on startup migrate only �
  // never on every My Tasks list (that UPDATE contended with Mugesh approve and caused
  // "Lock wait timeout exceeded").

  let prs = [];

  if (user.role === 'HOD Approver') {
    prs = await listPurchaseRequests(user, { pendingOnly: true });
  } else if (roleConfig || postRfqConfig) {
    const all = await listPurchaseRequests(user, { pendingOnly: true });
    prs = all.filter((p) => allowedStatuses.has(p.status));
  }

  // Always include PRs where this user is the assigned approver / User Approval performer.
  // Match by user id or email (SSO / re-synced user rows).
  // SCM Manager: never pick up another manager's personally assigned task via open role-queue.
  const userEmail = String(user.email || '').toLowerCase().trim();
  const isScmManagerViewer = user.role === 'SCM Manager';
  const [assignedRows] = await pool.query(
    `SELECT DISTINCT pr.id, wt.task_type, wt.assigned_role, pr.status AS pr_status,
            pr.purchase_type, wt.assigned_user_id, au.email AS assigned_email
     FROM purchase_requests pr
     JOIN workflow_tasks wt ON wt.pr_id = pr.id
     LEFT JOIN users au ON au.id = wt.assigned_user_id
     WHERE wt.status = 'pending'
       AND wt.task_type IN ('PR_APPROVAL', 'RFQ_POST_APPROVAL')
       AND (
         wt.assigned_user_id = ?
         OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         OR (
           wt.assigned_user_id IS NULL
           AND wt.assigned_role = ?
           -- Cloud Subscription CFO/Mugesh steps are never an open role-queue for others
           AND NOT (
             wt.assigned_role = 'CFO'
             AND pr.purchase_type IN ('sass', 'saas', 'cloud_subscription', 'online_purchase')
           )
           -- SCM Managers must not share each other's open role-queue (Meet vs Rajeev)
           AND NOT (? = 1 AND wt.assigned_role = 'SCM Manager')
         )
       )
       AND (
         wt.task_type = 'RFQ_POST_APPROVAL'
         OR (
           wt.assigned_role = 'HOD Approver'
           AND pr.status = ?
         )
         OR (
           wt.assigned_role = 'PR Manager'
           AND pr.status IN (?, ?)
         )
         OR (
           wt.assigned_role = 'CFO'
           AND pr.status IN (?, ?)
         )
         OR (
           wt.assigned_role NOT IN ('HOD Approver', 'PR Manager', 'CFO')
         )
       )`,
    [
      user.id,
      userEmail,
      userEmail,
      user.role,
      isScmManagerViewer ? 1 : 0,
      PR_STATUS.PENDING_HOD_APPROVAL,
      PR_STATUS.PENDING_PR_MANAGER_APPROVAL,
      PR_STATUS.PENDING_RFQ_L2_APPROVAL,
      PR_STATUS.PENDING_CFO_APPROVAL,
      PR_STATUS.PENDING_RFQ_CFO_APPROVAL,
    ]
  );

  // Drop Mugesh-only Cloud Subscription assignments from other logins (e.g. Srivaths).
  const mugeshEmail = SASS_MUGESH_EMAIL.toLowerCase();
  const viewerIsMugesh = isSassMugeshRequester(user);
  const filteredAssignedRows = assignedRows.filter((row) => {
    const purchaseType = String(row.purchase_type || '').toLowerCase();
    const isSass =
      purchaseType === 'sass' || purchaseType === 'saas' || purchaseType === 'cloud_subscription';
    if (!isSass) return true;
    const role = String(row.assigned_role || '');
    // CFO / Mugesh approval � never show on Srivaths (L2) or any non-Mugesh login
    if (role === 'CFO') {
      return viewerIsMugesh || userEmail === mugeshEmail;
    }
    return true;
  });
  const pendingIds = new Set(prs.map((p) => p.id));
  // Only RFQ_POST_APPROVAL (or post-RFQ statuses) count as post-RFQ � not every assigned PR
  const assignedPostRfqIds = new Set(
    filteredAssignedRows
      .filter(
        (r) =>
          r.task_type === 'RFQ_POST_APPROVAL' ||
          postRfqStatuses.has(r.pr_status)
      )
      .map((r) => r.id)
  );
  /** Real open assignments for this user � source of truth for Pending vs Approved. */
  const assignedPendingIds = new Set(filteredAssignedRows.map((r) => Number(r.id)));
  for (const row of filteredAssignedRows) {
    if (!pendingIds.has(row.id)) {
      const pr = await getPurchaseRequestById(row.id);
      if (pr) {
        prs.push(pr);
        pendingIds.add(pr.id);
      }
    }
  }

  // Include PRs this approver already acted on (Approved / Rejected / Returned)
  const decided = await listMyApprovalDecisions(user);
  const decidedByPrId = new Map();
  for (const pr of decided) {
    decidedByPrId.set(pr.id, pr);
    if (!pendingIds.has(pr.id)) {
      prs.push(pr);
    }
  }

  // If the user already decided and there is no open assigned task, never keep Pending.
  // Fixes Cloud Subscription L2: approve ? status moves on, but list still treated the PR
  // as pending (role-queue / stale task) so refresh put it back under Pending.
  for (const prId of [...pendingIds]) {
    if (decidedByPrId.has(prId) && !assignedPendingIds.has(Number(prId))) {
      pendingIds.delete(prId);
    }
  }
  // Past L2/invoice statuses must not appear as pending for this approver either.
  for (const pr of prs) {
    if (
      !assignedPendingIds.has(Number(pr.id)) &&
      [PR_STATUS.AWAITING_INVOICE, PR_STATUS.APPROVED, PR_STATUS.REJECTED].includes(pr.status)
    ) {
      pendingIds.delete(pr.id);
    }
  }

  // Pending first (newest), then completed
  prs.sort((a, b) => {
    const aPending = pendingIds.has(a.id) ? 0 : 1;
    const bPending = pendingIds.has(b.id) ? 0 : 1;
    if (aPending !== bPending) return aPending - bPending;
    const aTime = new Date(
      decidedByPrId.get(a.id)?.decidedAt || a.submittedDate || a.createdAt || 0
    ).getTime();
    const bTime = new Date(
      decidedByPrId.get(b.id)?.decidedAt || b.submittedDate || b.createdAt || 0
    ).getTime();
    if (bTime !== aTime) return bTime - aTime;
    return Number(b.id) - Number(a.id);
  });

  // Prefetch recommended vendor quote amounts for vendor-final / post-RFQ rows
  const quoteAmountByPr = await getRecommendedQuotedAmounts(prs.map((p) => p.id));
  const taskSlaByPr = await getPendingTaskSlaByPrIds([...pendingIds]);

  const tasks = prs
    .filter((pr) => pendingIds.has(pr.id) || decidedByPrId.has(pr.id))
    .map((pr) => {
    let isPending = pendingIds.has(pr.id);
    const decision = decidedByPrId.get(pr.id);
    // Belt-and-suspenders: never show Pending when this user already approved and
    // there is no live assignment (Cloud Subscription L2 after approve).
    if (isPending && decision && !assignedPendingIds.has(Number(pr.id))) {
      isPending = false;
    }
    const status = isPending
      ? 'pending_approval'
      : mapApproverActionToTaskStatus(decision?.myAction);
    // Pending post-RFQ stages, or a pending RFQ_POST_APPROVAL assignment.
    // Do NOT treat completed decisions as post-RFQ for routing.
    const isPostRfq = isPending
      ? postRfqStatuses.has(pr.status) || assignedPostRfqIds.has(pr.id)
      : decision?.myStage === POST_RFQ_ROLE_MAP[user.role]?.stage;
    const recommendedQuote = quoteAmountByPr.get(Number(pr.id));
    const displayAmount =
      isPostRfq && recommendedQuote != null
        ? recommendedQuote
        : recommendedQuote != null && !(Number(pr.totalAmount) > 0)
          ? recommendedQuote
          : pr.totalAmount;

    const row = buildTaskRow(pr, {
      status,
      isPostRfq,
      decidedAt: !isPending ? decision?.decidedAt : null,
      displayAmount,
      taskSla: isPending ? taskSlaByPr.get(Number(pr.id)) : null,
    });
    if (isPending && pr.poCreationBy === 'requester' && pr.status === PR_STATUS.PENDING_SCM_PO) {
      row.isPostRfq = false;
      row.isRequesterCreatePo = true;
      row.actionPath = `/scm/create-po?prId=${pr.id}&from=tasks`;
      row.statusUI = 'Create PO';
    }
    return row;
  });

  // SCM Buyer final verify after Manager sign-off
  if (user.role === 'SCM Buyer') {
    const [buyerVerifyRows] = await pool.query(
      `SELECT po.id AS po_id, po.po_number, po.grand_total, po.pr_id, pr.title, pr.priority,
              d.name AS department_name, u.name AS requester_name, wt.created_at AS task_created_at, wt.due_date,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code
       FROM purchase_orders po
       JOIN purchase_requests pr ON pr.id = po.pr_id
       JOIN departments d ON d.id = pr.department_id
       JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = pr.entity_id
       LEFT JOIN workflow_tasks wt ON wt.pr_id = po.pr_id
         AND wt.task_type = 'PO_BUYER_VERIFY' AND wt.status = 'pending'
       WHERE po.status = 'pending_buyer_verify'
         AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'
       ORDER BY po.signed_at DESC, po.updated_at DESC`
    );
    for (const row of buyerVerifyRows) {
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date);
      tasks.push({
        id: `po-verify-${row.po_id}`,
        taskId: row.po_id,
        prId: row.pr_id,
        prNumber: row.po_number,
        title: `${row.title} � Final Verify`,
        requester: row.requester_name,
        department: row.department_name,
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.grand_total),
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: 'Pending Buyer Verify',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'PO',
        requesterRole: 'SCM Manager',
        requesterAvatar: 'S',
        justification: 'SCM Manager signed � final verify before sending to vendor',
        isPostRfq: false,
        actionPath: '/scm/buyer-final-verify',
      });
    }

    const [buyerReviseRows] = await pool.query(
      `SELECT po.id AS po_id, po.po_number, po.grand_total, po.pr_id, pr.title, pr.priority,
              d.name AS department_name, u.name AS requester_name, wt.created_at AS task_created_at, wt.due_date,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code
       FROM purchase_orders po
       JOIN purchase_requests pr ON pr.id = po.pr_id
       JOIN departments d ON d.id = pr.department_id
       JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = pr.entity_id
       LEFT JOIN workflow_tasks wt ON wt.pr_id = po.pr_id
         AND wt.task_type = 'PO_REVISION' AND wt.status = 'pending'
       WHERE po.status = 'draft'
         AND EXISTS (
           SELECT 1 FROM pr_approvals pa
           WHERE pa.pr_id = po.pr_id AND pa.stage = 'PO_SENT_BACK'
         )
       ORDER BY po.updated_at DESC`
    );
    for (const row of buyerReviseRows) {
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date, APPROVAL_SLA_HOURS * 2);
      tasks.push({
        id: `po-revise-${row.po_id}`,
        taskId: row.po_id,
        poId: row.po_id,
        prId: row.pr_id,
        prNumber: row.po_number,
        title: `${row.title} � Revise PO`,
        requester: row.requester_name,
        department: row.department_name,
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.grand_total),
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: 'Sent Back � Revise PO',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'PO',
        requesterRole: 'SCM Manager',
        requesterAvatar: 'S',
        justification: 'SCM Manager sent the PO back � revise and resubmit for sign',
        isPostRfq: false,
        isPoRevise: true,
        actionPath: `/scm/create-po?poId=${row.po_id}`,
      });
    }
  }

  if (user.role === 'SCM Manager') {
    // Same Meet (RGML) vs Rajeev split as listPurchaseOrders — never show the other manager's sign queue in My Tasks.
    const managerEmail = String(user.email || '').trim().toLowerCase();
    const [poSignRows] = await pool.query(
      `SELECT po.id AS po_id, po.po_number, po.grand_total, po.pr_id, po.updated_at,
              COALESCE(NULLIF(TRIM(pr.title), ''), CONCAT('Manual ', IF(po.purchase_type = 'work_order', 'WO', 'PO'))) AS title,
              COALESCE(pr.priority, 'MEDIUM') AS priority,
              COALESCE(d.name, '') AS department_name,
              COALESCE(u.name, 'SCM Buyer') AS requester_name,
              wt.created_at AS task_created_at, wt.due_date,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code
       FROM purchase_orders po
       LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
       LEFT JOIN departments d ON d.id = pr.department_id
       LEFT JOIN users u ON u.id = COALESCE(pr.requester_id, po.created_by)
       LEFT JOIN entity_masters e ON e.id = COALESCE(po.entity_id, pr.entity_id)
       LEFT JOIN workflow_tasks wt ON wt.pr_id = po.pr_id
         AND wt.task_type = 'PO_APPROVAL' AND wt.status = 'pending'
         AND (wt.assigned_user_id IS NULL OR wt.assigned_user_id = ?)
       WHERE po.status = 'pending_approval'
         AND COALESCE(pr.po_creation_by, 'scm') <> 'requester'
         AND COALESCE(po.po_sign_step, '') NOT IN ('l1', 'mugesh', 'requester', 'signed')
         AND (
           po.approval_manager_id = ?
           OR (
             po.approval_manager_id IS NULL
             AND (
               (
                 ? = 'rajeev.v@refex.co.in'
                 AND NOT (
                   LOWER(IFNULL(po.entity, '')) LIKE '%rgml%'
                   OR LOWER(IFNULL(po.entity, '')) LIKE '%green mobility%'
                   OR UPPER(IFNULL(e.code, '')) = 'RGML'
                   OR LOWER(IFNULL(e.name, '')) LIKE '%green mobility%'
                 )
               )
               OR (
                 ? = 'meet.g@refex.co.in'
                 AND (
                   LOWER(IFNULL(po.entity, '')) LIKE '%rgml%'
                   OR LOWER(IFNULL(po.entity, '')) LIKE '%green mobility%'
                   OR UPPER(IFNULL(e.code, '')) = 'RGML'
                   OR LOWER(IFNULL(e.name, '')) LIKE '%green mobility%'
                 )
               )
               OR (
                 ? NOT IN ('rajeev.v@refex.co.in', 'meet.g@refex.co.in')
                 AND EXISTS (
                   SELECT 1 FROM workflow_tasks wt_own
                   WHERE wt_own.pr_id = po.pr_id
                     AND wt_own.task_type = 'PO_APPROVAL'
                     AND wt_own.status = 'pending'
                     AND wt_own.assigned_user_id = ?
                 )
               )
             )
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM workflow_tasks wt_other
           WHERE wt_other.pr_id = po.pr_id
             AND wt_other.task_type = 'PO_APPROVAL'
             AND wt_other.status = 'pending'
             AND wt_other.assigned_user_id IS NOT NULL
             AND wt_other.assigned_user_id <> ?
         )
       ORDER BY po.updated_at DESC`,
      [user.id, user.id, managerEmail, managerEmail, managerEmail, user.id, user.id]
    );
    for (const row of poSignRows) {
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date, APPROVAL_SLA_HOURS * 2);
      tasks.push({
        id: `po-sign-${row.po_id}`,
        taskId: row.po_id,
        poId: row.po_id,
        prId: row.pr_id || null,
        prNumber: row.po_number,
        title: `${row.title} � PO Sign`,
        requester: row.requester_name,
        department: row.department_name || '�',
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.grand_total),
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: 'Pending SCM Manager Sign',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'PO',
        requesterRole: 'SCM Buyer',
        requesterAvatar: 'B',
        justification: 'PO awaiting SCM Manager signature',
        isPostRfq: false,
        isPoSign: true,
        actionPath: '/scm/po-approval',
      });
    }
  }

  // Requester-created PO: Mugesh Sign & Upload. Not an SCM task.
  {
    const [requesterPoRows] = await pool.query(
      `SELECT po.id AS po_id, po.po_number, po.grand_total, po.pr_id, po.po_sign_step,
              COALESCE(NULLIF(TRIM(pr.title), ''), po.po_number) AS title,
              COALESCE(pr.priority, 'MEDIUM') AS priority,
              COALESCE(d.name, '') AS department_name,
              COALESCE(u.name, '') AS requester_name,
              wt.created_at AS task_created_at, wt.due_date, wt.task_type,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code
       FROM workflow_tasks wt
       JOIN purchase_orders po ON po.pr_id = wt.pr_id
         AND po.status = 'pending_approval'
         AND po.po_sign_step = CASE WHEN wt.task_type = 'PO_MUGESH_SIGN' THEN 'mugesh' ELSE 'l1' END
       LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
       LEFT JOIN departments d ON d.id = pr.department_id
       LEFT JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = COALESCE(po.entity_id, pr.entity_id)
       WHERE wt.status = 'pending'
         AND wt.assigned_user_id = ?
         AND wt.task_type IN ('PO_APPROVAL', 'PO_MUGESH_SIGN')
       ORDER BY wt.created_at DESC`,
      [user.id]
    );
    for (const row of requesterPoRows) {
      const isMugesh = row.task_type === 'PO_MUGESH_SIGN' || row.po_sign_step === 'mugesh';
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date, APPROVAL_SLA_HOURS * 2);
      tasks.push({
        id: isMugesh ? `po-mugesh-${row.po_id}` : `po-l1-${row.po_id}`,
        taskId: row.po_id,
        poId: row.po_id,
        prId: row.pr_id || null,
        prNumber: row.po_number,
        title: isMugesh ? `${row.title} — Sign & Upload` : `${row.title} — L1 PO Approval`,
        requester: row.requester_name,
        department: row.department_name || '',
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.grand_total),
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: isMugesh ? 'Sign & Upload' : 'L1 Manager Approval',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'PO',
        requesterRole: 'Requester',
        requesterAvatar: 'R',
        justification: isMugesh
          ? 'Upload the signed PO'
          : 'Requester PO awaiting L1 Manager approval',
        isPostRfq: false,
        isRequesterPoL1: !isMugesh,
        isMugeshSign: isMugesh,
        actionPath: isMugesh ? '/scm/po-approval' : undefined,
      });
    }

    const [requesterReviseRows] = await pool.query(
      `SELECT po.id AS po_id, po.po_number, po.grand_total, po.pr_id,
              COALESCE(NULLIF(TRIM(pr.title), ''), po.po_number) AS title,
              COALESCE(pr.priority, 'MEDIUM') AS priority,
              COALESCE(d.name, '') AS department_name,
              COALESCE(u.name, '') AS requester_name,
              wt.created_at AS task_created_at, wt.due_date,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code
       FROM workflow_tasks wt
       JOIN purchase_orders po ON po.pr_id = wt.pr_id
         AND po.status = 'draft'
         AND po.po_sign_step = 'requester'
       LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
       LEFT JOIN departments d ON d.id = pr.department_id
       LEFT JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = COALESCE(po.entity_id, pr.entity_id)
       WHERE wt.status = 'pending'
         AND wt.assigned_user_id = ?
         AND wt.task_type = 'PO_REVISION'
       ORDER BY wt.created_at DESC`,
      [user.id]
    );
    for (const row of requesterReviseRows) {
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date, APPROVAL_SLA_HOURS * 2);
      tasks.push({
        id: `po-requester-revise-${row.po_id}`,
        taskId: row.po_id,
        poId: row.po_id,
        prId: row.pr_id || null,
        prNumber: row.po_number,
        title: `${row.title} — Revise PO`,
        requester: row.requester_name,
        department: row.department_name || '',
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.grand_total),
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: 'Sent Back — Revise PO',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'PO',
        requesterRole: 'L1 Manager',
        requesterAvatar: 'L',
        justification: 'L1 Manager sent the PO back — revise and resubmit',
        isPostRfq: false,
        isPoRevise: true,
        isRequesterCreatePo: true,
        actionPath: `/scm/create-po?poId=${row.po_id}&from=tasks`,
      });
    }
  }

  // Cloud Subscription — Mugesh invoice upload (Mugesh only — never L2 / Srivaths)
  {
    const [invoiceTaskRows] = await pool.query(
      `SELECT wt.id AS task_id, wt.pr_id, wt.created_at AS task_created_at, wt.due_date,
              pr.pr_number, pr.title, pr.total_amount, pr.priority, pr.justification,
              pr.currency, pr.purchase_type, pr.status AS pr_status,
              d.name AS department_name, u.name AS requester_name,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code,
              i.id AS invoice_id, au.email AS assigned_email
       FROM workflow_tasks wt
       JOIN purchase_requests pr ON pr.id = wt.pr_id
       JOIN departments d ON d.id = pr.department_id
       JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = pr.entity_id
       LEFT JOIN users au ON au.id = wt.assigned_user_id
       LEFT JOIN purchase_orders po ON po.id = (
         SELECT po2.id FROM purchase_orders po2
         WHERE po2.pr_id = pr.id
           AND (
             po2.purchase_type IN ('sass', 'saas', 'cloud_subscription', 'online_purchase')
             OR po2.po_number LIKE 'CS-%'
             OR po2.po_number LIKE 'OP-%'
           )
         ORDER BY po2.id DESC
         LIMIT 1
       )
       LEFT JOIN invoices i ON i.id = (
         SELECT i2.id FROM invoices i2
         WHERE i2.po_id = po.id
         ORDER BY i2.id DESC
         LIMIT 1
       )
       WHERE wt.status = 'pending'
         AND wt.task_type = 'INVOICE_UPLOAD'
         AND pr.status = ?
         AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         )
       ORDER BY wt.created_at DESC`,
      [PR_STATUS.AWAITING_INVOICE, user.id, userEmail, userEmail]
    );
    const seenInvoicePr = new Set(
      tasks.filter((t) => t.isSassInvoiceUpload).map((t) => Number(t.prId)).filter(Boolean)
    );
    for (const row of invoiceTaskRows) {
      if (seenInvoicePr.has(Number(row.pr_id))) continue;
      const assignedEmail = String(row.assigned_email || '').toLowerCase().trim();
      // Strict: Mugesh invoice upload only for Mugesh login
      const allowed = viewerIsMugesh || userEmail === mugeshEmail;
      if (!allowed) continue;
      // Extra guard if assignee email is present and is not Mugesh
      if (assignedEmail && assignedEmail !== mugeshEmail && assignedEmail !== userEmail) continue;
      seenInvoicePr.add(Number(row.pr_id));
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date, APPROVAL_SLA_HOURS * 2);
      // Insert pending invoice tasks at the front so Mugesh sees them with other open work
      tasks.unshift({
        id: `sass-invoice-${row.pr_id}`,
        taskId: row.task_id,
        prId: row.pr_id,
        invoiceId: row.invoice_id || null,
        prNumber: row.pr_number,
        title: `${row.title} � Invoice Upload`,
        requester: row.requester_name,
        department: row.department_name,
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.total_amount) || 0,
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: 'Pending Mugesh Invoice Upload',
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: purchaseTypeLabel(row.purchase_type) || 'Cloud Subscription',
        requesterRole: 'Requester',
        requesterAvatar: (row.requester_name || 'R').charAt(0).toUpperCase(),
        justification: row.justification || '',
        isPostRfq: false,
        isSass: true,
        isSassInvoiceUpload: true,
        requireInvoiceUpload: true,
        purchaseType: row.purchase_type || 'sass',
        purchaseTypeLabel: purchaseTypeLabel(row.purchase_type) || 'Cloud Subscription',
        currency: row.currency || 'INR',
        vendorSelection: 'own',
      });
    }
  }

  // Cloud Subscription renewals � direct L1 / subsequent approvers (no new PR)
  {
    const [renewalTaskRows] = await pool.query(
      `SELECT wt.id AS task_id, wt.pr_id, wt.created_at AS task_created_at, wt.due_date,
              wt.subscription_renewal_id, wt.assigned_role,
              pr.pr_number, pr.title, pr.total_amount, pr.priority, pr.justification,
              pr.currency, pr.purchase_type,
              d.name AS department_name, u.name AS requester_name,
              e.id AS entity_id, e.name AS entity_name, e.code AS entity_code,
              sr.renewal_number_label, sr.renewal_number, sr.status AS renewal_status,
              sr.new_start_date, sr.new_expiry_date, sr.billing_frequency,
              cs.subscription_number, cs.id AS subscription_id
       FROM workflow_tasks wt
       JOIN purchase_requests pr ON pr.id = wt.pr_id
       JOIN departments d ON d.id = pr.department_id
       JOIN users u ON u.id = pr.requester_id
       LEFT JOIN entity_masters e ON e.id = pr.entity_id
       LEFT JOIN users au ON au.id = wt.assigned_user_id
       LEFT JOIN subscription_renewals sr ON sr.id = wt.subscription_renewal_id
       LEFT JOIN cloud_subscriptions cs ON cs.id = sr.subscription_id
       WHERE wt.status = 'pending'
         AND wt.task_type = 'SUBSCRIPTION_RENEWAL'
         AND (
           wt.assigned_user_id = ?
           OR (? <> '' AND LOWER(TRIM(au.email)) = ?)
         )
       ORDER BY wt.created_at DESC`,
      [user.id, userEmail, userEmail]
    );
    const seenRenewal = new Set(
      tasks.filter((t) => t.isSubscriptionRenewal).map((t) => Number(t.renewalId)).filter(Boolean)
    );
    for (const row of renewalTaskRows) {
      const renewalId = Number(row.subscription_renewal_id);
      if (!renewalId || seenRenewal.has(renewalId)) continue;
      // Mugesh (CFO) renewal steps must not appear on Srivaths / L2 login
      if (String(row.assigned_role || '') === 'CFO' && !(viewerIsMugesh || userEmail === mugeshEmail)) {
        continue;
      }
      // L2 renewal steps must not appear on Mugesh login
      if (String(row.assigned_role || '') === 'PR Manager' && (viewerIsMugesh || userEmail === mugeshEmail)) {
        continue;
      }
      seenRenewal.add(renewalId);
      const sla = buildPoTaskSlaFields(row.task_created_at, row.due_date);
      const label = row.renewal_number_label || `REN-${String(row.renewal_number || 0).padStart(4, '0')}`;
      tasks.unshift({
        id: `sub-renewal-${renewalId}`,
        taskId: row.task_id,
        prId: row.pr_id,
        renewalId,
        subscriptionId: row.subscription_id || null,
        prNumber: `${row.pr_number} � ${label}`,
        title: `${row.title || 'Cloud Subscription'} � Renewal ${label}`,
        requester: row.requester_name,
        department: row.department_name,
        entityId: row.entity_id || null,
        entityName: row.entity_name || '',
        entityCode: row.entity_code || '',
        totalAmount: Number(row.total_amount) || 0,
        priority: mapPriorityToFrontend(row.priority),
        status: 'pending_approval',
        statusUI: `Renewal � ${row.assigned_role || 'Approval'} Pending`,
        submittedDate: sla.submittedDate,
        dueDate: sla.dueDate,
        slaRemaining: sla.slaRemaining,
        isOverdue: sla.isOverdue,
        lineItems: 0,
        requestType: 'Cloud Subscription Renewal',
        requesterRole: 'Requester',
        requesterAvatar: (row.requester_name || 'R').charAt(0).toUpperCase(),
        justification: row.justification || '',
        isPostRfq: false,
        isSass: true,
        isSubscriptionRenewal: true,
        purchaseType: row.purchase_type || 'sass',
        purchaseTypeLabel: 'Cloud Subscription',
        currency: row.currency || 'INR',
        vendorSelection: 'own',
        billingFrequency: row.billing_frequency || '',
        subscriptionNumber: row.subscription_number || '',
        renewalPeriod:
          row.new_start_date && row.new_expiry_date
            ? `${String(row.new_start_date).slice(0, 10)} ? ${String(row.new_expiry_date).slice(0, 10)}`
            : '',
      });
    }
  }

  // Final guard: Mugesh-only Cloud Subscription tasks never leak to Srivaths / other users
  const mugeshOnlyViewer = viewerIsMugesh || userEmail === mugeshEmail;
  return tasks.filter((t) => {
    if (t?.isSassInvoiceUpload && !mugeshOnlyViewer) return false;
    if (
      t?.isSubscriptionRenewal &&
      String(t.statusUI || '').toLowerCase().includes('cfo') &&
      !mugeshOnlyViewer
    ) {
      return false;
    }
    return true;
  });
}

export function toRequesterDashboardFormat(pr) {
  return {
    // Dashboard-compatible fields
    id: pr.prNumber,
    prId: pr.id,
    title: pr.title,
    department: pr.department,
    entityId: pr.entityId || null,
    entityName: pr.entityName || '',
    entityCode: pr.entityCode || '',
    entityCostCenter: pr.entityCostCenter || '',
    amount: pr.totalAmount,
    status: pr.statusFrontend,
    priority: pr.priorityLower,
    date: pr.submittedDate || pr.createdAt,
    items: pr.items,
    requestType: pr.requestType,
    // Full fields for Track PR / expanded views
    prNumber: pr.prNumber,
    totalAmount: pr.totalAmount,
    statusRaw: pr.status,
    statusFrontend: pr.statusFrontend,
    statusUI: pr.statusUI,
    priorityLower: pr.priorityLower,
    submittedDate: pr.submittedDate,
    createdAt: pr.createdAt,
    requiredDate: pr.requiredDate,
    justification: pr.justification,
    requestCategory: pr.requestCategory || '',
    projectDetail: pr.projectDetail || '',
    specialNotes: pr.specialNotes || '',
    lineItems: pr.lineItems,
    approvalHistory: pr.approvalHistory,
    requester: pr.requester,
    requesterId: pr.requesterId || null,
    vendorSelection: pr.vendorSelection,
    prFlow: pr.prFlow,
    poCreationBy: pr.poCreationBy === 'requester' ? 'requester' : 'scm',
    currentStage: pr.currentStage,
    currentApprover: pr.currentApprover || null,
    l1Manager: pr.l1Manager || null,
    scmBuyer: pr.scmBuyer || null,
    poId: pr.poId || null,
    poNumber: pr.poNumber || '',
    poStatus: pr.poStatus || '',
    poDocumentAvailable: Boolean(pr.poDocumentAvailable),
    poSentBack: Boolean(pr.poSentBack),
    hasPurchaseOrder: Boolean(pr.hasPurchaseOrder || pr.poId),
  };
}

export function toManagerDashboardFormat(pr) {
  const due = new Date(pr.submittedDate);
  due.setDate(due.getDate() + 5);
  const isPostRfq = Boolean(
    POST_RFQ_ROLE_MAP['PR Manager'] &&
      (pr.status === PR_STATUS.PENDING_RFQ_L2_APPROVAL ||
        pr.status === PR_STATUS.PENDING_RFQ_MANAGER_APPROVAL ||
        pr.status === PR_STATUS.PENDING_RFQ_CFO_APPROVAL ||
        pr.status === PR_STATUS.PENDING_BUSINESS_APPROVAL)
  );
  return {
    id: pr.prNumber,
    prId: pr.id,
    title: pr.title,
    requester: pr.requester,
    department: pr.department,
    entityName: pr.entityName || '',
    entityCode: pr.entityCode || '',
    amount: pr.totalAmount,
    currency: normalizeCurrency(pr.currency),
    priority: pr.priority,
    status: pr.statusUI,
    statusKey: pr.status,
    isPostRfq,
    submittedDate: pr.submittedDate,
    dueDate: formatDate(due),
    isOverdue: false,
    justification: pr.justification,
    lineItems: pr.lineItems,
    approvalHistory: pr.approvalHistory,
  };
}

export function toCfoDashboardFormat(pr) {
  const due = new Date(pr.submittedDate || Date.now());
  due.setDate(due.getDate() + 5);
  const submittedAt = pr.submittedDate ? new Date(pr.submittedDate) : new Date();
  const daysWaiting = Math.max(0, Math.floor((Date.now() - submittedAt.getTime()) / 86400000));
  const entityKey = pr.entityId != null ? String(pr.entityId) : 'unassigned';
  return {
    id: pr.prNumber,
    prId: pr.id,
    title: pr.title,
    requester: pr.requester,
    department: pr.department,
    entity: entityKey,
    entityName: pr.entityName || (entityKey === 'unassigned' ? 'Unassigned Entity' : ''),
    entityCode: pr.entityCode || '',
    amount: pr.totalAmount,
    currency: normalizeCurrency(pr.currency),
    priority: pr.priority,
    status:
      isSassPurchaseType(pr.purchaseType)
        ? pr.status === PR_STATUS.PENDING_CFO_APPROVAL
          ? 'Pending Mugesh Approval'
          : pr.statusUI
        : pr.status === PR_STATUS.PENDING_CFO_APPROVAL || pr.status === PR_STATUS.PENDING_RFQ_CFO_APPROVAL
        ? 'Pending CFO Approval'
        : pr.statusUI,
    submittedDate: pr.submittedDate,
    dueDate: formatDate(due),
    justification: pr.justification,
    isHighValue: Number(pr.totalAmount) >= CFO_HIGH_VALUE_THRESHOLD,
    isOverdue: daysWaiting > 5,
    vendorSelection: normalizeVendorSelection(pr.vendorSelection),
    purchaseType: pr.purchaseType || 'purchase_order',
    isSass: isSassPurchaseType(pr.purchaseType),
    requireInvoiceUpload: false,
    lineItems: (pr.lineItems || []).map((li) => ({
      id: String(li.id),
      itemName: li.itemName || li.description,
      description: li.description,
      quantity: li.quantity,
      unit: li.unit || li.uom || 'Nos',
      estimatedPrice: li.unitPrice,
      totalPrice: li.total,
      gstPercentage: li.gstPercentage,
      category: li.category,
    })),
    approvalHistory: (pr.approvalHistory || []).map((h) => ({
      stage: h.stage,
      approver: h.user,
      role: h.role,
      action: h.status,
      remarks: h.remarks,
      timestamp: h.date,
    })),
  };
}

/** Requester may permanently delete their own draft PRs only. */
export async function deleteRequesterDraftPurchaseRequest(user, prId) {
  const id = Number(prId);
  if (!id) throw new Error('PR id is required');
  if (user?.role !== 'Requester') {
    throw new Error('Only requesters can delete draft purchase requests');
  }

  const [rows] = await pool.query(
    `SELECT id, pr_number, status, requester_id FROM purchase_requests WHERE id = ? LIMIT 1`,
    [id]
  );
  if (!rows.length) throw new Error('Purchase request not found');

  const pr = rows[0];
  const status = String(pr.status || '').toUpperCase();
  if (status !== PR_STATUS.DRAFT) {
    throw new Error('Only draft purchase requests can be deleted');
  }
  if (Number(pr.requester_id) !== Number(user.id)) {
    throw new Error('You can only delete your own draft PRs');
  }

  return deletePurchaseRequestCascade(id);
}
