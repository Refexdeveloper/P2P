import { Router } from 'express';
import {
  authenticate,
  requireRoles,
  requireRolesOrPermissions,
  requireRolesOrPermissionsAsRequester,
} from '../middleware/auth.js';
import {
  getPoCreateContext,
  createPurchaseOrder,
  createManualPurchaseOrder,
  savePurchaseOrderDraft,
  buildPoPreviewDocument,
  buildManualPoPreviewDocument,
  listPurchaseOrders,
  listTrackPurchaseOrders,
  listVendorAcceptancePOs,
  getPurchaseOrderById,
  getPurchaseOrderByNumber,
  getPurchaseOrderVendorComparison,
  signPurchaseOrder,
  rejectPurchaseOrder,
  actOnPoValueApproval,
  PO_RELEASE_CATEGORIES,
  sendBackPurchaseOrder,
  adminMovePurchaseOrderStep,
  ADMIN_PO_MOVE_STEPS,
  cancelPurchaseOrder,
  retrieveCancelledPurchaseOrder,
  finalVerifyPurchaseOrder,
  rejectBuyerFinalVerify,
  sendBackBuyerFinalVerify,
  updatePurchaseOrder,
  buildPoPreviewForPo,
  sendVendorAcceptanceMail,
  submitManualVendorAcceptance,
  getVendorAcceptanceByToken,
  submitVendorAcceptanceByToken,
  resolveVendorAcceptanceFile,
  resolveCancellationAttachment,
  resolveManualQuoteAttachment,
  assertVendorAcceptanceActor,
  getCfoPoInsights,
  listCfoPurchaseOrders,
  listReleasedVendorBoard,
  assertRequesterPoDocumentAccess,
} from '../services/poService.js';
import { getConsolidatedPoReport } from '../services/poReportService.js';
import {
  amendPurchaseOrder,
  listPoRevisions,
  getPoRevision,
  resolvePoRevisionDocument,
} from '../services/poAmendmentService.js';
import { getPoFulfillmentSummary } from '../services/accountsFulfillmentService.js';
import { sendStoredFile } from '../utils/sendStoredFile.js';
import { adminDeletePurchaseOrder } from '../services/adminDeleteService.js';
import {
  resolveScmManagerUser,
  getPreferredScmManagerEmail,
  getPreferredScmManagerName,
} from '../utils/scmAssignee.js';
import {
  listLetterheads,
  getLetterheadByType,
  saveLetterhead,
} from '../services/poLetterheadService.js';
import {
  listLetterheadMasters,
  getLetterheadMasterById,
  createLetterheadMaster,
  updateLetterheadMaster,
  getLetterheadBranding,
  saveLetterheadBranding,
} from '../services/letterheadBrandingService.js';
import {
  buildPoHtml,
  resolvePoDocumentPath,
  ensurePoPdf,
  renderPoPdfToFile,
} from '../services/poPdfService.js';
import fs from 'fs';
import {
  getPoExcelImportTemplateCsv,
  validatePoExcelImport,
  importPoExcelRows,
  getPoExcelImportDefaultStatus,
} from '../services/poExcelImportService.js';
import {
  listUserSignatures,
  saveUserSignature,
  deleteUserSignature,
} from '../services/signatureService.js';

const router = Router();

function sendCsv(res, filename, csv) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}

/** Public vendor acceptance link (no login) */
router.get('/vendor-accept/:token', async (req, res) => {
  try {
    const data = await getVendorAcceptanceByToken(req.params.token);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/vendor-accept/:token', async (req, res) => {
  try {
    const data = await submitVendorAcceptanceByToken(req.params.token, req.body || {});
    res.json({ data, message: 'Vendor response recorded' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/vendor-accept/:token/pdf', async (req, res) => {
  try {
    const pool = (await import('../config/db.js')).default;
    const [rows] = await pool.query(
      `SELECT * FROM purchase_orders WHERE vendor_acceptance_token = ? LIMIT 1`,
      [String(req.params.token || '').trim()]
    );
    if (!rows.length) return res.status(404).json({ message: 'Invalid link' });
    const doc = await resolvePoDocumentPath({
      signedPdfPath: rows[0].signed_pdf_path,
      pdfPath: rows[0].pdf_path,
    });
    if (doc.buffer) {
      res.setHeader('Content-Disposition', `attachment; filename="${rows[0].po_number}_signed.pdf"`);
      res.setHeader('Content-Type', 'application/pdf');
      return res.send(doc.buffer);
    }
    res.download(doc.fullPath, `${rows[0].po_number}_signed.pdf`);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.use(authenticate);

/** Read PO details / documents — SCM, approvers, requester, and Financial Insights users. */
const PO_READ_ROLES = [
  'SCM Buyer',
  'SCM Manager',
  'Super Admin',
  'CFO',
  'PR Manager',
  'HOD Approver',
  'Requester',
  'Accounts Payable',
  'Accounts Manager',
];
/** Vendor PO Acceptance — roles, or the menu granted in User Permissions (scoped to own POs). */
const canVendorAcceptance = requireRolesOrPermissionsAsRequester(
  ['Requester', 'SCM Buyer', 'SCM Manager', 'Super Admin'],
  ['nav.requester_vendor_po_acceptance', 'nav.vendor_po_acceptance']
);
const canReadPo = requireRolesOrPermissions(PO_READ_ROLES, [
  'nav.track_po',
  'nav.create_po',
  'nav.po_approval',
  'nav.purchase_requests',
  'nav.cfo_insights',
  'nav.invoice_verification',
  'nav.accounts_dashboard',
]);
const canTrackPo = requireRolesOrPermissions(
  ['SCM Buyer', 'SCM Manager', 'Super Admin'],
  ['nav.track_po', 'nav.create_po', 'nav.po_approval']
);
const canPoReport = requireRolesOrPermissions(
  ['SCM Buyer', 'SCM Manager', 'CFO', 'Super Admin', 'Accounts Payable', 'Accounts Manager'],
  ['nav.po_report', 'nav.track_po', 'nav.cfo_insights']
);
const canCreatePo = requireRolesOrPermissions(
  ['SCM Buyer', 'SCM Manager', 'Super Admin', 'Requester'],
  ['nav.create_po', 'nav.po_approval']
);

function cfoQueryFilters(query = {}) {
  const q = (key) => (typeof query[key] === 'string' ? query[key] : '');
  return {
    department: q('department'),
    category: q('category'),
    plant: q('plant'),
    dateFrom: q('dateFrom'),
    dateTo: q('dateTo'),
  };
}

router.get(
  '/stats/cfo',
  requireRolesOrPermissions(
    ['CFO', 'Super Admin', 'SCM Manager', 'Accounts Payable', 'Accounts Manager'],
    ['nav.cfo_insights', 'nav.accounts_dashboard']
  ),
  async (req, res) => {
    try {
      const data = await getCfoPoInsights(req.user, cfoQueryFilters(req.query));
      res.json({ data });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  }
);

router.get(
  '/stats/cfo/vendors',
  requireRolesOrPermissions(
    ['CFO', 'Super Admin', 'SCM Manager', 'Accounts Payable', 'Accounts Manager'],
    ['nav.cfo_insights', 'nav.accounts_dashboard']
  ),
  async (req, res) => {
    try {
      const data = await listReleasedVendorBoard(req.user, cfoQueryFilters(req.query));
      res.json({ data });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  }
);

router.get(
  '/stats/cfo/orders',
  requireRolesOrPermissions(
    ['CFO', 'Super Admin', 'SCM Manager', 'Accounts Payable', 'Accounts Manager'],
    ['nav.cfo_insights', 'nav.accounts_dashboard']
  ),
  async (req, res) => {
    try {
      const q = (key) => (typeof req.query[key] === 'string' ? req.query[key] : '');
      const data = await listCfoPurchaseOrders(req.user, {
        ...cfoQueryFilters(req.query),
        status: q('status'),
        entityId: q('entityId'),
        vendor: q('vendor'),
        amountMin: q('amountMin'),
        amountMax: q('amountMax'),
        search: q('search'),
        page: q('page'),
        pageSize: q('pageSize'),
      });
      res.json({ data });
    } catch (err) {
      res.status(500).json({ message: err.message });
    }
  }
);

/** Preview next PO/WO number for an entity (does not consume sequence). */
router.get('/next-number', requireRoles('SCM Buyer', 'SCM Manager', 'Super Admin'), async (req, res) => {
  try {
    const entityId = Number(req.query.entityId);
    if (!entityId) return res.status(400).json({ message: 'entityId is required' });
    const purchaseType =
      String(req.query.purchaseType || '').toLowerCase() === 'work_order'
        ? 'work_order'
        : 'purchase_order';
    const { peekNextDocumentNumber, purchaseTypeToDocType } = await import(
      '../services/documentNumberService.js'
    );
    const docType = purchaseTypeToDocType(purchaseType);
    const poNumber = await peekNextDocumentNumber(docType, entityId);
    res.json({ data: { poNumber, docType, entityId, purchaseType } });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/signatures', requireRoles('SCM Manager'), async (req, res) => {
  try {
    const data = await listUserSignatures(req.user.id);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/signatures', requireRoles('SCM Manager'), async (req, res) => {
  try {
    const data = await saveUserSignature(req.user.id, {
      image: req.body.image,
      label: req.body.label,
    });
    res.json({ data, message: 'Signature saved to gallery' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/signatures/:id', requireRoles('SCM Manager'), async (req, res) => {
  try {
    await deleteUserSignature(req.user.id, Number(req.params.id));
    res.json({ message: 'Signature removed from gallery' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/** Who receives PO approval next (shown on Create / Save confirm) */
router.get(
  '/scm-manager',
  requireRoles('SCM Buyer', 'SCM Manager', 'Super Admin'),
  async (_req, res) => {
    try {
      const mgr = await resolveScmManagerUser();
      res.json({
        data: {
          id: mgr?.id || null,
          name: mgr?.name || getPreferredScmManagerName(),
          email: mgr?.email || getPreferredScmManagerEmail(),
          role: 'SCM Manager',
        },
      });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  }
);

/** Excel / CSV PO import — no approval workflow */
const poImportRoles = requireRoles('SCM Buyer', 'Super Admin');

router.get('/excel-import/template', poImportRoles, (_req, res) => {
  sendCsv(res, 'po-import-template.csv', getPoExcelImportTemplateCsv());
});

router.get('/excel-import/config', poImportRoles, (_req, res) => {
  res.json({
    data: {
      defaultStatus: getPoExcelImportDefaultStatus(),
      allowedStatuses: ['draft', 'imported'],
    },
  });
});

router.post('/excel-import/validate', poImportRoles, async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const data = await validatePoExcelImport(rows);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/excel-import', poImportRoles, async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const status = req.body?.status;
    const data = await importPoExcelRows(req.user, rows, { status });
    res.json({
      data,
      message: `Imported ${data.imported} purchase order(s) as ${data.defaultStatus} (no approval workflow)`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

const LETTERHEAD_ROLES = ['SCM Buyer', 'SCM Manager', 'Super Admin'];
const letterheadReadRoles = requireRolesOrPermissions(LETTERHEAD_ROLES, [
  'nav.letterhead_master',
  'nav.po_letterhead_master',
  'nav.create_po',
  'nav.track_po',
  'nav.po_approval',
]);
const letterheadRoles = requireRolesOrPermissions(LETTERHEAD_ROLES, [
  'nav.letterhead_master',
  'nav.po_letterhead_master',
]);

router.get('/letterheads', letterheadReadRoles, async (req, res) => {
  try {
    const data = await listLetterheadMasters({
      search: req.query.search,
      status: req.query.status,
    });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/letterheads/:id', letterheadReadRoles, async (req, res) => {
  try {
    const data = await getLetterheadMasterById(Number(req.params.id));
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/letterheads', letterheadRoles, async (req, res) => {
  try {
    const data = await createLetterheadMaster(req.body);
    res.json({ data, message: 'Letterhead created' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/letterheads/:id', letterheadRoles, async (req, res) => {
  try {
    const data = await updateLetterheadMaster(Number(req.params.id), req.body);
    res.json({ data, message: 'Letterhead updated' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/letterhead-branding', letterheadReadRoles, async (req, res) => {
  try {
    const data = await getLetterheadBranding();
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/letterhead-branding', letterheadRoles, async (req, res) => {
  try {
    const data = await saveLetterheadBranding(req.body);
    res.json({ data, message: 'Letterhead master saved' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/letterhead', letterheadReadRoles, async (req, res) => {
  try {
    const data = await listLetterheads();
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/letterhead/:poType', letterheadReadRoles, async (req, res) => {
  try {
    const data = await getLetterheadByType(req.params.poType);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/letterhead/:poType', letterheadRoles, async (req, res) => {
  try {
    const data = await saveLetterhead(req.params.poType, req.body);
    res.json({ data, message: `${data.poTypeLabel} template saved` });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/pr/:prId/context', canCreatePo, async (req, res) => {
  try {
    const data = await getPoCreateContext(req.user, Number(req.params.prId));
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/pr/:prId/preview-document', canCreatePo, async (req, res) => {
  try {
    const po = await buildPoPreviewDocument(req.user, Number(req.params.prId), req.body);
    const html = buildPoHtml(po);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/pr/:prId/preview-pdf', canCreatePo, async (req, res) => {
  try {
    // Same PO payload + HTML path as preview-document → PDF matches preview exactly
    const po = await buildPoPreviewDocument(req.user, Number(req.params.prId), req.body);
    const safeName = String(po.poNumber || `PR-${req.params.prId}`).replace(/[^\w.-]+/g, '_');
    const { filePath, fileName } = await renderPoPdfToFile(po, `${safeName}_preview.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/pr/:prId', canCreatePo, async (req, res) => {
  try {
    const data = await createPurchaseOrder(req.user, Number(req.params.prId), req.body);
    const statusRaw = String(data.statusRaw || data.status || '').toLowerCase();
    const pendingManager =
      statusRaw === 'pending_approval' || statusRaw === 'pendingapproval';
    res.json({
      data,
      message: pendingManager
        ? `PO ${data.poNumber} sent to SCM Manager for sign / approval`
        : `PO ${data.poNumber} created and sent for SCM Manager approval`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/manual', canCreatePo, async (req, res) => {
  try {
    const data = await createManualPurchaseOrder(req.user, req.body || {});
    const statusRaw = String(data.statusRaw || data.status || '').toLowerCase();
    const pendingManager =
      statusRaw === 'pending_approval' ||
      statusRaw === 'pending scm manager sign' ||
      String(data.status || '').toLowerCase().includes('pending');
    res.json({
      data,
      message: pendingManager
        ? `PO ${data.poNumber} created — sent to SCM Manager for sign / approval`
        : `PO ${data.poNumber} created`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/draft', canCreatePo, async (req, res) => {
  try {
    const data = await savePurchaseOrderDraft(req.user, req.body || {});
    res.json({ data, message: `Draft saved — ${data.poNumber}` });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/manual/preview-document', canCreatePo, async (req, res) => {
  try {
    const po = await buildManualPoPreviewDocument(req.user, req.body || {});
    const html = buildPoHtml(po);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/manual/preview-pdf', canCreatePo, async (req, res) => {
  try {
    const po = await buildManualPoPreviewDocument(req.user, req.body || {});
    const safeName = String(po.poNumber || 'MANUAL-PO').replace(/[^\w.-]+/g, '_');
    const { filePath, fileName } = await renderPoPdfToFile(po, `${safeName}_preview.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/pending', requireRoles('SCM Manager'), async (req, res) => {
  try {
    const data = await listPurchaseOrders(req.user, { pendingOnly: true });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/pending-buyer-verify', requireRoles('SCM Buyer'), async (req, res) => {
  try {
    const data = await listPurchaseOrders(req.user, { buyerVerifyOnly: true });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/vendor-acceptance', canVendorAcceptance, async (req, res) => {
  try {
    const data = await listVendorAcceptancePOs(req.user);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/track', canTrackPo, async (req, res) => {
  try {
    const page = req.query.page != null ? Number(req.query.page) : 1;
    const limit = req.query.limit != null ? Number(req.query.limit) : 10;
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const purchaseType =
      typeof req.query.purchaseType === 'string' ? req.query.purchaseType : 'all';
    const entityId = req.query.entityId != null ? Number(req.query.entityId) : undefined;
    const department = typeof req.query.department === 'string' ? req.query.department : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : '';
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : '';
    const result = await listTrackPurchaseOrders(req.user, {
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 10,
      search,
      status,
      purchaseType,
      entityId: Number.isFinite(entityId) ? entityId : undefined,
      department,
      category,
      dateFrom,
      dateTo,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/** Consolidated line-level PO report (RMC). Does not change create/approval flows. */
router.get('/report/consolidated', canPoReport, async (req, res) => {
  try {
    const q = (key) => (typeof req.query[key] === 'string' ? req.query[key] : '');
    const page = req.query.page != null ? Number(req.query.page) : 1;
    const limit = req.query.limit != null ? Number(req.query.limit) : 50;
    const data = await getConsolidatedPoReport(req.user, {
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 50,
      search: q('search'),
      status: q('status') || 'all',
      vendor: q('vendor'),
      plant: q('plant'),
      category: q('category'),
      item: q('item'),
      compareItem: q('compareItem'),
      dateFrom: q('dateFrom'),
      dateTo: q('dateTo'),
      purchaseType: q('purchaseType') || 'all',
    });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/', canTrackPo, async (req, res) => {
  try {
    const pendingOnly = req.query.pending === 'true';
    const buyerVerifyOnly = req.query.buyerVerify === 'true';
    const approvalQueue = req.query.approvalQueue === 'true' || req.user.role === 'SCM Manager';
    const page = req.query.page != null ? Number(req.query.page) : 1;
    const limit = req.query.limit != null ? Number(req.query.limit) : 10;
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const queueFilter = typeof req.query.status === 'string' ? req.query.status : 'all';
    // Paginate the full PO list. An unpaged manager list exceeds the Cloud Run response limit.
    const result = await listPurchaseOrders(req.user, {
      pendingOnly,
      buyerVerifyOnly,
      approvalQueue: approvalQueue && !buyerVerifyOnly,
      paginate: !pendingOnly && !buyerVerifyOnly,
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 10,
      search,
      queueFilter,
    });
    if (Array.isArray(result)) {
      res.json({ data: result });
      return;
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/by-number/:poNumber', canReadPo, async (req, res) => {
  try {
    const data = await getPurchaseOrderByNumber(req.params.poNumber);
    if (!data) return res.status(404).json({ message: 'PO not found' });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/document', canReadPo, async (req, res) => {
  try {
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, Number(req.params.id))
        : await getPurchaseOrderById(Number(req.params.id));
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const { buildSignatureRenderOptionsAsync } = await import('../services/signatureService.js');
    const html = buildPoHtml(po, {
      signature: await buildSignatureRenderOptionsAsync(po),
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/pdf', canReadPo, async (req, res) => {
  try {
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, Number(req.params.id))
        : await getPurchaseOrderById(Number(req.params.id));
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const isSigned = Boolean(po.signedPdfPath || po.signatureImagePath || po.signedAt);
    const poNumber = String(po.poNumber || '').trim() || `PO-${po.id}`;
    const safePoNumber = poNumber.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_');
    const preferredName = isSigned
      ? po.signedPdfPath || `${safePoNumber}_signed.pdf`
      : `${safePoNumber}_draft.pdf`;
    const { buildSignatureRenderOptionsAsync } = await import('../services/signatureService.js');
    const signatureOpts = await buildSignatureRenderOptionsAsync(po);
    const storedLooksStale =
      Boolean(po.pdfPath) &&
      !String(po.pdfPath).includes(poNumber) &&
      !String(po.pdfPath).startsWith(safePoNumber);
    const statusKey = String(po.statusRaw || po.status || '').toLowerCase().replace(/\s+/g, '_');
    const { fullPath, fileName, buffer } = await ensurePoPdf(po, {
      fileName: preferredName,
      signed: isSigned,
      signature: signatureOpts,
      // Rebuild approval / draft views so vendor name and master details are current
      forceRegenerate:
        isSigned ||
        statusKey === 'draft' ||
        statusKey === 'pending_approval' ||
        statusKey === 'pendingapproval' ||
        storedLooksStale,
    });
    // Persist regenerated PDF path when previous value was HTML-only or mismatched
    if (!isSigned && po.pdfPath !== fileName) {
      try {
        const pool = (await import('../config/db.js')).default;
        await pool.query(`UPDATE purchase_orders SET pdf_path = ? WHERE id = ?`, [fileName, po.id]);
      } catch {
        /* non-fatal */
      }
    }
    res.setHeader('Content-Type', 'application/pdf');
    const downloadBase = safePoNumber || `PO-${po.id}`;
    const downloadName = `${downloadBase}${isSigned ? '_signed' : ''}.pdf`;
    res.setHeader('Content-Disposition', `inline; filename="${downloadName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (buffer?.length) {
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ message: 'PO PDF not found' });
    }
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/revisions', canReadPo, async (req, res) => {
  try {
    const poId = Number(req.params.id);
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, poId)
        : await getPurchaseOrderById(poId);
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const data = await listPoRevisions(poId);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/revisions/:revisionId', canReadPo, async (req, res) => {
  try {
    const poId = Number(req.params.id);
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, poId)
        : await getPurchaseOrderById(poId);
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const data = await getPoRevision(poId, Number(req.params.revisionId));
    if (!data) return res.status(404).json({ message: 'PO revision not found' });
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/revisions/:revisionId/pdf', canReadPo, async (req, res) => {
  try {
    const poId = Number(req.params.id);
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, poId)
        : await getPurchaseOrderById(poId);
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const revision = await getPoRevision(poId, Number(req.params.revisionId));
    if (!revision) return res.status(404).json({ message: 'PO revision not found' });
    const { fullPath, fileName, buffer } = await resolvePoRevisionDocument(
      poId,
      Number(req.params.revisionId)
    );
    res.setHeader('Content-Type', 'application/pdf');
    const downloadName = `${String(revision.poNumber || po.poNumber || 'PO').replace(/[^\w.-]+/g, '_')}_${revision.revisionLabel || 'Original'}_superseded.pdf`;
    res.setHeader('Content-Disposition', `inline; filename="${downloadName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (buffer?.length) {
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ message: 'Revision PDF not found' });
    }
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/amend', requireRoles('SCM Manager', 'SCM Buyer', 'Super Admin'), async (req, res) => {
  try {
    const result = await amendPurchaseOrder(req.user, Number(req.params.id), req.body || {});
    res.json({
      data: result.po,
      revisions: result.revisions,
      message: `PO ${result.po.poNumber} amended as ${result.revisionLabel}`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id', canReadPo, async (req, res) => {
  try {
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, Number(req.params.id))
        : await getPurchaseOrderById(Number(req.params.id));
    if (!po) return res.status(404).json({ message: 'PO not found' });
    res.json({ data: po });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/fulfillment', canReadPo, async (req, res) => {
  try {
    const poId = Number(req.params.id);
    const po =
      req.user.role === 'Requester'
        ? await assertRequesterPoDocumentAccess(req.user, poId)
        : await getPurchaseOrderById(poId);
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const data = await getPoFulfillmentSummary(poId);
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/comparison', requireRoles('SCM Manager', 'SCM Buyer', 'Super Admin'), async (req, res) => {
  try {
    const data = await getPurchaseOrderVendorComparison(req.user, Number(req.params.id));
    res.json({ data });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/preview-document', requireRoles('SCM Manager', 'SCM Buyer', 'Super Admin'), async (req, res) => {
  try {
    const po = await buildPoPreviewForPo(req.user, Number(req.params.id), req.body);
    const { buildSignatureRenderOptionsAsync } = await import('../services/signatureService.js');
    const html = buildPoHtml(po, { signature: await buildSignatureRenderOptionsAsync(po) });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/preview-pdf', requireRoles('SCM Manager', 'SCM Buyer', 'Super Admin'), async (req, res) => {
  try {
    // Same PO payload + HTML path as preview-document → PDF matches preview exactly
    const po = await buildPoPreviewForPo(req.user, Number(req.params.id), req.body);
    const safeName = String(po.poNumber || `PO-${req.params.id}`).replace(/[^\w.-]+/g, '_');
    const { filePath, fileName } = await renderPoPdfToFile(po, `${safeName}_preview.pdf`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id', requireRoles('SCM Manager', 'SCM Buyer', 'Super Admin'), async (req, res) => {
  try {
    const data = await updatePurchaseOrder(req.user, Number(req.params.id), req.body);
    const statusRaw = String(data.statusRaw || data.status || '').toLowerCase();
    const sentToManager =
      statusRaw === 'pending_approval' || statusRaw === 'pendingapproval';
    res.json({
      data,
      message: sentToManager
        ? `PO ${data.poNumber} sent to SCM Manager for sign / approval`
        : `PO ${data.poNumber} updated successfully`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/release-categories', authenticate, async (_req, res) => {
  res.json({ data: PO_RELEASE_CATEGORIES });
});

/** Value approval (CFO / Business Head) — before SCM sign; no PDF signature */
router.post(
  '/:id/value-approve',
  requireRoles('CFO', 'Business Head', 'Super Admin'),
  async (req, res) => {
    try {
      const data = await actOnPoValueApproval(req.user, Number(req.params.id), {
        action: 'approve',
        remarks: req.body?.remarks,
      });
      res.json({ data, message: data.message || 'Value approval recorded' });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  }
);

router.post(
  '/:id/value-reject',
  requireRoles('CFO', 'Business Head', 'Super Admin'),
  async (req, res) => {
    try {
      const data = await actOnPoValueApproval(req.user, Number(req.params.id), {
        action: 'reject',
        remarks: req.body?.remarks,
      });
      res.json({ data, message: data.message || 'PO returned to buyer draft' });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  }
);

router.post('/:id/sign', requireRoles('SCM Manager'), async (req, res) => {
  try {
    const { remarks, signatureName, signatureImage, signatureId, saveToGallery, dsc } = req.body;
    const data = await signPurchaseOrder(req.user, Number(req.params.id), {
      remarks,
      signatureName,
      signatureImage,
      signatureId,
      saveToGallery,
      dsc,
    });
    res.json({
      data,
      message: `PO signed. Next step: SCM Buyer Final Verify. Vendor mail is not sent at this step.`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/reject', requireRoles('SCM Manager'), async (req, res) => {
  try {
    const { remarks } = req.body;
    const data = await rejectPurchaseOrder(req.user, Number(req.params.id), remarks);
    res.json({ data, message: 'PO rejected' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/admin/move-steps', requireRoles('Super Admin'), (_req, res) => {
  res.json({ data: ADMIN_PO_MOVE_STEPS });
});

router.post('/:id/admin/move-step', requireRoles('Super Admin'), async (req, res) => {
  try {
    const data = await adminMovePurchaseOrderStep(
      req.user,
      Number(req.params.id),
      req.body?.step,
      req.body?.remarks
    );
    res.json({
      data,
      message: `Moved to ${data.step?.label || 'the selected step'}`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/send-back', requireRoles('SCM Manager', 'Super Admin'), async (req, res) => {
  try {
    const data = await sendBackPurchaseOrder(req.user, Number(req.params.id), req.body?.remarks);
    res.json({
      data,
      message: 'PO sent back to SCM Buyer for revision — edit on Create PO, then save to send to SCM Manager',
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/cancel', requireRoles('SCM Buyer', 'SCM Manager', 'Super Admin'), async (req, res) => {
  try {
    const data = await cancelPurchaseOrder(req.user, Number(req.params.id), req.body || {});
    res.json({ data, message: 'PO cancelled successfully' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/retrieve', requireRoles('SCM Buyer', 'SCM Manager', 'Super Admin'), async (req, res) => {
  try {
    const data = await retrieveCancelledPurchaseOrder(req.user, Number(req.params.id));
    res.json({ data, message: 'PO retrieved as draft. Edit it, then send again for approval.' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/** Super Admin only: permanently delete a purchase order */
router.delete('/:id', requireRoles('Super Admin'), async (req, res) => {
  try {
    const data = await adminDeletePurchaseOrder(req.user, Number(req.params.id));
    res.json({ data, message: `PO ${data.poNumber} deleted` });
  } catch (err) {
    res.status(err.message === 'Purchase order not found' ? 404 : 400).json({ message: err.message });
  }
});

router.post('/:id/final-verify', requireRoles('SCM Buyer'), async (req, res) => {
  try {
    const data = await finalVerifyPurchaseOrder(req.user, Number(req.params.id), req.body?.remarks);
    res.json({
      data,
      message: 'PO final-verified. Requester, approvers, and SCM team notified with signed PO. Vendor is not emailed.',
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/final-verify/reject', requireRoles('SCM Buyer'), async (req, res) => {
  try {
    const data = await rejectBuyerFinalVerify(req.user, Number(req.params.id), req.body?.remarks);
    res.json({ data, message: 'PO rejected at buyer final verify' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/final-verify/send-back', requireRoles('SCM Buyer'), async (req, res) => {
  try {
    const data = await sendBackBuyerFinalVerify(req.user, Number(req.params.id), req.body?.remarks);
    res.json({
      data,
      message: 'PO sent back to SCM Manager for re-approval',
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/vendor-acceptance/send-mail', canVendorAcceptance, async (req, res) => {
  try {
    const data = await sendVendorAcceptanceMail(req.user, Number(req.params.id));
    res.json({
      data,
      message: `Acceptance mail sent to ${data.vendorEmail} with signed PO attached`,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/vendor-acceptance/manual', canVendorAcceptance, async (req, res) => {
  try {
    const data = await submitManualVendorAcceptance(req.user, Number(req.params.id), req.body || {});
    res.json({ data, message: 'Vendor acceptance recorded manually' });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/manual-quote-file', canReadPo, async (req, res) => {
  try {
    const storedName = String(req.query.storedName || req.query.file || '').trim();
    const file = await resolveManualQuoteAttachment(Number(req.params.id), storedName);
    return sendStoredFile(res, {
      ...file,
      fileName: file.fileName || String(storedName).split(/[/\\]/).pop() || 'quotation',
    });
  } catch (err) {
    res.status(404).json({ message: err.message || 'Quotation file not found' });
  }
});

router.get('/:id/vendor-acceptance/file', canReadPo, async (req, res) => {
  try {
    const poId = Number(req.params.id);
    const po = await getPurchaseOrderById(poId);
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const pool = (await import('../config/db.js')).default;
    const [rows] = await pool.query(
      `SELECT id, vendor_acceptance_file_name, vendor_acceptance_file_path
       FROM purchase_orders WHERE id = ? LIMIT 1`,
      [poId]
    );
    const result = await resolveVendorAcceptanceFile({
      ...po,
      id: poId,
      ...(rows[0] || {}),
    });
    return sendStoredFile(res, typeof result === 'string' ? { fullPath: result, fileName: po.vendorAcceptanceFileName } : {
      ...result,
      fileName:
        po.vendorAcceptanceFileName ||
        rows[0]?.vendor_acceptance_file_name ||
        result.fileName ||
        'vendor-acceptance.pdf',
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.get('/:id/cancellation/:index/file', canReadPo, async (req, res) => {
  try {
    const po = await getPurchaseOrderById(Number(req.params.id));
    if (!po) return res.status(404).json({ message: 'PO not found' });
    const attachment = await resolveCancellationAttachment(po, req.params.index);
    if (attachment?.buffer) {
      res.setHeader('Content-Disposition', `attachment; filename="${attachment.fileName}"`);
      res.setHeader('Content-Type', 'application/octet-stream');
      return res.send(attachment.buffer);
    }
    res.download(attachment.fullPath, attachment.fileName);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

export default router;
