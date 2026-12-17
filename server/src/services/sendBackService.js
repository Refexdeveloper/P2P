import pool from '../config/db.js';
import {
  listSendBackTargets,
  listAdminSendBackTargets,
  resolveSendBackTarget,
} from '../utils/sendBackTargets.js';
import {
  resolveScmBuyerUser,
  getPreferredScmManagerEmail,
  insertScmManagerPoApprovalTask,
  insertScmBuyerVerifyTask,
  resolveBuyerVerifyAssignee,
} from '../utils/scmAssignee.js';
import {
  getL1ManagerForEmail,
  getL2ManagerForEmail,
  ensureApproverUser,
} from './refexOneService.js';
import { queuePrApprovalPendingNotification, queuePostRfqActionNotification } from './emailService.js';

async function resolveHodUser(requesterEmail, departmentId) {
  let l1 = null;
  try {
    l1 = await getL1ManagerForEmail(requesterEmail);
  } catch {
    /* ignore */
  }
  if (!l1?.email) return { userId: null, email: null, name: null };
  const userId = await ensureApproverUser(l1, 'HOD Approver', departmentId);
  return { userId, email: l1.email, name: l1.name };
}

async function resolveL2User(requesterEmail, departmentId) {
  let l2 = null;
  try {
    l2 = await getL2ManagerForEmail(requesterEmail);
  } catch {
    /* ignore */
  }
  if (!l2?.email) return { userId: null, email: null, name: null };
  const userId = await ensureApproverUser(l2, 'PR Manager', departmentId);
  return { userId, email: l2.email, name: l2.name };
}

async function resolveRoleUser(role, conn = null) {
  if (role === 'SCM Buyer') {
    const buyer = await resolveScmBuyerUser(conn);
    return buyer
      ? { userId: buyer.id, email: buyer.email, name: buyer.name }
      : { userId: null, email: null, name: null };
  }
  const db = conn || pool;
  const [rows] = await db.query(
    `SELECT id, email, name FROM users WHERE role = ? AND is_active = 1 ORDER BY id ASC LIMIT 1`,
    [role]
  );
  if (!rows[0]) return { userId: null, email: null, name: null };
  return { userId: rows[0].id, email: rows[0].email, name: rows[0].name };
}

export async function getSendBackTargetsForPr(prId, { admin = false } = {}) {
  const [rows] = await pool.query(
    `SELECT status, vendor_selection, pr_flow FROM purchase_requests WHERE id = ?`,
    [prId]
  );
  if (!rows[0]) throw new Error('PR not found');
  if (admin) {
    return listAdminSendBackTargets(rows[0].status, rows[0].vendor_selection, rows[0].pr_flow);
  }
  return listSendBackTargets(rows[0].status, rows[0].vendor_selection, rows[0].pr_flow);
}

/**
 * Apply send-back to a selected previous stage.
 * `pr` is raw purchase_requests row.
 * @param {{ admin?: boolean }} options — admin may target any prior stage for the path
 */
export async function applySendBackToTarget(conn, pr, returnTo, remarks, actor, options = {}) {
  const target = resolveSendBackTarget(returnTo);
  if (!target) {
    throw new Error('Select a previous stage to send back to');
  }

  const admin = Boolean(options.admin);
  const allowed = (
    admin
      ? listAdminSendBackTargets(pr.status, pr.vendor_selection, pr.pr_flow)
      : listSendBackTargets(pr.status, pr.vendor_selection, pr.pr_flow)
  ).map((t) => t.key);
  if (!allowed.includes(target.key)) {
    throw new Error(`Cannot send back to ${target.label} from the current stage`);
  }

  const db = conn || pool;
  const newStatus = target.status;
  const newStage = target.stage;

  await db.query(
    `UPDATE workflow_tasks
     SET status = 'completed', completed_at = NOW()
     WHERE pr_id = ? AND status = 'pending'`,
    [pr.id]
  );

  const remarksText = String(remarks || '').trim();
  if (target.resetRfqSubmit || target.resetRfqFinalize || target.clearRecommendation || remarksText) {
    const sets = ['updated_at = NOW()'];
    const params = [];
    if (target.resetRfqFinalize) sets.push('finalized_at = NULL');
    if (target.resetRfqSubmit) sets.push('requester_submitted_at = NULL');
    if (target.clearRecommendation) {
      sets.push('recommended_invitation_id = NULL');
      sets.push('recommendation_justification = NULL');
    }
    if (remarksText) {
      sets.push('send_back_remarks = ?');
      params.push(
        `[${actor?.role || 'Approver'} → ${target.label}] ${remarksText}`
      );
    }
    params.push(pr.id);
    await db.query(`UPDATE rfq_configs SET ${sets.join(', ')} WHERE pr_id = ?`, params);
  }

  await db.query(
    `UPDATE purchase_requests SET status = ?, current_stage = ?, updated_at = NOW() WHERE id = ?`,
    [newStatus, newStage, pr.id]
  );

  let assignee = { userId: null, email: null, name: null };
  const [reqRows] = await db.query(`SELECT id, email, name FROM users WHERE id = ?`, [pr.requester_id]);
  const requester = reqRows[0] || null;

  if (target.taskType && target.assignedRole) {
    const due = new Date();
    due.setDate(due.getDate() + 3);
    const dueStr = due.toISOString().split('T')[0];

    if (target.assignedRole === 'Requester') {
      assignee = {
        userId: pr.requester_id,
        email: requester?.email || null,
        name: requester?.name || null,
      };
    } else if (target.assignedRole === 'HOD Approver') {
      if (pr.pr_flow === 'functional') {
        let chain = [];
        try {
          const raw = pr.approval_user_ids;
          if (Array.isArray(raw)) chain = raw.map(Number).filter((id) => id > 0);
          else if (typeof raw === 'string' && raw.trim()) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) chain = parsed.map(Number).filter((id) => id > 0);
          }
        } catch {
          chain = [];
        }
        const firstId = chain[0] || pr.approval_user_id;
        if (firstId) {
          const [stdRows] = await db.query(
            `SELECT id, email, name FROM users WHERE id = ? AND is_active = 1 LIMIT 1`,
            [firstId]
          );
          assignee = stdRows[0]
            ? { userId: stdRows[0].id, email: stdRows[0].email, name: stdRows[0].name }
            : { userId: firstId, email: null, name: null };
          await db.query(`UPDATE purchase_requests SET approval_user_id = ? WHERE id = ?`, [
            assignee.userId,
            pr.id,
          ]);
        }
      } else {
        assignee = await resolveHodUser(requester?.email || '', pr.department_id);
      }
    } else if (target.assignedRole === 'PR Manager') {
      assignee = await resolveL2User(requester?.email || '', pr.department_id);
    } else {
      assignee = await resolveRoleUser(target.assignedRole, db);
    }

    if (target.key === 'PO_SIGN') {
      const [poRows] = await db.query(
        `SELECT id, created_by FROM purchase_orders
         WHERE pr_id = ? AND status <> 'rejected'
         ORDER BY id DESC LIMIT 1`,
        [pr.id]
      );
      const approver = await insertScmManagerPoApprovalTask(
        db,
        pr.id,
        dueStr,
        poRows[0]?.created_by || null
      );
      if (poRows[0]?.id) {
        const [taskRows] = await db.query(
          `SELECT id FROM workflow_tasks
           WHERE pr_id = ? AND task_type = 'PO_APPROVAL' AND status = 'pending'
           ORDER BY id DESC LIMIT 1`,
          [pr.id]
        );
        if (taskRows[0]?.id) {
          await db.query(`UPDATE workflow_tasks SET po_id = ? WHERE id = ?`, [
            poRows[0].id,
            taskRows[0].id,
          ]);
        }
      }
      assignee = {
        userId: approver?.id || null,
        email: approver?.email || null,
        name: approver?.name || null,
      };
    } else if (target.key === 'BUYER_VERIFY') {
      const [poRows] = await db.query(
        `SELECT id, created_by FROM purchase_orders
         WHERE pr_id = ? AND status <> 'rejected'
         ORDER BY id DESC LIMIT 1`,
        [pr.id]
      );
      const buyer = await resolveBuyerVerifyAssignee(
        { created_by: poRows[0]?.created_by || null },
        db
      );
      await insertScmBuyerVerifyTask(db, pr.id, dueStr, buyer?.id || null);
      if (poRows[0]?.id) {
        const [taskRows] = await db.query(
          `SELECT id FROM workflow_tasks
           WHERE pr_id = ? AND task_type = 'PO_BUYER_VERIFY' AND status = 'pending'
           ORDER BY id DESC LIMIT 1`,
          [pr.id]
        );
        if (taskRows[0]?.id) {
          await db.query(`UPDATE workflow_tasks SET po_id = ? WHERE id = ?`, [
            poRows[0].id,
            taskRows[0].id,
          ]);
        }
      }
      assignee = {
        userId: buyer?.id || null,
        email: buyer?.email || null,
        name: buyer?.name || null,
      };
    } else {
      // SCM Buyer / SCM Manager: role-queue (null user) so any active user of that role can act
      const roleQueued =
        target.assignedRole === 'SCM Buyer' || target.assignedRole === 'SCM Manager';
      await db.query(
        `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
        [pr.id, target.taskType, target.assignedRole, roleQueued ? null : assignee.userId, dueStr]
      );
    }
  }

  return {
    target,
    newStatus,
    newStage,
    assignee,
    requester,
    remarksLine: `${remarks.trim()}\n[Sent back to: ${target.label}]`,
    actorRole: actor?.role || '',
  };
}

export function queueSendBackNotifications(updatedPr, applyResult) {
  const { target, assignee, requester } = applyResult;
  const rajeevCc = [getPreferredScmManagerEmail()].filter(Boolean);
  const sendBackRemarks = String(applyResult.remarksLine || '').trim();

  if (target.key === 'REQUESTER') {
    queuePostRfqActionNotification(
      updatedPr,
      applyResult.actorRole || 'Approver',
      'return',
      applyResult.remarksLine,
      {
        name: requester?.name || updatedPr.requester,
        email: requester?.email,
      },
      { editPr: true, ccEmails: rajeevCc }
    );
    return;
  }

  // Requester RFQ Entry — same "Sent Back" mail family (admin Notification Logs)
  if (target.key === 'REQUESTER_RFQ' && (assignee?.email || requester?.email)) {
    queuePostRfqActionNotification(
      updatedPr,
      applyResult.actorRole || 'Approver',
      'return',
      applyResult.remarksLine,
      {
        name: assignee?.name || requester?.name || updatedPr.requester,
        email: assignee?.email || requester?.email,
      },
      { editPr: false, ccEmails: rajeevCc }
    );
    return;
  }

  if (assignee?.email && target.assignedRole) {
    const isRfqEntry = target.taskType === 'RFQ_ENTRY';
    const isCreatePo =
      target.key === 'SCM_PO' ||
      String(target.label || '').toLowerCase().includes('create po') ||
      (target.taskType === 'RFQ_POST_APPROVAL' && target.assignedRole === 'SCM Buyer');
    const notifyEmails =
      target.assignedRole === 'SCM Buyer'
        ? undefined
        : [assignee.email];
    const mailOpts = {
      postRfq: target.taskType === 'RFQ_POST_APPROVAL',
      rfqEntry: isRfqEntry,
      createPo: isCreatePo,
      stageLabel: `Sent back — ${target.label}`,
      sendBackRemarks,
      approverEmails: notifyEmails,
      approverName: target.assignedRole === 'SCM Buyer' ? 'SCM Buyer' : assignee.name || undefined,
      // Always CC SCM Manager (Rajeev) on Create PO / workflow send-back mails
      ccEmails: rajeevCc,
    };
    // After quotation rounds, include negotiation + files (Standard Own / SCM vendor / Functional Own)
    if (target.taskType === 'RFQ_POST_APPROVAL' || isCreatePo || (isRfqEntry && updatedPr.vendorSelection === 'own')) {
      void import('./rfqService.js')
        .then(({ queuePostQuotationApprovalMail }) =>
          queuePostQuotationApprovalMail(updatedPr, target.assignedRole, mailOpts)
        )
        .catch((err) => {
          console.warn('Send-back RFQ pack mail failed, falling back:', err.message);
          queuePrApprovalPendingNotification(
            updatedPr,
            target.assignedRole,
            { name: updatedPr.requester, email: '' },
            updatedPr.departmentId ?? updatedPr.department_id ?? null,
            mailOpts
          );
        });
      return;
    }
    queuePrApprovalPendingNotification(
      updatedPr,
      target.assignedRole,
      { name: updatedPr.requester, email: '' },
      updatedPr.departmentId ?? updatedPr.department_id ?? null,
      mailOpts
    );
    return;
  }

  // Fallback: notify requester when assignee email is missing
  if (requester?.email || updatedPr.requester) {
    queuePostRfqActionNotification(
      updatedPr,
      applyResult.actorRole || 'Approver',
      'return',
      applyResult.remarksLine,
      {
        name: requester?.name || updatedPr.requester,
        email: requester?.email,
      },
      { ccEmails: rajeevCc }
    );
  }
}

const PO_STAGE_KEEP = new Set(['PO_SIGN', 'BUYER_VERIFY']);

/**
 * After admin moves a PR onto PO Sign or Buyer Verify, keep the latest PO
 * and put it on that step. Other targets still cancel open POs (caller).
 */
export async function syncLatestPoForAdminTarget(db, prId, targetKey) {
  if (!PO_STAGE_KEEP.has(targetKey)) return null;
  const [rows] = await db.query(
    `SELECT * FROM purchase_orders
     WHERE pr_id = ? AND status <> 'rejected'
     ORDER BY id DESC LIMIT 1`,
    [prId]
  );
  const po = rows[0];
  if (!po) {
    throw new Error('No purchase order on this PR. Move it to Create PO first.');
  }

  if (targetKey === 'PO_SIGN') {
    await db.query(
      `UPDATE purchase_orders SET
         status = 'pending_approval',
         value_approval_status = 'skipped',
         value_approval_level = 0,
         signed_pdf_path = NULL,
         signer_id = NULL,
         signature_name = NULL,
         signature_image_path = NULL,
         signature_image_data = NULL,
         signer_comments = NULL,
         signed_at = NULL,
         cancellation_reason = NULL,
         cancelled_by = NULL,
         cancelled_at = NULL,
         vendor_acceptance_status = NULL,
         vendor_acceptance_token = NULL,
         vendor_acceptance_mode = NULL,
         vendor_acceptance_remarks = NULL,
         vendor_notified_at = NULL,
         updated_at = NOW()
       WHERE id = ?`,
      [po.id]
    );
  } else {
    await db.query(
      `UPDATE purchase_orders SET
         status = 'pending_buyer_verify',
         cancellation_reason = NULL,
         cancelled_by = NULL,
         cancelled_at = NULL,
         vendor_acceptance_status = NULL,
         vendor_acceptance_token = NULL,
         vendor_acceptance_mode = NULL,
         vendor_acceptance_remarks = NULL,
         vendor_notified_at = NULL,
         updated_at = NOW()
       WHERE id = ?`,
      [po.id]
    );
  }

  await db.query(
    `UPDATE grn_headers SET status = 'rejected', updated_at = NOW()
     WHERE po_id = ? AND status <> 'rejected'`,
    [po.id]
  );
  await db.query(
    `UPDATE invoices SET status = 'rejected', updated_at = NOW()
     WHERE po_id = ? AND status <> 'rejected'`,
    [po.id]
  );
  return po.id;
}

export { listSendBackTargets, resolveSendBackTarget };
