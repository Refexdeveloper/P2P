/**
 * SIPL Interiors history: master data plus purchase, work-order, RFQ, PO,
 * GRN, invoice, and payment records from Jan 2025 through Dec 2026.
 *
 * Usage: node scripts/seed-sipl-interiors-history.js
 */
import crypto from 'crypto';
import pool from '../src/config/db.js';

const MARK = 'SIPL-INTERIORS-SEED';

const DEPARTMENTS = [
  ['Design Studio', 'DSN', 'Interior design and concept development'],
  ['Projects', 'PRJ', 'Site project delivery'],
  ['Procurement', 'PRC', 'Materials and vendor procurement'],
  ['Site Operations', 'SITE', 'On-site execution and finishing'],
  ['Finance', 'FIN', 'Accounts and project costing'],
  ['HR & Admin', 'HRA', 'People operations and administration'],
];

const LOCATIONS = [
  ['Chennai Studio', '33AABCS2145A1Z8', '12, Cathedral Road, Gopalapuram, Chennai 600086', 'SIPL Interiors Studio, Cathedral Road, Chennai'],
  ['Bengaluru Project Office', '29AABCS2145A1Z4', '48, Residency Road, Bengaluru 560025', 'SIPL Interiors, Residency Road, Bengaluru'],
  ['Hyderabad Site Office', '36AABCS2145A1Z1', 'Plot 22, Jubilee Hills, Hyderabad 500033', 'SIPL Interiors, Jubilee Hills, Hyderabad'],
  ['Coimbatore Workshop', '33AABCS2145A2Z7', '18, Avinashi Road, Coimbatore 641018', 'SIPL Interiors Workshop, Avinashi Road, Coimbatore'],
  ['Mumbai Design Studio', '27AABCS2145A1Z6', 'Unit 9, Lower Parel, Mumbai 400013', 'SIPL Interiors, Lower Parel, Mumbai'],
];

const CATEGORIES = [
  ['Interior Furniture', 'Capex', 'Loose and custom furniture'],
  ['Joinery and Millwork', 'Opex', 'Custom joinery, wardrobes, and panelling'],
  ['Flooring and Stone', 'Opex', 'Tiles, marble, wood, and stone flooring'],
  ['Ceiling and Partition', 'Opex', 'Gypsum, grid ceiling, and partitions'],
  ['Finishes and Paint', 'Opex', 'Paint, veneer, laminate, and wall finishes'],
  ['MEP Services', 'Service', 'Electrical, HVAC, and plumbing works'],
  ['Site Execution', 'Service', 'Civil, installation, and finishing works'],
  ['Soft Furnishings', 'Opex', 'Curtains, upholstery, and rugs'],
  ['Lighting', 'Capex', 'Decorative and architectural lighting'],
  ['Landscape and Outdoor', 'Service', 'Landscape and outdoor works'],
];

const ITEMS = [
  ['Modular workstation', 'Interior Furniture', 'Nos', '9403', 18500],
  ['Executive office chair', 'Interior Furniture', 'Nos', '9401', 9200],
  ['Conference table 10 seater', 'Interior Furniture', 'Nos', '9403', 64000],
  ['Custom wardrobe shutters', 'Joinery and Millwork', 'Sqft', '9403', 1450],
  ['Veneer wall panelling', 'Joinery and Millwork', 'Sqft', '4412', 680],
  ['Italian marble flooring', 'Flooring and Stone', 'Sqft', '6802', 420],
  ['Engineered wooden flooring', 'Flooring and Stone', 'Sqft', '4418', 285],
  ['Gypsum false ceiling', 'Ceiling and Partition', 'Sqft', '6809', 145],
  ['Glass partition system', 'Ceiling and Partition', 'Sqft', '7007', 980],
  ['Premium emulsion paint', 'Finishes and Paint', 'Sqft', '3209', 38],
  ['PU finish on veneer', 'Finishes and Paint', 'Sqft', '3208', 165],
  ['Site electrical works', 'MEP Services', 'Lot', '8537', 125000],
  ['HVAC ducting and grilles', 'MEP Services', 'Lot', '8415', 186000],
  ['Civil and installation works', 'Site Execution', 'Lot', '9954', 240000],
  ['Final finishing and handover', 'Site Execution', 'Lot', '9954', 95000],
  ['Blackout curtains', 'Soft Furnishings', 'Nos', '6303', 4200],
  ['Upholstered lounge sofa', 'Soft Furnishings', 'Nos', '9401', 78000],
  ['Architectural downlights', 'Lighting', 'Nos', '9405', 1850],
  ['Pendant feature lights', 'Lighting', 'Nos', '9405', 12600],
  ['Landscape planting package', 'Landscape and Outdoor', 'Lot', '0602', 88000],
];

const VENDORS = [
  ['SIPL-V001', 'Sarojini Timber Works', 'Anand Kumar', 'Joinery and Millwork', 'Chennai'],
  ['SIPL-V002', 'Coromandel Stone Gallery', 'Meera Iyer', 'Flooring and Stone', 'Chennai'],
  ['SIPL-V003', 'Lotus Furnishings', 'Rahul Desai', 'Interior Furniture', 'Bengaluru'],
  ['SIPL-V004', 'Apex Electricals', 'Karthik Raman', 'MEP Services', 'Chennai'],
  ['SIPL-V005', 'Greenline Paints', 'Sneha Pillai', 'Finishes and Paint', 'Coimbatore'],
  ['SIPL-V006', 'Heritage Hardware', 'Farhan Ali', 'Joinery and Millwork', 'Hyderabad'],
  ['SIPL-V007', 'Urban Glass Studio', 'Nisha Menon', 'Ceiling and Partition', 'Mumbai'],
  ['SIPL-V008', 'South India Fabrics', 'Lakshmi Narayan', 'Soft Furnishings', 'Coimbatore'],
  ['SIPL-V009', 'Lumen Arc Lighting', 'Vikram Shah', 'Lighting', 'Mumbai'],
  ['SIPL-V010', 'Canopy Landscape Co', 'Arjun Patel', 'Landscape and Outdoor', 'Bengaluru'],
  ['SIPL-V011', 'Deccan Civil Contractors', 'Suresh Babu', 'Site Execution', 'Hyderabad'],
  ['SIPL-V012', 'CoolAir MEP Solutions', 'Divya Krishnan', 'MEP Services', 'Chennai'],
];

const PROJECTS = [
  'Cathedral Road residence',
  'Residency Road office fit-out',
  'Jubilee Hills villa interiors',
  'Avinashi Road showroom',
  'Lower Parel studio renovation',
  'Adyar apartment interiors',
  'Whitefield workplace refresh',
  'Banjara Hills boutique hotel',
  'RS Puram clinic interiors',
  'Bandra retail experience centre',
  'Besant Nagar duplex',
  'Indiranagar cafe fit-out',
];

const STAGES = [
  { key: 'draft', status: 'DRAFT', stage: null },
  { key: 'l1', status: 'PENDING_HOD_APPROVAL', stage: 'HOD_REVIEW', task: ['PR_APPROVAL', 'HOD Approver', 'hod'] },
  { key: 'l2', status: 'PENDING_PR_MANAGER_APPROVAL', stage: 'PR_MANAGER_REVIEW', task: ['PR_APPROVAL', 'PR Manager', 'l2'] },
  { key: 'mugesh', status: 'PENDING_CFO_APPROVAL', stage: 'CFO_REVIEW', task: ['PR_APPROVAL', 'CFO', 'mugesh'] },
  { key: 'rfq', status: 'APPROVED', stage: 'RFQ_ENTRY', task: ['RFQ_ENTRY', 'Requester', 'requester'] },
  { key: 'rfq-l1', status: 'PENDING_RFQ_MANAGER_APPROVAL', stage: 'RFQ_MANAGER_REVIEW', task: ['RFQ_POST_APPROVAL', 'HOD Approver', 'hod'], rfq: 'submitted' },
  { key: 'rfq-l2', status: 'PENDING_RFQ_L2_APPROVAL', stage: 'RFQ_L2_REVIEW', task: ['RFQ_POST_APPROVAL', 'PR Manager', 'l2'], rfq: 'submitted' },
  { key: 'rfq-mugesh', status: 'PENDING_RFQ_CFO_APPROVAL', stage: 'RFQ_CFO_REVIEW', task: ['RFQ_POST_APPROVAL', 'CFO', 'mugesh'], rfq: 'submitted' },
  { key: 'scm-po', status: 'PENDING_SCM_PO', stage: 'SCM_PO_CREATE', rfq: 'accepted' },
  { key: 'po-draft', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'draft' },
  { key: 'po-approval', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'pending_approval', task: ['PO_APPROVAL', 'SCM Manager', 'scmManager'], poId: true },
  { key: 'po-sign', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'pending_approval', sign: 'mugesh', task: ['PO_MUGESH_SIGN', 'CFO', 'mugesh'], poId: true },
  { key: 'po-verify', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'pending_buyer_verify', task: ['PO_BUYER_VERIFY', 'SCM Buyer', 'buyer'], poId: true },
  { key: 'sent', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'sent_to_vendor', acceptance: 'pending' },
  { key: 'grn', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'awaiting_grn', acceptance: 'accepted' },
  { key: 'partial', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'awaiting_grn', acceptance: 'accepted', grn: 'partially_received' },
  { key: 'inv-upload', status: 'AWAITING_INVOICE', stage: 'INVOICE_UPLOAD', rfq: 'accepted', po: 'invoice_entry', acceptance: 'accepted', grn: 'fully_received', invoice: 'awaiting_upload', task: ['INVOICE_UPLOAD', 'Requester', 'requester'], poId: true },
  { key: 'inv-verify', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'invoice_entry', acceptance: 'accepted', grn: 'fully_received', invoice: 'pending_verification' },
  { key: 'inv-manager', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'pending_accounts_approval', acceptance: 'accepted', grn: 'fully_received', invoice: 'pending_manager_approval' },
  { key: 'payment', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'approved_for_payment', acceptance: 'accepted', grn: 'fully_received', invoice: 'approved_for_payment' },
  { key: 'paid', status: 'APPROVED', stage: 'PO_CREATED', rfq: 'accepted', po: 'paid', acceptance: 'accepted', grn: 'fully_received', invoice: 'paid', payment: true },
  { key: 'rejected', status: 'REJECTED', stage: 'REJECTED' },
  { key: 'returned', status: 'RETURNED', stage: 'RETURNED' },
  { key: 'cancelled', status: 'APPROVED', stage: 'PO_CANCELLED', rfq: 'accepted', po: 'cancelled', acceptance: 'rejected' },
];

function fyLabel(year, month) {
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function stamp(year, month, day, hour = 10) {
  const safeDay = Math.min(day, 28);
  return `${year}-${String(month).padStart(2, '0')}-${String(safeDay).padStart(2, '0')} ${String(hour).padStart(2, '0')}:20:00`;
}

function dateOnly(year, month, day) {
  return stamp(year, month, day).slice(0, 10);
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function token(prefix, n) {
  return crypto.createHash('sha1').update(`${prefix}-${n}`).digest('hex').slice(0, 40);
}

async function one(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows[0] || null;
}

async function ensureDepartment(name, code, description) {
  const existing = await one(`SELECT id FROM departments WHERE name = ? LIMIT 1`, [name]);
  if (existing) return existing.id;
  const [ins] = await pool.query(
    `INSERT INTO departments (name, code, description, status, budget_allocated, budget_utilized)
     VALUES (?, ?, ?, 'active', 8500000, 0)`,
    [name, code, description]
  );
  return ins.insertId;
}

async function ensureCategory(name, requestType, description) {
  const existing = await one(`SELECT id FROM categories WHERE name = ? LIMIT 1`, [name]);
  if (existing) return existing.id;
  const [ins] = await pool.query(
    `INSERT INTO categories (name, request_type, description, status) VALUES (?, ?, ?, 'active')`,
    [name, requestType, description]
  );
  return ins.insertId;
}

async function clearPrevious() {
  const [rows] = await pool.query(
    `SELECT id FROM purchase_requests
     WHERE special_notes = ?
        OR (requester_id IS NOT NULL AND (title LIKE '% · 2025-%' OR title LIKE '% · 2026-%')
            AND (pr_number LIKE 'PR-SIPL-%' OR title LIKE 'Purchase · %' OR title LIKE 'Work order · %'))`,
    [MARK]
  );
  const ids = rows.map((r) => r.id);
  if (!ids.length) return 0;
  const [pos] = await pool.query(`SELECT id FROM purchase_orders WHERE pr_id IN (?)`, [ids]);
  const poIds = pos.map((r) => r.id);
  if (poIds.length) {
    const [grns] = await pool.query(`SELECT id FROM grn_headers WHERE po_id IN (?)`, [poIds]);
    const grnIds = grns.map((r) => r.id);
    if (grnIds.length) {
      await pool.query(`DELETE FROM grn_line_items WHERE grn_id IN (?)`, [grnIds]);
      await pool.query(`DELETE FROM grn_headers WHERE id IN (?)`, [grnIds]);
    }
    await pool.query(`DELETE FROM payments WHERE po_id IN (?)`, [poIds]);
    await pool.query(`DELETE FROM invoices WHERE po_id IN (?)`, [poIds]);
    await pool.query(`DELETE FROM po_line_items WHERE po_id IN (?)`, [poIds]);
    await pool.query(`DELETE FROM purchase_orders WHERE id IN (?)`, [poIds]);
  }
  await pool.query(`DELETE FROM vendor_quotation_submissions WHERE rfq_invitation_id IN (SELECT id FROM rfq_invitations WHERE pr_id IN (?))`, [ids]);
  await pool.query(`DELETE FROM rfq_invitations WHERE pr_id IN (?)`, [ids]);
  await pool.query(`DELETE FROM rfq_configs WHERE pr_id IN (?)`, [ids]);
  await pool.query(`DELETE FROM workflow_tasks WHERE pr_id IN (?)`, [ids]);
  await pool.query(`DELETE FROM pr_approvals WHERE pr_id IN (?)`, [ids]);
  await pool.query(`DELETE FROM pr_line_items WHERE pr_id IN (?)`, [ids]);
  await pool.query(`DELETE FROM purchase_requests WHERE id IN (?)`, [ids]);
  return ids.length;
}

async function userId(email, fallbackSql, fallbackParams = []) {
  const row = email ? await one(`SELECT id FROM users WHERE email = ? LIMIT 1`, [email]) : null;
  if (row) return row.id;
  const fallback = await one(fallbackSql, fallbackParams);
  return fallback?.id || null;
}

async function main() {
  const removed = await clearPrevious();
  if (removed) console.log(`Cleared ${removed} earlier SIPL Interiors seed records`);

  let entity = await one(`SELECT id FROM entity_masters WHERE name = 'SIPL Interiors' OR code = 'SIPL' LIMIT 1`);
  if (!entity) {
    entity = await one(`SELECT id FROM entity_masters ORDER BY id LIMIT 1`);
  }
  if (!entity) {
    const [ins] = await pool.query(
      `INSERT INTO entity_masters (name, code, cost_center, description, status)
       VALUES ('SIPL Interiors', 'SIPL', 'SIPL-CC-01', 'Sarojini Interiors procurement entity', 'active')`
    );
    entity = { id: ins.insertId };
  }
  await pool.query(
    `UPDATE entity_masters
     SET name = 'SIPL Interiors', code = 'SIPL', cost_center = 'SIPL-CC-01',
         description = 'Sarojini Interiors procurement entity', status = 'active'
     WHERE id = ?`,
    [entity.id]
  );
  const entityId = entity.id;

  const [existingLocs] = await pool.query(`SELECT location FROM entity_locations WHERE entity_id = ?`, [entityId]);
  const haveLoc = new Set(existingLocs.map((r) => r.location));
  for (let i = 0; i < LOCATIONS.length; i++) {
    const [location, gst, billing, site] = LOCATIONS[i];
    if (haveLoc.has(location)) continue;
    await pool.query(
      `INSERT INTO entity_locations (entity_id, location, gst_no, billing_address, site_address, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [entityId, location, gst, billing, site, i]
    );
  }
  const [locations] = await pool.query(
    `SELECT id, location, gst_no, billing_address, site_address FROM entity_locations WHERE entity_id = ? ORDER BY sort_order, id`,
    [entityId]
  );

  const deptIds = {};
  for (const [name, code, description] of DEPARTMENTS) {
    deptIds[name] = await ensureDepartment(name, code, description);
  }
  const deptList = Object.values(deptIds);

  const catIds = {};
  for (const [name, type, description] of CATEGORIES) {
    catIds[name] = await ensureCategory(name, type, description);
  }

  for (let i = 0; i < ITEMS.length; i++) {
    const [name, category, unit, hsn, price] = ITEMS[i];
    const code = `SIPL-ITM-${String(i + 1).padStart(4, '0')}`;
    const existing = await one(`SELECT id FROM items WHERE item_code = ? LIMIT 1`, [code]);
    if (existing) continue;
    await pool.query(
      `INSERT INTO items (item_code, name, description, category_id, unit, hsn_code, gst_percentage, status)
       VALUES (?, ?, ?, ?, ?, ?, 18, 'active')`,
      [code, name, `${name} for SIPL Interiors projects`, catIds[category] || null, unit, hsn]
    );
    void price;
  }

  const vendorRows = [];
  for (let i = 0; i < VENDORS.length; i++) {
    const [code, name, contact, category, city] = VENDORS[i];
    let row = await one(`SELECT id, name, email FROM vendors WHERE vendor_code = ? LIMIT 1`, [code]);
    if (!row) {
      const email = `${code.toLowerCase()}@sipl.local`;
      const [ins] = await pool.query(
        `INSERT INTO vendors
           (vendor_code, name, vendor_type, gst_number, pan_number, email, phone, address, category,
            contact_name, msme, msme_type, documents_complete, account_number, ifsc_code, bank_name, branch, status)
         VALUES (?, ?, 'Company', ?, ?, ?, ?, ?, ?, ?, 'yes', 'Small', 'yes', ?, 'HDFC0001234', 'HDFC Bank', ?, 'active')`,
        [
          code,
          name,
          `33AABCV${String(1000 + i)}A1Z${i % 9}`,
          `AABCV${String(1000 + i)}A`,
          email,
          `98410${String(10000 + i).slice(-5)}`,
          `${city} supplier yard, India`,
          category,
          contact,
          `502000${String(100000 + i)}`,
          city,
        ]
      );
      row = { id: ins.insertId, name, email };
    }
    vendorRows.push(row);
  }

  const requesterId = await userId('requester@procure.com', `SELECT id FROM users WHERE role = 'Requester' AND is_active = 1 ORDER BY id LIMIT 1`);
  const hodId = await userId('manager@procure.com', `SELECT id FROM users WHERE role = 'HOD Approver' AND is_active = 1 ORDER BY id LIMIT 1`);
  const l2Id = await userId('prmanager@procure.com', `SELECT id FROM users WHERE role = 'PR Manager' AND is_active = 1 ORDER BY id LIMIT 1`);
  const mugeshId =
    (await userId('mugesh.m@refex.co.in', `SELECT id FROM users WHERE name = 'Mugesh' AND is_active = 1 LIMIT 1`)) ||
    (await userId('mugesh.m@sipl.local', `SELECT id FROM users WHERE role = 'CFO' AND is_active = 1 ORDER BY id LIMIT 1`));
  const buyerId = await userId('scm@procure.com', `SELECT id FROM users WHERE role = 'SCM Buyer' AND is_active = 1 ORDER BY id LIMIT 1`);
  const scmManagerId =
    (await userId('rajeev.v@refex.co.in', `SELECT id FROM users WHERE role = 'SCM Manager' AND is_active = 1 ORDER BY id LIMIT 1`)) ||
    (await userId(null, `SELECT id FROM users WHERE role = 'SCM Manager' AND is_active = 1 ORDER BY id LIMIT 1`));
  const accountsId = await userId('accounts@procure.com', `SELECT id FROM users WHERE role = 'Accounts Payable' AND is_active = 1 LIMIT 1`);
  const accountsManagerId = await userId('accountsmanager@procure.com', `SELECT id FROM users WHERE role = 'Accounts Manager' AND is_active = 1 LIMIT 1`);
  const buyerCreator = buyerId || requesterId;

  const people = { hod: hodId, l2: l2Id, mugesh: mugeshId, requester: requesterId, buyer: buyerId, scmManager: scmManagerId };

  await pool.query(
    `UPDATE users SET department_id = COALESCE(department_id, ?), supervisor_email = COALESCE(supervisor_email, 'manager@procure.com'),
            supervisor_name = COALESCE(supervisor_name, 'Amit Sharma'), l2_manager_email = COALESCE(l2_manager_email, 'prmanager@procure.com')
     WHERE id = ?`,
    [deptIds['Projects'], requesterId]
  );

  let seq = 0;
  let poSeq = 0;
  let created = 0;
  const stageCounts = {};

  for (let year = 2025; year <= 2026; year++) {
    for (let month = 1; month <= 12; month++) {
      for (let s = 0; s < STAGES.length; s++) {
        const stage = STAGES[s];
        seq += 1;
        const isWo = (seq + s) % 3 === 0;
        const purchaseType = isWo ? 'work_order' : 'purchase_order';
        const project = PROJECTS[seq % PROJECTS.length];
        const loc = locations[seq % locations.length];
        const deptId = deptList[seq % deptList.length];
        const createdAt = stamp(year, month, 2 + (s % 24), 9 + (s % 6));
        const required = addDays(createdAt.slice(0, 10), 18 + (s % 10));
        const workStart = isWo ? addDays(createdAt.slice(0, 10), 7) : null;
        const workEnd = isWo ? addDays(workStart, 45 + (s % 30)) : null;
        const fy = fyLabel(year, month);
        const prNumber =
          stage.status === 'DRAFT'
            ? null
            : `PR-SIPL-${fy}-${String(seq).padStart(4, '0')}`;

        const lineCount = 2 + (seq % 3);
        const lines = [];
        let subtotal = 0;
        for (let li = 0; li < lineCount; li++) {
          const item = ITEMS[(seq + li) % ITEMS.length];
          const qty = item[2] === 'Lot' ? 1 : 4 + ((seq + li) % 18);
          const unitCost = item[4];
          const total = Math.round(qty * unitCost * 100) / 100;
          subtotal += total;
          lines.push({
            category: item[1],
            itemName: item[0],
            description: `${item[0]} — ${project}`,
            qty,
            unit: item[2],
            unitCost,
            total,
          });
        }
        const tax = Math.round(subtotal * 0.18 * 100) / 100;
        const grand = Math.round((subtotal + tax) * 100) / 100;
        const title = `${isWo ? 'Work order' : 'Purchase'} · ${lines[0].itemName} · ${project} · ${dateOnly(year, month, 1).slice(0, 7)}`;

        const [ins] = await pool.query(
          `INSERT INTO purchase_requests (
             pr_number, title, request_type, purchase_type, department_id, entity_id, requester_id,
             priority, justification, required_date, currency, total_amount, status, vendor_selection,
             pr_flow, po_creation_by, approval_user_id, approval_user_ids, billing_location_id,
             billing_location, billing_gst_no, billing_address, delivery_poc, place_of_delivery,
             expected_delivery_timeline, payment_terms, request_category, project_detail, special_notes,
             delivery_poc_email, delivery_poc_phone, project_manager_ho, project_manager_contact,
             project_manager_email, current_stage, submitted_at, created_at, updated_at,
             work_start_date, work_end_date, scope_of_work, approval_mode
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, 'scm', 'standard', 'scm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
          [
            prNumber || `DRAFT-SIPL-${seq}`,
            title,
            isWo ? 'Service' : seq % 2 === 0 ? 'Opex' : 'Capex',
            purchaseType,
            deptId,
            entityId,
            requesterId,
            ['Low', 'Medium', 'High', 'Critical'][seq % 4],
            `SIPL Interiors requirement for ${project}. Materials and site works planned between ${workStart || createdAt.slice(0, 10)} and ${workEnd || required}.`,
            required,
            subtotal,
            stage.status,
            hodId,
            JSON.stringify([hodId]),
            loc?.id || null,
            loc?.location || 'Chennai Studio',
            loc?.gst_no || null,
            loc?.billing_address || null,
            'Rajesh Kumar',
            loc?.site_address || loc?.location || 'Chennai',
            isWo ? `${workStart} to ${workEnd}` : '21 days from order',
            '30 days from invoice',
            isWo ? 'Service' : 'Product',
            project,
            'SIPL Interiors project record',
            'requester@procure.com',
            '9841012345',
            'Kavitha Raman',
            '9841098765',
            'kavitha.raman@sipl.local',
            stage.stage,
            stage.status === 'DRAFT' ? null : createdAt,
            createdAt,
            createdAt,
            workStart,
            workEnd,
            isWo ? `Execute ${lines.map((l) => l.itemName).join(', ')} at ${project}.` : null,
          ]
        );
        const prId = ins.insertId;
        if (stage.status === 'DRAFT') {
          await pool.query(`UPDATE purchase_requests SET pr_number = ? WHERE id = ?`, [`DRAFT-${prId}`, prId]);
        }

        for (const line of lines) {
          await pool.query(
            `INSERT INTO pr_line_items (pr_id, category, item_name, description, quantity, unit, unit_cost, gst_percentage, total)
             VALUES (?, ?, ?, ?, ?, ?, ?, 18, ?)`,
            [prId, line.category, line.itemName, line.description.slice(0, 255), line.qty, line.unit, line.unitCost, line.total]
          );
        }

        if (stage.status !== 'DRAFT') {
          await pool.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks, created_at)
             VALUES (?, 'SUBMITTED', ?, 'submitted', ?, ?)`,
            [prId, requesterId, 'Submitted for SIPL Interiors approval', createdAt]
          );
        }
        if (['l2', 'mugesh', 'rfq', 'rfq-l1', 'rfq-l2', 'rfq-mugesh', 'scm-po', 'po-draft', 'po-approval', 'po-sign', 'po-verify', 'sent', 'grn', 'partial', 'inv-upload', 'inv-verify', 'inv-manager', 'payment', 'paid', 'cancelled'].includes(stage.key)) {
          await pool.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks, created_at)
             VALUES (?, 'HOD_REVIEW', ?, 'approve', 'L1 approved', ?)`,
            [prId, hodId, createdAt]
          );
        }
        if (['mugesh', 'rfq', 'rfq-l1', 'rfq-l2', 'rfq-mugesh', 'scm-po', 'po-draft', 'po-approval', 'po-sign', 'po-verify', 'sent', 'grn', 'partial', 'inv-upload', 'inv-verify', 'inv-manager', 'payment', 'paid', 'cancelled'].includes(stage.key)) {
          await pool.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks, created_at)
             VALUES (?, 'PR_MANAGER_REVIEW', ?, 'approve', 'L2 approved', ?)`,
            [prId, l2Id, createdAt]
          );
        }
        if (stage.key === 'rejected') {
          await pool.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks, created_at)
             VALUES (?, 'HOD_REVIEW', ?, 'reject', 'Budget not released for this site package', ?)`,
            [prId, hodId, createdAt]
          );
        }
        if (stage.key === 'returned') {
          await pool.query(
            `INSERT INTO pr_approvals (pr_id, stage, approver_id, action, remarks, created_at)
             VALUES (?, 'HOD_REVIEW', ?, 'send_back', 'Add site measurement and revised quantity', ?)`,
            [prId, hodId, createdAt]
          );
        }

        let invitationId = null;
        if (stage.rfq) {
          await pool.query(
            `INSERT INTO rfq_configs (pr_id, field_definitions, max_rounds, requester_submitted_at, finalized_at, updated_at)
             VALUES (?, '[]', 3, ?, ?, ?)`,
            [prId, createdAt, stage.rfq === 'accepted' ? createdAt : null, createdAt]
          );
          for (let v = 0; v < 3; v++) {
            const vendor = vendorRows[(seq + v) % vendorRows.length];
            const accepted = stage.rfq === 'accepted' && v === 0;
            const [inv] = await pool.query(
              `INSERT INTO rfq_invitations
                 (pr_id, vendor_name, vendor_email, access_token, round, status, created_by, invite_mode, created_at, updated_at)
               VALUES (?, ?, ?, ?, 1, ?, ?, 'email', ?, ?)`,
              [
                prId,
                vendor.name,
                vendor.email,
                token('rfq', `${prId}-${v}`),
                accepted ? 'accepted' : 'submitted',
                buyerCreator,
                createdAt,
                createdAt,
              ]
            );
            if (v === 0) invitationId = inv.insertId;
            const quote = Math.round(subtotal * (0.92 + v * 0.04) * 100) / 100;
            await pool.query(
              `INSERT INTO vendor_quotation_submissions
                 (rfq_invitation_id, round, quoted_price, lead_time_days, payment_terms, compliance, vendor_notes, warranty, delivery_terms, status, submitted_at)
               VALUES (?, 1, ?, ?, '30 days from invoice', 1, ?, '12 months', 'Delivered to site', ?, ?)`,
              [inv.insertId, quote, 10 + v * 3, `${vendor.name} quotation for ${project}`, accepted ? 'accepted' : 'submitted', createdAt]
            );
          }
          if (invitationId) {
            await pool.query(`UPDATE rfq_configs SET recommended_invitation_id = ?, recommendation_justification = ? WHERE pr_id = ?`, [
              invitationId,
              'Lowest compliant quote with site delivery',
              prId,
            ]);
          }
        }

        let poId = null;
        let poLineIds = [];
        if (stage.po) {
          poSeq += 1;
          const vendor = vendorRows[seq % vendorRows.length];
          const docPrefix = isWo ? 'WO' : 'PO';
          const poNumber = stage.po === 'draft' ? `DRAFT-SIPL-${seq}` : `${docPrefix}-SIPL-${fy}-${String(poSeq).padStart(4, '0')}`;
          const [poIns] = await pool.query(
            `INSERT INTO purchase_orders (
               po_number, pr_id, vendor_name, vendor_email, vendor_id, rfq_invitation_id, created_by,
               delivery_address, expected_delivery_date, po_date, payment_terms, incoterms, special_instructions,
               po_type, purchase_type, entity_id, entity, gst_percentage, currency, subtotal, tax_amount, grand_total,
               status, signer_id, signature_name, po_sign_step, signed_at, vendor_acceptance_status,
               vendor_accepted_at, vendor_delivery_confirmed_date, created_at, updated_at, approval_manager_id,
               cancellation_reason, cancelled_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DDP', ?, ?, ?, ?, 'SIPL Interiors', 18, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              poNumber,
              prId,
              vendor.name,
              vendor.email,
              vendor.id,
              invitationId,
              buyerCreator,
              loc?.site_address || 'SIPL Interiors site',
              required,
              createdAt.slice(0, 10),
              '30 days from invoice',
              `Supply and install for ${project}`,
              isWo ? (grand > 200000 ? 'long_wo' : 'short_wo') : grand > 200000 ? 'long_po' : 'short_po',
              purchaseType,
              entityId,
              subtotal,
              tax,
              grand,
              stage.po,
              ['sent_to_vendor', 'awaiting_grn', 'invoice_entry', 'pending_accounts_approval', 'approved_for_payment', 'paid'].includes(stage.po) ? scmManagerId : null,
              ['sent_to_vendor', 'awaiting_grn', 'invoice_entry', 'pending_accounts_approval', 'approved_for_payment', 'paid'].includes(stage.po) ? 'Rajeev V' : null,
              stage.sign || null,
              ['sent_to_vendor', 'awaiting_grn', 'invoice_entry', 'pending_accounts_approval', 'approved_for_payment', 'paid'].includes(stage.po) ? createdAt : null,
              stage.acceptance || null,
              stage.acceptance === 'accepted' ? createdAt : null,
              stage.acceptance === 'accepted' ? required : null,
              createdAt,
              createdAt,
              scmManagerId,
              stage.po === 'cancelled' ? 'Site scope revised before release' : null,
              stage.po === 'cancelled' ? createdAt : null,
            ]
          );
          poId = poIns.insertId;
          if (stage.po === 'draft') {
            await pool.query(`UPDATE purchase_orders SET po_number = ? WHERE id = ?`, [`DRAFT-${poId}`, poId]);
          }
          for (const line of lines) {
            const [lineIns] = await pool.query(
              `INSERT INTO po_line_items (po_id, category, item_name, description, quantity, unit, unit_price, discount, tax_percentage, total)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, 18, ?)`,
              [poId, line.category, line.itemName, line.description, line.qty, line.unit, line.unitCost, line.total]
            );
            poLineIds.push({ id: lineIns.insertId, line });
          }
        }

        let grnId = null;
        if (stage.grn && poId) {
          const partial = stage.grn === 'partially_received';
          const receivedValue = partial ? Math.round(subtotal * 0.55 * 100) / 100 : subtotal;
          const [grnIns] = await pool.query(
            `INSERT INTO grn_headers
               (grn_number, po_id, pr_id, status, receipt_date, received_by, inspected_by, location, challan_number, remarks, received_value, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'Rajesh Kumar', 'Kavitha Raman', ?, ?, ?, ?, ?, ?, ?)`,
            [
              `GRN-SIPL-${fy}-${String(poSeq).padStart(4, '0')}`,
              poId,
              prId,
              stage.grn,
              addDays(createdAt.slice(0, 10), 12),
              loc?.location || 'Chennai Studio',
              `CH-${year}${String(month).padStart(2, '0')}-${seq}`,
              partial ? 'Partial receipt, balance awaited from vendor' : 'Materials received and inspected',
              receivedValue,
              requesterId,
              createdAt,
              createdAt,
            ]
          );
          grnId = grnIns.insertId;
          for (const row of poLineIds) {
            const receivedQty = partial ? Math.round(Number(row.line.qty) * 0.55 * 1000) / 1000 : row.line.qty;
            await pool.query(
              `INSERT INTO grn_line_items (grn_id, po_line_item_id, description, ordered_qty, received_qty, unit_price, line_total, condition_label)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [grnId, row.id, row.line.description, row.line.qty, receivedQty, row.line.unitCost, Math.round(receivedQty * row.line.unitCost * 100) / 100, partial ? 'Partial' : 'Good']
            );
          }
        }

        if (stage.invoice && poId) {
          const invoiceDate = addDays(createdAt.slice(0, 10), 16);
          const [invIns] = await pool.query(
            `INSERT INTO invoices (
               invoice_number, po_id, grn_id, pr_id, status, vendor_name, invoice_date, due_date,
               invoice_subtotal, invoice_tax, invoice_grand_total, po_grand_total, grn_received_value,
               invoice_file_name, accounts_remarks, created_by, verified_by, manager_approved_by,
               submitted_at, verified_at, manager_approved_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              stage.invoice === 'awaiting_upload' ? null : `INV-SIPL-${fy}-${String(poSeq).padStart(4, '0')}`,
              poId,
              grnId,
              prId,
              stage.invoice,
              vendorRows[seq % vendorRows.length].name,
              stage.invoice === 'awaiting_upload' ? null : invoiceDate,
              stage.invoice === 'awaiting_upload' ? null : addDays(invoiceDate, 30),
              stage.invoice === 'awaiting_upload' ? 0 : subtotal,
              stage.invoice === 'awaiting_upload' ? 0 : tax,
              stage.invoice === 'awaiting_upload' ? 0 : grand,
              grand,
              subtotal,
              stage.invoice === 'awaiting_upload' ? null : `invoice-${seq}.pdf`,
              stage.invoice === 'paid' ? 'Matched with PO and GRN' : 'SIPL Interiors invoice',
              requesterId,
              ['pending_manager_approval', 'approved_for_payment', 'paid'].includes(stage.invoice) ? accountsId : null,
              ['approved_for_payment', 'paid'].includes(stage.invoice) ? accountsManagerId : null,
              stage.invoice === 'awaiting_upload' ? null : createdAt,
              ['pending_manager_approval', 'approved_for_payment', 'paid'].includes(stage.invoice) ? createdAt : null,
              ['approved_for_payment', 'paid'].includes(stage.invoice) ? createdAt : null,
              createdAt,
              createdAt,
            ]
          );
          if (stage.payment) {
            await pool.query(
              `INSERT INTO payments (invoice_id, po_id, payment_date, payment_mode, bank_account, utr_reference, amount_paid, remarks, uploaded_by, created_at, updated_at)
               VALUES (?, ?, ?, 'NEFT', 'SIPL Interiors Current Account', ?, ?, 'Paid against vendor invoice', ?, ?, ?)`,
              [invIns.insertId, poId, addDays(invoiceDate, 8), `UTR${year}${String(month).padStart(2, '0')}${String(seq).padStart(6, '0')}`, grand, accountsId, createdAt, createdAt]
            );
          }
        }

        if (stage.task) {
          const [type, role, who] = stage.task;
          const assignee = who === 'requester' ? requesterId : people[who];
          await pool.query(
            `INSERT INTO workflow_tasks (pr_id, task_type, assigned_role, assigned_user_id, status, due_date, created_at, po_id)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
            [prId, type, role, assignee, addDays(createdAt.slice(0, 10), 3), createdAt, stage.poId ? poId : null]
          );
        }

        created += 1;
        stageCounts[stage.key] = (stageCounts[stage.key] || 0) + 1;
      }
    }
  }

  const [[budget]] = await pool.query(
    `SELECT COALESCE(SUM(po.grand_total), 0) AS used
     FROM purchase_orders po
     JOIN purchase_requests pr ON pr.id = po.pr_id
     WHERE pr.special_notes = ? AND po.status = 'paid'`,
    ['SIPL Interiors project record']
  );
  await pool.query(`UPDATE departments SET budget_utilized = LEAST(budget_allocated, ?) WHERE id IN (?)`, [
    Math.round(Number(budget.used || 0) / Math.max(deptList.length, 1)),
    deptList,
  ]);

  console.log(JSON.stringify({ entityId, created, stages: stageCounts, from: '2025-01', to: '2026-12' }, null, 2));
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  try {
    await pool.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
