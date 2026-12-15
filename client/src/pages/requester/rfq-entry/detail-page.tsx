import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import VendorComparisonMatrix from '../../../components/rfq/VendorComparisonMatrix';
import ManagerRfqQuoteSummary from '../../../components/rfq/ManagerRfqQuoteSummary';
import SendBackModal from '../../scm/rfq-entry/components/SendBackModal';
import PostRfqApprovalModal from '../../rfq-approval/components/PostRfqApprovalModal';
import CreateVendorForm from '../../scm/vendor-master/components/CreateVendorForm';
import { useAuth } from '../../../contexts/AuthContext';
import {
  rfqApi,
  prApi,
  masterApi,
  RfqFieldDefinition,
  VendorComparisonData,
  vendorApi,
  VendorRecord,
  EntityRecord,
  PrAttachmentRecord,
  RfqBundle,
} from '../../../services/api';
import RfqChatbot from '../../../components/feature/RfqChatbot';
import { openRfqChat } from '../../../components/feature/rfqChatOpen';
import PrDocumentsPanel from '../../../components/feature/PrDocumentsPanel';
import RfqBundleMembersPanel from '../../../components/feature/RfqBundleMembersPanel';
import { vendorInitials, type RfqQuoteTableRow } from './components/RfqVendorQuoteTable';
import RfqQuoteCards from './components/RfqQuoteCards';
import VendorSearchSelect from './components/VendorSearchSelect';
import RfqExtraQuestionsPanel from './components/RfqExtraQuestionsPanel';
import PrBillingDeliverySection, {
  PrBillingDeliveryValue,
} from '../create-pr/PrBillingDeliverySection';
import NewJoinersRfqPanel from './NewJoinersRfqPanel';
import RfqEditPrModal from './components/RfqEditPrModal';
import {
  billingFromDraft,
  clearRfqEntryDraft,
  readRfqEntryDraft,
  writeRfqEntryDraft,
} from './rfqEntryDraftStorage';
import { currencySymbol, formatMoney } from '../../../constants/currency';
import { PR_PAYMENT_TERM_OPTIONS } from '../../../constants/prRequisition';
import '../../../styles/dashboard-fx.css';
import '../../../styles/match-fx.css';
import '../../../styles/rfq-fx.css';
import '../../../styles/rfq-flow.css';

const REQUESTER_SCORE_IDS = new Set(['technicalScore', 'commercialScore', 'overallScore']);

function normalizeFieldDef(f: RfqFieldDefinition): RfqFieldDefinition {
  const filledBy =
    f.filledBy === 'requester' || f.filledBy === 'vendor'
      ? f.filledBy
      : REQUESTER_SCORE_IDS.has(f.id)
        ? 'requester'
        : 'vendor';
  const showIn =
    f.showIn === 'commercial' || f.showIn === 'technical'
      ? f.showIn
      : /make|brand|hdg|freight/i.test(f.id) || /make|brand|^hdg\b|freight/i.test(f.label || '')
        ? 'commercial'
        : 'technical';
  return { ...f, filledBy, showIn };
}

interface DraftRow {
  key: string;
  vendorId: string;
  vendorName: string;
  vendorEmail: string;
}

interface RfqConfig {
  fieldDefinitions: RfqFieldDefinition[];
  recommendedInvitationId: number | null;
  recommendationJustification?: string;
  sendBackRemarks?: string;
  maxRounds: number | null;
  requesterSubmittedAt?: string | null;
  finalizedAt: string | null;
}

interface TableRow {
  id: string;
  invitationId: number;
  vendorName: string;
  inviteMode?: 'email' | 'manual';
  status: string;
  round: number;
  submissionId: number | null;
  hasActiveQuote?: boolean;
  quotationFileName: string;
  canSendBack: boolean;
  isRecommended: boolean;
  fieldValues: Record<string, unknown>;
  quotes: Array<{
    submissionId: number | null;
    round: number;
    quotedPrice: number;
    quotationFileName: string;
    quotationFiles?: Array<{ id?: number | null; fileName: string; isPrimary?: boolean; submissionId?: number }>;
    fieldValues: Record<string, unknown>;
    requesterFields: Record<string, unknown>;
    status?: string;
  }>;
}

function newDraftRow(): DraftRow {
  return { key: `d-${Date.now()}-${Math.random()}`, vendorId: '', vendorName: '', vendorEmail: '' };
}

function formatCurrency(n: number, currency?: string | null) {
  return formatMoney(n, currency, { maximumFractionDigits: 0, minimumFractionDigits: 0 });
}

/** Indian-style commas while typing (e.g. 45000 → 45,000). Keeps a trailing decimal point. */
function formatInrTyping(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const raw = String(value).replace(/[,₹\s]/g, '');
  if (raw === '' || raw === '.') return raw === '.' ? '0.' : '';
  if (!/^\d*\.?\d{0,2}$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return '';
    return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  const hasDot = raw.includes('.');
  const [intRaw, decRaw = ''] = raw.split('.');
  const intPart = intRaw === '' ? '0' : String(Number(intRaw));
  const grouped = Number(intPart).toLocaleString('en-IN');
  if (!hasDot) return grouped;
  return `${grouped}.${decRaw.slice(0, 2)}`;
}

/** Strip ₹ / commas → number, or keep a partial decimal string while typing. */
function parseInrAmountInput(raw: string): number | string | '' {
  const text = String(raw).replace(/[,₹\s]/g, '');
  if (text === '') return '';
  if (!/^\d*\.?\d{0,2}$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : '';
  }
  // Keep intermediate typing states: ".", "12.", "12.5"
  if (text === '.' || text.endsWith('.') || /^\d+\.\d$/.test(text)) {
    return text === '.' ? '0.' : text;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : '';
}

function formatFieldValue(field: RfqFieldDefinition, value: unknown, currency?: string | null) {
  if (value === undefined || value === null || value === '') return '—';
  if (field.type === 'boolean') return value ? 'Yes' : 'No';
  if (field.id === 'quotedPrice') return formatCurrency(Number(value), currency);
  return String(value);
}

function emptyBilling(): PrBillingDeliveryValue {
  return {
    billingLocationId: '',
    billingLocation: '',
    billingGstNo: '',
    billingAddress: '',
    deliveryPoc: '',
    deliveryPocEmail: '',
    deliveryPocPhone: '',
    projectManagerHo: '',
    projectManagerContact: '',
    projectManagerEmail: '',
    placeOfDelivery: '',
    expectedDeliveryTimeline: '',
    paymentTerms: '',
  };
}

export default function RfqEntryDetailPage() {
  const { user } = useAuth();
  const { prId } = useParams<{ prId: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const isScm = location.pathname.startsWith('/scm/rfq-entry');
  const adminEdit =
    searchParams.get('adminEdit') === '1' &&
    (user?.role === 'Super Admin' ||
      Boolean(user?.isSuperAdmin) ||
      user?.role === 'SCM Manager' ||
      user?.role === 'SCM Buyer' ||
      user?.role === 'HOD Approver' ||
      user?.role === 'PR Manager' ||
      user?.role === 'CFO');
  const showScmBilling = false;
  const listPath = isScm ? '/scm/rfq-entry' : '/requester/rfq-entry';
  const taskId = searchParams.get('taskId');
  const canEditExistingQuote =
    user?.role === 'Super Admin' ||
    user?.role === 'SCM Manager' ||
    user?.role === 'SCM Buyer' ||
    user?.role === 'Requester';

  const [mode, setMode] = useState<'entry' | 'preview'>('entry');
  /** Which part of entry is open. Null = decide from the data (no vendors yet → add vendors). */
  const [entryStep, setEntryStep] = useState<'vendors' | 'quotes' | null>(null);
  const [showStatement, setShowStatement] = useState(false);
  const [previewRound, setPreviewRound] = useState(1);
  const [rfqBundle, setRfqBundle] = useState<RfqBundle | null>(null);
  const [pr, setPr] = useState<{
    id?: number;
    prNumber: string;
    title: string;
    department: string;
    totalAmount: number;
    currency?: string | null;
    entityId?: number | null;
    vendorSelection?: string;
    purchaseType?: string;
    isNewJoinersLaptop?: boolean;
    joinerDetails?: Array<Record<string, unknown>>;
    billingLocationId?: number | null;
    billingLocation?: string;
    billingGstNo?: string;
    billingAddress?: string;
    deliveryPoc?: string;
    placeOfDelivery?: string;
    expectedDeliveryTimeline?: string;
    paymentTerms?: string;
    scopeOfWork?: string;
    attachments?: PrAttachmentRecord[];
    lineItems?: Array<{
      id: number | string;
      description: string;
      itemName?: string;
      item?: string;
      category?: string;
      quantity: number;
      unit?: string;
      uom?: string;
      unitCost: number;
      total: number;
    }>;
  } | null>(null);
  const [config, setConfig] = useState<RfqConfig | null>(null);
  const [tableRows, setTableRows] = useState<TableRow[]>([]);
  const [draftRows, setDraftRows] = useState<DraftRow[]>([newDraftRow()]);
  const [recommendedId, setRecommendedId] = useState<number | null>(null);
  const [recommendationJustification, setRecommendationJustification] = useState('');
  const [recommendModal, setRecommendModal] = useState<{
    invitationId: number;
    vendorName: string;
  } | null>(null);
  const [recommendDraft, setRecommendDraft] = useState('');
  const [comparison, setComparison] = useState<VendorComparisonData | null>(null);
  const [comparisonLoading, setComparisonLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sendingMail, setSendingMail] = useState(false);
  const [addingManual, setAddingManual] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [quotePopupError, setQuotePopupError] = useState('');
  const [toast, setToast] = useState<{ msg: string; type: 'ok' | 'err' } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [preferredTab, setPreferredTab] = useState<number | null>(null);
  const [startingRoundId, setStartingRoundId] = useState<number | null>(null);
  const [sendBackTarget, setSendBackTarget] = useState<TableRow | null>(null);
  const [sendBackSubmitting, setSendBackSubmitting] = useState(false);
  const [showPrStepSendBack, setShowPrStepSendBack] = useState(false);
  const [filePreview, setFilePreview] = useState<{ url: string; fileName: string } | null>(null);
  const [manualDrafts, setManualDrafts] = useState<Record<number, Record<string, unknown>>>({});
  const [manualFiles, setManualFiles] = useState<Record<number, File[]>>({});
  const [removedQuoteFileKeys, setRemovedQuoteFileKeys] = useState<Record<number, string[]>>({});
  const [savingManualId, setSavingManualId] = useState<number | null>(null);
  const [resendingId, setResendingId] = useState<number | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  /** Invitation IDs currently in admin/edit mode for an existing submitted quote */
  const [editingQuoteIds, setEditingQuoteIds] = useState<Set<number>>(new Set());
  const [editingRoundById, setEditingRoundById] = useState<Record<number, number>>({});
  const [vendorCatalog, setVendorCatalog] = useState<VendorRecord[]>([]);
  const [addVendorRowKey, setAddVendorRowKey] = useState<string | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [quotePopupId, setQuotePopupId] = useState<number | null>(null);
  const [quoteAsk, setQuoteAsk] = useState<{
    row: TableRow;
    existingRound: number;
    targetRound: number;
    source: 'edit' | 'requote';
  } | null>(null);
  const [zeroSaveAsk, setZeroSaveAsk] = useState<{
    row: TableRow;
    kind: 'existing' | 'new';
    zeroCount: number;
    total: number;
  } | null>(null);
  const [entities, setEntities] = useState<EntityRecord[]>([]);
  const [billing, setBilling] = useState<PrBillingDeliveryValue>(emptyBilling);
  const [scopeOfWork, setScopeOfWork] = useState('');
  const billingHydratedRef = useRef(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [softSaveHint, setSoftSaveHint] = useState('');
  const [editPrOpen, setEditPrOpen] = useState(false);
  /** True only after local draft restore attempt finished for this PR (blocks empty wipe). */
  const draftHydratedRef = useRef(false);
  const localDraftRestoredForPrRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const [isDirty, setIsDirty] = useState(false);
  const skipLeaveBlockRef = useRef(false);
  const skipDirtyOnceRef = useRef(true);
  const billingRef = useRef(billing);
  billingRef.current = billing;

  const markDirty = () => {
    if (isFinalized || !draftHydratedRef.current) return;
    dirtyRef.current = true;
    setIsDirty(true);
  };

  const clearDirty = () => {
    dirtyRef.current = false;
    setIsDirty(false);
  };

  const loadVendors = useCallback(async () => {
    try {
      const res = await vendorApi.list();
      setVendorCatalog((res.data || []).filter((v) => v.status !== 'inactive'));
    } catch {
      /* dropdown stays empty until retry */
    }
  }, []);

  const readFileAsBase64 = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        resolve(result.split(',')[1] || '');
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

  const localFilesFor = (invitationId: number) => manualFiles[invitationId] || [];

  const quoteFileKey = (f: { id?: number | null; isPrimary?: boolean }) =>
    Number(f.id) > 0 ? `extra:${Number(f.id)}` : 'primary';

  const savedQuoteFilesFor = (
    row: TableRow,
    quote?: TableRow['quotes'][number] | null
  ) => {
    const q = quote || null;
    const extras = Array.isArray(q?.quotationFiles) ? q!.quotationFiles : [];
    const removed = new Set(removedQuoteFileKeys[row.invitationId] || []);
    const list =
      extras.length > 0
        ? extras
        : q?.quotationFileName
          ? [{ id: null as number | null, fileName: q.quotationFileName, isPrimary: true }]
          : [];
    return list.filter((f) => !removed.has(quoteFileKey(f))).filter((f, index, all) => {
      const key = String(f.fileName || '').trim().toLowerCase();
      if (!key) return false;
      return all.findIndex((item) => String(item.fileName || '').trim().toLowerCase() === key) === index;
    });
  };

  const removeSavedQuoteFile = (
    invitationId: number,
    file: { id?: number | null; isPrimary?: boolean }
  ) => {
    const key = quoteFileKey(file);
    setRemovedQuoteFileKeys((prev) => {
      const current = prev[invitationId] || [];
      if (current.includes(key)) return prev;
      return { ...prev, [invitationId]: [...current, key] };
    });
  };

  const packQuoteFilePayload = async (
    row: TableRow,
    quote: TableRow['quotes'][number] | undefined,
    files: File[]
  ) => {
    const saved = savedQuoteFilesFor(row, quote);
    const hasPrimary = saved.some((s) => s.isPrimary || !(Number(s.id) > 0));
    const out: Record<string, unknown> = {
      keepExtraFileIds: saved.filter((f) => Number(f.id) > 0).map((f) => Number(f.id)),
      clearPrimary: !hasPrimary,
    };
    if (!files.length) return out;
    const uploaded = [];
    for (const f of files) {
      const data = await readFileAsBase64(f);
      if (!data) throw new Error('Could not read quotation file — try again');
      uploaded.push({ fileName: f.name, fileData: data });
    }
    if (!hasPrimary) {
      out.quotationFileName = uploaded[0].fileName;
      out.quotationFileData = uploaded[0].fileData;
      if (uploaded.length > 1) out.quotationFiles = uploaded.slice(1);
    } else {
      out.quotationFiles = uploaded;
    }
    return out;
  };

  const displayTableRows = useMemo((): RfqQuoteTableRow[] => {
    return tableRows.map((row) => {
      const quotes = (row.quotes || []).map((q) => {
        const files = savedQuoteFilesFor(row, q).map((f) => ({
          fileName: f.fileName,
          extraFileId: f.id ?? null,
          isPrimary: Boolean(f.isPrimary),
          isLocal: false,
        }));
        return {
          ...q,
          quotationFileName: files[0]?.fileName || q.quotationFileName || '',
          quotationFiles: files.length ? files : undefined,
        };
      });
      const latestRound = Math.max(Number(row.round) || 1, ...quotes.map((q) => Number(q.round) || 0), 1);
      const focusQuote = quotes.find((q) => q.round === latestRound) || quotes[quotes.length - 1];
      const saved = savedQuoteFilesFor(row, focusQuote).map((f) => ({
        fileName: f.fileName,
        extraFileId: f.id ?? null,
        isPrimary: Boolean(f.isPrimary),
        isLocal: false,
      }));
      const locals = localFilesFor(row.invitationId).map((f, i) => ({
        fileName: f.name,
        extraFileId: null,
        isLocal: true,
        isPrimary: saved.length === 0 && i === 0,
      }));
      const rowFiles = [...saved, ...locals].filter((f) => f.fileName);
      return {
        ...row,
        quotes,
        quotationFileName: rowFiles[0]?.fileName || row.quotationFileName,
        quotationFiles: rowFiles,
        quotationSubmissionId: focusQuote?.submissionId ?? row.submissionId,
        hasLocalQuotationFile: locals.length > 0,
      };
    });
  }, [tableRows, manualFiles, removedQuoteFileKeys]);

  const getManualValue = (invitationId: number, fieldId: string, fallback: unknown = '') => {
    const draft = manualDrafts[invitationId];
    if (draft && draft[fieldId] !== undefined) return draft[fieldId];
    return fallback;
  };

  const setManualValue = (invitationId: number, fieldId: string, value: unknown) => {
    setManualDrafts((prev) => ({
      ...prev,
      [invitationId]: { ...prev[invitationId], [fieldId]: value },
    }));
  };

  const prLineItems = pr?.lineItems || [];
  /** Soft-combine: same item once (Laptop×3), no PR# inside quote lines */
  const quoteSourceLineItems = useMemo(() => {
    if (rfqBundle?.members && rfqBundle.members.length > 1) {
      const byKey = new Map<
        string,
        {
          id: string;
          itemName: string;
          description: string;
          item: string;
          category: string;
          quantity: number;
          uom: string;
          unit: string;
          unitCost: number;
          total: number;
        }
      >();
      for (const member of rfqBundle.members) {
        const lines = Array.isArray(member.lineItems) ? member.lineItems : [];
        for (const li of lines) {
          const name = String(li.itemName || li.description || 'Item').trim() || 'Item';
          const key = name.toLowerCase().replace(/\s+/g, ' ');
          const qty = Number(li.quantity) || 0;
          const total = Number(li.total) || 0;
          const unitCost = Number(li.unitCost) || 0;
          const existing = byKey.get(key);
          if (existing) {
            existing.quantity += qty;
            existing.total += total;
            if (!existing.category && li.category) existing.category = String(li.category);
            if (!existing.unitCost && unitCost) existing.unitCost = unitCost;
          } else {
            byKey.set(key, {
              id: `bundle-item-${key.replace(/[^a-z0-9]+/g, '-')}`,
              itemName: name,
              description: name,
              item: name,
              category: String(li.category || ''),
              quantity: qty,
              uom: String(li.uom || 'Nos'),
              unit: String(li.uom || 'Nos'),
              unitCost,
              total,
            });
          }
        }
      }
      const merged = [...byKey.values()];
      if (merged.length) return merged;
    }
    return prLineItems;
  }, [rfqBundle, prLineItems]);
  const isNewJoinersLaptopPr = Boolean(
    pr &&
      (pr.purchaseType === 'new_joiners_laptop' ||
        pr.isNewJoinersLaptop ||
        (Array.isArray(pr.joinerDetails) && pr.joinerDetails.length > 0))
  );
  const [lineEdits, setLineEdits] = useState<
    Record<string, { itemName: string; category: string }>
  >({});
  const [savingLineEdits, setSavingLineEdits] = useState(false);
  const [categoryOptions, setCategoryOptions] = useState<string[]>(['IT Hardware']);

  /** Changes when PR lines are edited — forces comparison refetch so preview isn't stale. */
  const prLinesFingerprint = useMemo(
    () =>
      JSON.stringify(
        prLineItems.map((li) => ({
          id: li.id,
          description: li.description,
          itemName: li.itemName || li.item || '',
          category: li.category || '',
          quantity: li.quantity,
          unitCost: li.unitCost,
          total: li.total,
          uom: li.uom || li.unit || '',
        }))
      ),
    [prLineItems]
  );

  useEffect(() => {
    const next: Record<string, { itemName: string; category: string }> = {};
    for (const li of prLineItems) {
      next[String(li.id)] = {
        itemName: String(li.itemName || li.description || li.item || ''),
        category: String(li.category || ''),
      };
    }
    setLineEdits(next);
  }, [prLinesFingerprint]);

  useEffect(() => {
    if (!isNewJoinersLaptopPr) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await masterApi.listCategories({ status: 'active' });
        const names = (Array.isArray(res.data) ? res.data : [])
          .map((c) => String(c.name || '').trim())
          .filter(Boolean);
        if (!cancelled && names.length) {
          setCategoryOptions((prev) => [...new Set(['IT Hardware', ...names, ...prev])]);
        }
      } catch {
        /* keep defaults */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isNewJoinersLaptopPr]);

  const saveLineItemEdits = async () => {
    if (!prId || isFinalized) return;
    const payload = prLineItems
      .map((li) => {
        const edit = lineEdits[String(li.id)];
        if (!edit) return null;
        const itemName = edit.itemName.trim();
        const category = edit.category.trim();
        if (!itemName) return null;
        return {
          id: li.id,
          itemName,
          description: itemName,
          category: category || 'IT Hardware',
        };
      })
      .filter(Boolean) as Array<{
      id: number | string;
      itemName: string;
      description: string;
      category: string;
    }>;
    if (!payload.length) {
      showToast('Enter an item name for each line', 'err');
      return;
    }
    setSavingLineEdits(true);
    try {
      const res = await prApi.updateLineItemFields(Number(prId), payload);
      const nextLines = Array.isArray(res.data?.lineItems) ? res.data.lineItems : null;
      if (nextLines) {
        setPr((prev) =>
          prev
            ? {
                ...prev,
                lineItems: nextLines as NonNullable<typeof prev.lineItems>,
              }
            : prev
        );
      }
      showToast(res.message || 'Item name & category saved');
      setManualDrafts((prev) => {
        const next: Record<number, Record<string, unknown>> = {};
        for (const [key, draft] of Object.entries(prev)) {
          if (!draft || typeof draft !== 'object') continue;
          const {
            quoteLineItems: _qli,
            removedQuoteLineIds: _rm,
            lineItemsTotal: _lit,
            ...rest
          } = draft as Record<string, unknown>;
          next[Number(key)] = rest;
        }
        return next;
      });
      void loadRfq({ soft: true });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save line items', 'err');
    } finally {
      setSavingLineEdits(false);
    }
  };

  /** Prefer live PR / combined bundle lines over cached comparison.pr (after Edit PR). */
  const comparisonForView = useMemo((): VendorComparisonData | null => {
    if (!comparison) return null;
    if (!quoteSourceLineItems.length) return comparison;
    return {
      ...comparison,
      pr: {
        ...comparison.pr,
        lineItems: quoteSourceLineItems.map((li) => ({
          id: li.id as number | string,
          description: String(li.description || li.itemName || li.item || ''),
          category: li.category || '',
          quantity: Number(li.quantity) || 0,
          uom: li.uom || li.unit || 'Nos',
          unitCost: Number(li.unitCost) || 0,
          total: Number(li.total) || 0,
        })),
      },
    };
  }, [comparison, quoteSourceLineItems]);

  type ManualQuoteLine = {
    lineItemId: string;
    description?: string;
    category?: string;
    estimatedUnitCost?: number;
    quotedUnitPrice?: number | string;
    gstPercent?: number;
    quantity?: number;
    quotedTotal?: number;
    extra?: boolean;
  };

  const GST_RATES = [0, 5, 12, 18, 28];

  const lineQuotedTotal = (l: Pick<ManualQuoteLine, 'quantity' | 'quotedUnitPrice' | 'gstPercent' | 'quotedTotal'>) => {
    const qty = Number(l.quantity) || 0;
    const unit = Number(l.quotedUnitPrice) || 0;
    const gst = Number(l.gstPercent) || 0;
    return Math.round(qty * unit * (1 + gst / 100) * 100) / 100;
  };

  const parseAmountInput = (raw: string): number | string | '' => parseInrAmountInput(raw);

  const mapSavedQuoteLine = (l: ManualQuoteLine, index: number): ManualQuoteLine => {
    const id = String(l.lineItemId || `extra-${index}`);
    const prItem = quoteSourceLineItems.find((li) => String(li.id) === id);
    const extra = Boolean(l.extra) || !prItem;
    const mapped: ManualQuoteLine = {
      lineItemId: id,
      description: l.description || prItem?.description || '',
      category: l.category || prItem?.category || '',
      estimatedUnitCost: Number(l.estimatedUnitCost ?? prItem?.unitCost) || 0,
      quantity: Number(l.quantity ?? prItem?.quantity) || (extra ? 1 : 0),
      quotedUnitPrice: l.quotedUnitPrice === '' ? '' : Number(l.quotedUnitPrice) || 0,
      gstPercent: l.gstPercent != null ? Number(l.gstPercent) : 18,
      quotedTotal: 0,
      extra,
    };
    return { ...mapped, quotedTotal: lineQuotedTotal(mapped) };
  };

  const seedQuoteLines = (savedLines: ManualQuoteLine[] = []): ManualQuoteLine[] => {
    const saved = Array.isArray(savedLines) ? savedLines : [];
    // A saved quotation is the list the user kept. Do not put removed PR lines back.
    if (saved.length) {
      return saved.map((l, index) => mapSavedQuoteLine(l, index));
    }
    return quoteSourceLineItems.map((li) => {
      const mapped: ManualQuoteLine = {
        lineItemId: String(li.id),
        description: String(li.description || li.itemName || li.item || ''),
        category: li.category || '',
        estimatedUnitCost: Number(li.unitCost) || 0,
        quantity: Number(li.quantity) || 0,
        quotedUnitPrice: 0,
        gstPercent: 18,
        quotedTotal: 0,
        extra: false,
      };
      return { ...mapped, quotedTotal: lineQuotedTotal(mapped) };
    });
  };

  const removedLineIdSet = (invitationId: number): Set<string> => {
    const ids = manualDrafts[invitationId]?.removedQuoteLineIds;
    return new Set(Array.isArray(ids) ? ids.map((id) => String(id)) : []);
  };

  const withoutRemovedLines = (invitationId: number, lines: ManualQuoteLine[]): ManualQuoteLine[] => {
    const removed = removedLineIdSet(invitationId);
    if (!removed.size) return lines;
    return lines.filter((l) => !removed.has(String(l.lineItemId)));
  };

  const getWorkingLines = (invitationId: number, savedLines: ManualQuoteLine[] = []): ManualQuoteLine[] => {
    const draftBag = manualDrafts[invitationId];
    const base =
      draftBag && Array.isArray(draftBag.quoteLineItems)
        ? (draftBag.quoteLineItems as ManualQuoteLine[])
        : seedQuoteLines(savedLines);
    return withoutRemovedLines(invitationId, base);
  };

  const persistWorkingLines = (invitationId: number, lines: ManualQuoteLine[]) => {
    const nextLines = lines.map((l) => ({
      ...l,
      quotedTotal: lineQuotedTotal(l),
    }));
    const total = nextLines.reduce((sum, l) => sum + (Number(l.quotedTotal) || 0), 0);
    setManualDrafts((prev) => {
      const prevDraft = prev[invitationId] || {};
      const keepManual = Boolean(prevDraft.quotedPriceManual);
      return {
        ...prev,
        [invitationId]: {
          ...prevDraft,
          quoteLineItems: nextLines,
          // Keep a manually typed Quoted Price; otherwise sync from line totals
          ...(keepManual ? {} : { quotedPrice: total }),
          lineItemsTotal: total,
        },
      };
    });
  };

  const setQuotedPriceManual = (invitationId: number, value: number | string | '') => {
    setManualDrafts((prev) => ({
      ...prev,
      [invitationId]: {
        ...prev[invitationId],
        quotedPrice: value,
        quotedPriceManual: true,
      },
    }));
  };

  const useLineTotalAsQuotedPrice = (invitationId: number) => {
    const total = getManualQuoteTotal(invitationId);
    setManualDrafts((prev) => ({
      ...prev,
      [invitationId]: {
        ...prev[invitationId],
        quotedPrice: total,
        quotedPriceManual: false,
        lineItemsTotal: total,
      },
    }));
  };

  const getEffectiveQuotedPrice = (invitationId: number, fallback = 0) => {
    const draft = manualDrafts[invitationId] || {};
    if (draft.quotedPriceManual) {
      const n = Number(String(draft.quotedPrice ?? '').toString().replace(/[,₹\s]/g, ''));
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    }
    const lineTotal = getManualQuoteTotal(invitationId);
    if (lineTotal > 0) return lineTotal;
    const n = Number(draft.quotedPrice);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const getManualLineDraft = (invitationId: number, lineItemId: string): ManualQuoteLine | undefined => {
    const lines = (manualDrafts[invitationId]?.quoteLineItems as ManualQuoteLine[]) || [];
    return lines.find((l) => String(l.lineItemId) === String(lineItemId));
  };

  const getManualLineUnitPrice = (invitationId: number, lineItemId: string): number | string | '' => {
    const found = getManualLineDraft(invitationId, lineItemId);
    if (found?.quotedUnitPrice === undefined || found.quotedUnitPrice === null || found.quotedUnitPrice === '') {
      return '';
    }
    return found.quotedUnitPrice;
  };

  const getManualLineQty = (invitationId: number, lineItemId: string, fallbackQty: number): number | '' => {
    const found = getManualLineDraft(invitationId, lineItemId);
    if (!found || found.quantity === undefined || found.quantity === null) return fallbackQty || '';
    return Number(found.quantity) || 0;
  };

  const getManualLineGst = (invitationId: number, lineItemId: string, fallback = 18): number => {
    const found = getManualLineDraft(invitationId, lineItemId);
    if (found?.gstPercent === undefined || found.gstPercent === null) return fallback;
    return Number(found.gstPercent) || 0;
  };

  const setManualLineField = (
    invitationId: number,
    lineItemId: string,
    field: 'quotedUnitPrice' | 'quantity' | 'gstPercent' | 'description',
    value: number | string | ''
  ) => {
    const current = getWorkingLines(invitationId);
    const next = current.map((l) => {
      if (String(l.lineItemId) !== String(lineItemId)) return l;
      if (field === 'description') return { ...l, description: String(value) };
      if (field === 'quotedUnitPrice') {
        if (value === '') return { ...l, quotedUnitPrice: '' };
        if (typeof value === 'string' && /^\d*\.?\d{0,2}$/.test(value)) {
          return { ...l, quotedUnitPrice: value };
        }
        return { ...l, quotedUnitPrice: Math.max(0, Number(value) || 0) };
      }
      const n = value === '' ? 0 : Math.max(0, Number(value) || 0);
      return { ...l, [field]: n };
    });
    persistWorkingLines(invitationId, next);
  };

  const addExtraQuoteLine = (invitationId: number) => {
    const current = getWorkingLines(invitationId);
    persistWorkingLines(invitationId, [
      ...current,
      {
        lineItemId: `extra-${Date.now()}`,
        description: '',
        category: '',
        estimatedUnitCost: 0,
        quantity: 1,
        quotedUnitPrice: 0,
        gstPercent: 18,
        quotedTotal: 0,
        extra: true,
      },
    ]);
  };

  const removeQuoteLine = (invitationId: number, lineItemId: string, savedLines: ManualQuoteLine[] = []) => {
    const removeId = String(lineItemId);
    const nextLines = getWorkingLines(invitationId, savedLines)
      .filter((l) => String(l.lineItemId) !== removeId)
      .map((l) => ({ ...l, quotedTotal: lineQuotedTotal(l) }));
    const total = nextLines.reduce((sum, l) => sum + (Number(l.quotedTotal) || 0), 0);
    setManualDrafts((prev) => {
      const prevDraft = prev[invitationId] || {};
      const removed = new Set(
        (Array.isArray(prevDraft.removedQuoteLineIds) ? prevDraft.removedQuoteLineIds : []).map((id) =>
          String(id)
        )
      );
      removed.add(removeId);
      const keepManual = Boolean(prevDraft.quotedPriceManual);
      return {
        ...prev,
        [invitationId]: {
          ...prevDraft,
          removedQuoteLineIds: [...removed],
          quoteLineItems: nextLines,
          ...(keepManual ? {} : { quotedPrice: total }),
          lineItemsTotal: total,
        },
      };
    });
  };

  const getManualQuoteTotal = (invitationId: number) => {
    const lines =
      (manualDrafts[invitationId]?.quoteLineItems as ManualQuoteLine[]) || [];
    if (!lines.length) return Number(manualDrafts[invitationId]?.quotedPrice) || 0;
    return lines.reduce((sum, l) => sum + lineQuotedTotal(l), 0);
  };

  const fields = (config?.fieldDefinitions || []).map(normalizeFieldDef);
  const vendorFields = fields.filter((f) => f.filledBy === 'vendor');
  const vendorFieldsWithoutPrice = vendorFields.filter((f) => f.id !== 'quotedPrice');
  const requesterFields = fields.filter((f) => f.filledBy === 'requester');
  // Requester locks after own-vendor submit; SCM continues until final finalize
  const isFinalized = isScm
    ? Boolean(config?.finalizedAt)
    : Boolean(config?.finalizedAt || config?.requesterSubmittedAt);
  // Super Admin can still fix quotation files + amounts after SCM Manager sign
  const canAdminEditFinalizedQuotes =
    user?.role === 'Super Admin' || Boolean(user?.isSuperAdmin);
  const canEditQuoteAmounts = !isFinalized || canAdminEditFinalizedQuotes;
  const selectedEntity = useMemo(
    () => (pr?.entityId ? entities.find((e) => Number(e.id) === Number(pr.entityId)) || null : null),
    [entities, pr?.entityId]
  );
  const billingLocations = selectedEntity?.locations?.filter((loc) => loc.location) || [];
  const hasInvitations = tableRows.length > 0;
  const quotedCount = tableRows.filter((r) => r.hasActiveQuote).length;
  const invitedVendorNames = new Set(tableRows.map((r) => r.vendorName.toLowerCase()));
  const recommendedRow = tableRows.find(
    (r) => Number(r.invitationId) === Number(recommendedId)
  );
  const canSubmitRfq = Boolean(
    recommendedRow?.hasActiveQuote && recommendationJustification.trim()
  );
  const canPrStepSendBack =
    Boolean(prId) &&
    !isFinalized &&
    (user?.role === 'SCM Buyer' ||
      user?.role === 'SCM Manager' ||
      user?.role === 'Super Admin' ||
      Boolean(user?.isSuperAdmin));

  const showToast = (msg: string, type: 'ok' | 'err' = 'ok') => {
    setToast({ msg, type });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), type === 'err' ? 7000 : 4000);
  };

  const failQuote = (msg: string) => {
    setError(msg);
    setQuotePopupError(msg);
    showToast(msg, 'err');
  };

  const loadRfq = useCallback(async (opts?: { soft?: boolean }) => {
    if (!prId) return;
    const soft = Boolean(opts?.soft);
    if (!soft) setLoading(true);
    try {
      const res = await rfqApi.getByPr(Number(prId));
      const data = res.data;
      const purchaseType = String(
        (data.pr as { purchaseType?: string; purchase_type?: string })?.purchaseType ||
          (data.pr as { purchase_type?: string })?.purchase_type ||
          ''
      )
        .toLowerCase()
        .replace(/[\s-]+/g, '_');
      const loadedPr = data.pr as { poStatus?: string; hasPurchaseOrder?: boolean };
      const poStatus = String(loadedPr?.poStatus || '').toLowerCase();
      const poStillActive =
        Boolean(loadedPr?.hasPurchaseOrder) && poStatus !== 'cancelled' && poStatus !== 'rejected';
      if (
        isScm &&
        !adminEdit &&
        (purchaseType === 'sass' ||
          purchaseType === 'saas' ||
          purchaseType === 'cloud_subscription' ||
          Boolean((data as { rfqClosed?: boolean }).rfqClosed) ||
          poStillActive)
      ) {
        navigate('/scm/rfq-entry', { replace: true });
        return;
      }
      setPr(data.pr as typeof pr);
      setRfqBundle((data.rfqBundle as RfqBundle | null | undefined) || null);
      const loaded = data.pr as {
        billingLocationId?: number | null;
        billingLocation?: string;
        billingGstNo?: string;
        billingAddress?: string;
        deliveryPoc?: string;
        deliveryPocEmail?: string;
        deliveryPocPhone?: string;
        projectManagerHo?: string;
        projectManagerContact?: string;
        projectManagerEmail?: string;
        placeOfDelivery?: string;
        expectedDeliveryTimeline?: string;
        paymentTerms?: string;
        scopeOfWork?: string;
      };
      setBilling((prev) =>
        billingHydratedRef.current
          ? prev
          : {
              billingLocationId: loaded.billingLocationId ? Number(loaded.billingLocationId) : '',
              billingLocation: loaded.billingLocation || '',
              billingGstNo: loaded.billingGstNo || '',
              billingAddress: loaded.billingAddress || '',
              deliveryPoc: loaded.deliveryPoc || '',
              deliveryPocEmail: loaded.deliveryPocEmail || '',
              deliveryPocPhone: loaded.deliveryPocPhone || '',
              projectManagerHo: loaded.projectManagerHo || '',
              projectManagerContact: loaded.projectManagerContact || '',
              projectManagerEmail: loaded.projectManagerEmail || '',
              placeOfDelivery: loaded.placeOfDelivery || '',
              expectedDeliveryTimeline: loaded.expectedDeliveryTimeline || '',
              paymentTerms: loaded.paymentTerms || '',
            }
      );
      if (!billingHydratedRef.current) {
        setScopeOfWork(String(loaded.scopeOfWork || ''));
      }
      if (!soft) billingHydratedRef.current = true;
      const cfg = data.config as RfqConfig;
      setConfig(cfg);
      // Don't wipe a local Recommend choice during soft/poll refresh
      setRecommendedId((prev) =>
        soft && prev != null ? prev : cfg.recommendedInvitationId
      );
      setRecommendationJustification((prev) => {
        if (soft && prev.trim()) return prev;
        return String(cfg.recommendationJustification || '');
      });
      const rows = (data.tableRows || []) as TableRow[];
      setTableRows(rows);
      if (rows.length) {
        const rounds = rows.map((r) => Number(r.round) || 1);
        setPreviewRound(Math.max(1, ...rounds));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load RFQ';
      if (isScm && /cloud subscription/i.test(msg)) {
        navigate('/scm/rfq-entry', { replace: true });
        return;
      }
      setError(msg);
    } finally {
      if (!soft) setLoading(false);
    }
  }, [prId, isScm, adminEdit, navigate]);

  useEffect(() => {
    loadRfq();
    loadVendors();
  }, [loadRfq, loadVendors]);

  useEffect(() => {
    billingHydratedRef.current = false;
    draftHydratedRef.current = false;
    localDraftRestoredForPrRef.current = null;
    skipDirtyOnceRef.current = true;
    clearDirty();
    setManualDrafts({});
    setDraftRows([newDraftRow()]);
    setBilling(emptyBilling());
    setSoftSaveHint('');
  }, [prId]);

  /** Restore in-progress quote fields / pending vendors after RFQ loads */
  useEffect(() => {
    if (!prId || loading || isFinalized) return;
    if (localDraftRestoredForPrRef.current === Number(prId)) return;

    const snap = readRfqEntryDraft(user?.id, Number(prId));
    localDraftRestoredForPrRef.current = Number(prId);

    if (snap?.manualDrafts && Object.keys(snap.manualDrafts).length) {
      const mapped: Record<number, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(snap.manualDrafts)) {
        const id = Number(k);
        if (Number.isFinite(id) && v && typeof v === 'object') mapped[id] = v;
      }
      if (Object.keys(mapped).length) {
        setManualDrafts(mapped);
      }
    }

    if (Array.isArray(snap?.draftRows) && snap.draftRows.length) {
      const restored = snap.draftRows
        .filter((r) => r && (r.vendorId || r.vendorName || r.vendorEmail))
        .map((r) => ({
          key: r.key || `rfq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          vendorId: String(r.vendorId || ''),
          vendorName: String(r.vendorName || ''),
          vendorEmail: String(r.vendorEmail || ''),
        }));
      if (restored.length) {
        setDraftRows([...restored, newDraftRow()]);
      }
    }

    if (snap?.recommendedInvitationId != null) {
      setRecommendedId((prev) => prev ?? Number(snap.recommendedInvitationId));
    }
    if (snap?.recommendationJustification?.trim()) {
      setRecommendationJustification((prev) =>
        prev.trim() ? prev : String(snap.recommendationJustification)
      );
    }

    const localBilling = billingFromDraft(snap);
    if (localBilling) {
      setBilling((prev) => ({
        billingLocationId: localBilling.billingLocationId || prev.billingLocationId || '',
        billingLocation: localBilling.billingLocation.trim() || prev.billingLocation || '',
        billingGstNo: localBilling.billingGstNo.trim() || prev.billingGstNo || '',
        billingAddress: localBilling.billingAddress.trim() || prev.billingAddress || '',
        deliveryPoc: localBilling.deliveryPoc.trim() || prev.deliveryPoc || '',
        deliveryPocEmail: localBilling.deliveryPocEmail?.trim() || prev.deliveryPocEmail || '',
        deliveryPocPhone: localBilling.deliveryPocPhone?.trim() || prev.deliveryPocPhone || '',
        projectManagerHo: localBilling.projectManagerHo?.trim() || prev.projectManagerHo || '',
        projectManagerContact: localBilling.projectManagerContact?.trim() || prev.projectManagerContact || '',
        projectManagerEmail: localBilling.projectManagerEmail?.trim() || prev.projectManagerEmail || '',
        placeOfDelivery: localBilling.placeOfDelivery.trim() || prev.placeOfDelivery || '',
        expectedDeliveryTimeline:
          localBilling.expectedDeliveryTimeline.trim() || prev.expectedDeliveryTimeline || '',
        paymentTerms: localBilling.paymentTerms.trim() || prev.paymentTerms || '',
      }));
      if (localBilling.scopeOfWork?.trim()) {
        setScopeOfWork((prev) => (prev.trim() ? prev : localBilling.scopeOfWork!.trim()));
      }
    }

    // Allow soft-autosave only after restore state has been scheduled
    window.setTimeout(() => {
      draftHydratedRef.current = true;
      skipDirtyOnceRef.current = true;
    }, 0);
  }, [prId, loading, isFinalized, user?.id]);

  // If user id arrives later, retry restore once when still empty
  useEffect(() => {
    if (!prId || loading || isFinalized || !user?.id) return;
    if (!draftHydratedRef.current) return;
    const snap = readRfqEntryDraft(user.id, Number(prId));
    if (!snap) return;
    if (Object.keys(manualDrafts).length === 0 && snap.manualDrafts && Object.keys(snap.manualDrafts).length) {
      const mapped: Record<number, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(snap.manualDrafts)) {
        const id = Number(k);
        if (Number.isFinite(id) && v && typeof v === 'object') mapped[id] = v;
      }
      if (Object.keys(mapped).length) setManualDrafts(mapped);
    }
    if (recommendedId == null && snap.recommendedInvitationId != null) {
      setRecommendedId(Number(snap.recommendedInvitationId));
    }
    if (!recommendationJustification.trim() && snap.recommendationJustification?.trim()) {
      setRecommendationJustification(String(snap.recommendationJustification));
    }
    const localBilling = billingFromDraft(snap);
    if (localBilling) {
      const hasLocal =
        localBilling.billingLocation.trim() ||
        localBilling.billingAddress.trim() ||
        localBilling.billingGstNo.trim() ||
        localBilling.deliveryPoc.trim() ||
        localBilling.placeOfDelivery.trim();
      if (hasLocal) {
        setBilling((prev) => {
          const serverEmpty =
            !prev.billingLocation.trim() &&
            !prev.billingAddress.trim() &&
            !prev.billingGstNo.trim();
          if (!serverEmpty) return prev;
          return {
            billingLocationId: localBilling.billingLocationId || '',
            billingLocation: localBilling.billingLocation,
            billingGstNo: localBilling.billingGstNo,
            billingAddress: localBilling.billingAddress,
            deliveryPoc: localBilling.deliveryPoc,
            deliveryPocEmail: localBilling.deliveryPocEmail || '',
            deliveryPocPhone: localBilling.deliveryPocPhone || '',
            projectManagerHo: localBilling.projectManagerHo || '',
            projectManagerContact: localBilling.projectManagerContact || '',
            projectManagerEmail: localBilling.projectManagerEmail || '',
            placeOfDelivery: localBilling.placeOfDelivery,
            expectedDeliveryTimeline: localBilling.expectedDeliveryTimeline,
            paymentTerms: localBilling.paymentTerms,
          };
        });
      }
    }
  }, [
    user?.id,
    prId,
    loading,
    isFinalized,
    manualDrafts,
    recommendedId,
    recommendationJustification,
  ]);

  useEffect(() => {
    if (!showScmBilling) return;
    (async () => {
      try {
        const res = await masterApi.listEntities({ status: 'active' });
        setEntities(res.data || []);
      } catch {
        setEntities([]);
      }
    })();
  }, [showScmBilling]);

  useEffect(() => {
    if (!hasInvitations || isFinalized) return;
    const interval = setInterval(() => loadRfq({ soft: true }), 15000);
    return () => clearInterval(interval);
  }, [hasInvitations, isFinalized, loadRfq]);

  useEffect(() => {
    if (!prId || !billingHydratedRef.current) return;
    if (!showScmBilling || (!adminEdit && (isFinalized || !draftHydratedRef.current))) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistBilling().catch(() => undefined);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [billing, scopeOfWork, showScmBilling, adminEdit, prId, isFinalized]);

  /** Soft-persist in-progress quote forms so refresh doesn't lose work */
  useEffect(() => {
    if (!prId || isFinalized || loading) return;
    if (!draftHydratedRef.current) return;
    const timer = window.setTimeout(() => {
      if (!prId || isFinalized || !draftHydratedRef.current) return;
      writeRfqEntryDraft(
        user?.id,
        Number(prId),
        {
          recommendedInvitationId: recommendedId,
          recommendationJustification,
          maxRounds: config?.maxRounds ?? null,
          draftRows: draftRows.filter((r) => r.vendorId || r.vendorName || r.vendorEmail),
          manualDrafts: manualDrafts as unknown as Record<string, Record<string, unknown>>,
          billing,
        },
        { allowEmptyOverwrite: false }
      );
    }, 800);
    return () => window.clearTimeout(timer);
  }, [
    prId,
    isFinalized,
    loading,
    recommendedId,
    recommendationJustification,
    manualDrafts,
    draftRows,
    billing,
    config?.maxRounds,
    user?.id,
  ]);

  /** Track unsaved edits after hydrate (skip restore-driven updates). */
  useEffect(() => {
    if (!draftHydratedRef.current || isFinalized) return;
    if (skipDirtyOnceRef.current) {
      skipDirtyOnceRef.current = false;
      return;
    }
    dirtyRef.current = true;
    setIsDirty(true);
  }, [
    billing,
    manualDrafts,
    draftRows,
    recommendedId,
    recommendationJustification,
    isFinalized,
  ]);

  useEffect(() => {
    if (mode !== 'preview' || !prId || !hasInvitations) {
      if (mode !== 'preview') setComparison(null);
      return;
    }
    let cancelled = false;
    setComparisonLoading(true);
    rfqApi
      .getComparison(Number(prId))
      .then((res) => {
        if (!cancelled) setComparison(res.data);
      })
      .catch(() => {
        if (!cancelled) setComparison(null);
      })
      .finally(() => {
        if (!cancelled) setComparisonLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, prId, hasInvitations, tableRows.length, prLinesFingerprint]);

  const saveConfig = async (updates: Partial<RfqConfig>) => {
    if (!prId) return;
    const next = {
      fieldDefinitions: updates.fieldDefinitions ?? config?.fieldDefinitions ?? [],
      maxRounds: updates.maxRounds ?? config?.maxRounds ?? null,
      recommendedInvitationId: updates.recommendedInvitationId ?? recommendedId,
      recommendationJustification:
        updates.recommendationJustification ?? recommendationJustification,
    };
    const res = await rfqApi.saveConfig(Number(prId), next);
    setConfig(res.data.config as RfqConfig);
  };

  const addFieldDef = async (field: RfqFieldDefinition) => {
    if (fields.some((f) => f.id === field.id)) {
      setError(`Field "${field.label}" is already added`);
      return;
    }
    await saveConfig({ fieldDefinitions: [...fields, normalizeFieldDef(field)] });
    showToast(
      field.filledBy === 'requester'
        ? `${field.label} added. You can fill this after the quote.`
        : `${field.label} added. Vendors will answer this on the quote.`
    );
  };

  const removeField = async (fieldId: string) => {
    const f = fields.find((x) => x.id === fieldId);
    if (f?.core) return;
    await saveConfig({ fieldDefinitions: fields.filter((x) => x.id !== fieldId) });
  };

  const vendorFieldPresets: RfqFieldDefinition[] = [
    { id: 'make', label: 'Make', type: 'text', filledBy: 'vendor', showIn: 'commercial' },
    { id: 'hdg', label: 'HDG', type: 'text', filledBy: 'vendor', showIn: 'commercial' },
    { id: 'freight', label: 'Freight', type: 'text', filledBy: 'vendor', showIn: 'commercial' },
    { id: 'leadTime', label: 'Lead Time (days)', type: 'number', filledBy: 'vendor', showIn: 'technical' },
    { id: 'paymentTerms', label: 'Payment Terms', type: 'text', filledBy: 'vendor', showIn: 'technical' },
    { id: 'warranty', label: 'Warranty', type: 'text', filledBy: 'vendor', showIn: 'technical' },
    { id: 'deliveryTerms', label: 'Delivery Terms', type: 'text', filledBy: 'vendor', showIn: 'technical' },
    { id: 'compliance', label: 'Compliance', type: 'boolean', filledBy: 'vendor', showIn: 'technical' },
    { id: 'vendorNotes', label: 'Notes / Comments', type: 'text', filledBy: 'vendor', showIn: 'technical' },
  ];

  const inviteSelectedVendors = async (sendEmail: boolean) => {
    if (!prId) return;
    const selected = draftRows.filter((r) => r.vendorId);
    if (!selected.length) {
      setError(sendEmail ? 'Select at least one vendor to send mail' : 'Select at least one vendor for manual entry');
      return;
    }

    const vendors = selected
      .map((r) => ({ name: r.vendorName, email: r.vendorEmail }))
      .filter((v) => !invitedVendorNames.has(v.name.toLowerCase()));

    const alreadyInvited = selected.filter((r) => invitedVendorNames.has(r.vendorName.toLowerCase()));
    if (!vendors.length) {
      setError(
        alreadyInvited.length === 1
          ? `"${alreadyInvited[0].vendorName}" is already added. Choose a different vendor.`
          : 'These vendors are already added.'
      );
      return;
    }

    if (sendEmail) setSendingMail(true);
    else setAddingManual(true);
    setError('');
    try {
      const res = await rfqApi.invite(Number(prId), vendors, fields, sendEmail);
      const data = res.data as { tableRows: TableRow[]; config: RfqConfig };
      setTableRows(data.tableRows || []);
      setConfig(data.config);
      setDraftRows([newDraftRow()]);
      setEntryStep('quotes');
      const msg = res.message || (sendEmail ? 'Emails sent' : 'Added for manual entry');
      if (alreadyInvited.length) {
        showToast(`${msg} (${alreadyInvited.length} already in table, skipped)`);
      } else {
        showToast(msg);
      }
      await loadRfq();
    } catch (err) {
      setError(err instanceof Error ? err.message : sendEmail ? 'Failed to send mail' : 'Failed to add manual entry');
    } finally {
      setSendingMail(false);
      setAddingManual(false);
    }
  };

  const handleSendMail = () => inviteSelectedVendors(true);
  const handleAddManualEntry = () => inviteSelectedVendors(false);

  const handleRemoveVendor = async (row: TableRow) => {
    if (isFinalized) return;
    const ok = window.confirm(
      `Remove "${row.vendorName}" from this RFQ?\n\nTheir invitation and any quoted data for this RFQ will be deleted.`
    );
    if (!ok) return;

    setRemovingId(row.invitationId);
    setError('');
    try {
      const res = await rfqApi.removeInvitation(row.invitationId);
      const data = res.data as { tableRows?: TableRow[]; config?: RfqConfig };
      if (data.tableRows) setTableRows(data.tableRows);
      if (data.config) {
        setConfig(data.config);
        setRecommendedId(data.config.recommendedInvitationId ?? null);
        setRecommendationJustification(data.config.recommendationJustification || '');
      }
      if (Number(recommendedId) === Number(row.invitationId)) {
        setRecommendedId(null);
        setRecommendationJustification('');
      }
      setManualDrafts((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      setManualFiles((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      setRemovedQuoteFileKeys((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      showToast(res.message || `"${row.vendorName}" removed`);
      await loadRfq();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove vendor');
    } finally {
      setRemovingId(null);
    }
  };

  const handleResendMail = async (row: TableRow) => {
    setResendingId(row.invitationId);
    setError('');
    try {
      const res = await rfqApi.resendInviteEmail(row.invitationId);
      showToast(res.message || 'RFQ email resent');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resend mail');
    } finally {
      setResendingId(null);
    }
  };

  const startEditExistingQuote = (row: TableRow, quoteOverride?: ReturnType<typeof getDisplayQuote>) => {
    const invitationId = Number(row.invitationId);
    const quote = quoteOverride || getDisplayQuote(row);
    const vals = quoteFieldValues(quote, row);
    const savedLines = (Array.isArray(vals.quoteLineItems) ? vals.quoteLineItems : []) as ManualQuoteLine[];
    const quoteLineItems = withoutRemovedLines(invitationId, seedQuoteLines(savedLines));
    const lineTotal = quoteLineItems.reduce((sum, l) => sum + (Number(l.quotedTotal) || 0), 0);
    const savedPrice = Number(vals.quotedPrice) || 0;
    const quotedPriceManual =
      savedPrice > 0 && lineTotal > 0 && Math.abs(savedPrice - lineTotal) > 0.009;
    const quotedPrice = quotedPriceManual ? savedPrice : lineTotal || savedPrice;

    setManualDrafts((prev) => ({
      ...prev,
      [invitationId]: {
        ...vals,
        quotedPrice,
        quotedPriceManual,
        lineItemsTotal: lineTotal,
        quoteLineItems,
        removedQuoteLineIds: manualDrafts[invitationId]?.removedQuoteLineIds || [],
        leadTime: vals.leadTime ?? '',
        paymentTerms: vals.paymentTerms ?? 'Net 30',
        warranty: vals.warranty ?? '',
        deliveryTerms: vals.deliveryTerms ?? '',
        compliance: vals.compliance !== false,
        vendorNotes: vals.vendorNotes ?? '',
        technicalScore: vals.technicalScore ?? 0,
        commercialScore: vals.commercialScore ?? 0,
        overallScore: vals.overallScore ?? 0,
      },
    }));
    setEditingQuoteIds((prev) => new Set(prev).add(invitationId));
    if (quote?.round) {
      setEditingRoundById((prev) => ({ ...prev, [invitationId]: Number(quote.round) }));
    }
  };

  const cancelEditExistingQuote = (invitationId: number) => {
    const id = Number(invitationId);
    setEditingQuoteIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setManualDrafts((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setManualFiles((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setRemovedQuoteFileKeys((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setEditingRoundById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const validateRequiredQuote = (row: TableRow) => {
    const quote = getDisplayQuote(row, editingRoundById[row.invitationId]);
    const draft = manualDrafts[row.invitationId] || {};
    const files = localFilesFor(row.invitationId);
    const saved = savedQuoteFilesFor(row, quote);
    const hasFile = files.length > 0 || saved.length > 0;
    if (!hasFile) {
      failQuote('Quotation file is required. Upload a PDF or photo first.');
      return null;
    }
    if (files.some((f) => f.size > 10 * 1024 * 1024)) {
      failQuote('Each quotation file must be under 10MB');
      return null;
    }
    const quoteLineItems = getWorkingLines(row.invitationId)
      .map((l) => {
        const rawUnit = l.quotedUnitPrice;
        const quotedUnitPrice = rawUnit === '' || rawUnit === null || rawUnit === undefined ? NaN : Number(rawUnit);
        const quantity = Number(l.quantity) || 0;
        const gstPercent = l.gstPercent != null ? Number(l.gstPercent) : 18;
        return {
          ...l,
          quotedUnitPrice,
          quantity,
          gstPercent,
          quotedTotal: Number.isFinite(quotedUnitPrice)
            ? lineQuotedTotal({ quotedUnitPrice, quantity, gstPercent })
            : 0,
        };
      })
      .filter((l) => (l.extra ? String(l.description || '').trim() : true));
    if (!quoteLineItems.length) {
      failQuote('Line items are required. Add at least one item with a quoted price.');
      return null;
    }
    if (quoteLineItems.some((l) => !String(l.description || '').trim())) {
      failQuote('Enter a name for every line item');
      return null;
    }
    if (quoteLineItems.some((l) => !l.quantity || l.quantity <= 0)) {
      failQuote('Enter quantity for every line item');
      return null;
    }
    if (quoteLineItems.some((l) => !Number.isFinite(Number(l.quotedUnitPrice)) || Number(l.quotedUnitPrice) < 0)) {
      failQuote('Enter quoted unit price for every line item (0 is allowed)');
      return null;
    }
    const lineTotal = quoteLineItems.reduce((sum, l) => sum + (Number(l.quotedTotal) || 0), 0);
    const manualRaw = draft.quotedPrice;
    const manualPrice =
      manualRaw === '' || manualRaw === null || manualRaw === undefined
        ? NaN
        : Number(String(manualRaw).replace(/[,₹\s]/g, ''));
    const quotedPrice =
      draft.quotedPriceManual && Number.isFinite(manualPrice) && manualPrice >= 0
        ? manualPrice
        : Number.isFinite(manualPrice) && manualPrice > 0 && Math.abs(manualPrice - lineTotal) > 0.009
          ? manualPrice
          : lineTotal;
    if (!Number.isFinite(quotedPrice) || quotedPrice < 0) {
      failQuote('Quotation price cannot be negative');
      return null;
    }
    if (quotedPrice === 0 && !draft.quotedPriceManual) {
      // still allow zero via confirm dialog below
    }
    const zeroCount = quoteLineItems.filter((l) => Number(l.quotedUnitPrice) === 0).length;
    return { quote, draft, files, quoteLineItems, quotedPrice, zeroCount, lineTotal };
  };

  const handleSaveExistingQuote = async (row: TableRow, opts?: { acceptZero?: boolean }) => {
    if (!canEditQuoteAmounts) {
      failQuote('RFQ is approved — quotation cannot be edited');
      return;
    }
    const checked = validateRequiredQuote(row);
    if (!checked) return;
    const { quote, draft, files, quoteLineItems, quotedPrice, zeroCount } = checked;
    if ((zeroCount > 0 || quotedPrice === 0) && !opts?.acceptZero) {
      setZeroSaveAsk({ row, kind: 'existing', zeroCount: zeroCount || 1, total: quotedPrice });
      return;
    }
    const preferred = editingRoundById[row.invitationId];
    const editingQuote = preferred ? quoteForRound(row, preferred) : quote;
    const submissionId = editingQuote?.submissionId || quote?.submissionId || row.submissionId;
    if (!submissionId) {
      failQuote('No submission to update. Use Save quote + file for a new round.');
      return;
    }

    setSavingManualId(row.invitationId);
    setError('');
    setQuotePopupError('');
    try {
      const body: Record<string, unknown> = {
        quotedPrice,
        quoteLineItems,
        leadTime: Number(draft.leadTime) || 0,
        paymentTerms: String(draft.paymentTerms || 'Net 30'),
        warranty: String(draft.warranty || ''),
        deliveryTerms: String(draft.deliveryTerms || ''),
        compliance: draft.compliance !== false,
        vendorNotes: String(draft.vendorNotes || ''),
        technicalScore: Number(draft.technicalScore) || 0,
        commercialScore: Number(draft.commercialScore) || 0,
        overallScore: Number(draft.overallScore) || 0,
        customFields: draft,
      };
      Object.assign(body, await packQuoteFilePayload(row, editingQuote || quote, files));

      const res = await rfqApi.updateSubmission(submissionId, body);
      showToast(res.message || 'Quotation updated');
      cancelEditExistingQuote(row.invitationId);
      setQuotePopupId(null);
      if (res.data?.tableRows) {
        setTableRows(res.data.tableRows as TableRow[]);
      }
      if (res.data?.config) {
        setConfig(res.data.config as RfqConfig);
      }
      await loadRfq();
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Failed to update quotation');
    } finally {
      setSavingManualId(null);
    }
  };

  const handleSaveManualEntry = async (row: TableRow, opts?: { acceptZero?: boolean }) => {
    const checked = validateRequiredQuote(row);
    if (!checked) return;
    const { draft, files, quoteLineItems, quotedPrice, zeroCount } = checked;
    if ((zeroCount > 0 || quotedPrice === 0) && !opts?.acceptZero) {
      setZeroSaveAsk({ row, kind: 'new', zeroCount: zeroCount || 1, total: quotedPrice });
      return;
    }
    const previousFile =
      savedQuoteFilesFor(row, quoteForRound(row, editingRoundById[row.invitationId]) || row.quotes?.[0]).length > 0;
    if (!files.length && !previousFile) {
      failQuote('Quotation file is required. Upload a PDF or photo first.');
      return;
    }

    setSavingManualId(row.invitationId);
    setError('');
    setQuotePopupError('');
    try {
      const filePayload = await packQuoteFilePayload(
        row,
        quoteForRound(row, editingRoundById[row.invitationId]) || row.quotes?.[0],
        files
      );

      const requesterFieldValues: Record<string, unknown> = {};
      for (const f of requesterFields) {
        if (draft[f.id] !== undefined) requesterFieldValues[f.id] = draft[f.id];
      }

      const res = await rfqApi.manualSubmit(row.invitationId, {
        quotedPrice,
        quoteLineItems,
        leadTime: Number(draft.leadTime) || 0,
        paymentTerms: String(draft.paymentTerms || 'Net 30'),
        warranty: String(draft.warranty || ''),
        deliveryTerms: String(draft.deliveryTerms || ''),
        compliance: draft.compliance !== false,
        vendorNotes: String(draft.vendorNotes || 'Manually entered by requester'),
        ...filePayload,
        requesterFields: requesterFieldValues,
        technicalScore: Number(draft.technicalScore) || 0,
        commercialScore: Number(draft.commercialScore) || 0,
        overallScore: Number(draft.overallScore) || 0,
        customFields: draft,
      });

      showToast(res.message || 'Manual quotation saved');
      setQuotePopupId(null);
      setManualDrafts((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      setManualFiles((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      setRemovedQuoteFileKeys((prev) => {
        const next = { ...prev };
        delete next[row.invitationId];
        return next;
      });
      await loadRfq();
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Failed to save quote');
    } finally {
      setSavingManualId(null);
    }
  };

  const isWideQuoteField = (field: RfqFieldDefinition) =>
    /note|comment|remark|description/i.test(`${field.id} ${field.label}`);

  const quoteFieldControlClass =
    'w-full h-11 min-h-[44px] box-border px-3 border border-gray-200 rounded-xl text-sm bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#0f6b7a] focus:border-[#0f6b7a] disabled:bg-gray-50 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';

  const renderFieldInput = (
    field: RfqFieldDefinition,
    value: unknown,
    onChange: (val: unknown) => void,
    disabled = false
  ) => {
    if (field.type === 'boolean') {
      return (
        <label className="inline-flex items-center gap-2.5 h-11 min-h-[44px] px-3 rounded-xl border border-gray-200 bg-white text-sm text-gray-700 cursor-pointer select-none w-full">
          <input
            type="checkbox"
            checked={Boolean(value)}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked)}
            className="w-4 h-4 accent-[#0f6b7a] shrink-0"
          />
          {Boolean(value) ? 'Yes' : 'No'}
        </label>
      );
    }
    if (field.id === 'paymentTerms') {
      return (
        <textarea
          rows={3}
          value={value === undefined || value === null ? '' : String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="w-full min-h-[88px] box-border px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white text-gray-900 resize-y focus:outline-none focus:ring-2 focus:ring-[#0f6b7a] focus:border-[#0f6b7a] disabled:bg-gray-50"
          placeholder="e.g. Net 30 Days / 50% advance, balance on delivery"
        />
      );
    }
    if (isWideQuoteField(field)) {
      return (
        <textarea
          rows={3}
          value={value === undefined || value === null ? '' : String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="w-full min-h-[88px] box-border px-3 py-2.5 border border-gray-200 rounded-xl text-sm bg-white text-gray-900 resize-y focus:outline-none focus:ring-2 focus:ring-[#0f6b7a] focus:border-[#0f6b7a] disabled:bg-gray-50"
          placeholder={field.label}
        />
      );
    }
    const isMoney = field.id === 'quotedPrice' || /price|amount|cost/i.test(field.id + field.label);
    const isNumber = field.type === 'number' && !isMoney;
    if (isMoney) {
      return (
        <div className="flex items-center h-11 border border-gray-200 rounded-xl overflow-hidden bg-white focus-within:ring-2 focus-within:ring-[#0f6b7a] focus-within:border-[#0f6b7a]">
          <span className="pl-3 pr-1 text-sm font-semibold text-gray-500 shrink-0 select-none">₹</span>
          <input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            disabled={disabled}
            value={formatInrTyping(value)}
            onChange={(e) => onChange(parseInrAmountInput(e.target.value))}
            onBlur={() => {
              const n = Number(String(value ?? '').replace(/[,₹\s]/g, ''));
              if (Number.isFinite(n) && n >= 0) onChange(Math.round(n * 100) / 100);
            }}
            className="w-full h-full min-w-0 pr-3 text-sm text-right font-semibold text-gray-900 outline-none disabled:bg-gray-50"
            placeholder="e.g. 45,000"
            aria-label={field.label}
          />
        </div>
      );
    }
    return (
      <input
        type={isNumber ? 'number' : 'text'}
        min={isNumber ? 0 : undefined}
        value={value === undefined || value === null ? '' : String(value)}
        disabled={disabled}
        onChange={(e) => {
          if (isNumber) {
            const n = e.target.value === '' ? '' : Number(e.target.value);
            onChange(n === '' ? '' : Math.max(0, Number(n)));
          } else {
            onChange(e.target.value);
          }
        }}
        className={quoteFieldControlClass}
        placeholder={field.label}
      />
    );
  };

  const handleReviewFieldChange = async (submissionId: number | null, fieldId: string, value: unknown) => {
    if (!submissionId) return;
    const row = tableRows.find((r) => r.submissionId === submissionId || r.quotes?.some((q) => q.submissionId === submissionId));
    const quote = row?.quotes?.find((q) => q.submissionId === submissionId);
    const current = quote?.requesterFields || {};
    const requesterFields = { ...current, [fieldId]: value };
    await rfqApi.updateReviewFields(submissionId, requesterFields);
    setTableRows((rows) =>
      rows.map((r) => ({
        ...r,
        fieldValues: r.submissionId === submissionId ? { ...r.fieldValues, [fieldId]: value } : r.fieldValues,
        quotes: r.quotes?.map((q) =>
          q.submissionId === submissionId ? { ...q, requesterFields, fieldValues: { ...q.fieldValues, [fieldId]: value } } : q
        ),
      }))
    );
  };

  const persistBilling = async () => {
    if (!prId || !showScmBilling) return;
    const b = billingRef.current;
    await prApi.updateBilling(Number(prId), {
      billingLocationId: b.billingLocationId || undefined,
      billingLocation: b.billingLocation.trim() || undefined,
      billingGstNo: b.billingGstNo.trim() || undefined,
      billingAddress: b.billingAddress.trim() || undefined,
      deliveryPoc: b.deliveryPoc.trim() || undefined,
      deliveryPocEmail: b.deliveryPocEmail?.trim() || undefined,
      deliveryPocPhone: b.deliveryPocPhone?.trim() || undefined,
      projectManagerHo: b.projectManagerHo?.trim() || undefined,
      projectManagerContact: b.projectManagerContact?.trim() || undefined,
      projectManagerEmail: b.projectManagerEmail?.trim() || undefined,
      placeOfDelivery: b.placeOfDelivery.trim() || undefined,
      expectedDeliveryTimeline: b.expectedDeliveryTimeline.trim() || undefined,
      paymentTerms: b.paymentTerms.trim() || undefined,
      scopeOfWork: scopeOfWork.trim() || undefined,
    });
  };

  const buildLocalDraftPayload = () => ({
    recommendedInvitationId: recommendedId,
    recommendationJustification,
    maxRounds: config?.maxRounds ?? null,
    draftRows: draftRows.filter((r) => r.vendorId || r.vendorName || r.vendorEmail),
    manualDrafts: manualDrafts as unknown as Record<string, Record<string, unknown>>,
    billing: { ...billingRef.current, scopeOfWork },
  });

  const persistLocalDraft = (force = false) => {
    if (!prId || isFinalized) return false;
    return writeRfqEntryDraft(user?.id, Number(prId), buildLocalDraftPayload(), {
      allowEmptyOverwrite: force,
    });
  };

  /** Save progress without sending for approval */
  const handleSaveDraft = async (): Promise<boolean> => {
    if (!prId || isFinalized) return false;
    setSavingDraft(true);
    setError('');
    try {
      // Always keep a local copy first so reload restores even if API fails
      persistLocalDraft(true);
      if (!isScm) await persistBilling();
      await rfqApi.saveConfig(Number(prId), {
        fieldDefinitions: fields,
        recommendedInvitationId: recommendedId,
        maxRounds: config?.maxRounds ?? null,
        recommendationJustification: recommendationJustification.trim() || undefined,
      });
      const ok = persistLocalDraft(true);
      draftHydratedRef.current = true;
      localDraftRestoredForPrRef.current = Number(prId);
      skipDirtyOnceRef.current = true;
      clearDirty();
      setSoftSaveHint(ok ? 'Draft saved' : 'Draft saved on server');
      showToast('RFQ draft saved — you can leave and continue later');
      window.setTimeout(() => setSoftSaveHint(''), 4000);
      return true;
    } catch (err) {
      // Local draft already written — still clear dirty so leave isn't blocked forever
      persistLocalDraft(true);
      const msg = err instanceof Error ? err.message : 'Failed to save draft';
      setError(msg);
      showToast(msg, 'err');
      return false;
    } finally {
      setSavingDraft(false);
    }
  };

  /** Admin edit from Track PR — save payment terms and delivery even after a PO exists. */
  const handleAdminSave = async () => {
    if (!prId) return;
    setSavingDraft(true);
    setError('');
    try {
      await persistBilling();
      if (!isFinalized) {
        await rfqApi.saveConfig(Number(prId), {
          fieldDefinitions: fields,
          recommendedInvitationId: recommendedId,
          maxRounds: config?.maxRounds ?? null,
          recommendationJustification: recommendationJustification.trim() || undefined,
        });
      }
      skipDirtyOnceRef.current = true;
      clearDirty();
      setSoftSaveHint('Saved');
      showToast('Payment terms and delivery details saved');
      window.setTimeout(() => setSoftSaveHint(''), 4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save';
      setError(msg);
      showToast(msg, 'err');
    } finally {
      setSavingDraft(false);
    }
  };

  /** Ask to save before leaving RFQ Entry (sidebar / reload). */
  useEffect(() => {
    if (isFinalized) return;

    const flushLocal = () => {
      if (!prId || !draftHydratedRef.current) return;
      writeRfqEntryDraft(user?.id, Number(prId), buildLocalDraftPayload(), {
        allowEmptyOverwrite: true,
      });
    };

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (skipLeaveBlockRef.current || !dirtyRef.current) {
        flushLocal();
        return;
      }
      flushLocal();
      e.preventDefault();
      e.returnValue = '';
    };

    const onPageHide = () => {
      flushLocal();
    };

    const onDocClick = (e: MouseEvent) => {
      if (skipLeaveBlockRef.current || !dirtyRef.current || isFinalized) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
        return;
      }
      if (/^https?:\/\//i.test(href) && !href.includes(window.location.host)) return;

      let path = href;
      try {
        const u = new URL(href, window.location.origin);
        path = u.pathname + u.search;
      } catch {
        /* keep href */
      }
      const basename = String(__BASE_PATH__ || '').replace(/\/$/, '');
      if (basename && path.startsWith(basename)) {
        path = path.slice(basename.length) || '/';
      }
      const here = location.pathname;
      if (path === here || path.startsWith(`${here}?`)) return;
      // Staying on same RFQ detail (mode toggles etc.)
      if (prId && (path.includes(`/rfq-entry/${prId}`) || path.includes(`/rfq/${prId}`))) return;

      e.preventDefault();
      e.stopPropagation();

      const save = window.confirm(
        'You have unsaved RFQ changes.\n\nOK = Save Draft and leave\nCancel = Stay on this page'
      );
      if (!save) return;

      skipLeaveBlockRef.current = true;
      void (async () => {
        const ok = await handleSaveDraft();
        if (!ok) {
          // Local draft saved in handleSaveDraft; still allow leave after confirm
          clearDirty();
        }
        navigate(path);
        window.setTimeout(() => {
          skipLeaveBlockRef.current = false;
        }, 500);
      })();
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('click', onDocClick, true);
    return () => {
      flushLocal();
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('click', onDocClick, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: leave guards use refs + latest handlers via closure refresh on key deps
  }, [prId, isFinalized, user?.id, location.pathname, recommendedId, recommendationJustification, manualDrafts, draftRows, billing, scopeOfWork, config?.maxRounds, fields]);

  const handleSubmitRfq = async () => {
    if (!prId || !recommendedId) {
      setError('Select a recommended vendor before submitting RFQ');
      return;
    }
    const justification = recommendationJustification.trim();
    if (!justification) {
      setError('Provide justification for the recommended vendor');
      const rec = tableRows.find((r) => Number(r.invitationId) === Number(recommendedId));
      if (rec) {
        setRecommendDraft('');
        setRecommendModal({ invitationId: rec.invitationId, vendorName: rec.vendorName });
      }
      return;
    }
    const recRow = tableRows.find((r) => r.invitationId === recommendedId);
    if (!recRow?.hasActiveQuote) {
      if (recRow?.status === 'invited') {
        setError(`${recRow.vendorName} has no quotation yet. Upload it in the Upload quotations step.`);
      } else if (recRow?.status === 'sent_back') {
        setError(`${recRow.vendorName} must re-submit quotation for Round ${recRow.round} before you can submit RFQ.`);
      } else {
        setError('Recommended vendor must have a submitted quotation. Select a vendor with a completed quote.');
      }
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      if (!isScm) await persistBilling();
      await rfqApi.saveConfig(Number(prId), {
        fieldDefinitions: fields,
        recommendedInvitationId: recommendedId,
        maxRounds: config?.maxRounds ?? null,
        recommendationJustification: justification,
      });
      const res = await rfqApi.finalize(
        Number(prId),
        recommendedId,
        taskId ? Number(taskId) : undefined,
        justification
      );
      clearRfqEntryDraft(user?.id, Number(prId));
      if (isScm) {
        const vendorPath = String(pr?.vendorSelection || '').toLowerCase();
        const isOwn = vendorPath === 'own' || vendorPath === 'it';
        showToast(
          res.message ||
            (isOwn ? 'RFQ finalized. Continue to Create PO.' : 'RFQ finalized. Task is now in RFQ Approval.')
        );
        navigate(
          isOwn
            ? `/scm/create-po?prId=${prId}&from=rfq-entry`
            : '/scm/purchase-requests'
        );
        return;
      }
      showToast(res.message || 'RFQ submitted for HOD vendor final approval');
      await loadRfq();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrStepSendBack = async (remarks: string, options?: { returnTo?: string }) => {
    if (!prId || !options?.returnTo) {
      throw new Error('Select a previous stage to send back to');
    }
    const res = await prApi.adminSendBack(Number(prId), {
      returnTo: options.returnTo,
      remarks: remarks.trim(),
    });
    setShowPrStepSendBack(false);
    clearDirty();
    skipLeaveBlockRef.current = true;
    if (prId) clearRfqEntryDraft(user?.id, Number(prId));
    showToast(res.message || 'PR sent back to previous step');
    navigate(listPath);
  };

  const handleSendBack = async (reason: string, backFields: string[]) => {
    if (!sendBackTarget || sendBackSubmitting) return;
    const target = sendBackTarget;
    setSendBackSubmitting(true);
    setError('');
    try {
      const res = await rfqApi.sendBack(target.invitationId, reason, backFields);
      setTableRows((res.data.tableRows || []) as TableRow[]);
      if (res.data.config) setConfig(res.data.config as RfqConfig);
      if (Number(recommendedId) === Number(target.invitationId)) {
        setRecommendedId(null);
        setRecommendationJustification('');
      }
      setSendBackTarget(null);
      showToast(res.message || `Sent back — Round ${target.round + 1} started`);
      setPreferredTab(target.round + 1);
      const updated = ((res.data.tableRows || []) as TableRow[]).find(
        (r) => r.invitationId === target.invitationId
      );
      if (updated) {
        openNewRoundPopup(updated, target);
      }
      markDirty();
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Send-back failed');
    } finally {
      setSendBackSubmitting(false);
    }
  };

  const openFilePreview = async (submissionId: number, fileName: string, extraFileId?: number | null) => {
    const token = localStorage.getItem('p2p_token');
    try {
      const res = await fetch(
        extraFileId ? rfqApi.quotationExtraFileUrl(extraFileId) : rfqApi.quotationFileUrl(submissionId), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const text = await res.text();
        let message = 'Could not load quotation file';
        try {
          message = (JSON.parse(text) as { message?: string }).message || message;
        } catch {
          /* keep default */
        }
        throw new Error(message);
      }
      const blob = await res.blob();
      if (filePreview?.url) URL.revokeObjectURL(filePreview.url);
      // Prefer server content-type so JPG/PDF render correctly even if name is odd
      const typed =
        blob.type && blob.type !== 'application/octet-stream'
          ? blob
          : new Blob([blob], {
              type: /\.pdf$/i.test(fileName)
                ? 'application/pdf'
                : /\.png$/i.test(fileName)
                  ? 'image/png'
                  : /\.(jpe?g)$/i.test(fileName)
                    ? 'image/jpeg'
                    : /\.webp$/i.test(fileName)
                      ? 'image/webp'
                      : blob.type || 'application/octet-stream',
            });
      setFilePreview({ url: URL.createObjectURL(typed), fileName });
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Preview failed');
    }
  };

  const updateDraftVendor = (key: string, vendorId: string) => {
    const vendor = vendorCatalog.find((v) => String(v.id) === vendorId);
    setError('');
    setDraftRows((rows) => {
      const next = rows.map((r) =>
        r.key === key
          ? { ...r, vendorId, vendorName: vendor?.name || '', vendorEmail: vendor?.email || '' }
          : r
    );
      const filled = next.filter((r) => r.vendorId);
      const empty = next.find((r) => !r.vendorId) || newDraftRow();
      return [...filled, empty];
    });
  };

  const handleVendorCreated = async (vendor?: VendorRecord) => {
    const rowKey = addVendorRowKey;
    setAddVendorRowKey(null);
    await loadVendors();
    if (vendor && rowKey) {
      setDraftRows((rows) => {
        const next = rows.map((r) =>
          r.key === rowKey
            ? {
                ...r,
                vendorId: String(vendor.id),
                vendorName: vendor.name || '',
                vendorEmail: vendor.email || '',
              }
            : r
      );
        const filled = next.filter((r) => r.vendorId);
        const empty = next.find((r) => !r.vendorId) || newDraftRow();
        return [...filled, empty];
      });
      showToast(`Vendor ${vendor.name} added`);
    } else {
      showToast('Vendor added to master list');
    }
  };

  const quoteForRound = (row: TableRow, roundNum: number) => {
    const quotes = Array.isArray(row.quotes) ? row.quotes : [];
    return (
      quotes.find((q) => Number(q.round) === Number(roundNum) && Number(q.quotedPrice) > 0) ||
      quotes.find((q) => Number(q.round) === Number(roundNum)) ||
      null
    );
  };

  const latestExistingRound = (row: TableRow) => {
    const quotes = Array.isArray(row.quotes) ? row.quotes : [];
    return quotes.reduce((max, q) => {
      const filled = q.status === 'submitted' || Number(q.quotedPrice) > 0;
      if (filled) return Math.max(max, Number(q.round) || 0);
      return max;
    }, row.hasActiveQuote ? Number(row.round) || 1 : 0);
  };

  const getDisplayQuote = (row: TableRow, preferredRound?: number) => {
    const quotes = Array.isArray(row.quotes) ? row.quotes : [];
    if (preferredRound) {
      const hit = quoteForRound(row, preferredRound);
      if (hit) return hit;
    }
    if (mode === 'preview') {
      const forRound =
        quotes.find((q) => q.round === previewRound && q.status === 'submitted') ||
        quotes.find((q) => q.round === previewRound && Number(q.quotedPrice) > 0) ||
        quotes.find((q) => q.round === previewRound) ||
        null;
      if (forRound) return forRound;
    }
    const active = quotes.find((q) => q.round === row.round && q.status === 'submitted');
    if (active) return active;
    if (row.status === 'submitted') {
      return [...quotes].reverse().find((q) => q.status === 'submitted') || null;
    }
    // Fallback: latest quote with values so Recommend re-render never blanks the card
    if (row.hasActiveQuote && quotes.length) {
      return [...quotes].reverse().find((q) => Number(q.quotedPrice) > 0) || quotes[quotes.length - 1] || null;
    }
    return null;
  };

  const quoteFieldValues = (quote: ReturnType<typeof getDisplayQuote>, row?: TableRow) => {
    const q = quote as (NonNullable<ReturnType<typeof getDisplayQuote>> & {
      quoteLineItems?: ManualQuoteLine[];
      customFields?: Record<string, unknown>;
    }) | null | undefined;
    const fromQuote: Record<string, unknown> = {
      ...(q?.fieldValues && typeof q.fieldValues === 'object' ? q.fieldValues : {}),
      ...(q?.requesterFields && typeof q.requesterFields === 'object' ? q.requesterFields : {}),
    };
    // Fall back to top-level quote columns when fieldValues is sparse
    if (q) {
      if (fromQuote.quotedPrice == null && q.quotedPrice != null) fromQuote.quotedPrice = q.quotedPrice;
    }
    if (row && fromQuote.quotedPrice == null && row.fieldValues?.quotedPrice != null) {
      fromQuote.quotedPrice = row.fieldValues.quotedPrice;
    }
    const quoteLines =
      (Array.isArray(fromQuote.quoteLineItems) && fromQuote.quoteLineItems.length
        ? fromQuote.quoteLineItems
        : null) ||
      (Array.isArray(q?.quoteLineItems) && q.quoteLineItems.length ? q.quoteLineItems : null) ||
      (Array.isArray(q?.customFields?.quoteLineItems) && (q.customFields.quoteLineItems as unknown[]).length
        ? q.customFields.quoteLineItems
        : null) ||
      (Array.isArray(row?.fieldValues?.quoteLineItems) && (row.fieldValues.quoteLineItems as unknown[]).length
        ? row.fieldValues.quoteLineItems
        : null) ||
      [];
    fromQuote.quoteLineItems = quoteLines;
    return fromQuote;
  };

  const seedDraftFromPrevious = (row: TableRow, previous?: TableRow) => {
    const source = previous || row;
    const lastRound = latestExistingRound(source);
    const last = (lastRound ? quoteForRound(source, lastRound) : null) || getDisplayQuote(source);
    const vals = quoteFieldValues(last, source);
    const saved = (Array.isArray(vals.quoteLineItems) ? vals.quoteLineItems : []) as ManualQuoteLine[];
    const keptLines = withoutRemovedLines(row.invitationId, seedQuoteLines(saved));
    persistWorkingLines(row.invitationId, keptLines);
    setManualDrafts((prev) => ({
      ...prev,
      [row.invitationId]: {
        ...vals,
        ...(prev[row.invitationId] || {}),
        quoteLineItems: withoutRemovedLines(
          row.invitationId,
          (prev[row.invitationId]?.quoteLineItems as ManualQuoteLine[]) || keptLines
        ),
        removedQuoteLineIds: prev[row.invitationId]?.removedQuoteLineIds || [],
        leadTime: vals.leadTime ?? 0,
        paymentTerms: vals.paymentTerms ?? 'Net 30',
        warranty: vals.warranty ?? '',
        deliveryTerms: vals.deliveryTerms ?? '',
      },
    }));
  };

  const openNewRoundPopup = (row: TableRow, previous?: TableRow) => {
    cancelEditExistingQuote(row.invitationId);
    seedDraftFromPrevious(row, previous);
    setQuotePopupError('');
    setPreferredTab(Number(row.round) || 1);
    setQuotePopupId(row.invitationId);
  };

  const beginNextQuoteRound = async (row: TableRow) => {
    if (row.status === 'invited' || row.status === 'sent_back') {
      openNewRoundPopup(row);
      return;
    }
    if (row.status !== 'submitted') {
      failQuote('Save the current quote before starting the next round.');
      return;
    }
    setStartingRoundId(row.invitationId);
    try {
      const res = await rfqApi.sendBack(row.invitationId, 'Next quotation round', []);
      const rows = (res.data.tableRows || []) as TableRow[];
      setTableRows(rows);
      if (res.data.config) setConfig(res.data.config as RfqConfig);
      const updated = rows.find((r) => r.invitationId === row.invitationId) || row;
      showToast(`Q${updated.round} is ready. Fill line items and save the quote.`);
      openNewRoundPopup(updated, row);
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Could not start the next round');
    } finally {
      setStartingRoundId(null);
    }
  };

  const openQuotePopup = (row: TableRow, targetRound?: number) => {
    if (!canEditQuoteAmounts) return;
    setError('');
    setQuotePopupError('');
    const invitationId = Number(row.invitationId);
    const existingRound = latestExistingRound(row);
    const wanted = targetRound && targetRound > 0 ? targetRound : existingRound || row.round || 1;
    const existingForWanted = quoteForRound(row, wanted);

    if (existingForWanted) {
      startEditExistingQuote(row, existingForWanted);
      setPreferredTab(wanted);
      setQuotePopupId(invitationId);
      return;
    }

    // Received quote with sparse quotes[] — still enter edit mode from row field values
    if (row.hasActiveQuote || existingRound > 0 || row.status === 'submitted') {
      const quote = quoteForRound(row, existingRound) || getDisplayQuote(row);
      // Prefer editing the latest received round over starting Q2+ when Edit is tapped
      if (wanted <= existingRound || quote || row.hasActiveQuote) {
        startEditExistingQuote(row, quote || undefined);
        setPreferredTab(existingRound || wanted);
        setQuotePopupId(invitationId);
        return;
      }
    }

    // After finalize, Super Admin may only edit existing quotes (not start new rounds)
    if (isFinalized && canAdminEditFinalizedQuotes) {
      failQuote('RFQ is finalized — open an existing quote round to update amount or files.');
      return;
    }

    // Q2+ tab with no quote yet → start next round / re-quote flow
    if (wanted > existingRound && (row.status === 'submitted' || row.hasActiveQuote)) {
      setPreferredTab(wanted);
      void beginNextQuoteRound(row);
      return;
    }

    if (row.status === 'invited' || row.status === 'sent_back') {
      openNewRoundPopup(row);
      return;
    }

    const quote = getDisplayQuote(row);
    const vals = quoteFieldValues(quote, row);
    const saved = (Array.isArray(vals.quoteLineItems) ? vals.quoteLineItems : []) as ManualQuoteLine[];
    persistWorkingLines(invitationId, withoutRemovedLines(invitationId, seedQuoteLines(saved)));
    setQuotePopupId(invitationId);
  };

  const handleNextRoundTab = (nextRound: number) => {
    if (isFinalized || nextRound < 1) return;
    setPreferredTab(nextRound);
    const currentMax = config?.maxRounds != null ? Number(config.maxRounds) : 0;
    if (nextRound > currentMax) {
      void saveConfig({ maxRounds: nextRound });
    }
  };

  /** Delete Q2+ only — vendors stay; higher rounds renumber. */
  const handleRemoveRound = async (round: number) => {
    if (!prId || isFinalized || round <= 1) {
      if (round <= 1) failQuote('Round Q1 cannot be deleted');
      return;
    }
    try {
      const res = await rfqApi.removeRound(Number(prId), round);
      const nextMax = Number(res.data?.maxRounds) || Math.max(1, round - 1);
      setConfig((prev) => (prev ? { ...prev, maxRounds: nextMax } : prev));
      setPreferredTab((tab) => {
        const n = Number(tab) || 1;
        if (n === round) return Math.max(1, round - 1);
        if (n > round) return Math.max(1, n - 1);
        return tab;
      });
      await loadRfq({ soft: true });
      showToast(`Round Q${round} removed. Vendors kept.`);
    } catch (err) {
      failQuote(err instanceof Error ? err.message : 'Failed to remove round');
    }
  };

  const askBeforeRequote = (row: TableRow) => {
    if (isFinalized) return;
    if (!row.canSendBack && row.status !== 'submitted') {
      failQuote('Send back is only available after a quote is submitted.');
      return;
    }
    setSendBackTarget(row);
    setError('');
  };

  const closeQuotePopup = () => {
    if (quotePopupId != null) cancelEditExistingQuote(quotePopupId);
    setQuotePopupError('');
    setQuotePopupId(null);
  };

  // Keep line-item inputs wired: seed draft whenever Edit popup opens on a received quote
  useEffect(() => {
    if (quotePopupId == null || !canEditQuoteAmounts || !canEditExistingQuote) return;
    const row = tableRows.find((r) => Number(r.invitationId) === Number(quotePopupId));
    if (!row?.hasActiveQuote) return;
    if (editingQuoteIds.has(Number(row.invitationId))) return;
    const preferred = editingRoundById[Number(row.invitationId)];
    const quote =
      (preferred ? quoteForRound(row, preferred) : null) ||
      quoteForRound(row, latestExistingRound(row)) ||
      getDisplayQuote(row);
    startEditExistingQuote(row, quote || undefined);
    // intentionally only when popup id / rows change — avoid re-seeding mid-edit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotePopupId, tableRows, canEditQuoteAmounts, canEditExistingQuote]);

  const openRecommendModal = (invitationId: number, vendorName: string) => {
    setRecommendDraft(recommendationJustification);
    setRecommendModal({ invitationId, vendorName });
    setError('');
  };

  const confirmRecommend = async () => {
    if (!recommendModal) return;
    const text = recommendDraft.trim();
    if (!text) {
      setError('Justification is required to recommend a vendor');
      return;
    }
    setRecommendedId(Number(recommendModal.invitationId));
    setRecommendationJustification(text);
    setRecommendModal(null);
    setError('');
    try {
      await saveConfig({
        recommendedInvitationId: Number(recommendModal.invitationId),
        recommendationJustification: text,
      });
      showToast(`Recommended ${recommendModal.vendorName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save recommendation');
    }
  };

  const scopeBillingSection =
    showScmBilling && pr ? (
      <div className="mb-5 space-y-5">
        <div id="rfe-scope" className="rfe-sec rfe-anchor">
          <div className="rfe-sec-h">
            <div className="rfe-sec-t">
              <span className="rfe-sec-ic">
                <i className="ri-file-list-3-line"></i>
              </span>
              <div>
                <h2>Scope of work and payment terms</h2>
                <p>Both are needed before you send this for approval.</p>
              </div>
            </div>
          </div>
          <div className="rfe-sec-b grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div>
              <label htmlFor="rfe-scope-text" className="rfe-label">
                Scope of work <span className="text-rose-600">*</span>
              </label>
              <textarea
                id="rfe-scope-text"
                value={scopeOfWork}
                onChange={(e) => setScopeOfWork(e.target.value)}
                disabled={isFinalized && !adminEdit}
                rows={6}
                placeholder="Describe the work, what the vendor must deliver, and any technical needs"
                className="rfe-area"
              />
            </div>
            <div>
              <label htmlFor="rfe-pay-text" className="rfe-label">
                Payment terms <span className="text-rose-600">*</span>
              </label>
              <textarea
                id="rfe-pay-text"
                value={billing.paymentTerms}
                onChange={(e) => setBilling((prev) => ({ ...prev, paymentTerms: e.target.value }))}
                disabled={isFinalized && !adminEdit}
                rows={4}
                placeholder="Example: Advance 30%, balance on delivery"
                className="rfe-area"
              />
              {!(isFinalized && !adminEdit) && (
                <div className="rfe-chips" role="group" aria-label="Quick payment terms">
                  {PR_PAYMENT_TERM_OPTIONS.slice(0, 4).map((term) => (
                    <button
                      key={term}
                      type="button"
                      aria-pressed={billing.paymentTerms.trim() === term}
                      className={`rfe-chip ${billing.paymentTerms.trim() === term ? 'on' : ''}`}
                      onClick={() => setBilling((prev) => ({ ...prev, paymentTerms: term }))}
                    >
                      {term}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        <PrBillingDeliverySection
          value={billing}
          selectedEntity={selectedEntity}
          billingLocations={billingLocations}
          disabled={isFinalized && !adminEdit}
          hidePaymentTerms
          hint="For Standard + Own vendor, fill billing and delivery here (not on Create PR)."
          onChange={(patch) => {
            setBilling((prev) => ({ ...prev, ...patch }));
          }}
        />
      </div>
    ) : null;

  const view: 'vendors' | 'quotes' | 'compare' =
    mode === 'preview' ? 'compare' : entryStep ?? (hasInvitations ? 'quotes' : 'vendors');

  const goTo = (next: 'vendors' | 'quotes' | 'compare') => {
    setError('');
    if (next === 'compare') setMode('preview');
    else {
      setMode('entry');
      setEntryStep(next);
    }
    window.setTimeout(
      () => document.getElementById('rff-top')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      40
    );
  };

  const pickedVendors = draftRows.filter((row) => row.vendorId);
  const vendorSlot = draftRows.find((row) => !row.vendorId);

  /** A file dropped on a vendor card opens that vendor's quote with the file already attached. */
  const handleQuoteFiles = (row: TableRow, round: number, files: File[]) => {
    const allowed = files.filter((file) => /\.(pdf|png|jpe?g|webp|docx?|xlsx?)$/i.test(file.name));
    if (!allowed.length) {
      setError('This file type is not supported. Use PDF, photo, Word or Excel.');
      return;
    }
    if (allowed.some((file) => file.size > 10 * 1024 * 1024)) {
      setError('Each quotation file must be under 10MB.');
      return;
    }
    openQuotePopup(row, round);
    setManualFiles((prev) => ({ ...prev, [row.invitationId]: allowed }));
  };

  const winnerReady = Boolean(recommendedRow && (recommendedRow.hasActiveQuote || isFinalized));
  const flowSteps = [
    {
      key: 'vendors' as const,
      icon: 'ri-store-2-line',
      title: 'Add vendors',
      note: tableRows.length
        ? `${tableRows.length} vendor${tableRows.length === 1 ? '' : 's'} added`
        : 'Search or onboard',
      done: tableRows.length > 0,
    },
    {
      key: 'quotes' as const,
      icon: 'ri-file-upload-line',
      title: 'Upload quotations',
      note: tableRows.length ? `${quotedCount} of ${tableRows.length} received` : 'File and price',
      done: tableRows.length > 0 && (isFinalized || quotedCount === tableRows.length),
    },
    {
      key: 'compare' as const,
      icon: 'ri-trophy-line',
      title: 'Compare and select winner',
      note: winnerReady && recommendedRow ? recommendedRow.vendorName : 'See prices side by side',
      done: winnerReady,
    },
  ];

  return (
    <DashboardLayout>
      {toast && (
        <div
          className={`fixed top-4 right-4 z-[80] max-w-sm px-4 py-3 text-sm font-medium rounded-lg shadow-lg ${
            toast.type === 'err' ? 'bg-red-600 text-white' : 'bg-emerald-600 text-white'
          }`}
        >
          {toast.msg}
        </div>
      )}

      <div className="tasks-fx min-h-full font-sans text-[#0F172A]">
      <section className="tfx-hero tfx-hero--plain rfe-hero">
        <div className="tfx-bubbles" aria-hidden="true">
          <i /><i /><i /><i /><i /><i /><i />
        </div>
        <div className="tfx-hero-content">
          <Link to={listPath} className="rfe-back" title="Back to list" aria-label="Back to list">
            <i className="ri-arrow-left-line"></i>
          </Link>
          <div className="min-w-0">
            <div className="tfx-hi flex-wrap">
              {pr?.prNumber || 'Purchase request'}
              {rfqBundle && rfqBundle.members.length > 1 ? (
                <span className="mfx-badge teal">Combined · {rfqBundle.members.length} PRs</span>
              ) : null}
              {isScm && config?.requesterSubmittedAt && !config?.finalizedAt && (
                <span className="mfx-badge orange">SCM final check</span>
              )}
            </div>
            <h1>
              <span className="tfx-shimmer">{pr?.title || (isScm ? 'SCM RFQ entry' : 'Collect vendor quotes')}</span>
            </h1>
          </div>
        </div>
      </section>

      <div className="rfe-body rff">
      <div id="rff-top" className="rff-top rfe-anchor">
        <nav className="rff-steps" aria-label="RFQ steps">
          {flowSteps.map((step) => (
            <button
              key={step.key}
              type="button"
              onClick={() => goTo(step.key)}
              aria-current={view === step.key ? 'step' : undefined}
              className={`rff-step ${step.done ? 'done' : ''} ${view === step.key ? 'on' : ''}`}
            >
              <span className="rff-step-n">
                <i className={step.done && view !== step.key ? 'ri-check-line' : step.icon} aria-hidden></i>
              </span>
              <span>
                <b>{step.title}</b>
                <small>{step.note}</small>
              </span>
            </button>
          ))}
        </nav>
      </div>

      <div className="mt-3 space-y-3">
        {error && (
          <div className="rfe-note red" role="alert">
            <i className="ri-error-warning-line"></i>
            <span>{error}</span>
          </div>
        )}
        {softSaveHint && (adminEdit || !isFinalized) && (
          <div className="rfe-note green">
            <i className="ri-checkbox-circle-line"></i>
            <span>{softSaveHint}</span>
          </div>
        )}
      </div>

      {!isFinalized && config?.sendBackRemarks && (
        <div className="rfe-note orange">
          <i className="ri-arrow-go-back-line"></i>
          <div>
            <p className="font-semibold">Sent back — action required</p>
            <p className="whitespace-pre-wrap">{config.sendBackRemarks}</p>
          </div>
        </div>
      )}
      {isFinalized && (
        <div className="rfe-note green">
          <i className="ri-checkbox-circle-line"></i>
          <div>
            {config?.finalizedAt
              ? isScm
                ? 'RFQ finalized. This task is on SCM Dashboard → RFQ Approval (or Create PO for own vendor).'
                : 'RFQ finalized. Task completed.'
              : 'RFQ submitted for HOD vendor final → L2 → CFO approval. Task completed.'}
            {canAdminEditFinalizedQuotes ? (
              <span className="mt-1 block font-medium text-[#0b5361]">
                Super Admin: you can still Edit existing quotes to update amounts and quotation files.
              </span>
            ) : null}
          </div>
        </div>
      )}

      <div className="rff-head">
        <div>
          <h2>
            {view === 'vendors'
              ? isFinalized
                ? 'Vendors and items'
                : 'Who should quote for this?'
              : view === 'quotes'
                ? isFinalized
                  ? 'Quotations received'
                  : 'Upload each vendor’s quotation'
                : isFinalized
                  ? 'How the vendors compared'
                  : 'Compare prices and select the winner'}
          </h2>
          <p>
            {view === 'vendors'
              ? isFinalized
                ? 'Vendors invited to this RFQ.'
                : 'Pick vendors from your list, or onboard a new one.'
              : view === 'quotes'
                ? isFinalized
                  ? 'The price and file from each vendor.'
                  : 'Drop the quotation file on the vendor’s card and fill the price.'
                : 'Vendors are in order of price. The lowest price in each row is marked green.'}
          </p>
        </div>
        <div className="rff-tools">
          {prId && !isFinalized && (
            <button type="button" onClick={() => setEditPrOpen(true)} className="tfx-btn sm secondary">
              <i className="ri-edit-line"></i>
              Edit PR
            </button>
          )}
          {canPrStepSendBack && (
            <button
              type="button"
              onClick={() => setShowPrStepSendBack(true)}
              className="tfx-btn sm mfx-warn"
              title="Send this PR back to a previous workflow step"
            >
              <i className="ri-arrow-go-back-line"></i>
              Send Back
            </button>
          )}
          {(adminEdit || !isFinalized) && (
            <button
              type="button"
              onClick={() => void (adminEdit ? handleAdminSave() : handleSaveDraft())}
              disabled={savingDraft || submitting || loading}
              title={!adminEdit && isDirty ? 'You have changes that are not saved yet' : undefined}
              className={`tfx-btn sm ${adminEdit ? 'primary' : isDirty ? 'rfe-dirty' : 'secondary'}`}
            >
              <i className="ri-save-line"></i>
              {savingDraft ? 'Saving…' : adminEdit ? 'Save' : 'Save Draft'}
            </button>
          )}
        </div>
      </div>

      {/* Hidden, not removed, on the other steps — unsaved typing in these forms must survive the switch */}
      <div className={view === 'vendors' ? undefined : 'hidden'}>
      <RfqBundleMembersPanel
        bundle={rfqBundle}
        currentPrId={prId ? Number(prId) : null}
        variant="entry"
        className="mb-5"
      />

      {prId && pr && isNewJoinersLaptopPr && (
        <div className="rfe-sec mb-5 min-w-0 overflow-hidden p-4 sm:p-5">
      {isNewJoinersLaptopPr ? (
        <div className="mb-4 min-w-0 space-y-4">
          <NewJoinersRfqPanel
            prId={Number(prId)}
            joiners={Array.isArray(pr.joinerDetails) ? pr.joinerDetails : []}
            readOnly={Boolean(isFinalized)}
            onSaved={(payload) => {
              setPr((prev) =>
                prev
                  ? {
                      ...prev,
                      joinerDetails: payload.joinerDetails,
                      ...(Array.isArray(payload.lineItems)
                        ? { lineItems: payload.lineItems as typeof prev.lineItems }
                        : {}),
                    }
                  : prev
              );
              // Drop draft quote lines so the quote editor reseeds from new laptop PR lines
              setManualDrafts((prev) => {
                const next: Record<number, Record<string, unknown>> = {};
                for (const [key, draft] of Object.entries(prev)) {
                  if (!draft || typeof draft !== 'object') continue;
                  const {
                    quoteLineItems: _qli,
                    removedQuoteLineIds: _rm,
                    lineItemsTotal: _lit,
                    ...rest
                  } = draft as Record<string, unknown>;
                  next[Number(key)] = rest;
                }
                return next;
              });
              setComparison(null);
              setMode('entry');
              void loadRfq({ soft: true }).then(() => {
                showToast(
                  'Laptop line items synced — upload quotation files, fill line prices, then Compare prices'
                );
              });
            }}
          />
          <div className="rounded-xl border border-slate-200 bg-slate-50/60 overflow-hidden">
            <div className="border-b border-slate-200 bg-white px-4 py-3 flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">RFQ laptop line items</h3>
                <p className="mt-1 text-xs text-slate-500">
                  Edit <strong>Item</strong> and <strong>Category</strong>, then save — same lines
                  appear in vendor quotes / Compare prices.
                </p>
              </div>
              {!isFinalized && prLineItems.length ? (
                <button
                  type="button"
                  disabled={savingLineEdits}
                  onClick={() => void saveLineItemEdits()}
                  className="rounded-lg bg-[#0f6b7a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0b5361] disabled:opacity-60"
                >
                  {savingLineEdits ? 'Saving…' : 'Save item & category'}
                </button>
              ) : null}
            </div>
            {prLineItems.length ? (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-xs">
                  <thead className="bg-slate-100 text-slate-600">
                    <tr>
                      <th className="px-3 py-2 font-semibold">#</th>
                      <th className="px-3 py-2 font-semibold min-w-[10rem]">Item</th>
                      <th className="px-3 py-2 font-semibold min-w-[9rem]">Category</th>
                      <th className="px-3 py-2 font-semibold text-center">Qty</th>
                      <th className="px-3 py-2 font-semibold text-right">Est. unit (₹)</th>
                      <th className="px-3 py-2 font-semibold text-right">Total (₹)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {prLineItems.map((li, idx) => {
                      const edit = lineEdits[String(li.id)] || {
                        itemName: String(li.itemName || li.description || li.item || ''),
                        category: String(li.category || ''),
                      };
                      return (
                        <tr key={String(li.id)} className="border-t border-slate-100 bg-white">
                          <td className="px-3 py-2 text-slate-400">{idx + 1}</td>
                          <td className="px-3 py-2">
                            {isFinalized ? (
                              <span className="font-medium text-slate-900">
                                {edit.itemName || 'Laptop'}
                              </span>
                            ) : (
                              <input
                                type="text"
                                className="w-full min-w-[9rem] rounded-md border border-slate-200 px-2 py-1.5 text-xs font-medium text-slate-900 focus:border-[#0f6b7a] focus:outline-none focus:ring-1 focus:ring-[#0f6b7a]"
                                value={edit.itemName}
                                placeholder="e.g. Laptop"
                                onChange={(e) =>
                                  setLineEdits((prev) => ({
                                    ...prev,
                                    [String(li.id)]: {
                                      ...edit,
                                      itemName: e.target.value,
                                    },
                                  }))
                                }
                              />
                            )}
                          </td>
                          <td className="px-3 py-2">
                            {isFinalized ? (
                              <span className="text-slate-600">{edit.category || '—'}</span>
                            ) : (
                              <input
                                type="text"
                                list={`rfq-line-cat-${li.id}`}
                                className="w-full min-w-[8rem] rounded-md border border-slate-200 px-2 py-1.5 text-xs text-slate-800 focus:border-[#0f6b7a] focus:outline-none focus:ring-1 focus:ring-[#0f6b7a]"
                                value={edit.category}
                                placeholder="e.g. IT Hardware"
                                onChange={(e) =>
                                  setLineEdits((prev) => ({
                                    ...prev,
                                    [String(li.id)]: {
                                      ...edit,
                                      category: e.target.value,
                                    },
                                  }))
                                }
                              />
                            )}
                            <datalist id={`rfq-line-cat-${li.id}`}>
                              {categoryOptions.map((c) => (
                                <option key={c} value={c} />
                              ))}
                            </datalist>
                          </td>
                          <td className="px-3 py-2 text-center">
                            {Number(li.quantity) || 0} {li.uom || li.unit || 'Nos'}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {(Number(li.unitCost) || 0).toLocaleString('en-IN')}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums font-medium">
                            {(Number(li.total) || 0).toLocaleString('en-IN')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="px-4 py-3 text-xs text-amber-800">
                No laptop purchase lines yet. Mark joiners as New purchase and save above — then
                upload quotations and compare like a normal RFQ.
              </p>
            )}
          </div>
        </div>
      ) : null}
        </div>
      )}

      {!isNewJoinersLaptopPr ? scopeBillingSection : null}
      </div>

      {loading ? (
        <div className="rfe-sec rfe-empty" role="status">
          <i className="ri-loader-4-line animate-spin"></i>
          <h3>Loading this RFQ…</h3>
        </div>
      ) : (
        <div className="space-y-4 pb-4">
          {view === 'vendors' && (
            <div className="rff-two">
              {isFinalized ? (
                <div className="rff-pick">
                  <h3>Vendors are locked</h3>
                  <p className="mt-2 text-sm text-[#4a5866]">This RFQ is already submitted, so vendors cannot be changed.</p>
                </div>
              ) : (
                <div className="rff-pick">
                  <h3>1. Find the vendor</h3>
                  <div className="rff-search">
                    {vendorSlot && (
                      <VendorSearchSelect
                        key={vendorSlot.key}
                        vendors={vendorCatalog}
                        value={vendorSlot.vendorId}
                        takenNames={invitedVendorNames}
                        takenIds={new Set(pickedVendors.map((row) => row.vendorId))}
                        onChange={(vendorId) => updateDraftVendor(vendorSlot.key, vendorId)}
                        placeholder="Type name, vendor code, or email"
                      />
                    )}
                    <button
                      type="button"
                      className="tfx-btn secondary"
                      onClick={() => vendorSlot && setAddVendorRowKey(vendorSlot.key)}
                    >
                      <i className="ri-user-add-line"></i>
                      Onboard new vendor
                    </button>
                  </div>

                  {pickedVendors.length > 0 && (
                    <div className="rff-chosen" aria-label="Picked vendors">
                      {pickedVendors.map((row) => (
                        <span key={row.key}>
                          <span className="min-w-0">
                            <b>{row.vendorName}</b>
                            <small>{row.vendorEmail || 'No email on file'}</small>
                          </span>
                          <button
                            type="button"
                            aria-label={`Unselect ${row.vendorName}`}
                            onClick={() =>
                              setDraftRows((rows) => {
                                const next = rows.filter((x) => x.key !== row.key);
                                return next.some((x) => !x.vendorId) ? next : [...next, newDraftRow()];
                              })
                            }
                          >
                            <i className="ri-close-line"></i>
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <h3 className="mt-7">2. How will you get the quotation?</h3>
                  <div className="rff-ways">
                    <button
                      type="button"
                      onClick={handleAddManualEntry}
                      disabled={sendingMail || addingManual || pickedVendors.length === 0}
                      className="rfe-way"
                    >
                      <i className="ri-file-upload-line"></i>
                      <span>
                        <b>{addingManual ? 'Adding…' : 'I have the quotation'}</b>
                        <small>Upload the file and type the price in the next step.</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={handleSendMail}
                      disabled={sendingMail || addingManual || pickedVendors.length === 0}
                      className="rfe-way orange"
                    >
                      <i className="ri-mail-send-line"></i>
                      <span>
                        <b>{sendingMail ? 'Sending…' : 'Email the vendor'}</b>
                        <small>They open a link and fill their own price.</small>
                      </span>
                    </button>
                    <button type="button" onClick={() => openRfqChat()} className="rfe-way violet">
                      <i className="ri-robot-2-line"></i>
                      <span>
                        <b>Upload with AI</b>
                        <small>A chat helps you add the vendor, file and price.</small>
                      </span>
                    </button>
                  </div>
                  {pickedVendors.length === 0 && (
                    <p className="mt-3 text-[13.5px] text-[#5f6b79]">
                      Find a vendor first to use the first two options.
                    </p>
                  )}
                </div>
              )}

              <aside className="rff-side">
                {tableRows.length > 0 && (
                  <section>
                    <h3>Added vendors ({tableRows.length})</h3>
                    <ul>
                      {tableRows.map((row) => (
                        <li key={row.id}>
                          <span className="rfe-av" aria-hidden>{vendorInitials(row.vendorName)}</span>
                          <div>
                            <b>{row.vendorName}</b>
                            <small>
                              {row.hasActiveQuote || isFinalized
                                ? 'Quotation received'
                                : row.inviteMode === 'manual'
                                  ? 'Quotation needed'
                                  : 'Waiting for vendor reply'}
                            </small>
                          </div>
                          {!isFinalized && (
                            <button
                              type="button"
                              className="rff-x"
                              disabled={removingId === row.invitationId}
                              onClick={() => void handleRemoveVendor(row)}
                              aria-label={`Remove ${row.vendorName}`}
                              title="Remove this vendor and all of their quotes"
                            >
                              <i className="ri-delete-bin-line"></i>
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {!isNewJoinersLaptopPr && prLineItems.length > 0 && (
                  <section>
                    <h3>What you are buying</h3>
                    <ul>
                      {prLineItems.map((li) => (
                        <li key={String(li.id)}>
                          <div>
                            <b>{li.description || li.itemName || li.item}</b>
                            {li.category ? <small>{li.category}</small> : null}
                          </div>
                          <span className="rff-qty">
                            {Number(li.quantity) || 0} {li.uom || li.unit || 'Nos'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {prId && pr && (
                  <section>
                    <PrDocumentsPanel prId={Number(pr.id || prId)} attachments={pr.attachments} compact />
                  </section>
                )}
              </aside>
            </div>
          )}

          {!hasInvitations && view === 'quotes' && (
            <div className="rfe-sec rfe-empty">
              <i className="ri-store-2-line"></i>
              <h3>Add a vendor first</h3>
              <p>Quotations are uploaded on the vendor’s card.</p>
              <button type="button" className="tfx-btn primary" onClick={() => goTo('vendors')}>
                <i className="ri-add-line"></i>
                Add vendors
              </button>
            </div>
          )}

          {!hasInvitations && mode === 'preview' && (
            <div className="rfe-sec rfe-empty">
              <i className="ri-scales-3-line"></i>
              <h3>Nothing to compare yet</h3>
              <p>Add at least one vendor and fill their price. The comparison will show here.</p>
              {!isFinalized && (
                <button type="button" className="tfx-btn primary" onClick={() => goTo('vendors')}>
                  <i className="ri-add-line"></i>
                  Add vendors
                </button>
              )}
            </div>
          )}

          {hasInvitations && mode === 'preview' && (
            <div>
              {recommendedRow && (
                <div className="rff-win">
                  <i className="ri-trophy-fill" aria-hidden></i>
                  <div>
                    <b>Winner: {recommendedRow.vendorName}</b>
                    <p>{recommendationJustification || 'Add the reason for this choice.'}</p>
                  </div>
                  {!isFinalized && (
                    <button
                      type="button"
                      className="tfx-btn sm"
                      onClick={() => openRecommendModal(recommendedRow.invitationId, recommendedRow.vendorName)}
                    >
                      <i className="ri-edit-line"></i>
                      Change reason
                    </button>
                  )}
                </div>
              )}
              {comparisonLoading ? (
                <div className="rfe-sec rfe-empty" role="status">
                  <i className="ri-loader-4-line animate-spin"></i>
                  <h3>Loading comparison…</h3>
                </div>
              ) : comparisonForView ? (
                <>
                  {quotedCount > 0 || isFinalized ? (
                    <VendorComparisonMatrix
                      layout="board"
                      data={comparisonForView}
                      selectedVendorId={recommendedId}
                      onChooseVendor={
                        isFinalized ? undefined : (id, vendorName) => openRecommendModal(id, vendorName)
                      }
                      onPreviewFile={(submissionId, _vendorName, fileName) => {
                        void openFilePreview(submissionId, fileName);
                      }}
                    />
                  ) : (
                    <div className="rfe-sec rfe-empty">
                      <i className="ri-file-upload-line"></i>
                      <h3>No quotations to compare yet</h3>
                      <p>Upload at least one vendor’s quotation and price.</p>
                      <button type="button" className="tfx-btn primary" onClick={() => goTo('quotes')}>
                        Upload quotations
                      </button>
                    </div>
                  )}
                  {(quotedCount > 0 || isFinalized) && (
                    <div className="rff-more">
                      <button
                        type="button"
                        className="tfx-btn sm secondary"
                        aria-expanded={showStatement}
                        onClick={() => setShowStatement((v) => !v)}
                      >
                        <i className={showStatement ? 'ri-arrow-up-s-line' : 'ri-file-list-3-line'}></i>
                        {showStatement ? 'Hide full statement' : 'Full statement, all rounds and PDF'}
                      </button>
                    </div>
                  )}
                  {showStatement &&
                    (isScm && (comparisonForView.pr?.prFlow || 'standard') !== 'functional' ? (
                      <ManagerRfqQuoteSummary
                        data={comparisonForView}
                        onPreviewFile={(submissionId, _vendorName, fileName) => {
                          void openFilePreview(submissionId, fileName);
                        }}
                      />
                    ) : (
                      <VendorComparisonMatrix
                        data={comparisonForView}
                        selectedVendorId={recommendedId}
                        onPreviewFile={(submissionId, _vendorName, fileName) => {
                          void openFilePreview(submissionId, fileName);
                        }}
                      />
                    ))}
                </>
              ) : (
                <div className="bg-white border border-amber-200 rounded-xl p-6 text-sm text-amber-800">
                  Comparison could not be loaded. Refresh the page to try again.
                </div>
              )}
            </div>
          )}

          {hasInvitations && view === 'quotes' && (
            <div>
              <RfqQuoteCards
                rows={displayTableRows}
                currency={pr?.currency}
                winnerId={recommendedId}
                isFinalized={isFinalized}
                allowEditWhenFinalized={canAdminEditFinalizedQuotes}
                removingId={removingId}
                resendingId={resendingId}
                preferredRound={preferredTab}
                maxRounds={config?.maxRounds ?? null}
                onEdit={(row, targetRound) => openQuotePopup(row as TableRow, targetRound)}
                onUpload={(row, round, files) => handleQuoteFiles(row as TableRow, round, files)}
                onAddVendor={() => goTo('vendors')}
                onSelectWinner={(row) =>
                  row.hasActiveQuote && openRecommendModal(row.invitationId, row.vendorName)
                }
                onRemove={(row) => handleRemoveVendor(row as TableRow)}
                onResend={(row) => handleResendMail(row as TableRow)}
                onRequote={(row) => askBeforeRequote(row as TableRow)}
                onNextRound={handleNextRoundTab}
                onRemoveRound={(round) => void handleRemoveRound(round)}
                onViewFile={(row) => {
                  const extraId = Number(row.quotationExtraFileId) || 0;
                  const submissionId =
                    Number(row.quotationSubmissionId) ||
                    Number(row.submissionId) ||
                    0;
                  const fileName = row.quotationFileName || 'quotation';
                  if (extraId) {
                    void openFilePreview(submissionId, fileName, extraId);
                    return;
                  }
                  if (!submissionId) {
                    failQuote('No saved quotation file to preview. Open Edit and re-upload if needed.');
                    return;
                  }
                  void openFilePreview(submissionId, fileName);
                }}
              />

              {tableRows.filter((row) => Number(row.invitationId) === Number(quotePopupId)).map((row) => {
                  const quote = getDisplayQuote(row, editingRoundById[row.invitationId]);
                  const vals = quoteFieldValues(quote, row);
                  const submissionId = quote?.submissionId || row.submissionId;
                  const isManualRow = row.inviteMode === 'manual';
                  const isEmailRow = row.inviteMode !== 'manual';
                  const awaitingManualEntry =
                    !row.hasActiveQuote &&
                    (row.status === 'invited' || row.status === 'sent_back' || isManualRow);
                  const isEditingExisting = editingQuoteIds.has(Number(row.invitationId));
                  // Match Save changes: received quotes stay editable in this popup
                  const quoteFieldsEditable =
                    mode === 'entry' &&
                    canEditQuoteAmounts &&
                    (awaitingManualEntry
                      ? !isFinalized
                      : canEditExistingQuote &&
                        (isEditingExisting || Boolean(row.hasActiveQuote)));
                  const awaitingVendorEmail =
                    isEmailRow &&
                    !row.hasActiveQuote &&
                    (row.status === 'invited' || row.status === 'sent_back');
                  const isRecommended =
                    Number(recommendedId) === Number(row.invitationId) || Boolean(row.isRecommended);
                  const statusLabel = awaitingManualEntry
                    ? 'Your turn — type quote'
                    : awaitingVendorEmail && !quoteFieldsEditable
                      ? row.status === 'sent_back'
                        ? 'Waiting for new quote'
                        : 'Waiting for vendor email'
                      : row.hasActiveQuote
                        ? 'Quote received'
                        : row.status;

                  return (
                    <div key={row.id} className="!m-0 fixed inset-0 z-50 flex items-center justify-center bg-[#06303a]/55 p-3 sm:p-4">
                      <div className="rfe-modal max-w-5xl" role="dialog" aria-modal="true" aria-label={`Quote from ${row.vendorName}`}>
                      <div className="rfe-modal-h">
                          <div className="min-w-0 flex-1 basis-[280px]">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3>{row.vendorName}</h3>
                              <span
                                className={`mfx-badge ${
                                  awaitingManualEntry || awaitingVendorEmail
                                    ? 'orange'
                                    : row.hasActiveQuote
                                      ? 'green'
                                      : ''
                                }`}
                              >
                                {statusLabel}
                              </span>
                              {isRecommended && <span className="mfx-badge teal">Your choice</span>}
                            </div>
                            <p>
                              {savedQuoteFilesFor(row, quote).length || localFilesFor(row.invitationId).length
                                ? 'Update the prices, or add and remove quotation files.'
                                : 'Upload the quotation file, then fill the price. Both are required.'}
                            </p>
                          </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {awaitingManualEntry && (
                            <button
                              type="button"
                              onClick={() => handleSaveManualEntry(row)}
                              disabled={savingManualId === row.invitationId || startingRoundId === row.invitationId}
                              className="tfx-btn sm primary"
                            >
                              {savingManualId === row.invitationId ? 'Saving...' : 'Save quote + file'}
                            </button>
                          )}
                          {canEditQuoteAmounts &&
                            (isEditingExisting || (row.hasActiveQuote && canEditExistingQuote)) &&
                            !awaitingManualEntry && (
                            <button
                              type="button"
                              onClick={() => void handleSaveExistingQuote(row)}
                              disabled={savingManualId === row.invitationId}
                              className="tfx-btn sm primary"
                            >
                              {savingManualId === row.invitationId ? 'Saving…' : 'Save changes'}
                            </button>
                          )}
                            <button
                              type="button"
                            onClick={closeQuotePopup}
                            className="tfx-btn sm secondary"
                            >
                            Close
                            </button>
                        </div>
                      </div>

                      <div className="flex-1 min-h-0 overflow-y-auto p-5 pb-24 sm:p-6 space-y-6">
                        {quotePopupError && (
                          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                            {quotePopupError}
                          </div>
                        )}
                        {awaitingVendorEmail && (
                          <div className="rounded-lg border border-dashed border-amber-200 bg-amber-50/40 px-4 py-3">
                            <p className="text-sm font-medium text-amber-800">
                              Vendor email was sent. You can still type this round here and save it.
                            </p>
                          </div>
                        )}
                        <>
                            <div>
                              <p className="rfe-modal-h3">
                                <i className="ri-attachment-2" />
                                Quotation files{' '}
                                {savedQuoteFilesFor(row, quote).length || localFilesFor(row.invitationId).length
                                  ? null
                                  : <span className="text-red-500">*</span>}
                              </p>
                              {(() => {
                                const saved = savedQuoteFilesFor(row, quote);
                                const locals = localFilesFor(row.invitationId);
                                const hasAny = saved.length + locals.length > 0;
                                return (
                                  <>
                              {saved.map((sf, idx) => (
                                <span
                                  key={`saved-${sf.id || sf.fileName}-${idx}`}
                                  className="mb-2 mr-2 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-gray-200 bg-white text-sm font-medium text-[#0b5361]"
                                >
                                  <i className="ri-file-look-line" />
                                  <span className="truncate max-w-[220px]">{sf.fileName}</span>
                                  <button
                                    type="button"
                                    className="text-xs text-gray-500 hover:text-[#0b5361]"
                                    onClick={() => {
                                      if (sf.id) void openFilePreview(quote?.submissionId || 0, sf.fileName, sf.id);
                                      else if (quote?.submissionId) void openFilePreview(quote.submissionId, sf.fileName);
                                    }}
                                  >
                                    Preview
                                  </button>
                                  {quoteFieldsEditable ? (
                                    <button
                                      type="button"
                                      title="Remove file"
                                      className="ml-1 text-gray-400 hover:text-red-600"
                                      onClick={() => removeSavedQuoteFile(row.invitationId, sf)}
                                    >
                                      <i className="ri-close-line" />
                                    </button>
                                  ) : null}
                                </span>
                              ))}
                              {locals.map((lf, idx) => (
                                <span
                                  key={`local-${lf.name}-${idx}`}
                                  className="mb-2 mr-2 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-[#a9dbe2] bg-[#e6f6f8] text-sm font-medium text-[#0b5361]"
                                >
                                  {lf.name}
                                  <button
                                    type="button"
                                    className="text-gray-400 hover:text-red-600"
                                    onClick={() =>
                                      setManualFiles((prev) => ({
                                        ...prev,
                                        [row.invitationId]: (prev[row.invitationId] || []).filter((_, i) => i !== idx),
                                      }))
                                    }
                                  >
                                    <i className="ri-close-line" />
                                  </button>
                                </span>
                              ))}
                              {quoteFieldsEditable ? (
                                <label
                                  className={`flex flex-wrap items-center gap-3 px-4 py-3.5 border-2 border-dashed rounded-xl cursor-pointer ${
                                    hasAny
                                      ? 'border-[#5cc3cf] bg-[#e6f6f8]/40 hover:bg-[#e6f6f8]'
                                      : 'border-red-200 bg-red-50/40 hover:bg-red-50/70'
                                  }`}
                                >
                                  <i className={`text-xl shrink-0 ${hasAny ? 'ri-upload-2-line text-[#0b5361]' : 'ri-upload-cloud-2-line text-red-500'}`} />
                                  <div className="min-w-0 flex-1">
                                    <p className={`text-sm font-semibold ${hasAny ? 'text-[#0b5361]' : 'text-red-700'}`}>
                                      {hasAny ? 'Add more quotation files' : 'Upload quotation files (required)'}
                                    </p>
                                    <p className="text-xs text-gray-600 mt-0.5">
                                      PDF, Word, Excel, or photo · multiple files · max 10MB each
                                    </p>
                                  </div>
                                  <input
                                    type="file"
                                    multiple
                                    accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx"
                                    className="max-w-full cursor-pointer text-[13px] text-[#4a5866] file:mr-3 file:h-9 file:cursor-pointer file:rounded-[10px] file:border-0 file:bg-[#0f6b7a] file:px-4 file:text-[13px] file:font-semibold file:text-white hover:file:bg-[#0b5361]"
                                    onChange={(e) => {
                                      const picked = Array.from(e.target.files || []);
                                      e.target.value = '';
                                      if (!picked.length) return;
                                      setManualFiles((prev) => ({
                                        ...prev,
                                        [row.invitationId]: [...(prev[row.invitationId] || []), ...picked],
                                      }));
                                    }}
                                  />
                                </label>
                              ) : !hasAny ? (
                                <p className="text-sm text-red-600">No quotation file uploaded.</p>
                              ) : null}
                                  </>
                                );
                              })()}
                      </div>

                            {(() => {
                              const savedLines = (Array.isArray(vals.quoteLineItems)
                                ? vals.quoteLineItems
                                : []) as ManualQuoteLine[];
                              const displayLines = quoteFieldsEditable
                                ? getWorkingLines(row.invitationId, savedLines)
                                : seedQuoteLines(savedLines);
                              const inputClass =
                                'w-full min-w-[4.5rem] h-10 box-border px-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none';
                              return (
                              <div>
                                <div className="flex items-center justify-between gap-3 mb-3">
                                  <p className="rfe-modal-h3 !mb-0">
                                    <i className="ri-list-unordered" />
                                    Line items <span className="text-red-500">*</span>
                                  </p>
                                  {quoteFieldsEditable && (
                                    <button
                                      type="button"
                                      onClick={() => addExtraQuoteLine(row.invitationId)}
                                      className="text-sm font-semibold text-[#0b5361] inline-flex items-center gap-1"
                                    >
                                      <i className="ri-add-line" />
                                      Add another line item
                                    </button>
                                  )}
                          </div>
                                <div className="overflow-x-auto rounded-2xl border border-[#deeaee]">
                                  <table className="w-full min-w-[760px] text-sm">
                                    <thead className="bg-[#e6f6f8]/70">
                                      <tr>
                                        <th className="px-4 py-3 text-left text-[13px] font-semibold text-[#0b5361]">
                                          Item
                                        </th>
                                        <th className="px-4 py-3 text-center text-[13px] font-semibold text-[#0b5361] w-24">
                                          Qty
                                        </th>
                                        <th className="px-4 py-3 text-right text-[13px] font-semibold text-[#0b5361] w-36">
                                          Quoted unit (₹)
                                        </th>
                                        <th className="px-4 py-3 text-center text-[13px] font-semibold text-[#0b5361] w-24">
                                          GST %
                                        </th>
                                        <th className="px-4 py-3 text-right text-[13px] font-semibold text-[#0b5361] w-32">
                                          Line total
                                        </th>
                                        {quoteFieldsEditable && (
                                          <th className="px-3 py-3 w-12" />
                                        )}
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {displayLines.length === 0 ? (
                                        <tr>
                                          <td colSpan={quoteFieldsEditable ? 6 : 5} className="px-4 py-6 text-center text-sm text-gray-500">
                                            No line items yet. Tap Add another line item.
                                          </td>
                                        </tr>
                                      ) : (
                                      displayLines.map((li) => {
                                        const lineId = String(li.lineItemId);
                                        const prItem = prLineItems.find((p) => String(p.id) === lineId);
                                        const editable = quoteFieldsEditable;
                                        const unitPrice = editable
                                          ? getManualLineUnitPrice(row.invitationId, lineId)
                                          : Number(li.quotedUnitPrice) || 0;
                                        const qty = editable
                                          ? getManualLineQty(row.invitationId, lineId, Number(li.quantity) || 0)
                                          : Number(li.quantity) || 0;
                                        const gst = editable
                                          ? getManualLineGst(row.invitationId, lineId, Number(li.gstPercent) || 18)
                                          : Number(li.gstPercent) || 0;
                                        const lineTotal = lineQuotedTotal({
                                          quantity: Number(qty) || 0,
                                          quotedUnitPrice: Number(unitPrice) || 0,
                                          gstPercent: gst,
                                        });
                                        return (
                                          <tr key={lineId} className="border-t border-gray-100">
                                            <td className="px-4 py-3">
                                              {editable && li.extra ? (
                                                <div className="flex items-center gap-2">
                                                  <input
                                                    type="text"
                                                    value={li.description || ''}
                                                    onChange={(e) =>
                                                      setManualLineField(
                                                        row.invitationId,
                                                        lineId,
                                                        'description',
                                                        e.target.value
                                                      )
                                                    }
                                                    className={inputClass}
                                                    placeholder="Item name"
                                                  />
                                                  <button
                                                    type="button"
                                                    onClick={() => removeQuoteLine(row.invitationId, lineId, savedLines)}
                                                    className="shrink-0 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-100"
                                                  >
                                                    Remove
                                                  </button>
                                                </div>
                                              ) : (
                                                <div className="flex items-start justify-between gap-3">
                                                  <div className="min-w-0">
                                                    <p className="font-medium text-gray-900">{li.description || prItem?.description}</p>
                                                    {(li.category || prItem?.category) ? (
                                                      <p className="text-xs text-gray-400">{li.category || prItem?.category}</p>
                                                    ) : li.extra ? (
                                                      <p className="text-xs text-[#0f6b7a]">Added on this quote</p>
                                                    ) : (
                                                      <p className="text-xs text-gray-400">From PR</p>
                                                    )}
                                                  </div>
                                                  {editable ? (
                                                    <button
                                                      type="button"
                                                      onClick={() => removeQuoteLine(row.invitationId, lineId, savedLines)}
                                                      className="shrink-0 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-100"
                                                    >
                                                      Remove
                                                    </button>
                                                  ) : null}
                                                </div>
                                              )}
                                            </td>
                                            <td className="px-4 py-3">
                                              {editable ? (
                                                <input
                                                  type="number"
                                                  min={1}
                                                  step="any"
                                                  value={qty === '' ? '' : String(qty)}
                                                  onChange={(e) =>
                                                    setManualLineField(
                                                      row.invitationId,
                                                      lineId,
                                                      'quantity',
                                                      e.target.value === ''
                                                        ? ''
                                                        : Math.max(0, Number(e.target.value) || 0)
                                                    )
                                                  }
                                                  className={`${inputClass} text-center`}
                                                  placeholder="1"
                                                />
                                              ) : (
                                                <div className="text-center font-semibold text-gray-900">{qty || '—'}</div>
                                              )}
                                            </td>
                                            <td className="px-4 py-3">
                                              {editable ? (
                                                <div className="flex items-center h-10 border border-gray-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-[#0f6b7a]">
                                                  <span className="pl-2 pr-1 text-sm font-semibold text-gray-500 shrink-0">₹</span>
                                                  <input
                                                    type="text"
                                                    inputMode="decimal"
                                                    autoComplete="off"
                                                    value={formatInrTyping(unitPrice)}
                                                    onChange={(e) =>
                                                      setManualLineField(
                                                        row.invitationId,
                                                        lineId,
                                                        'quotedUnitPrice',
                                                        parseAmountInput(e.target.value)
                                                      )
                                                    }
                                                    className="w-full h-full min-w-0 px-1 text-sm text-right font-medium outline-none"
                                                    placeholder="0"
                                                  />
                                                </div>
                                              ) : (
                                                <div className="text-right font-medium text-gray-900">
                                                  {unitPrice ? formatCurrency(Number(unitPrice), pr?.currency) : '—'}
                                                </div>
                                              )}
                                            </td>
                                            <td className="px-4 py-3">
                                              {editable ? (
                                                <select
                                                  value={String(gst)}
                                                  onChange={(e) =>
                                                    setManualLineField(
                                                      row.invitationId,
                                                      lineId,
                                                      'gstPercent',
                                                      Number(e.target.value) || 0
                                                    )
                                                  }
                                                  className="w-full h-10 px-2 border border-gray-300 rounded-lg text-sm bg-white text-center focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]"
                                                >
                                                  {GST_RATES.map((rate) => (
                                                    <option key={rate} value={rate}>
                                                      {rate}%
                                                    </option>
                                                  ))}
                                                </select>
                                              ) : (
                                                <div className="text-center text-sm text-gray-900">{gst}%</div>
                                              )}
                                            </td>
                                            <td className="px-4 py-3 text-right font-semibold text-gray-900">
                                              {lineTotal > 0 ? formatCurrency(lineTotal, pr?.currency) : '—'}
                                            </td>
                                            {editable && (
                                              <td className="px-3 py-3 text-center">
                                                {li.extra ? (
                                                  <button
                                                    type="button"
                                                    onClick={() => removeQuoteLine(row.invitationId, lineId, savedLines)}
                                                    className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-100"
                                                  >
                                                    Remove
                                                  </button>
                                                ) : null}
                                              </td>
                                            )}
                                          </tr>
                                        );
                                      })
                                      )}
                                    </tbody>
                                    <tfoot>
                                      <tr className="border-t border-[#a9dbe2] bg-[#e6f6f8]">
                                        <td
                                          colSpan={4}
                                          className="px-4 py-3 text-right text-sm font-bold text-[#0a4350]"
                                        >
                                          Total quoted amount
                                        </td>
                                        <td className="px-4 py-3 text-right text-base font-bold tabular-nums text-[#0b5361]">
                                          {formatCurrency(
                                              quoteFieldsEditable
                                                ? getManualQuoteTotal(row.invitationId)
                                                : Number(vals.quotedPrice) || 0,
                                              pr?.currency
                                          )}
                                        </td>
                                        {quoteFieldsEditable && <td />}
                                      </tr>
                                    </tfoot>
                                  </table>
                                </div>
                                <p className="text-xs text-gray-400 mt-2">
                                  PR line items are listed by default. Remove any line that is not part of this quotation. Line total = qty × quoted unit + GST.
                                </p>
                              </div>
                              );
                            })()}

                            <div>
                              <p className="rfe-modal-h3">
                                <i className="ri-information-line" />
                                Other quote details
                              </p>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
                                {vendorFieldsWithoutPrice.map((f) => (
                                  <div
                                    key={f.id}
                                    className={`flex flex-col gap-2 min-w-0 rounded-xl border border-gray-200 bg-gray-50/70 p-3.5 ${
                                      isWideQuoteField(f) ? 'md:col-span-2' : ''
                                    }`}
                                  >
                                    <label className="block text-[13px] font-semibold leading-none text-[#16222f]">
                                      {f.label}
                                    </label>
                                    {quoteFieldsEditable ? (
                                      renderFieldInput(
                                        f,
                                        getManualValue(row.invitationId, f.id, f.id === 'compliance' ? true : ''),
                                        (val) => setManualValue(row.invitationId, f.id, val)
                                      )
                                    ) : (
                                      <div className="min-h-[44px] px-3 rounded-xl bg-white border border-gray-200 text-sm text-gray-900 flex items-center">
                                        {formatFieldValue(f, vals[f.id], pr?.currency)}
                                      </div>
                                    )}
                                  </div>
                                ))}
                                <div className="flex flex-col gap-2 min-w-0 rounded-xl border border-[#a9dbe2] bg-[#e6f6f8]/70 p-3.5">
                                    <div className="flex items-center justify-between gap-2">
                                      <label className="block text-[13px] font-semibold leading-none text-[#0b5361]">
                                        Quoted Price ({currencySymbol(pr?.currency)}) <span className="text-red-500">*</span>
                                      </label>
                                      {quoteFieldsEditable &&
                                        Boolean(manualDrafts[row.invitationId]?.quotedPriceManual) && (
                                          <button
                                            type="button"
                                            onClick={() => useLineTotalAsQuotedPrice(row.invitationId)}
                                            className="text-[10px] font-semibold text-[#0b5361] hover:text-[#0a4350] underline"
                                          >
                                            Use line total
                                          </button>
                                        )}
                                    </div>
                                    {quoteFieldsEditable ? (
                                      <div className="flex items-center h-11 border border-[#a9dbe2] rounded-xl overflow-hidden bg-white focus-within:ring-2 focus-within:ring-[#0f6b7a] focus-within:border-[#0f6b7a]">
                                        <span className="pl-3 pr-1 text-sm font-semibold text-[#0f6b7a] shrink-0 select-none">
                                          {currencySymbol(pr?.currency)}
                                        </span>
                                        <input
                                          type="text"
                                          inputMode="decimal"
                                          autoComplete="off"
                                          value={formatInrTyping(
                                            getManualValue(
                                              row.invitationId,
                                              'quotedPrice',
                                              getManualQuoteTotal(row.invitationId) || ''
                                            )
                                          )}
                                          onChange={(e) =>
                                            setQuotedPriceManual(
                                              row.invitationId,
                                              parseInrAmountInput(e.target.value)
                                            )
                                          }
                                          onBlur={() => {
                                            const raw = getManualValue(row.invitationId, 'quotedPrice', '');
                                            const n = Number(String(raw ?? '').replace(/[,₹\s]/g, ''));
                                            if (Number.isFinite(n) && n >= 0) {
                                              setQuotedPriceManual(row.invitationId, Math.round(n * 100) / 100);
                                            }
                                          }}
                                          className="w-full h-full min-w-0 pr-3 text-sm text-right font-bold text-[#0a4350] outline-none"
                                          placeholder="Type total quoted price"
                                        />
                                      </div>
                                    ) : (
                                      <div className="min-h-[44px] px-3 rounded-xl bg-white border border-[#c5e6eb] text-sm font-bold text-[#0b5361] flex items-center">
                                        {formatCurrency(Number(vals.quotedPrice) || 0, pr?.currency)}
                                      </div>
                                    )}
                                    {quoteFieldsEditable && (
                                      <p className="text-[11px] text-[#0b5361]/80 leading-snug">
                                        You can type Quoted Price manually. Line table total is{' '}
                                        <span className="font-semibold">
                                          {formatCurrency(getManualQuoteTotal(row.invitationId), pr?.currency)}
                                        </span>
                                        {manualDrafts[row.invitationId]?.quotedPriceManual
                                          ? ' — manual value will be saved.'
                                          : ' — editing lines updates this unless you type a custom amount.'}
                                      </p>
                                    )}
                                  </div>
                              </div>
                            </div>

                            {(mode === 'entry' || requesterFields.some((f) => vals[f.id] !== undefined && vals[f.id] !== '')) &&
                              requesterFields.length > 0 && (
                              <div>
                                <p className="rfe-modal-h3">
                                  <i className="ri-star-line" />
                                  Your scores for this vendor
                                </p>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
                                  {requesterFields.map((f) => (
                                    <div
                                      key={f.id}
                                      className={`flex flex-col gap-2 min-w-0 rounded-xl border border-[#d3eaef] bg-[#f7fbfc] p-3.5 ${
                                        isWideQuoteField(f) ? 'md:col-span-2' : ''
                                      }`}
                                    >
                                      <label className="block text-[13px] font-semibold leading-none text-[#0b5361]">
                                        {f.label}
                                      </label>
                                      {mode === 'entry' && !isFinalized ? (
                                        quoteFieldsEditable ? (
                                          renderFieldInput(
                                            f,
                                            getManualValue(row.invitationId, f.id, vals[f.id]),
                                            (val) => setManualValue(row.invitationId, f.id, val)
                                          )
                                        ) : f.type === 'boolean' ? (
                                          <label className="inline-flex items-center gap-2.5 h-11 min-h-[44px] px-3 rounded-xl border border-[#cfdfe4] bg-white text-sm text-gray-700 cursor-pointer w-full">
                                            <input
                                              type="checkbox"
                                              checked={Boolean(vals[f.id])}
                                              onChange={(e) => handleReviewFieldChange(submissionId, f.id, e.target.checked)}
                                              className="w-4 h-4 accent-[#0f6b7a]"
                                            />
                                            {Boolean(vals[f.id]) ? 'Yes' : 'No'}
                                          </label>
                                        ) : isWideQuoteField(f) ? (
                                          <textarea
                                            rows={3}
                                            value={String(vals[f.id] ?? '')}
                                            onChange={(e) => handleReviewFieldChange(submissionId, f.id, e.target.value)}
                                            className="w-full min-h-[88px] box-border px-3 py-2.5 border border-[#cfdfe4] rounded-xl text-sm bg-white resize-y focus:outline-none focus:ring-2 focus:ring-[#17a2b4]"
                                            placeholder={f.label}
                                          />
                                        ) : (
                                          <input
                                            type={f.type === 'number' ? 'number' : 'text'}
                                            min={f.type === 'number' ? 0 : undefined}
                                            value={String(vals[f.id] ?? '')}
                                            onChange={(e) =>
                                              handleReviewFieldChange(
                                                submissionId,
                                                f.id,
                                                f.type === 'number'
                                                  ? Math.max(0, Number(e.target.value) || 0)
                                                  : e.target.value
                                              )
                                            }
                                            className="w-full h-11 min-h-[44px] box-border px-3 border border-[#cfdfe4] rounded-xl text-sm leading-normal focus:outline-none focus:ring-2 focus:ring-[#17a2b4] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                            placeholder={f.label}
                                          />
                                        )
                                      ) : (
                                        <div className="min-h-[44px] px-3 rounded-xl bg-white border border-[#deeaee] text-sm text-gray-900 flex items-center">
                                          {formatFieldValue(f, vals[f.id], pr?.currency)}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </>
                                  </div>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          {!isFinalized && view === 'vendors' && (
            <RfqExtraQuestionsPanel
              open={fieldsOpen}
              onToggle={() => setFieldsOpen((v) => !v)}
              fields={fields}
              presets={vendorFieldPresets}
              onAdd={(field) => void addFieldDef(field)}
              onRemove={(fieldId) => void removeField(fieldId)}
            />
          )}

          <div className={view === 'vendors' ? undefined : 'hidden'}>
            {isNewJoinersLaptopPr ? scopeBillingSection : null}
          </div>

          <div className="rff-foot">
            {view === 'vendors' ? (
              <span />
            ) : (
              <button
                type="button"
                className="tfx-btn secondary"
                onClick={() => goTo(view === 'compare' ? 'quotes' : 'vendors')}
              >
                <i className="ri-arrow-left-line"></i>
                Back
              </button>
            )}
            <p>
              {view === 'vendors'
                ? pickedVendors.length
                  ? 'Choose how you will get the quotation'
                  : tableRows.length
                  ? `${tableRows.length} vendor${tableRows.length === 1 ? '' : 's'} added`
                  : 'Add at least one vendor to continue'
                : view === 'quotes'
                  ? `${quotedCount} of ${tableRows.length} quotations received`
                  : winnerReady && recommendedRow
                    ? `Winner: ${recommendedRow.vendorName}`
                    : 'Select a winner to continue'}
            </p>
            {view === 'vendors' && (
              <button
                type="button"
                className="tfx-btn primary"
                disabled={!hasInvitations}
                onClick={() => goTo('quotes')}
              >
                Next: quotations
                <i className="ri-arrow-right-line"></i>
              </button>
            )}
            {view === 'quotes' && (
              <button
                type="button"
                className="tfx-btn primary"
                disabled={quotedCount === 0 && !isFinalized}
                onClick={() => goTo('compare')}
              >
                Next: compare
                <i className="ri-arrow-right-line"></i>
              </button>
            )}
            {view === 'compare' && !isFinalized && hasInvitations && (
              <button
                type="button"
                onClick={handleSubmitRfq}
                disabled={submitting || savingDraft || !recommendedId || !canSubmitRfq}
                title={
                  !recommendedId
                    ? 'First select the winner'
                    : !recommendedRow?.hasActiveQuote
                      ? 'That vendor still needs a quotation'
                      : !recommendationJustification.trim()
                        ? 'Write why you picked this vendor'
                        : undefined
                }
                className="tfx-btn primary"
              >
                <i className="ri-send-plane-line"></i>
                {submitting ? (isScm ? 'Create PO…' : 'Submitting...') : isScm ? 'Create PO' : 'Send for approval'}
              </button>
            )}
            {view === 'compare' && (isFinalized || !hasInvitations) && <span />}
          </div>
        </div>
      )}
      </div>
      </div>

      {recommendModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#06303a]/55">
          <div className="rfe-modal max-w-lg" role="dialog" aria-modal="true" aria-label="Select winner">
            <div className="rfe-modal-h !flex-nowrap">
              <div className="min-w-0">
                <h3>Select as winner</h3>
                <p>{recommendModal.vendorName}</p>
              </div>
              <button
                type="button"
                onClick={() => setRecommendModal(null)}
                aria-label="Close"
                className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-white/15 text-xl text-white hover:bg-white/25"
              >
                <i className="ri-close-line"></i>
              </button>
            </div>
            <div className="p-5 space-y-3">
              <label className="block text-sm font-semibold text-gray-700">
                Why this vendor? <span className="text-red-500">*</span>
                                </label>
              <div className="rff-reasons" role="group" aria-label="Quick reasons">
                {['Lowest price', 'Fast delivery', 'Good quality', 'Good past experience'].map((reason) => {
                  const on = recommendDraft.split(', ').includes(reason);
                  return (
                    <button
                      key={reason}
                      type="button"
                      aria-pressed={on}
                      className={`rfe-chip ${on ? 'on' : ''}`}
                      onClick={() =>
                        setRecommendDraft((text) =>
                          text.split(', ').includes(reason)
                            ? text
                                .split(', ')
                                .filter((part) => part !== reason)
                                .join(', ')
                            : [text.trim(), reason].filter(Boolean).join(', ')
                        )
                      }
                    >
                      {reason}
                    </button>
                  );
                })}
              </div>
              <textarea
                value={recommendDraft}
                onChange={(e) => setRecommendDraft(e.target.value)}
                rows={4}
                placeholder="Example: Lowest price and delivery in 10 days"
                className="rfe-area"
              />
              <p className="text-[13px] text-[#5f6b79]">
                Required before you send this RFQ for approval. Managers will see this reason.
              </p>
            </div>
            <div className="px-5 py-4 border-t border-gray-100 flex justify-end gap-2">
                                <button
                                  type="button"
                onClick={() => setRecommendModal(null)}
                className="tfx-btn sm secondary"
                                >
                Cancel
                                </button>
              <button
                type="button"
                onClick={() => void confirmRecommend()}
                className="tfx-btn sm primary"
              >
                <i className="ri-trophy-line"></i>
                Select winner
              </button>
                            </div>
          </div>
        </div>
      )}

      {zeroSaveAsk && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-[#06303a]/55">
          <div className="bg-white rounded-xl w-full max-w-md shadow-xl">
            <div className="px-5 py-4 border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">Save quote with ₹0?</h3>
              <p className="text-sm text-gray-600 mt-1">{zeroSaveAsk.row.vendorName}</p>
                      </div>
            <div className="p-5 text-sm text-gray-700 space-y-2">
              <p>
                {zeroSaveAsk.zeroCount > 1
                  ? `${zeroSaveAsk.zeroCount} line items have quoted unit ₹0.`
                  : 'A line item has quoted unit ₹0.'}
                {zeroSaveAsk.total <= 0 ? ' Total quoted amount is ₹0.' : ''}
              </p>
              <p className="text-xs text-gray-500">Save this quote anyway?</p>
                    </div>
            <div className="px-5 py-4 border-t border-gray-100 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setZeroSaveAsk(null)}
                className="tfx-btn sm secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const { row, kind } = zeroSaveAsk;
                  setZeroSaveAsk(null);
                  if (kind === 'existing') void handleSaveExistingQuote(row, { acceptZero: true });
                  else void handleSaveManualEntry(row, { acceptZero: true });
                }}
                className="tfx-btn sm primary"
              >
                Save anyway
              </button>
            </div>
              </div>
            </div>
          )}

      {quoteAsk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#06303a]/55">
          <div className="bg-white rounded-xl w-full max-w-md shadow-xl">
            <div className="px-5 py-4 border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">Quote already exists</h3>
              <p className="text-sm text-gray-600 mt-1">{quoteAsk.row.vendorName}</p>
            </div>
            <div className="p-5 space-y-3 text-sm text-gray-700">
              <p>This quote is already saved. Edit it to change the price or file.</p>
            </div>
            <div className="px-5 py-4 border-t border-gray-100 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setQuoteAsk(null)}
                className="tfx-btn sm secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const { row, existingRound } = quoteAsk;
                  const quote = quoteForRound(row, existingRound);
                  setQuoteAsk(null);
                  startEditExistingQuote(row, quote || undefined);
                  setQuotePopupId(Number(row.invitationId));
                }}
                className="tfx-btn sm primary"
              >
                Edit quote
              </button>
            </div>
          </div>
        </div>
      )}

      {sendBackTarget && (
        <SendBackModal
          vendorName={sendBackTarget.vendorName}
          currentRound={sendBackTarget.round}
          submitting={sendBackSubmitting}
          onConfirm={(reason, fields) => void handleSendBack(reason, fields)}
          onClose={() => {
            if (sendBackSubmitting) return;
            setSendBackTarget(null);
          }}
        />
      )}

      {showPrStepSendBack && prId && pr && (
        <PostRfqApprovalModal
          isOpen
          action="rework"
          prNumber={pr.prNumber}
          title={pr.title}
          stageLabel="RFQ Entry — Send Back"
          prId={Number(prId)}
          useAdminTargets
          onClose={() => setShowPrStepSendBack(false)}
          onConfirm={handlePrStepSendBack}
        />
      )}

      {addVendorRowKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#06303a]/55">
          <div className="bg-white rounded-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-6 shadow-xl">
            <CreateVendorForm
              compact
              onSuccess={handleVendorCreated}
              onCancel={() => setAddVendorRowKey(null)}
            />
          </div>
        </div>
      )}

      {!isFinalized && prId ? (
        <RfqChatbot
          hideFab
          prId={Number(prId)}
          prNumber={pr?.prNumber}
          isFinalized={isFinalized}
          vendors={vendorCatalog}
          tableRows={tableRows}
          lineItems={prLineItems}
          fieldDefinitions={fields}
          onRefresh={() => loadRfq({ soft: true })}
          onToast={showToast}
        />
      ) : null}

      {filePreview && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/60">
          <div className="bg-white rounded-xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl">
            <div className="p-4 border-b flex items-center justify-between gap-3">
              <span className="font-semibold text-gray-900 truncate">{filePreview.fileName}</span>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={filePreview.url}
                  download={filePreview.fileName}
                  className="px-3 py-1.5 rounded-lg border border-gray-200 text-sm text-gray-700 hover:bg-gray-50"
                >
                  Download
                </a>
                <button
                  type="button"
                  className="w-9 h-9 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
                  onClick={() => {
                    URL.revokeObjectURL(filePreview.url);
                    setFilePreview(null);
                  }}
                >
                  ×
                </button>
            </div>
            </div>
            <div className="p-4 flex-1 overflow-auto bg-slate-100/80">
              {/\.pdf$/i.test(filePreview.fileName) ? (
                <iframe title="Quotation preview" src={filePreview.url} className="w-full h-[75vh] border rounded-lg bg-white" />
              ) : /\.(png|jpe?g|gif|webp|bmp)$/i.test(filePreview.fileName) ? (
                <div className="flex items-center justify-center min-h-[50vh]">
                  <img
                    src={filePreview.url}
                    alt={filePreview.fileName}
                    className="max-h-[75vh] max-w-full object-contain rounded-lg shadow-sm bg-white"
                  />
                </div>
              ) : (
                <div className="text-center py-16 text-sm text-gray-600 space-y-3">
                  <p>Preview is not available for this file type.</p>
                  <a
                    href={filePreview.url}
                    download={filePreview.fileName}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0f6b7a] text-white font-semibold"
                  >
                    <i className="ri-download-line" />
                    Download file
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {prId ? (
        <RfqEditPrModal
          open={editPrOpen}
          prId={Number(prId)}
          onClose={() => setEditPrOpen(false)}
          onToast={(msg) => showToast(msg)}
          onSaved={() => {
            billingHydratedRef.current = false;
            setComparison(null);
            void loadRfq().then(() => {
              if (mode === 'preview' && prId) {
                void rfqApi.getComparison(Number(prId)).then((res) => setComparison(res.data));
              }
            });
          }}
        />
      ) : null}
    </DashboardLayout>
  );
}
