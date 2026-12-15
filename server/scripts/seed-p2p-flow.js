/**
 * Demo orders that walk the whole procure-to-pay flow:
 * PR → L1/L2 approval → RFQ with 3 quotes → vendor approval → PO → sign → buyer verify →
 * vendor acceptance → payment plan → GRN → vendor invoice → 3-way match → manager approval → payment.
 *
 * Each order is added only once. If its PR title is already in the database, it is skipped.
 * The steps run through the app's own code, so every status, task and history row is real.
 * No email is sent and nothing is uploaded to Google Cloud while seeding.
 *
 * Usage:
 *   npm run seed:flow            add the orders that are missing
 *   npm run seed:flow -- --dry   only list what would be added
 */
import { register } from 'module';
import 'dotenv/config';

register('./seed-p2p-flow.hooks.js', import.meta.url);

// No calls to outside services (WhatsApp, SSO, ...) while seeding.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input?.url || input);
  if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) return realFetch(input, init);
  return Promise.reject(new Error(`Outside call skipped while seeding: ${url.slice(0, 60)}`));
};

const DRY = process.argv.includes('--dry');
const MARK = '[Demo flow]';

const { default: express } = await import('express');
const { default: jwt } = await import('jsonwebtoken');
const { default: pool } = await import('../src/config/db.js');
const { runStartupMigrations } = await import('../src/services/dbMigrate.js');
const { attachUserFromToken } = await import('../src/middleware/activityAudit.js');
const routes = {
  'purchase-requests': (await import('../src/routes/purchaseRequest.routes.js')).default,
  rfq: (await import('../src/routes/rfq.routes.js')).default,
  po: (await import('../src/routes/po.routes.js')).default,
  accounts: (await import('../src/routes/accounts.routes.js')).default,
};

// ---------- small helpers ----------

const today = new Date().toLocaleDateString('en-CA');
const addDays = (n) => {
  const d = new Date(`${today}T00:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString('en-CA');
};
const monthStart = (n) => {
  const d = new Date(`${today}T00:00:00`);
  return new Date(d.getFullYear(), d.getMonth() + n, 5).toLocaleDateString('en-CA');
};

/** A real one-page PDF, so "View" opens something readable. */
function pdf(title, lines) {
  const esc = (s) => String(s).replace(/[()\\]/g, (c) => `\\${c}`);
  const text = [title, '', ...lines].map((l, i) => `BT /F1 ${i ? 11 : 16} Tf 60 ${760 - i * 22} Td (${esc(l)}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return `data:application/pdf;base64,${Buffer.from(out).toString('base64')}`;
}
const file = (name, title, lines) => ({ fileName: name, fileData: pdf(title, lines) });

let base = '';
const token = (u) => jwt.sign({ id: u.id, role: u.role, name: u.name, email: u.email }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function call(user, method, path, body) {
  const res = await realFetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(user)}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${json.message || res.status}`);
  return json;
}

const say = (text) => console.log(`   ${text}`);

async function userById(id) {
  const [[u]] = await pool.query(`SELECT id, name, email, role FROM users WHERE id = ?`, [id]);
  return u;
}
async function userByRole(role, email) {
  const [[u]] = await pool.query(
    `SELECT id, name, email, role FROM users WHERE role = ? AND is_active = 1 ORDER BY email = ? DESC, id LIMIT 1`,
    [role, email || '']
  );
  if (!u) throw new Error(`No active user with role ${role}`);
  return u;
}
async function pendingTasks(prId, poId = 0) {
  const [rows] = await pool.query(
    `SELECT id, task_type, assigned_role, assigned_user_id FROM workflow_tasks
     WHERE (pr_id = ? OR po_id = ?) AND status = 'pending' ORDER BY id`,
    [prId, poId]
  );
  return rows;
}
async function personFor(task) {
  return task.assigned_user_id ? userById(task.assigned_user_id) : userByRole(task.assigned_role);
}

// ---------- the shared part: PR to accepted PO ----------

async function raisePurchase(people, order) {
  const { requester, buyer } = people;
  const [[dept]] = await pool.query(
    `SELECT d.name FROM departments d JOIN users u ON u.department_id = d.id WHERE u.id = ?`,
    [requester.id]
  );
  const [[entity]] = await pool.query(`SELECT id FROM entity_masters WHERE status = 'active' ORDER BY id LIMIT 1`);
  const isWork = order.purchaseType === 'work_order';

  const pr = (
    await call(requester, 'POST', '/purchase-requests', {
      submit: true,
      title: order.title,
      requestType: 'Opex',
      purchaseType: order.purchaseType,
      department: dept?.name,
      priority: 'Medium',
      justification: order.why,
      requiredDate: addDays(25),
      vendorSelection: 'scm',
      entityId: entity.id,
      currency: 'INR',
      paymentTerms: order.terms,
      placeOfDelivery: 'Head office',
      ...(isWork ? { workStartDate: today, workEndDate: addDays(365) } : {}),
      lineItems: order.lines.map((l) => ({ description: l.name, quantity: l.qty, unit: l.unit, unitCost: l.estimate, gstPercentage: 18 })),
    })
  ).data;
  say(`PR ${pr.prNumber} raised by ${requester.name}`);

  // L1 / L2 approvals: whoever the task is assigned to.
  for (let step = 0; step < 6; step += 1) {
    const task = (await pendingTasks(pr.id)).find((t) => t.task_type === 'PR_APPROVAL');
    if (!task) break;
    const approver = await personFor(task);
    await call(approver, 'POST', `/purchase-requests/${pr.id}/approve`, { action: 'approve', remarks: 'Approved', goToBusinessApproval: false });
    say(`Approved by ${approver.name} (${approver.role})`);
  }

  // RFQ: three vendors quote, the lowest wins.
  const [vendors] = await pool.query(`SELECT id, name, email FROM vendors ORDER BY id LIMIT 3`);
  if (vendors.length < 3) throw new Error('At least 3 vendors are needed in Vendor Master');
  await call(buyer, 'POST', '/rfq/invite', { prId: pr.id, vendors: vendors.map((v) => ({ id: v.id, name: v.name, email: v.email })), sendEmail: false });
  const [invites] = await pool.query(`SELECT id, vendor_name FROM rfq_invitations WHERE pr_id = ? ORDER BY id`, [pr.id]);
  const total = order.lines.reduce((t, l) => t + l.qty * l.price, 0);
  const quotes = [1.08, 1, 1.12].map((f) => Math.round(total * f));
  for (const [i, inv] of invites.entries()) {
    await call(buyer, 'POST', `/rfq/invitations/${inv.id}/manual-submit`, {
      quotedPrice: quotes[i],
      leadTime: 10,
      paymentTerms: order.terms,
      warranty: '1 year',
      deliveryTerms: 'Door delivery',
      compliance: true,
      quotationFileName: `Quote-${inv.vendor_name.replace(/\W+/g, '-')}.pdf`,
      quotationFileData: pdf(`Quotation - ${inv.vendor_name}`, [`For: ${order.title}`, `Amount before GST: Rs ${quotes[i]}`, order.terms]),
    });
  }
  const winner = invites[1];
  const rfqTask = (await pendingTasks(pr.id)).find((t) => t.task_type === 'RFQ_ENTRY');
  await call(buyer, 'POST', `/rfq/pr/${pr.id}/finalize`, {
    recommendedInvitationId: winner.id,
    taskId: rfqTask?.id,
    recommendationJustification: 'Lowest price with the same terms',
  });
  say(`RFQ: 3 quotes, ${winner.vendor_name} picked`);

  for (let step = 0; step < 6; step += 1) {
    const task = (await pendingTasks(pr.id)).find((t) => t.task_type === 'RFQ_POST_APPROVAL' && t.assigned_role !== 'SCM Buyer');
    if (!task) break;
    const approver = await personFor(task);
    await call(approver, 'POST', `/rfq/pr/${pr.id}/post-approve`, { action: 'approve', remarks: 'Vendor approved', goToBusinessApproval: false });
    say(`Vendor approved by ${approver.name} (${approver.role})`);
  }

  // PO: create, sign, verify, vendor accepts.
  const ctx = (await call(buyer, 'GET', `/po/pr/${pr.id}/context`)).data;
  const po = (
    await call(buyer, 'POST', `/po/pr/${pr.id}`, {
      lineItems: ctx.pr.lineItems.map((l, i) => ({
        itemName: l.itemName,
        description: l.description,
        quantity: l.quantity,
        unit: l.unit,
        unitPrice: order.lines[i].price,
        taxPercentage: 18,
      })),
      deliveryAddress: 'Head office',
      expectedDeliveryDate: addDays(20),
      paymentTerms: order.terms,
      gstPercentage: 18,
    })
  ).data;
  say(`${po.poNumber} created for ₹${Number(po.grandTotal).toLocaleString('en-IN')}`);

  for (let step = 0; step < 6; step += 1) {
    const task = (await pendingTasks(pr.id, po.id))[0];
    if (!task) break;
    const person = await personFor(task);
    if (task.task_type === 'PO_APPROVAL') {
      await call(person, 'POST', `/po/${po.id}/sign`, {
        remarks: 'Signed',
        signatureName: person.name,
        signatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      });
      say(`Signed by ${person.name}`);
    } else if (task.task_type === 'PO_MUGESH_SIGN') {
      await call(person, 'POST', `/po/${po.id}/mugesh-sign`, { remarks: 'Signed', ...file('Signed-PO.pdf', 'Signed PO', [po.poNumber]) });
      say(`Signed by ${person.name}`);
    } else if (task.task_type === 'PO_BUYER_VERIFY') {
      await call(person, 'POST', `/po/${po.id}/final-verify`, { remarks: 'Verified' });
      say(`Final verify by ${person.name}`);
    } else if (task.task_type === 'PO_VENDOR_ACCEPTANCE') {
      await call(person, 'POST', `/po/${po.id}/vendor-acceptance/manual`, {
        action: 'accept',
        remarks: 'Vendor accepted the PO by email',
        deliveryDate: addDays(20),
        ...file('Vendor-acceptance.pdf', 'PO accepted', [po.poNumber, 'Accepted by the vendor']),
      });
      say(`Vendor acceptance recorded by ${person.name}`);
    } else {
      break;
    }
  }
  return { prId: pr.id, poId: po.id, poNumber: po.poNumber };
}

// ---------- accounts steps ----------

function accountsSteps(people, po) {
  const { requester, ap, am } = people;
  const A = (u, m, p, b) => call(u, m, `/accounts${p}`, b);
  const ledger = async () => (await A(ap, 'GET', '/po-accounts')).data.find((l) => l.poId === po.poId);
  const short = po.poNumber.split('-').pop();
  let utr = 0;
  return {
    ledger,
    plan: (stages) => A(requester, 'PUT', `/po/${po.poId}/payment-plan`, { stages }),
    async grn(part) {
      const [lines] = await pool.query(`SELECT id, quantity FROM po_line_items WHERE po_id = ? ORDER BY id`, [po.poId]);
      const r = await A(requester, 'POST', '/grn', {
        poId: po.poId,
        receivedBy: requester.name,
        receivedDate: today,
        challanNumber: `DC-${short}-${part.no}`,
        lineItems: lines.map((l) => ({ poLineItemId: l.id, receivedQty: part.qty(Number(l.quantity)), condition: 'Good' })),
      });
      say(r.message);
    },
    async invoice(invoiceId, amount, label) {
      const number = `INV-${short}-${label}`;
      await A(requester, 'POST', `/invoices/${invoiceId}/manual`, {
        invoiceNumber: number,
        invoiceDate: today,
        invoiceGrandTotal: amount,
        remarks: 'Demo invoice',
        ...file(`${number}.pdf`, `Tax invoice ${number}`, [po.poNumber, `Total with GST: Rs ${amount}`]),
      });
      say(`Invoice ${number} added for ₹${amount.toLocaleString('en-IN')}`);
    },
    async approve(invoiceId) {
      await A(ap, 'POST', `/invoices/${invoiceId}/verify`, { action: 'approve', remarks: '3-way match OK' });
      await A(am, 'POST', `/invoices/${invoiceId}/manager-approve`, { action: 'approve', remarks: 'Approved' });
      say('3-way match done and approved by the manager');
    },
    async pay(invoiceId, amount, extra = {}) {
      utr += 1;
      const r = await A(ap, 'POST', `/invoices/${invoiceId}/payment`, {
        amountPaid: amount,
        paymentMode: 'NEFT',
        bankAccount: 'HDFC current account',
        utrReference: `UTR${po.poId}${String(utr).padStart(3, '0')}${Date.now().toString().slice(-4)}`,
        paymentDate: today,
        remarks: 'Demo payment',
        ...file('Bank-receipt.pdf', 'Payment receipt', [po.poNumber, `Paid: Rs ${amount}`]),
        ...extra,
      });
      say(r.message);
    },
  };
}

// ---------- the demo orders ----------

const ORDERS = [
  {
    title: `${MARK} Office chairs - 30% advance, 70% after GRN`,
    shows: 'Advance paid first, goods in 2 deliveries, balance paid with TDS. Fully paid.',
    purchaseType: 'purchase_order',
    terms: '30% advance, 70% after delivery',
    why: 'Chairs and desks for the new team',
    lines: [
      { name: 'Office chair', qty: 10, unit: 'Nos', estimate: 4500, price: 4200 },
      { name: 'Office desk', qty: 4, unit: 'Nos', estimate: 8000, price: 7500 },
    ],
    async after(s) {
      await s.plan([
        { label: 'Advance', percent: 30, dueOn: 'advance' },
        { label: 'Balance', percent: 70, dueOn: 'after_grn' },
      ]);
      let [adv, bal] = (await s.ledger()).plan;
      say('Payment plan: 30% advance, 70% after GRN');
      await s.invoice(adv.invoiceId, adv.amount, 'ADV');
      await s.approve(adv.invoiceId);
      await s.pay(adv.invoiceId, adv.amount);
      await s.grn({ no: 1, qty: (q) => Math.floor(q / 2) });
      await s.grn({ no: 2, qty: (q) => q - Math.floor(q / 2) });
      [adv, bal] = (await s.ledger()).plan;
      await s.invoice(bal.invoiceId, bal.amount, 'BAL');
      await s.approve(bal.invoiceId);
      const tds = Math.round((bal.amount / 1.18) * 0.001);
      await s.pay(bal.invoiceId, bal.amount - tds, { tds: { section: '194Q', rate: 0.1, base: Math.round(bal.amount / 1.18), amount: tds } });
    },
  },
  {
    title: `${MARK} Meeting room furniture - advance paid, goods awaited`,
    shows: 'Advance of 40% paid. Goods not received yet, the 60% balance waits for the GRN.',
    purchaseType: 'purchase_order',
    terms: '40% advance, 60% after delivery',
    why: 'Furniture for the meeting room',
    lines: [
      { name: 'Conference table', qty: 1, unit: 'Nos', estimate: 65000, price: 62000 },
      { name: 'Meeting chair', qty: 12, unit: 'Nos', estimate: 6000, price: 5600 },
    ],
    async after(s) {
      await s.plan([
        { label: 'Advance', percent: 40, dueOn: 'advance' },
        { label: 'Balance', percent: 60, dueOn: 'after_grn' },
      ]);
      const [adv] = (await s.ledger()).plan;
      say('Payment plan: 40% advance, 60% after GRN');
      await s.invoice(adv.invoiceId, adv.amount, 'ADV');
      await s.approve(adv.invoiceId);
      await s.pay(adv.invoiceId, adv.amount);
    },
  },
  {
    title: `${MARK} Housekeeping service - 12 monthly invoices`,
    shows: 'Work order, no GRN. 12 equal monthly payments: 3 paid, month 4 waiting for its invoice.',
    purchaseType: 'work_order',
    terms: 'Monthly billing, 12 months',
    why: 'Office housekeeping for one year',
    lines: [{ name: 'Housekeeping service (monthly)', qty: 12, unit: 'Month', estimate: 25000, price: 24000 }],
    async after(s) {
      await s.plan(Array.from({ length: 12 }, (_, i) => ({
        label: new Date(`${monthStart(i)}T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }),
        percent: Math.round((100 / 12) * 1000) / 1000,
        dueOn: 'date',
        dueDate: monthStart(i),
      })));
      say('Payment plan: 12 monthly payments');
      for (let m = 0; m < 3; m += 1) {
        const stage = (await s.ledger()).plan[m];
        await s.invoice(stage.invoiceId, stage.amount, `M${m + 1}`);
        await s.approve(stage.invoiceId);
        await s.pay(stage.invoiceId, stage.amount);
      }
    },
  },
  {
    title: `${MARK} Paint and finishes - 2 deliveries, 2 invoices`,
    shows: 'No plan. One invoice per GRN: delivery 1 paid, delivery 2 invoice waiting for the 3-way match.',
    purchaseType: 'purchase_order',
    terms: '30 days from invoice',
    why: 'Paint for the office refresh',
    lines: [
      { name: 'Premium emulsion paint', qty: 40, unit: 'Ltr', estimate: 420, price: 390 },
      { name: 'Wall putty', qty: 20, unit: 'Bag', estimate: 650, price: 610 },
    ],
    async after(s) {
      await s.grn({ no: 1, qty: (q) => Math.floor(q * 0.6) });
      let inv = (await s.ledger()).invoices.find((i) => !i.billed && i.statusRaw === 'awaiting_upload');
      await s.invoice(inv.id, inv.amount, 'D1');
      await s.approve(inv.id);
      inv = (await s.ledger()).invoices.find((i) => i.invoiceNumber.endsWith('-D1'));
      await s.pay(inv.id, inv.amount);
      await s.grn({ no: 2, qty: (q) => q - Math.floor(q * 0.6) });
      inv = (await s.ledger()).invoices.find((i) => !i.billed && i.statusRaw === 'awaiting_upload');
      await s.invoice(inv.id, inv.amount, 'D2');
    },
  },
];

// ---------- run ----------

async function main() {
  const [[{ db }]] = await pool.query(`SELECT DATABASE() AS db`);
  console.log(`Demo flow seed on database "${db}"${DRY ? ' (dry run, nothing is added)' : ''}`);

  const todo = [];
  for (const order of ORDERS) {
    const [[found]] = await pool.query(`SELECT pr_number FROM purchase_requests WHERE title = ? LIMIT 1`, [order.title]);
    if (found) console.log(`- skip   ${order.title} (already added as ${found.pr_number})`);
    else {
      console.log(`- ${DRY ? 'would add' : 'add   '} ${order.title}`);
      todo.push(order);
    }
  }
  if (DRY || !todo.length) return;

  await runStartupMigrations();
  const app = express();
  app.use(express.json({ limit: '32mb' }));
  app.use('/api', attachUserFromToken);
  for (const [path, router] of Object.entries(routes)) app.use(`/api/${path}`, router);
  const server = await new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const people = {
    requester: await userByRole('Requester', process.env.SEED_REQUESTER_EMAIL || 'requester@procure.com'),
    buyer: await userByRole('SCM Buyer', 'scm@procure.com'),
    ap: await userByRole('Accounts Payable', 'accounts@procure.com'),
    am: await userByRole('Accounts Manager', 'accountsmanager@procure.com'),
  };

  let failed = 0;
  try {
    for (const order of todo) {
      console.log(`\n${order.title}\n   ${order.shows}`);
      try {
        const po = await raisePurchase(people, order);
        await order.after(accountsSteps(people, po));
        console.log(`   Done: ${po.poNumber}`);
      } catch (err) {
        failed += 1;
        console.error(`   Stopped: ${err.message}`);
        console.error('   The steps before this one are saved. Delete this PR to try this order again.');
      }
    }
  } finally {
    server.close();
  }
  console.log(failed ? `\n${failed} order(s) stopped early.` : '\nAll demo orders added.');
  if (failed) process.exitCode = 1;
}

try {
  await main();
} finally {
  await pool.end();
  // Background jobs started by the app code must not keep the script open.
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
}
