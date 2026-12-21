import pool from '../config/db.js';
import { isMugeshActor, isSrivathsActor } from '../templates/emailUtils.js';

export const SUPER_ADMIN_ROLE = 'Super Admin';

/** Known users who must always resolve to a specific P2P role (Srivaths = Group CTO in UI; system role CFO). */
const EMAIL_ROLE_OVERRIDES = {
  'srivaths.varadharajan@refex.co.in': 'CFO',
  'tapas.s@refex.co.in': 'Accounts Payable',
  'meet.g@refex.co.in': 'SCM Manager',
};

/** Per-user nav override. Dinesh: insights only. Tapas: accounts module. Susmitha: PO Approval. */
const EMAIL_NAV_PERMISSIONS = {
  'srivaths.varadharajan@refex.co.in': ['nav.cfo_insights', 'nav.tasks'],
  'dinesh@refex.co.in': ['nav.cfo_insights', 'nav.tasks'],
  'tapas.s@refex.co.in': ['nav.accounts_dashboard', 'nav.invoice_verification', 'nav.payment'],
  'susmitha.s@refex.co.in': ['nav.po_approval', 'nav.tasks'],
};

export function getEmailNavPermissionOverride(email) {
  return EMAIL_NAV_PERMISSIONS[String(email || '').trim().toLowerCase()] || null;
}

/** UI designation for header/profile. Prefer the RefexOne role stored on the user. */
export function resolveUserDisplayRole(userRow = {}) {
  const email = String(userRow.email || '').trim().toLowerCase();
  const name = String(userRow.name || '').trim();
  if (isSrivathsActor({ email, name })) return 'Group CTO';
  if (email === 'dinesh@refex.co.in') return 'Group Chief Executive Officer';
  if (email === 'meet.g@refex.co.in') return 'COO-RGML';
  const designation = String(userRow.designation || '').trim();
  if (designation) return designation;
  if (isMugeshActor({ email, name })) return '';
  const role = String(userRow.role || '').trim();
  if (role === 'HOD Approver') return 'L1 Manager';
  if (role === 'PR Manager') return 'L2 Manager';
  if (role === 'CFO') return '';
  return role;
}

export async function syncEmailNavPermissions(userId, email) {
  const override = getEmailNavPermissionOverride(email);
  if (!override) return;
  await pool.query(`DELETE FROM user_permissions WHERE user_id = ?`, [userId]);
  for (const code of override) {
    await pool.query(
      `INSERT INTO user_permissions (user_id, permission_code) VALUES (?, ?)`,
      [userId, code]
    );
  }
}

export async function applyEmailRoleOverride(userRow) {
  const email = String(userRow.email || '').trim().toLowerCase();
  const targetRole = EMAIL_ROLE_OVERRIDES[email];
  if (!targetRole) return userRow;

  let next = userRow;
  if (userRow.role !== targetRole) {
    await pool.query(`UPDATE users SET role = ? WHERE id = ?`, [targetRole, userRow.id]);
    next = { ...userRow, role: targetRole };
  }

  // Meet must keep the full SCM Manager menu (PO Approval, sign, upload), even if SSO
  // first created him with another role's permissions.
  if (email === 'meet.g@refex.co.in') {
    const defaults = ROLE_DEFAULT_PERMISSIONS['SCM Manager'] || [];
    const [rows] = await pool.query(
      `SELECT permission_code FROM user_permissions WHERE user_id = ?`,
      [userRow.id]
    );
    const have = new Set(rows.map((row) => row.permission_code));
    const missing = defaults.some((code) => !have.has(code));
    if (missing || userRow.role !== targetRole) {
      await pool.query(`DELETE FROM user_permissions WHERE user_id = ?`, [userRow.id]);
      for (const code of defaults) {
        await pool.query(
          `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES (?, ?)`,
          [userRow.id, code]
        );
      }
    }
    return next;
  }

  if (userRow.role === targetRole) return userRow;

  await pool.query(`DELETE FROM user_permissions WHERE user_id = ?`, [userRow.id]);
  await seedUserPermissionsForRole(userRow.id, targetRole);
  return next;
}

export const NAV_ITEMS = [
  { code: 'nav.requester_dashboard', label: 'Dashboard', path: '/requester/dashboard', icon: 'ri-dashboard-line', group: 'Requester', sort: 10 },
  { code: 'nav.create_pr', label: 'Create PR', path: '/requester/create-pr', icon: 'ri-add-circle-line', group: 'Requester', sort: 11 },
  { code: 'nav.rfq_entry', label: 'RFQ Entry', path: '/requester/rfq-entry', icon: 'ri-file-edit-line', group: 'Requester', sort: 12 },
  { code: 'nav.requester_create_po', label: 'Create PO', path: '/scm/create-po', icon: 'ri-shopping-cart-2-line', group: 'Requester', sort: 13 },
  { code: 'nav.requester_buyer_final_verify', label: 'Buyer Final Verify', path: '/scm/buyer-final-verify', icon: 'ri-shield-check-line', group: 'Requester', sort: 14 },
  { code: 'nav.track_pr', label: 'Track PR', path: '/requester/track-pr', icon: 'ri-search-line', group: 'Requester', sort: 13 },
  { code: 'nav.requester_vendor_po_acceptance', label: 'Vendor PO Acceptance', path: '/requester/vendor-po-acceptance', icon: 'ri-shake-hands-line', group: 'Requester', sort: 14 },
  { code: 'nav.requester_vendor_invoice', label: 'Vendor Invoice', path: '/requester/vendor-invoice', icon: 'ri-file-invoice-line', group: 'Requester', sort: 16 },
  { code: 'nav.pr_manager_dashboard', label: 'My Tasks', path: '/tasks', icon: 'ri-task-line', group: 'L2 Manager', sort: 20 },
  { code: 'nav.rfq_approval', label: 'RFQ Approval', path: '/rfq-approval', icon: 'ri-bar-chart-box-line', group: 'Approvals', sort: 30 },
  { code: 'nav.tasks', label: 'My Tasks', path: '/tasks', icon: 'ri-task-line', group: 'General', sort: 40 },
  { code: 'nav.cfo_insights', label: 'Dashboard', path: '/dashboard', icon: 'ri-dashboard-line', group: 'CFO', sort: 50 },
  { code: 'nav.cfo_dashboard', label: 'PR Approvals', path: '/cfo/dashboard', icon: 'ri-checkbox-circle-line', group: 'CFO', sort: 51 },
  { code: 'nav.home_dashboard', label: 'Dashboard', path: '/', icon: 'ri-dashboard-line', group: 'General', sort: 5 },
  { code: 'nav.purchase_requests', label: 'Dashboard', path: '/scm/purchase-requests', icon: 'ri-dashboard-line', group: 'SCM', sort: 60 },
  { code: 'nav.scm_rfq_entry', label: 'RFQ Management', path: '/scm/rfq-entry', icon: 'ri-file-list-line', group: 'SCM', sort: 61 },
  { code: 'nav.scm_manager_dashboard', label: 'Dashboard', path: '/scm/manager-dashboard', icon: 'ri-dashboard-line', group: 'SCM Manager', sort: 65 },
  { code: 'nav.create_po', label: 'PO/WO Workspace', path: '/scm/create-po', icon: 'ri-shopping-cart-2-line', group: 'SCM', sort: 62 },
  { code: 'nav.track_po', label: 'PO/WO Tracker', path: '/scm/track-po', icon: 'ri-search-eye-line', group: 'SCM', sort: 63 },
  { code: 'nav.po_excel_import', label: 'PO Excel Import', path: '/scm/po-excel-import', icon: 'ri-file-excel-2-line', group: 'SCM', sort: 64 },
  { code: 'nav.item_master', label: 'Item Master', path: '/scm/item-master', icon: 'ri-box-3-line', group: 'Masters', sort: 200 },
  { code: 'nav.vendor_master', label: 'Vendor Master', path: '/scm/vendor-master', icon: 'ri-store-2-line', group: 'Masters', sort: 201 },
  { code: 'nav.category_master', label: 'Category Master', path: '/scm/category-master', icon: 'ri-price-tag-3-line', group: 'Masters', sort: 202 },
  { code: 'nav.entity_master', label: 'Entity Master', path: '/scm/entity-master', icon: 'ri-building-2-line', group: 'Masters', sort: 205 },
  { code: 'nav.department_master', label: 'Department Master', path: '/scm/department-master', icon: 'ri-organization-chart', group: 'Masters', sort: 206 },
  { code: 'nav.po_letterhead_master', label: 'PO Type Master', path: '/scm/po-type-master', icon: 'ri-file-list-3-line', group: 'Masters', sort: 203 },
  { code: 'nav.letterhead_master', label: 'Letterhead Master', path: '/scm/letterhead-master', icon: 'ri-layout-top-2-line', group: 'Masters', sort: 204 },
  { code: 'nav.vendor_quotation', label: 'Vendor Quotation Portal', path: '/scm/vendor-quotation-portal', icon: 'ri-price-tag-3-line', group: 'SCM', sort: 66 },
  { code: 'nav.vendor_comparison', label: 'Vendor Comparison', path: '/scm/vendor-comparison', icon: 'ri-bar-chart-box-line', group: 'SCM', sort: 67 },
  { code: 'nav.technical_clearance', label: 'Technical Clearance', path: '/scm/technical-clearance', icon: 'ri-shield-check-line', group: 'SCM', sort: 68 },
  { code: 'nav.po_approval', label: 'PO Approval', path: '/scm/po-approval', icon: 'ri-checkbox-circle-line', group: 'SCM', sort: 69 },
  { code: 'nav.buyer_final_verify', label: 'Approved PO verification', path: '/scm/buyer-final-verify', icon: 'ri-shield-check-line', group: 'SCM', sort: 70 },
  { code: 'nav.vendor_po_acceptance', label: 'Vendor PO Acceptance', path: '/scm/vendor-po-acceptance', icon: 'ri-shake-hands-line', group: 'SCM', sort: 71 },
  { code: 'nav.vendor_invoice', label: 'Vendor Invoice', path: '/scm/vendor-invoice', icon: 'ri-file-invoice-line', group: 'SCM', sort: 72 },
  { code: 'nav.grn', label: 'GRN', path: '/grn', icon: 'ri-truck-line', group: 'SCM', sort: 73 },
  { code: 'nav.accounts_dashboard', label: 'Dashboard', path: '/accounts/dashboard', icon: 'ri-dashboard-line', group: 'Accounts', sort: 79 },
  { code: 'nav.invoice_verification', label: '3-Way Match', path: '/accounts/invoice-verification', icon: 'ri-file-search-line', group: 'Accounts', sort: 80 },
  { code: 'nav.payment', label: 'Payment', path: '/accounts/payment', icon: 'ri-bank-card-line', group: 'Accounts', sort: 81 },
  { code: 'nav.payment_authorization', label: 'Payment Authorization', path: '/accounts/scm-payment-approval', icon: 'ri-shield-check-line', group: 'SCM Manager', sort: 82 },
  { code: 'nav.functional_evaluate', label: 'Evaluate PR', path: '/functional/evaluate-pr', icon: 'ri-dashboard-line', group: 'Functional', sort: 90 },
  { code: 'nav.tech_evaluation', label: 'Technical Evaluation', path: '/tech-evaluator/rfq-evaluation', icon: 'ri-star-line', group: 'Tech', sort: 100 },
  { code: 'nav.vendor_dashboard', label: 'Dashboard', path: '/vendor/dashboard', icon: 'ri-dashboard-line', group: 'Vendor', sort: 110 },
  { code: 'nav.admin_users', label: 'User Permissions', path: '/admin/user-permissions', icon: 'ri-shield-user-line', group: 'Admin', sort: 1 },
  { code: 'nav.admin_email_logs', label: 'Notification Logs', path: '/admin/email-logs', icon: 'ri-notification-3-line', group: 'Admin', sort: 2 },
  { code: 'nav.admin_scm_signature', label: 'SCM Signature', path: '/admin/scm-signature', icon: 'ri-quill-pen-line', group: 'Admin', sort: 3 },
];

export const ROLE_DEFAULT_PERMISSIONS = {
  Requester: [
    'nav.requester_dashboard',
    'nav.create_pr',
    'nav.rfq_entry',
    'nav.requester_create_po',
    'nav.requester_buyer_final_verify',
    'nav.track_pr',
    'nav.requester_vendor_po_acceptance',
    'nav.grn',
    'nav.requester_vendor_invoice',
    'nav.item_master',
    'nav.vendor_master',
    'nav.category_master',
    'nav.entity_master',
    'nav.department_master',
    'nav.letterhead_master',
  ],
  HR: [
    'nav.requester_dashboard',
    'nav.create_pr',
    'nav.track_pr',
    'nav.department_master',
    'nav.entity_master',
  ],
  'PR Manager': ['nav.pr_manager_dashboard', 'nav.rfq_approval', 'nav.create_pr', 'nav.track_pr'],
  CFO: ['nav.cfo_insights', 'nav.cfo_dashboard', 'nav.tasks'],
  'HOD Approver': ['nav.tasks', 'nav.rfq_approval', 'nav.create_pr', 'nav.track_pr'],
  'SCM Buyer': [
    'nav.purchase_requests',
    'nav.scm_rfq_entry',
    'nav.create_po',
    'nav.buyer_final_verify',
    'nav.track_po',
    'nav.item_master',
    'nav.vendor_master',
    'nav.category_master',
    'nav.entity_master',
    'nav.department_master',
    'nav.po_letterhead_master',
    'nav.letterhead_master',
    'nav.po_excel_import',
    'nav.vendor_quotation',
    'nav.vendor_comparison',
    'nav.technical_clearance',
    'nav.po_approval',
    'nav.vendor_invoice',
    'nav.grn',
  ],
  'SCM Manager': [
    'nav.scm_manager_dashboard',
    'nav.po_approval',
    'nav.rfq_approval',
    'nav.tasks',
    'nav.track_po',
    'nav.payment_authorization',
    'nav.item_master',
    'nav.vendor_master',
    'nav.category_master',
    'nav.entity_master',
    'nav.department_master',
    'nav.po_letterhead_master',
    'nav.letterhead_master',
  ],
  'Accounts Payable': ['nav.accounts_dashboard', 'nav.invoice_verification', 'nav.payment'],
  'Accounts Manager': [
    'nav.accounts_dashboard',
    'nav.invoice_verification',
    'nav.payment',
    'nav.payment_authorization',
  ],
  'Functional Team': ['nav.functional_evaluate', 'nav.tasks'],
  'Tech Evaluator': ['nav.tech_evaluation'],
  Vendor: ['nav.vendor_dashboard', 'nav.vendor_quotation', 'nav.vendor_po_acceptance', 'nav.vendor_invoice'],
  [SUPER_ADMIN_ROLE]: NAV_ITEMS.map((n) => n.code),
};

export const ASSIGNABLE_ROLES = Object.keys(ROLE_DEFAULT_PERMISSIONS).filter(
  (role) => role !== SUPER_ADMIN_ROLE
);

/** Nav codes that belong only to Requester — never on L1/L2/CFO manager menus. */
export const REQUESTER_ONLY_NAV_CODES = new Set([
  'nav.requester_dashboard',
  'nav.create_pr',
  'nav.rfq_entry',
  'nav.requester_create_po',
  'nav.requester_buyer_final_verify',
  'nav.track_pr',
  'nav.requester_vendor_po_acceptance',
  'nav.requester_vendor_invoice',
  'nav.grn',
]);

/** Admin-controlled menu whitelist (CFO only). L1/L2 use full catalog — exact admin selection. */
export const ROLE_NAV_WHITELIST = {
  CFO: ['nav.cfo_insights', 'nav.cfo_dashboard', 'nav.tasks'],
};

/** Roles that may be assigned Requester-group menus (Create PR, Track PR, etc.). */
const ROLES_ALLOW_REQUESTER_NAV = new Set(['Requester', 'HR', 'HOD Approver', 'PR Manager']);

function enforceRoleNavWhitelist(role, codes = []) {
  const allowed = ROLE_NAV_WHITELIST[role];
  if (!allowed) {
    if (ROLES_ALLOW_REQUESTER_NAV.has(role)) return [...codes];
    return codes.filter((c) => !REQUESTER_ONLY_NAV_CODES.has(c));
  }
  const allowSet = new Set(allowed);
  // Keep only menus this role may have. Do not put back a menu the admin unchecked.
  return codes.filter((c) => allowSet.has(c));
}

async function persistRoleNavWhitelist(userId, role, codes) {
  const next = enforceRoleNavWhitelist(role, codes);
  const currentSorted = [...codes].sort().join('|');
  const nextSorted = [...next].sort().join('|');
  if (currentSorted === nextSorted) return next;

  const current = new Set(codes);
  const toDelete = codes.filter((code) => !next.includes(code));
  const toInsert = next.filter((code) => !current.has(code));
  setImmediate(() => {
    (async () => {
      if (toDelete.length) {
        await pool.query(
          `DELETE FROM user_permissions WHERE user_id = ? AND permission_code IN (${toDelete
            .map(() => '?')
            .join(', ')})`,
          [userId, ...toDelete]
        );
      }
      if (toInsert.length) {
        const values = toInsert.map(() => '(?, ?)').join(', ');
        const params = toInsert.flatMap((code) => [userId, code]);
        await pool.query(
          `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES ${values}`,
          params
        );
      }
    })().catch((err) => console.warn('Role nav whitelist persist skipped:', err.message));
  });
  return next;
}

export function isSuperAdmin(role) {
  return role === SUPER_ADMIN_ROLE;
}

export async function seedNavigationPermissions() {
  for (const item of NAV_ITEMS) {
    await pool.query(
      `INSERT INTO navigation_permissions (code, label, path, icon, nav_group, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE label = VALUES(label), path = VALUES(path), icon = VALUES(icon),
       nav_group = VALUES(nav_group), sort_order = VALUES(sort_order)`,
      [item.code, item.label, item.path, item.icon, item.group, item.sort]
    );
  }
}

/**
 * Resolve effective nav codes from already-loaded stored rows (no DB I/O).
 * Applies the same role heal rules in memory so admin list matches login sidebar.
 */
export function resolvePermissionCodesFromStored(role, storedCodes = []) {
  if (isSuperAdmin(role)) {
    return NAV_ITEMS.map((n) => n.code);
  }

  const defaults = ROLE_DEFAULT_PERMISSIONS[role] || ['nav.home_dashboard', 'nav.tasks'];
  const validCodes = new Set(NAV_ITEMS.map((n) => n.code));
  const stored = (storedCodes || []).map(String).filter((c) => validCodes.has(c));

  if (!stored.length) return [...defaults];

  if (role === 'CFO') {
    return enforceRoleNavWhitelist(role, stored);
  }

  // L1 / L2: honor exact admin-selected menus (no force-heal of defaults)
  if (role === 'HOD Approver') {
    return stored;
  }
  if (role === 'PR Manager') {
    // Prefer L2 My Tasks over generic nav.tasks when both present
    if (stored.includes('nav.pr_manager_dashboard')) {
      return stored.filter((c) => c !== 'nav.tasks');
    }
    return stored;
  }

  if (role === 'Requester' || role === 'SCM Buyer' || role === 'SCM Manager') {
    const healCodes = [
      'nav.item_master',
      'nav.vendor_master',
      'nav.category_master',
      'nav.entity_master',
      'nav.department_master',
    ];
    if (role === 'Requester') {
      healCodes.push(
        'nav.requester_dashboard',
        'nav.create_pr',
        'nav.rfq_entry',
        'nav.requester_create_po',
        'nav.requester_buyer_final_verify',
        'nav.track_pr',
        'nav.requester_vendor_po_acceptance',
        'nav.grn',
        'nav.requester_vendor_invoice',
        'nav.letterhead_master'
      );
      const tasksIdx = stored.indexOf('nav.tasks');
      if (tasksIdx >= 0) stored.splice(tasksIdx, 1);
    }
    if (role === 'SCM Buyer' || role === 'SCM Manager') {
      healCodes.push('nav.po_letterhead_master', 'nav.letterhead_master');
    }
    if (role === 'SCM Buyer') {
      healCodes.push(
        'nav.purchase_requests',
        'nav.scm_rfq_entry',
        'nav.create_po',
        'nav.buyer_final_verify',
        'nav.track_po',
        'nav.po_excel_import'
      );
      const tasksIdx = stored.indexOf('nav.tasks');
      if (tasksIdx >= 0) stored.splice(tasksIdx, 1);
      const rfqIdx = stored.indexOf('nav.rfq_approval');
      if (rfqIdx >= 0) stored.splice(rfqIdx, 1);
      const vaIdx = stored.indexOf('nav.vendor_po_acceptance');
      if (vaIdx >= 0) stored.splice(vaIdx, 1);
    }
    if (role === 'SCM Manager') {
      healCodes.push(
        'nav.scm_manager_dashboard',
        'nav.po_approval',
        'nav.rfq_approval',
        'nav.tasks',
        'nav.track_po'
      );
      // SCM Manager uses RFQ Approval queue (shown as RFQ Entry) — not buyer RFQ Entry
      const scmRfqIdx = stored.indexOf('nav.scm_rfq_entry');
      if (scmRfqIdx >= 0) stored.splice(scmRfqIdx, 1);
    }
    for (const code of healCodes) {
      if (!stored.includes(code) && validCodes.has(code)) stored.push(code);
    }
  }

  return stored;
}

export async function getUserPermissionCodes(userId, role, email = null) {
  if (isSuperAdmin(role)) {
    return NAV_ITEMS.map((n) => n.code);
  }

  const emailOverride = getEmailNavPermissionOverride(email);
  if (emailOverride) {
    await syncEmailNavPermissions(userId, email);
    return emailOverride.filter((c) => NAV_ITEMS.some((n) => n.code === c));
  }

  const defaults = ROLE_DEFAULT_PERMISSIONS[role] || ['nav.home_dashboard', 'nav.tasks'];
  const validCodes = new Set(NAV_ITEMS.map((n) => n.code));

  const [rows] = await pool.query(
    `SELECT permission_code FROM user_permissions WHERE user_id = ? ORDER BY permission_code`,
    [userId]
  );

  if (rows.length) {
    const stored = rows.map((r) => r.permission_code).filter((c) => validCodes.has(c));
    // Stored rows exist but none map to real nav items → use role defaults
    // (fixes SSO users left with empty/stale permission rows → sidebar logout-only)
    if (stored.length) {
      if (ROLE_NAV_WHITELIST[role]) {
        return persistRoleNavWhitelist(userId, role, stored);
      }
      // Heal: Requester + SCM roles always get Masters menu permissions
      if (role === 'Requester' || role === 'SCM Buyer' || role === 'SCM Manager') {
        const healCodes = [
          'nav.item_master', 'nav.vendor_master', 'nav.category_master',
          'nav.entity_master', 'nav.department_master',
        ];
        const removeCodes = [];
        if (role === 'Requester') {
          healCodes.push(
            'nav.requester_dashboard',
            'nav.create_pr',
            'nav.rfq_entry',
            'nav.requester_create_po',
            'nav.requester_buyer_final_verify',
            'nav.track_pr',
            'nav.requester_vendor_po_acceptance',
            'nav.grn',
            'nav.requester_vendor_invoice',
            'nav.letterhead_master'
          );
          if (stored.includes('nav.tasks')) removeCodes.push('nav.tasks');
        }
        if (role === 'SCM Buyer' || role === 'SCM Manager') {
          healCodes.push('nav.po_letterhead_master', 'nav.letterhead_master');
        }
        if (role === 'SCM Buyer') {
          healCodes.push(
            'nav.purchase_requests',
            'nav.scm_rfq_entry',
            'nav.create_po',
            'nav.buyer_final_verify',
            'nav.track_po',
            'nav.po_excel_import'
          );
          if (stored.includes('nav.tasks')) removeCodes.push('nav.tasks');
          if (stored.includes('nav.rfq_approval')) removeCodes.push('nav.rfq_approval');
          if (stored.includes('nav.vendor_po_acceptance')) removeCodes.push('nav.vendor_po_acceptance');
        }
        if (role === 'SCM Manager') {
          healCodes.push(
            'nav.scm_manager_dashboard',
            'nav.po_approval',
            'nav.rfq_approval',
            'nav.tasks',
            'nav.track_po'
          );
          if (stored.includes('nav.scm_rfq_entry')) removeCodes.push('nav.scm_rfq_entry');
        }
        for (const code of removeCodes) {
          const idx = stored.indexOf(code);
          if (idx >= 0) stored.splice(idx, 1);
        }
        const missing = healCodes.filter((code) => !stored.includes(code) && validCodes.has(code));
        if (missing.length) stored.push(...missing);
        if (removeCodes.length || missing.length) {
          const removeForHeal = [...new Set(removeCodes)];
          const missingForHeal = missing.slice();
          setImmediate(() => {
            (async () => {
              if (removeForHeal.length) {
                await pool.query(
                  `DELETE FROM user_permissions WHERE user_id = ? AND permission_code IN (${removeForHeal
                    .map(() => '?')
                    .join(', ')})`,
                  [userId, ...removeForHeal]
                );
              }
              if (missingForHeal.length) {
                const values = missingForHeal.map(() => '(?, ?)').join(', ');
                const params = missingForHeal.flatMap((code) => [userId, code]);
                await pool.query(
                  `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES ${values}`,
                  params
                );
              }
            })().catch((err) => console.warn('Permission heal skipped:', err.message));
          });
        }
      }
      return stored;
    }
  }

  return defaults;
}

export async function getUserNavigation(userId, role, email = null, preloadedCodes = null) {
  let codes = preloadedCodes != null ? preloadedCodes : await getUserPermissionCodes(userId, role, email);
  let codeSet = new Set(codes);
  let nav = NAV_ITEMS.filter((n) => codeSet.has(n.code)).sort((a, b) => a.sort - b.sort);

  // Safety net: never return an empty sidebar for a known role
  if (!nav.length && !isSuperAdmin(role)) {
    const defaults = ROLE_DEFAULT_PERMISSIONS[role] || [];
    codeSet = new Set(defaults);
    nav = NAV_ITEMS.filter((n) => codeSet.has(n.code)).sort((a, b) => a.sort - b.sort);

    if (defaults.length) {
      const healDefaults = defaults.slice();
      setImmediate(() => {
        const values = healDefaults.map(() => '(?, ?)').join(', ');
        const params = healDefaults.flatMap((code) => [userId, code]);
        pool
          .query(
            `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES ${values}`,
            params
          )
          .catch((err) => console.warn('Default permission heal skipped:', err.message));
      });
    }
  }

  // CFO: only whitelisted menus
  if (ROLE_NAV_WHITELIST[role] && !getEmailNavPermissionOverride(email)) {
    const allowed = new Set(ROLE_NAV_WHITELIST[role]);
    nav = nav.filter((n) => allowed.has(n.code));
    const order = ROLE_DEFAULT_PERMISSIONS[role] || [];
    const rank = new Map(order.map((code, i) => [code, i]));
    nav.sort((a, b) => {
      const ai = rank.has(a.code) ? rank.get(a.code) : 1000 + a.sort;
      const bi = rank.has(b.code) ? rank.get(b.code) : 1000 + b.sort;
      return ai - bi;
    });
  }

  // L2: drop duplicate generic My Tasks if L2 My Tasks is present
  if (role === 'PR Manager') {
    const hasL2Tasks = nav.some((n) => n.code === 'nav.pr_manager_dashboard');
    if (hasL2Tasks) nav = nav.filter((n) => n.code !== 'nav.tasks');
  }

  // SCM Manager: Dashboard → PO Approval → RFQ Approval → …
  // SCM Buyer: Dashboard → RFQ Entry → …
  if (role === 'SCM Manager' || role === 'SCM Buyer') {
    const order = ROLE_DEFAULT_PERMISSIONS[role] || [];
    const rank = new Map(order.map((code, i) => [code, i]));
    nav.sort((a, b) => {
      const ai = rank.has(a.code) ? rank.get(a.code) : 1000 + a.sort;
      const bi = rank.has(b.code) ? rank.get(b.code) : 1000 + b.sort;
      return ai - bi;
    });
  }

  // Requester: Vendor PO Acceptance → GRN → Vendor Invoice
  if (role === 'Requester') {
    const order = ROLE_DEFAULT_PERMISSIONS.Requester || [];
    const rank = new Map(order.map((code, i) => [code, i]));
    nav.sort((a, b) => {
      const ai = rank.has(a.code) ? rank.get(a.code) : 1000 + a.sort;
      const bi = rank.has(b.code) ? rank.get(b.code) : 1000 + b.sort;
      return ai - bi;
    });
  }

  // One menu entry per path (avoids duplicate My Tasks for L2 Manager, Super Admin, etc.)
  const byPath = new Map();
  for (const item of nav) {
    const prev = byPath.get(item.path);
    if (!prev) {
      byPath.set(item.path, item);
      continue;
    }
    const prevGeneric = prev.code === 'nav.tasks' || prev.code === 'nav.home_dashboard';
    const nextGeneric = item.code === 'nav.tasks' || item.code === 'nav.home_dashboard';
    if (prevGeneric && !nextGeneric) byPath.set(item.path, item);
  }
  const keep = new Set([...byPath.values()].map((n) => n.code));
  return nav.filter((n) => keep.has(n.code) && byPath.get(n.path)?.code === n.code);
}

export async function setUserPermissions(userId, permissionCodes) {
  const [userRows] = await pool.query(`SELECT id, role FROM users WHERE id = ?`, [userId]);
  if (!userRows.length) throw new Error('User not found');
  if (isSuperAdmin(userRows[0].role)) throw new Error('Cannot modify Super Admin permissions');

  const validCodes = new Set(NAV_ITEMS.map((n) => n.code));
  let filtered = [...new Set(permissionCodes.filter((c) => validCodes.has(c)))];
  const role = userRows[0].role;
  if (ROLE_NAV_WHITELIST[role]) {
    filtered = enforceRoleNavWhitelist(role, filtered);
  } else if (!ROLES_ALLOW_REQUESTER_NAV.has(role)) {
    filtered = filtered.filter((c) => !REQUESTER_ONLY_NAV_CODES.has(c));
  }
  if (role === 'PR Manager' && filtered.includes('nav.pr_manager_dashboard')) {
    filtered = filtered.filter((c) => c !== 'nav.tasks');
  }

  await pool.query(`DELETE FROM user_permissions WHERE user_id = ?`, [userId]);
  for (const code of filtered) {
    await pool.query(`INSERT INTO user_permissions (user_id, permission_code) VALUES (?, ?)`, [userId, code]);
  }

  return getUserPermissionCodes(userId, role);
}

export async function seedUserPermissionsForRole(userId, role) {
  const defaults = ROLE_DEFAULT_PERMISSIONS[role];
  if (!defaults?.length || isSuperAdmin(role)) return;

  const [existing] = await pool.query(`SELECT 1 FROM user_permissions WHERE user_id = ? LIMIT 1`, [userId]);
  if (existing.length) return;

  const values = defaults.map(() => '(?, ?)').join(', ');
  const params = defaults.flatMap((code) => [userId, code]);
  await pool.query(
    `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES ${values}`,
    params
  );
}

function authUserFromParts(effectiveUser, permissions, navigation) {
  const entityId = effectiveUser.entity_id ?? effectiveUser.entityId ?? null;
  const entityName = effectiveUser.entity_name ?? effectiveUser.entityName ?? null;
  const entityCode = effectiveUser.entity_code ?? effectiveUser.entityCode ?? null;
  return {
    id: effectiveUser.id,
    email: effectiveUser.email,
    name: effectiveUser.name,
    role: effectiveUser.role,
    displayRole: resolveUserDisplayRole(effectiveUser),
    departmentId: effectiveUser.department_id ?? effectiveUser.departmentId ?? null,
    departmentName: effectiveUser.department_name ?? effectiveUser.departmentName ?? null,
    entityId: entityId ? Number(entityId) : null,
    entityName: entityName || null,
    entityCode: entityCode || null,
    isSuperAdmin: isSuperAdmin(effectiveUser.role),
    permissions,
    navigation: navigation.map((n) => ({
      code: n.code,
      label: n.label,
      path: n.path,
      icon: n.icon,
      group: n.group,
    })),
  };
}

/** Role menus in memory so SAML can redirect before permission queries. */
export async function buildFastAuthUser(userRow) {
  const email = String(userRow?.email || '').trim().toLowerCase();
  const overrideRole = EMAIL_ROLE_OVERRIDES[email];
  const effectiveUser =
    overrideRole && userRow.role !== overrideRole ? { ...userRow, role: overrideRole } : userRow;
  const emailOverride = getEmailNavPermissionOverride(effectiveUser.email);
  let permissions;
  if (emailOverride) {
    permissions = emailOverride.filter((c) => NAV_ITEMS.some((n) => n.code === c));
  } else if (isSuperAdmin(effectiveUser.role)) {
    permissions = NAV_ITEMS.map((n) => n.code);
  } else {
    permissions = [...(ROLE_DEFAULT_PERMISSIONS[effectiveUser.role] || ['nav.home_dashboard', 'nav.tasks'])];
  }
  const navigation = await getUserNavigation(
    effectiveUser.id,
    effectiveUser.role,
    effectiveUser.email,
    permissions
  );
  return authUserFromParts(effectiveUser, permissions, navigation);
}

export async function enrichAuthUser(userRow) {
  const effectiveUser = await applyEmailRoleOverride(userRow);
  await syncEmailNavPermissions(effectiveUser.id, effectiveUser.email);
  const permissions = await getUserPermissionCodes(effectiveUser.id, effectiveUser.role, effectiveUser.email);
  const navigation = await getUserNavigation(
    effectiveUser.id,
    effectiveUser.role,
    effectiveUser.email,
    permissions
  );

  if (!(effectiveUser.entity_id ?? effectiveUser.entityId) && effectiveUser.id) {
    const [entityRows] = await pool.query(
      `SELECT u.entity_id, e.name AS entity_name, e.code AS entity_code
       FROM users u
       LEFT JOIN entity_masters e ON e.id = u.entity_id
       WHERE u.id = ?
       LIMIT 1`,
      [effectiveUser.id]
    );
    if (entityRows[0]?.entity_id) {
      effectiveUser.entity_id = Number(entityRows[0].entity_id);
      effectiveUser.entity_name = entityRows[0].entity_name || null;
      effectiveUser.entity_code = entityRows[0].entity_code || null;
    }
  }

  if (effectiveUser.id && !String(effectiveUser.designation || '').trim()) {
    try {
      const [designationRows] = await pool.query(
        `SELECT designation FROM users WHERE id = ? LIMIT 1`,
        [effectiveUser.id]
      );
      if (designationRows[0]?.designation) {
        effectiveUser.designation = designationRows[0].designation;
      }
    } catch (err) {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') {
        console.warn('Could not read user designation:', err.message);
      }
    }
  }

  if (!String(effectiveUser.designation || '').trim() && effectiveUser.email) {
    try {
      const { lookupEmployeeDesignation } = await import('./refexOneService.js');
      const lookedUp = await lookupEmployeeDesignation(effectiveUser.email);
      if (lookedUp) {
        await pool.query(`UPDATE users SET designation = ? WHERE id = ?`, [lookedUp, effectiveUser.id]);
        effectiveUser.designation = lookedUp;
      }
    } catch (err) {
      console.warn('RefexOne designation lookup skipped:', err.message);
    }
  }

  return authUserFromParts(effectiveUser, permissions, navigation);
}
