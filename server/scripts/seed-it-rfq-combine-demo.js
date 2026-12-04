/**
 * Local demo: IT Vendor Selection + New Joiners soft-combine on Reginold RFQ Entry.
 * Creates related PRs with pending RFQ_ENTRY tasks assigned to Reginold.
 *
 * Usage: node scripts/seed-it-rfq-combine-demo.js
 * Login: reginold.j@refex.co.in / demo1234
 * Open /requester/rfq-entry → select IT + New Joiners → Group RFQs
 */
import bcrypt from 'bcryptjs';
import pool from '../src/config/db.js';
import { NEW_JOINERS_RFQ_EMAIL, NEW_JOINERS_RFQ_NAME } from '../src/services/newJoinersLaptopWorkflow.js';
import { seedUserPermissionsForRole } from '../src/services/permissionService.js';

const DEMO_TAG = '[COMBINE-DEMO]';

async function ensureSchema() {
  try {
    await pool.query(
      `ALTER TABLE purchase_requests
       MODIFY COLUMN vendor_selection ENUM('own', 'scm', 'it') NOT NULL DEFAULT 'scm'`
    );
  } catch (err) {
    console.warn('vendor_selection enum:', err.message);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rfq_bundles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      primary_pr_id INT NOT NULL,
      created_by INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rfq_bundles_primary (primary_pr_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rfq_bundle_members (
      bundle_id INT NOT NULL,
      pr_id INT NOT NULL,
      is_primary TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (bundle_id, pr_id),
      UNIQUE KEY uq_rfq_bundle_member_pr (pr_id),
      INDEX idx_rfq_bundle_members_bundle (bundle_id)
    )
  `);
}

async function ensureReginold() {
  const [rows] = await pool.query(`SELECT id, email FROM users WHERE LOWER(email) = ? LIMIT 1`, [
    NEW_JOINERS_RFQ_EMAIL.toLowerCase(),
  ]);
  let userId = rows[0]?.id;
  const hash = await bcrypt.hash('demo1234', 10);
  if (!userId) {
    const [dept] = await pool.query(`SELECT id FROM departments WHERE name = 'IT & Technology' LIMIT 1`);
    const [ins] = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, department_id, is_active)
       VALUES (?, ?, ?, 'Requester', ?, 1)`,
      [NEW_JOINERS_RFQ_NAME, NEW_JOINERS_RFQ_EMAIL, hash, dept[0]?.id || 1]
    );
    userId = ins.insertId;
    console.log(`Created ${NEW_JOINERS_RFQ_EMAIL}`);
  } else {
    await pool.query(`UPDATE users SET password_hash = ?, role = 'Requester', is_active = 1 WHERE id = ?`, [
      hash,
      userId,
    ]);
    console.log(`Reset password for ${NEW_JOINERS_RFQ_EMAIL} → demo1234`);
  }
  await seedUserPermissionsForRole(userId, 'Requester');
  await pool.query(
    `INSERT IGNORE INTO user_permissions (user_id, permission_code) VALUES (?, 'nav.rfq_entry')`,
    [userId]
  );
  return userId;
}

async function nextPrNumber(entityCode = 'TESTTEST') {
  const year = new Date().getFullYear();
  const fy = `${year}-${String(year + 1).slice(-2)}`;
  const prefix = `PR-${entityCode}-${fy}-`;
  const [rows] = await pool.query(
    `SELECT pr_number FROM purchase_requests WHERE pr_number LIKE ? ORDER BY id DESC LIMIT 1`,
    [`${prefix}%`]
  );
  let seq = 1;
  if (rows[0]?.pr_number) {
    const m = String(rows[0].pr_number).match(/(\d+)$/);
    if (m) seq = Number(m[1]) + 1;
  }
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

async function clearPriorDemo() {
  const [old] = await pool.query(
    `SELECT id FROM purchase_requests WHERE title LIKE ? OR justification LIKE ?`,
    [`${DEMO_TAG}%`, `%${DEMO_TAG}%`]
  );
  for (const row of old) {
    const prId = row.id;
    await pool.query(`DELETE FROM rfq_bundle_members WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM rfq_invitations WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM rfq_configs WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM workflow_tasks WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM pr_approvals WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM pr_line_items WHERE pr_id = ?`, [prId]);
    await pool.query(`DELETE FROM purchase_requests WHERE id = ?`, [prId]);
  }
  if (old.length) console.log(`Cleared ${old.length} prior combine-demo PR(s)`);
}

async function insertPr({
  title,
  requesterId,
  departmentId,
  entityId,
  amount,
  lines,
  justification,
  purchaseType = 'purchase_order',
  vendorSelection = 'it',
  joinerDetails = null,
}) {
  const [ent] = await pool.query(`SELECT code FROM entity_masters WHERE id = ?`, [entityId]);
  const prNumber = await nextPrNumber(ent[0]?.code || 'TESTTEST');
  const joinerJson = joinerDetails ? JSON.stringify(joinerDetails) : null;
  const [ins] = await pool.query(
    `INSERT INTO purchase_requests (
       pr_number, title, request_type, purchase_type, department_id, entity_id,
       requester_id, priority, justification, required_date, currency, total_amount,
       status, vendor_selection, pr_flow, po_creation_by, current_stage, submitted_at,
       joiner_details_json
     ) VALUES (?, ?, 'Opex', ?, ?, ?, ?, 'Medium', ?, DATE_ADD(CURDATE(), INTERVAL 21 DAY),
               'INR', ?, 'APPROVED', ?, 'standard', 'scm', 'RFQ_ENTRY', NOW(), ?)`,
    [
      prNumber,
      `${DEMO_TAG} ${title}`,
      purchaseType,
      departmentId,
      entityId,
      requesterId,
      justification,
      amount,
      vendorSelection,
      joinerJson,
    ]
  );
  const prId = ins.insertId;
  for (const line of lines) {
    await pool.query(
      `INSERT INTO pr_line_items
         (pr_id, category, item_name, description, quantity, unit, unit_cost, gst_percentage, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        prId,
        line.category,
        line.itemName,
        line.description,
        line.qty,
        line.unit || 'Nos',
        line.unitCost,
        line.gst ?? 18,
        line.total,
      ]
    );
  }
  await pool.query(
    `INSERT INTO rfq_configs (pr_id, field_definitions, max_rounds, updated_at)
     VALUES (?, '[]', 3, NOW())
     ON DUPLICATE KEY UPDATE updated_at = NOW()`,
    [prId]
  );
  await pool.query(
    `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks)
     VALUES (?, 'SUBMITTED', ?, 'approve', ?)`,
    [prId, requesterId, `${DEMO_TAG} seeded for Reginold IT + New Joiners combine`]
  );
  return { prId, prNumber, purchaseType, vendorSelection };
}

async function assignRfqTask(prId, reginoldId) {
  const due = new Date();
  due.setDate(due.getDate() + 5);
  const [ins] = await pool.query(
    `INSERT INTO workflow_tasks
       (pr_id, task_type, assigned_role, assigned_user_id, status, due_date)
     VALUES (?, 'RFQ_ENTRY', 'Requester', ?, 'pending', ?)`,
    [prId, reginoldId, due.toISOString().slice(0, 10)]
  );
  return ins.insertId;
}

async function main() {
  await ensureSchema();
  const reginoldId = await ensureReginold();

  const [dept] = await pool.query(`SELECT id FROM departments WHERE name = 'IT & Technology' LIMIT 1`);
  const departmentId = dept[0]?.id || 1;
  const [ent] = await pool.query(`SELECT id FROM entity_masters ORDER BY id LIMIT 1`);
  const entityId = ent[0]?.id || 1;

  const [reqA] = await pool.query(
    `SELECT id, name FROM users WHERE email = 'requester@procure.com' LIMIT 1`
  );
  const [reqB] = await pool.query(
    `SELECT id, name FROM users WHERE role = 'Requester' AND id <> ? ORDER BY id LIMIT 1`,
    [reqA[0]?.id || 0]
  );
  const requesterA = reqA[0]?.id || 1;
  const requesterB = reqB[0]?.id || requesterA;

  await clearPriorDemo();

  const specs = [
    {
      title: 'New Joiner Laptop — Dell Latitude',
      requesterId: requesterA,
      amount: 88500,
      purchaseType: 'new_joiners_laptop',
      vendorSelection: 'own',
      justification: `${DEMO_TAG} New Joiners laptop. Routes to Reginold RFQ Entry — combine with IT Vendor PRs.`,
      joinerDetails: [
        {
          employeeName: 'Demo Joiner',
          deviceType: 'Laptop',
          model: 'Dell Latitude 5540',
        },
      ],
      lines: [
        {
          category: 'IT Hardware',
          itemName: 'Dell Latitude 5540',
          description: 'Laptop 16GB/512GB SSD',
          qty: 1,
          unitCost: 75000,
          total: 88500,
        },
      ],
    },
    {
      title: 'MS Office 365 Business — Annual',
      requesterId: requesterA,
      amount: 9440,
      purchaseType: 'purchase_order',
      vendorSelection: 'it',
      justification: `${DEMO_TAG} IT Vendor Selection license. Soft-combine with New Joiners + Monitor.`,
      lines: [
        {
          category: 'Software',
          itemName: 'Microsoft 365 Business Standard',
          description: 'Annual subscription',
          qty: 1,
          unitCost: 8000,
          total: 9440,
        },
      ],
    },
    {
      title: '24-inch Monitor — Dell P2422H',
      requesterId: requesterB,
      amount: 17700,
      purchaseType: 'purchase_order',
      vendorSelection: 'it',
      justification: `${DEMO_TAG} IT Vendor Selection monitor. Related RFQ combine with New Joiners laptop.`,
      lines: [
        {
          category: 'IT Hardware',
          itemName: 'Dell P2422H Monitor',
          description: '24-inch FHD IPS',
          qty: 1,
          unitCost: 15000,
          total: 17700,
        },
      ],
    },
  ];

  const created = [];
  for (const spec of specs) {
    const pr = await insertPr({
      ...spec,
      departmentId,
      entityId,
    });
    const taskId = await assignRfqTask(pr.prId, reginoldId);
    created.push({ ...pr, taskId, title: spec.title });
  }

  console.log('\nSeeded Reginold combine-demo (IT Vendor Selection + New Joiners):');
  for (const row of created) {
    console.log(
      `  ${row.prNumber}  prId=${row.prId}  taskId=${row.taskId}  [${row.vendorSelection}/${row.purchaseType}]  — ${row.title}`
    );
  }
  console.log(`\nLogin: ${NEW_JOINERS_RFQ_EMAIL} / demo1234`);
  console.log('Open /requester/rfq-entry → select IT + New Joiners → Group RFQs');
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  try {
    await pool.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
