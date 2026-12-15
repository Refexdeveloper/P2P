import { Router } from 'express';
import { authenticate, requireRoles, requireRolesOrPermissions } from '../middleware/auth.js';
import {
  listPendingGrnPos,
  listGrnReceiverUsers,
  listGrns,
  submitGrn,
  addInvoiceForGrn,
  confirmGrnReceipt,
  listPoAccounts,
  reviewGrn,
  listInvoices,
  uploadInvoiceDocument,
  verifyInvoice,
  managerApproveInvoice,
  getAccountsDashboard,
  resolveInvoiceFile,
  resolvePaymentReceiptFile,
  resolveGrnLineAttachmentFile,
  getInvoiceById,
  sendVendorInvoiceMail,
  getInvoiceByToken,
  submitInvoiceByToken,
  resolveAccountsFile,
  PAYMENT_DIR,
  INVOICE_ENTRY_PRIVILEGED_ROLES,
  assertInvoiceEntryAccess,
} from '../services/accountsFulfillmentService.js';
import { certifyRunningBill, listPlanPos, markStageDone, openNextInvoice, recordProgress, savePaymentPlan } from '../services/paymentPlanService.js';
import * as payables from '../services/payablesService.js';
import { sendStoredFile } from '../utils/sendStoredFile.js';
import { GRN_PERMS, VENDOR_INVOICE_PERMS } from '../utils/fulfillmentScope.js';

const router = Router();

const GRN_ROLES = ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Functional Team', 'Requester'];
const ACCOUNTS_ROLES = ['Accounts Payable', 'Accounts Manager', 'Super Admin', 'SCM Manager'];
const INVOICE_ENTRY_ROLES = ['SCM Buyer', 'Super Admin', 'Accounts Payable', 'Accounts Manager', 'Requester'];

/** Role list OR the menu was granted in User Permissions (e.g. L1 Manager given GRN / Vendor Invoice). */
const canGrn = requireRolesOrPermissions(GRN_ROLES, GRN_PERMS);
const canListGrn = requireRolesOrPermissions([...GRN_ROLES, ...ACCOUNTS_ROLES], GRN_PERMS);
const canReadInvoices = requireRolesOrPermissions([...ACCOUNTS_ROLES, 'SCM Buyer', 'Requester'], VENDOR_INVOICE_PERMS);
const canEnterInvoice = requireRolesOrPermissions(INVOICE_ENTRY_ROLES, VENDOR_INVOICE_PERMS);

/** Public vendor invoice submit (token link from email) */
router.get('/vendor-invoice/:token', async (req, res) => {
  try {
    const data = await getInvoiceByToken(req.params.token);
    res.json({ data });
  } catch (err) {
    res.status(404).json({ message: err.message });
  }
});

router.post('/vendor-invoice/:token', async (req, res) => {
  try {
    const data = await submitInvoiceByToken(req.params.token, req.body);
    res.json({ data, message: 'Invoice submitted successfully' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.use(authenticate);

router.get('/dashboard', requireRoles(...ACCOUNTS_ROLES), async (req, res) => {
  try {
    const data = await getAccountsDashboard();
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/grn/pending-pos', canGrn, async (req, res) => {
  try {
    const data = await listPendingGrnPos(req.user);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/grn/users', canGrn, async (_req, res) => {
  try {
    const data = await listGrnReceiverUsers();
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/grn', canListGrn, async (req, res) => {
  try {
    const data = await listGrns(req.user);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/grn', canGrn, async (req, res) => {
  try {
    const data = await submitGrn(req.user, req.body);
    res.json({ data, message: data.message });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/grn/:id/confirm', canGrn, async (req, res) => {
  try {
    const data = await confirmGrnReceipt(req.user, Number(req.params.id), { remarks: req.body?.remarks });
    res.json({ data, message: `Replacement goods saved on ${data.grnNumber}` });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/grn/:id/invoice', canEnterInvoice, async (req, res) => {
  try {
    const data = await addInvoiceForGrn(req.user, Number(req.params.id));
    res.json({ data, message: `Invoice opened for ${data.grnNumber}` });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/po-accounts', requireRoles(...ACCOUNTS_ROLES), async (_req, res) => {
  try {
    res.json({ data: await listPoAccounts() });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/grn/:id/review', canGrn, async (req, res) => {
  try {
    const data = await reviewGrn(req.user, Number(req.params.id), {
      action: req.body?.action,
      remarks: req.body?.remarks,
    });
    res.json({ data, message: `${data.grnNumber} ${req.body.action === 'approve' ? 'approved' : 'rejected'}` });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get(
  '/grn/line-attachments/:id/file',
  requireRolesOrPermissions(
    [...GRN_ROLES, ...ACCOUNTS_ROLES, 'CFO', 'PR Manager', 'HOD Approver'],
    ['nav.track_po', 'nav.grn', 'nav.invoice_verification', ...VENDOR_INVOICE_PERMS]
  ),
  async (req, res) => {
    try {
      const file = await resolveGrnLineAttachmentFile(Number(req.params.id));
      if (!file) return res.status(404).json({ message: 'GRN attachment not found' });
      return sendStoredFile(res, file);
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  }
);

router.get('/invoices', canReadInvoices, async (req, res) => {
  try {
    const forPayment = req.query.forPayment === 'true';
    const data = await listInvoices(req.user, { forPayment });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/invoices/:id', canReadInvoices, async (req, res) => {
  try {
    const data = await getInvoiceById(Number(req.params.id));
    res.json({ data });
  } catch (err) {
    res.status(404).json({ message: err.message });
  }
});

router.post('/invoices/:id/send-mail', canEnterInvoice, async (req, res) => {
  try {
    const data = await sendVendorInvoiceMail(req.user, Number(req.params.id));
    res.json({ data, message: data.message });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/invoices/:id/manual', canEnterInvoice, async (req, res) => {
  try {
    const data = await uploadInvoiceDocument(req.user, Number(req.params.id), {
      ...req.body,
      mode: 'manual',
    });
    res.json({ data, message: 'Invoice recorded via manual entry' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/invoices/:id/upload', requireRoles(...ACCOUNTS_ROLES, 'SCM Buyer'), async (req, res) => {
  try {
    const data = await uploadInvoiceDocument(req.user, Number(req.params.id), {
      ...req.body,
      mode: req.body?.mode || 'manual',
    });
    res.json({ data, message: 'Invoice uploaded — pending verification' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/invoices/:id/verify', requireRoles('Accounts Payable', 'Accounts Manager', 'Super Admin'), async (req, res) => {
  try {
    const data = await verifyInvoice(req.user, Number(req.params.id), {
      action: req.body?.action,
      remarks: req.body?.remarks,
    });
    res.json({ data, message: 'Invoice verification updated' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post(
  '/invoices/:id/manager-approve',
  requireRoles('Accounts Manager', 'Super Admin', 'SCM Manager'),
  async (req, res) => {
    try {
      const data = await managerApproveInvoice(req.user, Number(req.params.id), {
        action: req.body?.action || 'approve',
        remarks: req.body?.remarks,
      });
      res.json({ data, message: 'Manager decision recorded' });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  }
);

router.post('/invoices/:id/payment', requireRoles(...ACCOUNTS_ROLES), async (req, res) => {
  try {
    const { message } = await payables.recordPayment(req.user, Number(req.params.id), req.body);
    res.json({ data: await getInvoiceById(Number(req.params.id)), message });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get(
  '/invoices/:id/file',
  requireRolesOrPermissions(
    [...ACCOUNTS_ROLES, 'SCM Buyer', 'CFO', 'PR Manager', 'HOD Approver', 'Requester'],
    ['nav.track_po', 'nav.invoice_verification', 'nav.cfo_insights', ...VENDOR_INVOICE_PERMS]
  ),
  async (req, res) => {
  try {
    const file = await resolveInvoiceFile(Number(req.params.id));
    if (!file) return res.status(404).json({ message: 'Invoice file not found' });
    return sendStoredFile(res, file);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/invoices/:id/receipt', requireRoles(...ACCOUNTS_ROLES, 'CFO'), async (req, res) => {
  try {
    const file = await resolvePaymentReceiptFile(Number(req.params.id), Number(req.query.payment) || null);
    if (!file) return res.status(404).json({ message: 'Payment receipt not found' });
    return sendStoredFile(res, file);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/** Small actions: run the service, answer with its message. */
const act = (work) => async (req, res) => {
  try {
    const data = await work(req);
    res.json({ data, message: data.message });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
};
const id = (req) => Number(req.params.id);
const canPay = requireRoles(...ACCOUNTS_ROLES);
const canCheck = requireRoles('Accounts Payable', 'Accounts Manager', 'Super Admin');
const isManager = requireRoles('Accounts Manager', 'Super Admin');

router.post('/grn/:id/return', canGrn, act((req) => payables.returnGoods(req.user, id(req), req.body)));
router.post('/grn/:id/cancel', canGrn, act((req) => payables.cancelGrn(req.user, id(req), req.body)));
router.post('/po/:id/close-short', canGrn, act((req) => payables.closePoShort(req.user, id(req), req.body)));
router.post('/invoices/:id/cancel', canCheck, act((req) => payables.voidInvoice(req.user, id(req), req.body)));
router.post('/invoices/:id/release-retention', canPay, act((req) => payables.releaseRetention(req.user, id(req), req.body)));
router.post('/payments/:id/reverse', isManager, act((req) => payables.reversePayment(req.user, id(req), req.body)));
router.post('/payments/:id/advice', canPay, act((req) => payables.sendPaymentAdvice(req.user, id(req))));
router.post('/settlements/:id/undo', isManager, act((req) => payables.undoSettlement(req.user, id(req))));

router.get('/payables', canPay, act(() => payables.getPayables()));
router.put('/settings', isManager, act((req) => payables.saveApSettings(req.user, req.body)));

router.post('/notes', canCheck, act((req) => payables.addNote(req.user, req.body)));
router.post('/notes/:id/cancel', isManager, act((req) => payables.cancelNote(req.user, id(req), req.body)));
router.post('/notes/:id/refund', canCheck, act((req) => payables.refundNote(req.user, id(req), req.body)));

const onOwnPo = (work) => act(async (req) => {
  await assertInvoiceEntryAccess(req.user, id(req));
  return work(req);
});
router.get('/payment-plans', canEnterInvoice, act((req) => listPlanPos(INVOICE_ENTRY_PRIVILEGED_ROLES.includes(req.user.role) ? null : req.user)));
router.put('/po/:id/payment-plan', canEnterInvoice, onOwnPo((req) => savePaymentPlan(req.user, id(req), req.body)));
router.post('/po/:id/invoice', canEnterInvoice, onOwnPo((req) => openNextInvoice(req.user, id(req), req.body.stageId)));
router.post('/po/:id/running-bill', canEnterInvoice, onOwnPo((req) => certifyRunningBill(req.user, id(req), req.body)));
router.post('/po/:id/stage/:stageId/done', canEnterInvoice, onOwnPo((req) => markStageDone(req.user, id(req), Number(req.params.stageId))));
router.post('/po/:id/progress', canEnterInvoice, onOwnPo((req) => recordProgress(req.user, id(req), req.body.percent)));

router.post('/advances', canEnterInvoice, act((req) => payables.requestAdvance(req.user, req.body)));
router.post('/advances/:id/decide', isManager, act((req) => payables.decideAdvance(req.user, id(req), req.body)));
router.post('/advances/:id/pay', canCheck, act((req) => payables.payAdvance(req.user, id(req), req.body)));
router.get('/advances/:id/receipt', canPay, async (req, res) => {
  try {
    const file = await resolveAccountsFile(await payables.resolveAdvanceReceipt(id(req)), PAYMENT_DIR, 'advance-receipt.pdf');
    if (!file) return res.status(404).json({ message: 'Payment proof not found' });
    return sendStoredFile(res, file);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/runs', canCheck, act((req) => payables.createRun(req.user, req.body)));
router.post('/runs/:id/decide', canCheck, act((req) => payables.decideRun(req.user, id(req), req.body)));
router.post('/runs/:id/pay', canCheck, act((req) => payables.payRun(req.user, id(req), req.body)));
router.get('/runs/:id/bank-file', canCheck, act((req) => payables.runBankFile(id(req))));
router.post('/run-items/:id/remove', canCheck, act((req) => payables.removeFromRun(req.user, id(req))));

export default router;
