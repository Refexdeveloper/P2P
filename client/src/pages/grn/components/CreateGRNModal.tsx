import { useState, useMemo, useEffect, useCallback } from 'react';
import { accountsApi, poApi } from '../../../services/api';
import { useAuth } from '../../../contexts/AuthContext';

interface CreateGRNModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Saves the GRN. Throws when the server refuses it. */
  onSubmit: (data: NewGRNData) => Promise<void>;
  initialPoNumber?: string;
  initialPoId?: number;
  /** Still to come per PO item, when earlier GRNs brought a part. */
  openLines?: { poLineItemId: number; received: number; pending: number }[];
}

const GRN_LINE_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx';
const MAX_GRN_LINE_FILES = 5;
const MAX_GRN_LINE_FILE_BYTES = 10 * 1024 * 1024;

function formatFileSize(bytes: number) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface NewGRNLineItem {
  id: string;
  description: string;
  orderedQty: number;
  receivedQty: number;
  /** Came with earlier GRNs. */
  earlierQty?: number;
  unitPrice: number;
  condition: 'Good' | 'Damaged' | 'Pending Inspection';
  /** Not accepted at the gate. */
  rejectedQty: number;
  batchNumber: string;
  expiryDate: string;
  remarks: string;
  attachments: File[];
}

export interface NewGRNData {
  poNumber: string;
  vendor: string;
  prId: string;
  prTitle: string;
  department: string;
  requester: string;
  paymentTerms: string;
  deliveryAddress: string;
  receivedBy: string;
  inspectedBy: string;
  receivedDate: string;
  expectedDeliveryDate: string;
  lineItems: NewGRNLineItem[];
  challanNumber: string;
  vehicleNumber: string;
  ewayBillNumber: string;
  remarks: string;
  subtotal: number;
  gstPercentage: number;
  taxAmount: number;
  grandTotal: number;
}

type GrnReceiverUser = {
  id: number;
  name: string;
  email: string;
  role: string;
  department: string;
};

type ApprovedPo = {
  id?: number;
  poNumber: string;
  vendor: string;
  prId: string;
  prTitle: string;
  department: string;
  requester: string;
  paymentTerms: string;
  deliveryAddress: string;
  expectedDeliveryDate: string;
  gstPercentage: number;
  subtotal: number;
  taxAmount: number;
  grandTotal: number;
  vendorAcceptanceStatus?: string | null;
  lineItems: Array<{
    id: string;
    description: string;
    quantity: number;
    unitPrice: number;
    total: number;
  }>;
};

type ApiPo = {
  id: number;
  poNumber: string;
  vendorName?: string;
  prNumber?: string;
  prTitle?: string;
  department?: string;
  requester?: string;
  paymentTerms?: string;
  deliveryAddress?: string;
  expectedDeliveryDate?: string;
  gstPercentage?: number;
  subtotal?: number;
  taxAmount?: number;
  grandTotal?: number;
  vendorAcceptanceStatus?: string | null;
  lineItems?: Array<{
    id?: string | number;
    description?: string;
    itemName?: string;
    quantity?: number;
    unitPrice?: number;
    total?: number;
  }>;
};

function mapApiPo(p: ApiPo): ApprovedPo {
  return {
    id: p.id,
    poNumber: p.poNumber,
    vendor: p.vendorName || '',
    prId: p.prNumber || '',
    prTitle: p.prTitle || '',
    department: p.department || '',
    requester: p.requester || '',
    paymentTerms: p.paymentTerms || '',
    deliveryAddress: p.deliveryAddress || '',
    expectedDeliveryDate: p.expectedDeliveryDate || '',
    gstPercentage: Number(p.gstPercentage) || 18,
    subtotal: Number(p.subtotal) || 0,
    taxAmount: Number(p.taxAmount) || 0,
    grandTotal: Number(p.grandTotal) || 0,
    vendorAcceptanceStatus: p.vendorAcceptanceStatus || null,
    lineItems: (p.lineItems || []).map((li, idx) => ({
      id: String(li.id || idx + 1),
      description: String(li.itemName || li.description || `Item ${idx + 1}`)
        .replace(/<[^>]+>/g, ' ')
        .trim(),
      quantity: Number(li.quantity) || 0,
      unitPrice: Number(li.unitPrice) || 0,
      total: Number(li.total) || 0,
    })),
  };
}

const ALL_STEPS = ['Select PO', 'Receipt Details', 'Line Items', 'Review & Submit'] as const;
const LOCKED_STEPS = ['Receipt Details', 'Line Items', 'Review & Submit'] as const;

export default function CreateGRNModal({
  isOpen,
  onClose,
  onSubmit,
  initialPoNumber,
  initialPoId,
  openLines,
}: CreateGRNModalProps) {
  const { user } = useAuth();
  const lockedFromPo = Boolean(initialPoId || initialPoNumber);
  const steps = lockedFromPo ? [...LOCKED_STEPS] : [...ALL_STEPS];

  const [step, setStep] = useState(0);
  const [selectedPO, setSelectedPO] = useState<string>('');
  const [poSearch, setPOSearch] = useState('');
  const [receivedByUserId, setReceivedByUserId] = useState<number | ''>('');
  const [receiverUsers, setReceiverUsers] = useState<GrnReceiverUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [inspectedBy, setInspectedBy] = useState('');
  const [receivedDate, setReceivedDate] = useState(new Date().toISOString().split('T')[0]);
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [generalRemarks, setGeneralRemarks] = useState('');
  const [transport, setTransport] = useState({ challanNumber: '', vehicleNumber: '', ewayBillNumber: '' });
  const [lineItems, setLineItems] = useState<NewGRNLineItem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [approvedPOs, setApprovedPOs] = useState<ApprovedPo[]>([]);
  const [lockedPo, setLockedPo] = useState<ApprovedPo | null>(null);
  const [loadingPo, setLoadingPo] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  const applyPoSelection = useCallback((po: ApprovedPo) => {
    setSelectedPO(po.poNumber);
    setDeliveryAddress(po.deliveryAddress || '');
    setLineItems(
      po.lineItems.map((item) => {
        const open = openLines?.find((li) => String(li.poLineItemId) === item.id);
        return { ...item, quantity: open ? open.pending : item.quantity, earlier: open?.received || 0 };
      }).filter((item) => item.quantity > 0).map((item) => ({
        id: item.id,
        description: item.description,
        orderedQty: item.quantity,
        receivedQty: item.quantity,
        earlierQty: item.earlier,
        unitPrice: item.unitPrice,
        condition: 'Good' as const,
        rejectedQty: 0,
        batchNumber: '',
        expiryDate: '',
        remarks: '',
        attachments: [],
      }))
    );
  }, [openLines]);

  const handleReset = useCallback(() => {
    setStep(0);
    setSelectedPO('');
    setPOSearch('');
    setReceivedByUserId('');
    setReceiverUsers([]);
    setLoadingUsers(false);
    setInspectedBy('');
    setReceivedDate(new Date().toISOString().split('T')[0]);
    setDeliveryAddress('');
    setGeneralRemarks('');
    setTransport({ challanNumber: '', vehicleNumber: '', ewayBillNumber: '' });
    setLineItems([]);
    setErrors({});
    setLockedPo(null);
    setLoadError('');
    setSaveError('');
    setLoadingPo(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      handleReset();
      return;
    }

    let cancelled = false;

    (async () => {
      setLoadingPo(true);
      setLoadError('');
      try {
        if (initialPoId || initialPoNumber) {
          let raw: ApiPo | null = null;
          if (initialPoId) {
            const res = await poApi.get(initialPoId);
            raw = res.data as ApiPo;
          } else if (initialPoNumber) {
            const res = await poApi.getByNumber(initialPoNumber);
            raw = res.data as ApiPo;
          }
          if (cancelled || !raw) return;
          const mapped = mapApiPo(raw);
          setLockedPo(mapped);
          setApprovedPOs([mapped]);
          applyPoSelection(mapped);
          setStep(0);
        } else {
          const res = await accountsApi.listPendingGrnPos();
          const accepted = ((res.data as Record<string, unknown>[]) || []).map((row) =>
            mapApiPo({
              id: Number(row.poId),
              poNumber: String(row.poNumber || ''),
              vendorName: String(row.vendor || ''),
              prNumber: String(row.prId || ''),
              prTitle: String(row.prTitle || ''),
              department: String(row.department || ''),
              requester: String(row.requester || ''),
              paymentTerms: String(row.paymentTerms || ''),
              deliveryAddress: String(row.deliveryAddress || ''),
              expectedDeliveryDate: String(row.expectedDeliveryDate || ''),
              gstPercentage: Number(row.gstPercentage) || 18,
              subtotal: Number(row.subtotal) || 0,
              taxAmount: Number(row.taxAmount) || 0,
              grandTotal: Number(row.grandTotal) || 0,
              vendorAcceptanceStatus: String(row.vendorAcceptanceStatus || 'accepted'),
              lineItems: ((row.lineItems as Array<Record<string, unknown>>) || []).map((li) => ({
                id: Number(li.poLineItemId || li.id) || 0,
                itemName: String(li.description || ''),
                description: String(li.description || ''),
                quantity: Number(li.orderedQty) || 0,
                unitPrice: Number(li.unitPrice) || 0,
                total: Number(li.total) || 0,
              })),
            })
          );
          if (cancelled) return;
          setApprovedPOs(accepted);
          setLockedPo(null);
          setStep(0);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load PO data');
          setApprovedPOs([]);
          setLockedPo(null);
        }
      } finally {
        if (!cancelled) setLoadingPo(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen, initialPoId, initialPoNumber, applyPoSelection, handleReset]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    (async () => {
      setLoadingUsers(true);
      try {
        const res = await accountsApi.listGrnUsers();
        const list = (res.data || []) as GrnReceiverUser[];
        if (cancelled) return;
        setReceiverUsers(list);
        if (user?.id) {
          const self = list.find((u) => u.id === user.id);
          if (self) setReceivedByUserId(self.id);
        }
      } catch {
        if (!cancelled) setReceiverUsers([]);
      } finally {
        if (!cancelled) setLoadingUsers(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, user?.id]);

  const selectedReceiver = useMemo(
    () => receiverUsers.find((u) => u.id === receivedByUserId) || null,
    [receiverUsers, receivedByUserId]
  );

  const filteredPOs = useMemo(() => {
    if (!poSearch.trim()) return approvedPOs;
    const q = poSearch.toLowerCase();
    return approvedPOs.filter(
      (p) =>
        p.poNumber.toLowerCase().includes(q) ||
        p.vendor.toLowerCase().includes(q) ||
        p.prTitle.toLowerCase().includes(q) ||
        p.department.toLowerCase().includes(q)
    );
  }, [approvedPOs, poSearch]);

  const selectedPOData = useMemo(() => {
    if (lockedPo) return lockedPo;
    return approvedPOs.find((p) => p.poNumber === selectedPO) || null;
  }, [selectedPO, approvedPOs, lockedPo]);

  /** 0=select (unlocked only), 1=receipt, 2=lines, 3=review */
  const contentStep = lockedFromPo ? step + 1 : step;

  const handleSelectPO = (poNumber: string) => {
    const po = approvedPOs.find((p) => p.poNumber === poNumber);
    if (po) applyPoSelection(po);
  };

  const validateStep = () => {
    const newErrors: Record<string, string> = {};
    if (contentStep === 0 && !selectedPO) {
      newErrors.po = 'Please select a PO to proceed.';
    }
    if (contentStep === 1) {
      if (!receivedByUserId) newErrors.receivedBy = 'Received By is required.';
      if (!receivedDate) newErrors.receivedDate = 'Received Date is required.';
      else if (receivedDate > new Date().toLocaleDateString('en-CA')) newErrors.receivedDate = 'Received date cannot be in the future.';
      if (!deliveryAddress.trim()) newErrors.deliveryAddress = 'Delivery Address is required.';
    }
    if (contentStep === 2) {
      lineItems.forEach((item, idx) => {
        if (item.receivedQty < 0) newErrors[`qty_${idx}`] = 'Cannot be negative.';
        if (item.receivedQty > item.orderedQty) newErrors[`qty_${idx}`] = `Only ${item.orderedQty} still to come.`;
        if (item.rejectedQty < 0) newErrors[`rej_${idx}`] = 'Cannot be negative.';
        if (item.rejectedQty > 0 && !item.remarks.trim()) newErrors[`rem_${idx}`] = 'Say why it was rejected.';
      });
      if (!lineItems.some((item) => item.receivedQty > 0)) newErrors.items = 'Enter the quantity that arrived for at least one item.';
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleNext = () => {
    if (validateStep()) setStep((s) => s + 1);
  };

  const handleClose = () => {
    if (saving) return;
    handleReset();
    onClose();
  };

  const handleBack = () => {
    if (saving) return;
    setErrors({});
    setSaveError('');
    if (lockedFromPo && step === 0) {
      handleClose();
      return;
    }
    setStep((s) => s - 1);
  };

  const handleLineItemChange = (
    idx: number,
    field: Exclude<keyof NewGRNLineItem, 'attachments'>,
    value: string | number
  ) => {
    setLineItems((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, [field]: value } : item))
    );
  };

  const addLineItemFiles = (idx: number, files: FileList | null) => {
    if (!files?.length) return;
    const incoming = Array.from(files);
    setLineItems((prev) => {
      const current = prev[idx];
      if (!current) return prev;
      const next = [...(current.attachments || [])];
      const tooLarge: string[] = [];
      let skippedMax = false;
      for (const file of incoming) {
        if (file.size > MAX_GRN_LINE_FILE_BYTES) {
          tooLarge.push(file.name);
          continue;
        }
        if (next.length >= MAX_GRN_LINE_FILES) {
          skippedMax = true;
          break;
        }
        next.push(file);
      }
      setErrors((errs) => {
        const copy = { ...errs };
        if (tooLarge.length) copy[`att_${idx}`] = `${tooLarge.join(', ')} exceed 10 MB`;
        else if (skippedMax) copy[`att_${idx}`] = `Maximum ${MAX_GRN_LINE_FILES} files per line`;
        else delete copy[`att_${idx}`];
        return copy;
      });
      return prev.map((item, i) => (i === idx ? { ...item, attachments: next } : item));
    });
  };

  const removeLineItemFile = (idx: number, fileIdx: number) => {
    setLineItems((prev) =>
      prev.map((item, i) =>
        i === idx
          ? { ...item, attachments: item.attachments.filter((_, j) => j !== fileIdx) }
          : item
      )
    );
    setErrors((errs) => {
      const copy = { ...errs };
      delete copy[`att_${idx}`];
      return copy;
    });
  };

  const computedSubtotal = useMemo(
    () => lineItems.reduce((s, item) => s + item.receivedQty * item.unitPrice, 0),
    [lineItems]
  );
  const gstPct = selectedPOData?.gstPercentage ?? 18;
  const computedTax = Math.round(computedSubtotal * (gstPct / 100));
  const computedGrandTotal = computedSubtotal + computedTax;

  const handleSubmit = async () => {
    if (!selectedPOData || saving) return;
    const newGRN: NewGRNData = {
      poNumber: selectedPOData.poNumber,
      vendor: selectedPOData.vendor,
      prId: selectedPOData.prId,
      prTitle: selectedPOData.prTitle,
      department: selectedPOData.department,
      requester: selectedPOData.requester,
      paymentTerms: selectedPOData.paymentTerms,
      deliveryAddress,
      receivedBy: selectedReceiver?.name || '',
      inspectedBy,
      receivedDate,
      expectedDeliveryDate: selectedPOData.expectedDeliveryDate,
      lineItems,
      ...transport,
      remarks: generalRemarks,
      subtotal: computedSubtotal,
      gstPercentage: gstPct,
      taxAmount: computedTax,
      grandTotal: computedGrandTotal,
    };
    setSaving(true);
    setSaveError('');
    try {
      await onSubmit(newGRN);
      handleReset();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(
      amount || 0
    );

  const OriginalPoPanel = ({ po }: { po: ApprovedPo }) => (
    <div className="bg-[#e6f6f8] border border-[#c5e6eb] rounded-xl p-4 mb-5">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <i className="ri-file-list-3-line text-[#0f6b7a] text-sm"></i>
          <span className="text-xs font-bold text-[#0b5361] uppercase tracking-wide">
            Original PO Data
          </span>
        </div>
        {po.vendorAcceptanceStatus ? (
          <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 capitalize">
            Vendor {po.vendorAcceptanceStatus}
          </span>
        ) : null}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
        <div>
          <p className="text-xs text-gray-500">PO Number</p>
          <p className="font-bold text-[#0b5361]">{po.poNumber}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">PR</p>
          <p className="font-semibold text-gray-900">{po.prId || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Vendor</p>
          <p className="font-semibold text-gray-900">{po.vendor || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Department</p>
          <p className="font-medium text-gray-800">{po.department || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Requester</p>
          <p className="font-medium text-gray-800">{po.requester || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Payment Terms</p>
          <p className="font-medium text-gray-800">{po.paymentTerms || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Expected Delivery</p>
          <p className="font-medium text-gray-800">{po.expectedDeliveryDate || '—'}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Line Items</p>
          <p className="font-medium text-gray-800">{po.lineItems.length}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Grand Total</p>
          <p className="font-bold text-gray-900">{formatCurrency(po.grandTotal)}</p>
        </div>
        <div className="col-span-2 sm:col-span-3">
          <p className="text-xs text-gray-500">Title</p>
          <p className="font-medium text-gray-900">{po.prTitle || '—'}</p>
        </div>
        <div className="col-span-2 sm:col-span-3">
          <p className="text-xs text-gray-500">Delivery Address (from PO)</p>
          <p className="font-medium text-gray-800">{po.deliveryAddress || '—'}</p>
        </div>
      </div>
      {po.lineItems.length > 0 && (
        <div className="mt-3 pt-3 border-t border-[#c5e6eb] overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500">
                <th className="pb-1 pr-2">#</th>
                <th className="pb-1 pr-2">Item</th>
                <th className="pb-1 pr-2">Qty</th>
                <th className="pb-1 pr-2">Unit Price</th>
                <th className="pb-1">Total</th>
              </tr>
            </thead>
            <tbody>
              {po.lineItems.map((li, idx) => (
                <tr key={li.id} className="border-t border-[#e6f6f8]">
                  <td className="py-1.5 pr-2 text-gray-500">{idx + 1}</td>
                  <td
                    className="py-1.5 pr-2 font-medium text-gray-800 max-w-[220px] truncate"
                    title={li.description}
                  >
                    {li.description}
                  </td>
                  <td className="py-1.5 pr-2">{li.quantity}</td>
                  <td className="py-1.5 pr-2">{formatCurrency(li.unitPrice)}</td>
                  <td className="py-1.5 font-semibold">{formatCurrency(li.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
        <div className="bg-gradient-to-r from-[#138899] to-[#0b5361] px-6 py-5 flex-shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center">
                <i className="ri-truck-line text-white text-xl"></i>
              </div>
              <div>
                <h2 className="text-white font-bold text-lg">
                  {openLines ? 'Receive the Rest' : lockedFromPo ? 'Enter GRN' : 'Create New GRN'}
                </h2>
                <p className="text-[#d8f3f6] text-xs mt-0.5">
                  {lockedFromPo && selectedPOData
                    ? `Using original PO ${selectedPOData.poNumber} — Step ${step + 1} of ${steps.length}`
                    : `Goods Receipt Note — Step ${step + 1} of ${steps.length}`}
                </p>
              </div>
            </div>
            <button
              onClick={handleClose}
              className="w-8 h-8 flex items-center justify-center bg-white/20 hover:bg-white/30 rounded-lg transition-colors cursor-pointer"
            >
              <i className="ri-close-line text-white text-lg"></i>
            </button>
          </div>

          <div className="flex items-center gap-2 mt-5">
            {steps.map((label, idx) => (
              <div key={label} className="flex items-center gap-2 flex-1">
                <div className="flex items-center gap-2">
                  <div
                    className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-all ${
                      idx < step
                        ? 'bg-white text-[#0f6b7a]'
                        : idx === step
                          ? 'bg-white text-[#0f6b7a] ring-2 ring-white/50'
                          : 'bg-white/20 text-white/60'
                    }`}
                  >
                    {idx < step ? <i className="ri-check-line text-sm"></i> : idx + 1}
                  </div>
                  <span
                    className={`text-xs font-medium whitespace-nowrap hidden sm:block ${
                      idx <= step ? 'text-white' : 'text-white/50'
                    }`}
                  >
                    {label}
                  </span>
                </div>
                {idx < steps.length - 1 && (
                  <div
                    className={`flex-1 h-0.5 rounded-full mx-1 ${idx < step ? 'bg-white' : 'bg-white/20'}`}
                  ></div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {loadingPo && (
            <div className="text-center py-16 text-gray-400">
              <i className="ri-loader-4-line text-4xl block mb-2 animate-spin"></i>
              <p className="text-sm">Loading original PO data…</p>
            </div>
          )}

          {!loadingPo && loadError && (
            <div className="text-center py-12">
              <i className="ri-error-warning-line text-4xl text-red-300 block mb-2"></i>
              <p className="text-sm text-red-600 font-medium">{loadError}</p>
              <button
                type="button"
                onClick={handleClose}
                className="mt-4 px-4 py-2 text-sm font-semibold border border-gray-200 rounded-lg"
              >
                Close
              </button>
            </div>
          )}

          {!loadingPo && !loadError && contentStep === 0 && (
            <div>
              <h3 className="text-base font-bold text-gray-900 mb-1">Select Vendor-Accepted Purchase Order</h3>
              <p className="text-sm text-gray-500 mb-4">
                Only POs accepted (or partially accepted) by the vendor are available for GRN.
              </p>

              <div className="relative mb-4">
                <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm"></i>
                <input
                  type="text"
                  placeholder="Search by PO number, vendor, title..."
                  value={poSearch}
                  onChange={(e) => setPOSearch(e.target.value)}
                  className="w-full pl-9 pr-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a]"
                />
              </div>

              {errors.po && (
                <p className="text-xs text-red-500 mb-3 flex items-center gap-1">
                  <i className="ri-error-warning-line"></i>
                  {errors.po}
                </p>
              )}

              <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
                {filteredPOs.length === 0 ? (
                  <div className="text-center py-10 text-gray-400">
                    <i className="ri-file-search-line text-4xl block mb-2"></i>
                    <p className="text-sm">No vendor-accepted POs found</p>
                  </div>
                ) : (
                  filteredPOs.map((po) => (
                    <div
                      key={po.poNumber}
                      onClick={() => handleSelectPO(po.poNumber)}
                      className={`border-2 rounded-xl p-4 cursor-pointer transition-all ${
                        selectedPO === po.poNumber
                          ? 'border-[#0f6b7a] bg-[#e6f6f8]'
                          : 'border-gray-200 hover:border-[#a9dbe2] hover:bg-gray-50'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <span className="text-sm font-bold text-[#0f6b7a]">{po.poNumber}</span>
                          <p className="text-sm font-medium text-gray-900 mt-0.5 truncate">{po.prTitle}</p>
                          <p className="text-xs text-gray-500 mt-1">
                            {po.vendor} · {po.department} · {po.lineItems.length} items
                          </p>
                        </div>
                        <p className="text-sm font-bold text-gray-900">{formatCurrency(po.grandTotal)}</p>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {!loadingPo && !loadError && contentStep === 1 && selectedPOData && (
            <div>
              <h3 className="text-base font-bold text-gray-900 mb-1">Receipt Details</h3>
              <p className="text-sm text-gray-500 mb-5">
                Original PO is loaded below. Enter receipt information for this delivery.
              </p>

              <OriginalPoPanel po={selectedPOData} />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1.5">
                    Received By <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={receivedByUserId}
                    onChange={(e) =>
                      setReceivedByUserId(e.target.value ? Number(e.target.value) : '')
                    }
                    disabled={loadingUsers}
                    className={`w-full px-3 py-2.5 border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a] bg-white ${
                      errors.receivedBy ? 'border-red-300' : 'border-gray-200'
                    }`}
                  >
                    <option value="">
                      {loadingUsers ? 'Loading users…' : 'Select user'}
                    </option>
                    {receiverUsers.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name} — {u.role}
                        {u.department ? ` (${u.department})` : ''}
                      </option>
                    ))}
                  </select>
                  {errors.receivedBy && <p className="text-xs text-red-500 mt-1">{errors.receivedBy}</p>}
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1.5">Inspected By</label>
                  <input
                    type="text"
                    value={inspectedBy}
                    onChange={(e) => setInspectedBy(e.target.value)}
                    className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a]"
                    placeholder="Optional"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1.5">
                    Received Date <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={receivedDate}
                    onChange={(e) => setReceivedDate(e.target.value)}
                    className={`w-full px-3 py-2.5 border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a] ${
                      errors.receivedDate ? 'border-red-300' : 'border-gray-200'
                    }`}
                  />
                  {errors.receivedDate && <p className="text-xs text-red-500 mt-1">{errors.receivedDate}</p>}
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-gray-600 mb-1.5">
                    Delivery Address <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    value={deliveryAddress}
                    onChange={(e) => setDeliveryAddress(e.target.value)}
                    rows={2}
                    className={`w-full px-3 py-2.5 border rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a] ${
                      errors.deliveryAddress ? 'border-red-300' : 'border-gray-200'
                    }`}
                  />
                  {errors.deliveryAddress && (
                    <p className="text-xs text-red-500 mt-1">{errors.deliveryAddress}</p>
                  )}
                </div>
                {([['challanNumber', 'Delivery challan no.'], ['vehicleNumber', 'Vehicle no.'], ['ewayBillNumber', 'E-way bill no.']] as const).map(([key, label]) => (
                  <div key={key}>
                    <label htmlFor={`grn-${key}`} className="block text-xs font-semibold text-gray-600 mb-1.5">{label}</label>
                    <input id={`grn-${key}`} type="text" maxLength={40} value={transport[key]} onChange={(e) => setTransport((t) => ({ ...t, [key]: e.target.value }))} placeholder="Optional" className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a]" />
                  </div>
                ))}
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-gray-600 mb-1.5">Remarks</label>
                  <textarea
                    value={generalRemarks}
                    onChange={(e) => setGeneralRemarks(e.target.value)}
                    rows={2}
                    className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-[#0f6b7a]/20 focus:border-[#0f6b7a]"
                    placeholder="Optional remarks"
                  />
                </div>
              </div>
            </div>
          )}

          {!loadingPo && !loadError && contentStep === 2 && (
            <div>
              <h3 className="text-base font-bold text-gray-900 mb-1">Line Items Receipt</h3>
              <p className="text-sm text-gray-500 mb-5">
                {openLines ? 'Only the goods still to come are listed.' : 'Change the quantity if only a part arrived. The rest can come on another GRN.'} Attach photos or delivery documents if needed.
              </p>
              {selectedPOData && <OriginalPoPanel po={selectedPOData} />}

              <div className="space-y-3">
                {lineItems.map((item, idx) => (
                  <div key={item.id} className="border border-gray-200 rounded-xl p-4">
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <div>
                        <p className="text-sm font-semibold text-gray-900">{item.description}</p>
                        <p className="text-xs text-gray-500 mt-0.5">
                          {item.earlierQty ? `Received before: ${item.earlierQty} · Still to come: ${item.orderedQty}` : `Ordered: ${item.orderedQty}`} · Unit: {formatCurrency(item.unitPrice)}
                        </p>
                      </div>
                      <p className="text-sm font-bold text-gray-900">
                        {formatCurrency(item.receivedQty * item.unitPrice)}
                      </p>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">Accepted Qty</label>
                        <input
                          type="number"
                          min={0}
                          max={item.orderedQty}
                          value={item.receivedQty}
                          onChange={(e) =>
                            handleLineItemChange(idx, 'receivedQty', Number(e.target.value))
                          }
                          className={`w-full px-3 py-2 border rounded-lg text-sm ${
                            errors[`qty_${idx}`] ? 'border-red-300' : 'border-gray-200'
                          }`}
                        />
                        {errors[`qty_${idx}`] && (
                          <p className="text-xs text-red-500 mt-1">{errors[`qty_${idx}`]}</p>
                        )}
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">Condition</label>
                        <select
                          value={item.condition}
                          onChange={(e) =>
                            handleLineItemChange(
                              idx,
                              'condition',
                              e.target.value as NewGRNLineItem['condition']
                            )
                          }
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                        >
                          <option value="Good">Good</option>
                          <option value="Damaged">Damaged</option>
                          <option value="Pending Inspection">Pending Inspection</option>
                        </select>
                      </div>
                      <div>
                        <label htmlFor={`grn-rej-${idx}`} className="block text-xs font-semibold text-gray-600 mb-1">Rejected Qty</label>
                        <input id={`grn-rej-${idx}`} type="number" min={0} value={item.rejectedQty || ''} placeholder="0" onChange={(e) => handleLineItemChange(idx, 'rejectedQty', Number(e.target.value))} className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                        {errors[`rej_${idx}`] && <p className="text-xs text-red-500 mt-1">{errors[`rej_${idx}`]}</p>}
                      </div>
                      <div>
                        <label htmlFor={`grn-batch-${idx}`} className="block text-xs font-semibold text-gray-600 mb-1">Batch / Serial No.</label>
                        <input id={`grn-batch-${idx}`} type="text" maxLength={100} value={item.batchNumber} placeholder="Optional" onChange={(e) => handleLineItemChange(idx, 'batchNumber', e.target.value)} className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </div>
                      <div>
                        <label htmlFor={`grn-exp-${idx}`} className="block text-xs font-semibold text-gray-600 mb-1">Expiry Date</label>
                        <input id={`grn-exp-${idx}`} type="date" value={item.expiryDate} onChange={(e) => handleLineItemChange(idx, 'expiryDate', e.target.value)} className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">Remarks</label>
                        <input
                          type="text"
                          value={item.remarks}
                          onChange={(e) => handleLineItemChange(idx, 'remarks', e.target.value)}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                          placeholder={item.rejectedQty > 0 ? 'Why rejected' : 'Optional'}
                        />
                        {errors[`rem_${idx}`] && <p className="text-xs text-red-500 mt-1">{errors[`rem_${idx}`]}</p>}
                      </div>
                    </div>
                    <div className="mt-3">
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label className="text-xs font-semibold text-gray-600">
                          Attachments
                          <span className="font-normal text-gray-400 ml-1">
                            (optional · max {MAX_GRN_LINE_FILES} · 10 MB each)
                          </span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-[#0b5361] bg-[#e6f6f8] border border-[#a9dbe2] rounded-lg cursor-pointer hover:bg-[#c5e6eb]">
                          <i className="ri-attachment-2"></i>
                          Add files
                          <input
                            type="file"
                            multiple
                            accept={GRN_LINE_ACCEPT}
                            className="hidden"
                            onChange={(e) => {
                              addLineItemFiles(idx, e.target.files);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                      {item.attachments.length ? (
                        <div className="flex flex-wrap gap-2">
                          {item.attachments.map((file, fileIdx) => (
                            <span
                              key={`${file.name}-${file.size}-${fileIdx}`}
                              className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 bg-gray-50 border border-gray-200 rounded-lg text-xs text-gray-700"
                            >
                              <i className="ri-file-line text-gray-400"></i>
                              <span className="truncate">{file.name}</span>
                              <span className="text-gray-400">{formatFileSize(file.size)}</span>
                              <button
                                type="button"
                                onClick={() => removeLineItemFile(idx, fileIdx)}
                                className="text-gray-400 hover:text-red-600 cursor-pointer"
                                aria-label={`Remove ${file.name}`}
                              >
                                <i className="ri-close-line"></i>
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-gray-400">No files attached for this item</p>
                      )}
                      {errors[`att_${idx}`] && (
                        <p className="text-xs text-red-500 mt-1">{errors[`att_${idx}`]}</p>
                      )}
                    </div>
                  </div>
                ))}
                {!lineItems.length && (
                  <p className="text-center text-sm text-gray-400 py-8">No line items on this PO</p>
                )}
              </div>
            </div>
          )}

          {!loadingPo && !loadError && contentStep === 3 && selectedPOData && (
            <div>
              <h3 className="text-base font-bold text-gray-900 mb-1">Review & Submit</h3>
              <p className="text-sm text-gray-500 mb-5">Confirm GRN details before submitting.</p>

              <OriginalPoPanel po={selectedPOData} />

              <div className="grid grid-cols-2 gap-3 text-sm mb-4">
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-500">Received By</p>
                  <p className="font-semibold">{selectedReceiver?.name || '—'}</p>
                  {selectedReceiver?.email ? (
                    <p className="text-xs text-gray-500 mt-0.5">{selectedReceiver.email}</p>
                  ) : null}
                </div>
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-500">Received Date</p>
                  <p className="font-semibold">{receivedDate}</p>
                </div>
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-500">Inspected By</p>
                  <p className="font-semibold">{inspectedBy || '—'}</p>
                </div>
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-500">Delivery Address</p>
                  <p className="font-semibold">{deliveryAddress}</p>
                </div>
              </div>

              <div className="border border-gray-200 rounded-xl overflow-hidden mb-4">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs text-gray-500">Item</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-500">Ordered</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-500">Received</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-500">Condition</th>
                      <th className="px-3 py-2 text-left text-xs text-gray-500">Attachments</th>
                      <th className="px-3 py-2 text-right text-xs text-gray-500">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lineItems.map((item) => (
                      <tr key={item.id} className="border-t">
                        <td className="px-3 py-2">{item.description}</td>
                        <td className="px-3 py-2">{item.orderedQty}</td>
                        <td className="px-3 py-2 font-semibold">{item.receivedQty}{item.rejectedQty > 0 ? <span className="block text-xs font-normal text-red-600">{item.rejectedQty} rejected</span> : null}</td>
                        <td className="px-3 py-2">{item.condition}</td>
                        <td className="px-3 py-2 text-xs text-gray-600">
                          {item.attachments.length
                            ? item.attachments.map((f) => f.name).join(', ')
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold">
                          {formatCurrency(item.receivedQty * item.unitPrice)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="bg-[#e6f6f8] border border-[#c5e6eb] rounded-xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Subtotal</span>
                  <span className="font-semibold">{formatCurrency(computedSubtotal)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">GST ({gstPct}%)</span>
                  <span className="font-semibold">{formatCurrency(computedTax)}</span>
                </div>
                <div className="flex justify-between text-base font-bold pt-2 border-t border-[#a9dbe2]">
                  <span>Grand Total</span>
                  <span className="text-[#0f6b7a]">{formatCurrency(computedGrandTotal)}</span>
                </div>
              </div>

              {generalRemarks && (
                <div className="mt-4 bg-amber-50 border border-amber-200 rounded-xl p-4">
                  <p className="text-xs font-bold text-amber-700 uppercase tracking-wide mb-1">Remarks</p>
                  <p className="text-sm text-gray-700">{generalRemarks}</p>
                </div>
              )}
            </div>
          )}
        </div>

        {(saveError || errors.items) && (
          <p role="alert" className="mx-6 mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {saveError || errors.items}
          </p>
        )}
        <div className="flex-shrink-0 px-6 py-4 border-t border-gray-100 bg-gray-50 flex items-center justify-between">
          <button
            onClick={step === 0 && !lockedFromPo ? handleClose : handleBack}
            className="px-5 py-2.5 text-sm font-semibold text-gray-700 bg-white border border-gray-200 rounded-xl hover:bg-gray-100 transition-colors cursor-pointer whitespace-nowrap flex items-center gap-2"
          >
            <i className={step === 0 ? 'ri-close-line' : 'ri-arrow-left-line'}></i>
            {step === 0 ? 'Cancel' : 'Back'}
          </button>

          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">
              Step {step + 1} / {steps.length}
            </span>
            {!loadingPo && !loadError && step < steps.length - 1 ? (
              <button
                onClick={handleNext}
                disabled={contentStep === 0 && !selectedPO}
                className="px-5 py-2.5 text-sm font-semibold text-white bg-[#0f6b7a] rounded-xl hover:bg-[#0b5361] transition-colors cursor-pointer whitespace-nowrap flex items-center gap-2 disabled:opacity-50"
              >
                Next <i className="ri-arrow-right-line"></i>
              </button>
            ) : !loadingPo && !loadError ? (
              <button
                onClick={() => void handleSubmit()}
                disabled={saving}
                className="px-6 py-2.5 text-sm font-semibold text-white bg-emerald-600 rounded-xl hover:bg-emerald-700 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap flex items-center gap-2"
              >
                <i className="ri-check-double-line"></i> {saving ? 'Saving…' : 'Submit GRN'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
