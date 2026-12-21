import pool from '../config/db.js';
import { resolveNewJoinersRfqAssignee } from '../services/newJoinersLaptopWorkflow.js';

/** Menu permissions that open the post-PO screens (Admin → User Permissions). */
export const VENDOR_ACCEPTANCE_PERMS = ['nav.requester_vendor_po_acceptance', 'nav.vendor_po_acceptance'];
export const GRN_PERMS = ['nav.grn'];
export const VENDOR_INVOICE_PERMS = ['nav.requester_vendor_invoice', 'nav.vendor_invoice'];

/** Post-PO work that can be assigned to a person. */
const FULFILLMENT_TASK_TYPES = ['PO_VENDOR_ACCEPTANCE', 'GRN_ENTRY', 'INVOICE_ENTRY', 'INVOICE_UPLOAD'];

const NEW_JOINERS_TYPES = ['new_joiners_laptop', 'new_joiner_laptop', 'newjoinerslaptop', 'njl'];

/** IT Vendor Selection and New Joiners: Reginold owns vendor acceptance and GRN. */
export function isReginoldFulfillmentPr(pr = {}) {
  const vendor = String(pr.vendor_selection || pr.vendorSelection || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const purchase = String(pr.purchase_type || pr.purchaseType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return (
    vendor === 'it' ||
    vendor === 'it_vendor' ||
    vendor === 'it_vendor_selection' ||
    NEW_JOINERS_TYPES.includes(purchase)
  );
}

function reginoldFlowSql(prAlias = 'pr') {
  return `(
    LOWER(IFNULL(${prAlias}.vendor_selection, '')) IN ('it', 'it_vendor', 'it_vendor_selection')
    OR LOWER(REPLACE(IFNULL(${prAlias}.purchase_type, ''), '-', '_')) IN ('new_joiners_laptop', 'new_joiner_laptop', 'newjoinerslaptop', 'njl')
  )`;
}

export async function getReginoldFulfillmentUserId() {
  const assignee = await resolveNewJoinersRfqAssignee(null);
  return assignee?.userId ? Number(assignee.userId) : 0;
}

export async function withReginoldFulfillmentScope(user, options = {}) {
  const next = { ...options };
  if (next.excludeReginoldFlow) {
    const reginoldId = await getReginoldFulfillmentUserId();
    next.userIsReginoldOwner = Boolean(reginoldId && Number(user?.id) === reginoldId);
  }
  return next;
}

/**
 * SQL filter for people who only see their own work (Requester, L1 Manager, …):
 * the PR they raised, or a post-PO task assigned to them. Two `?` → [userId, userId].
 * excludeReginoldFlow: requester ownership does not open IT / New Joiners acceptance or GRN.
 * taskTypes / pendingTasksOnly keep a completed acceptance or invoice task from opening GRN.
 */
export function ownFulfillmentSql(prAlias = 'pr', poAlias = 'po', options = {}) {
  const requesterOwns = options.excludeReginoldFlow
    ? `(${prAlias}.requester_id = ? AND NOT ${reginoldFlowSql(prAlias)})`
    : `${prAlias}.requester_id = ?`;
  const taskTypes = (options.taskTypes?.length ? options.taskTypes : FULFILLMENT_TASK_TYPES)
    .map((type) => `'${String(type).replace(/'/g, '')}'`)
    .join(', ');
  const pendingOnly = options.pendingTasksOnly ? `AND wt_own.status = 'pending'` : '';
  const reginoldOwns = options.userIsReginoldOwner ? `OR ${reginoldFlowSql(prAlias)}` : '';
  return ` AND (
    ${requesterOwns}
    ${reginoldOwns}
    OR EXISTS (
      SELECT 1 FROM workflow_tasks wt_own
      WHERE wt_own.pr_id = ${poAlias}.pr_id
        AND wt_own.assigned_user_id = ?
        AND wt_own.task_type IN (${taskTypes})
        ${pendingOnly}
    )
  )`;
}

/** True when this user raised the PO's PR or holds a post-PO task on it. */
export async function userOwnsFulfillment(user, poId, options = {}) {
  if (!user?.id || !poId) return false;
  const scoped = await withReginoldFulfillmentScope(user, options);
  const [rows] = await pool.query(
    `SELECT 1
     FROM purchase_orders po
     JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE po.id = ? ${ownFulfillmentSql('pr', 'po', scoped)}
     LIMIT 1`,
    [poId, user.id, user.id]
  );
  return rows.length > 0;
}
