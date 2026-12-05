
import { useMemo, useState } from 'react';

export interface PaymentData {
  paymentDate: string;
  paymentMode: string;
  bankAccount: string;
  utrReference: string;
  amountPaid: number;
  remarks: string;
  receiptFile: File | null;
}

interface UploadPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoice: {
    invoiceNumber: string;
    vendorName: string;
    invoiceAmount: number;
    amountDue?: number;
    totalPaid?: number;
    dueDate: string;
    invoiceDate?: string;
    paymentTerms?: string;
  };
  onSubmit: (paymentData: PaymentData) => void | Promise<void>;
}

function paymentDaysFromTerms(terms: string, invoiceDate?: string, dueDate?: string): number | null {
  const net = String(terms || '').match(/(\d+)\s*days?/i) || String(terms || '').match(/net\s*(\d+)/i);
  if (net?.[1]) return Number(net[1]);
  if (invoiceDate && dueDate) {
    const a = new Date(invoiceDate);
    const b = new Date(dueDate);
    if (!Number.isNaN(a.getTime()) && !Number.isNaN(b.getTime())) {
      return Math.max(0, Math.round((b.getTime() - a.getTime()) / 86400000));
    }
  }
  return null;
}

export default function UploadPaymentModal({ isOpen, onClose, invoice, onSubmit }: UploadPaymentModalProps) {
  const openAmount = Number(invoice.amountDue ?? invoice.invoiceAmount) || 0;
  const [formData, setFormData] = useState<PaymentData>({
    paymentDate: new Date().toISOString().split('T')[0],
    paymentMode: '',
    bankAccount: '',
    utrReference: '',
    amountPaid: openAmount,
    remarks: '',
    receiptFile: null,
  });

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isDragging, setIsDragging] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [showTerms, setShowTerms] = useState(true);

  const days = useMemo(
    () => paymentDaysFromTerms(invoice.paymentTerms || '', invoice.invoiceDate, invoice.dueDate),
    [invoice.paymentTerms, invoice.invoiceDate, invoice.dueDate]
  );

  if (!isOpen) return null;

  const handleInputChange = (field: keyof PaymentData, value: string | number | File | null) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: '' }));
    }
  };

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!formData.paymentDate) newErrors.paymentDate = 'Payment date is required';
    if (!formData.paymentMode) newErrors.paymentMode = 'Payment mode is required';
    if (!formData.bankAccount.trim()) newErrors.bankAccount = 'Bank account is required';
    if (!formData.utrReference.trim()) {
      newErrors.utrReference = 'UTR/Reference number is required';
    } else if (formData.utrReference.trim().length < 6) {
      newErrors.utrReference = 'UTR/Reference must be at least 6 characters';
    }
    if (!formData.amountPaid || formData.amountPaid <= 0) {
      newErrors.amountPaid = 'Amount paid is required';
    } else if (formData.amountPaid - openAmount > 0.5) {
      newErrors.amountPaid = `Cannot exceed open balance ₹${openAmount.toLocaleString('en-IN')}`;
    }
    if (!formData.receiptFile) newErrors.receiptFile = 'Payment receipt/proof is required';

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;
    try {
      await Promise.resolve(onSubmit(formData));
      setShowSuccess(true);
      setTimeout(() => {
        setShowSuccess(false);
        onClose();
      }, 1200);
    } catch {
      /* parent toast */
    }
  };

  const handleFileSelect = (file: File) => {
    const validTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
    const maxSize = 5 * 1024 * 1024;
    if (!validTypes.includes(file.type)) {
      setErrors((prev) => ({ ...prev, receiptFile: 'Only PDF and image files are allowed' }));
      return;
    }
    if (file.size > maxSize) {
      setErrors((prev) => ({ ...prev, receiptFile: 'File size must be less than 5MB' }));
      return;
    }
    handleInputChange('receiptFile', file);
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="sticky top-0 bg-white border-b px-6 py-4 flex items-center justify-between">
          <h2 className="text-xl font-semibold text-gray-900">Upload Payment / UTR</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 flex items-center justify-center text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg"
          >
            <i className="ri-close-line text-xl"></i>
          </button>
        </div>

        {showSuccess && (
          <div className="mx-6 mt-4 p-4 bg-green-50 border border-green-200 rounded-lg">
            <p className="font-medium text-green-900">Payment recorded</p>
            <p className="text-sm text-green-700">Partial payments stay open until the invoice balance is cleared.</p>
          </div>
        )}

        <div className="px-6 py-4 bg-gray-50 border-b">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <p className="text-sm text-gray-600">Invoice Number</p>
              <p className="font-semibold text-gray-900">{invoice.invoiceNumber}</p>
            </div>
            <div>
              <p className="text-sm text-gray-600">Vendor</p>
              <p className="font-semibold text-gray-900">{invoice.vendorName}</p>
            </div>
            <div>
              <p className="text-sm text-gray-600">Invoice amount</p>
              <p className="font-semibold text-gray-900">₹{invoice.invoiceAmount.toLocaleString('en-IN')}</p>
            </div>
            <div>
              <p className="text-sm text-gray-600">Open for this UTR</p>
              <p className="font-semibold text-[#1E88E5] text-lg">₹{openAmount.toLocaleString('en-IN')}</p>
            </div>
          </div>
        </div>

        <div className="px-6 pt-4">
          <button
            type="button"
            onClick={() => setShowTerms((v) => !v)}
            className="flex w-full items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-sm font-semibold text-slate-800"
          >
            <span>Payment terms</span>
            <span className="text-xs font-medium text-slate-500">{showTerms ? 'Hide' : 'Show'}</span>
          </button>
          {showTerms ? (
            <div className="mt-2 grid grid-cols-1 gap-2 rounded-lg border border-slate-100 bg-slate-50 p-3 text-sm sm:grid-cols-3">
              <div>
                <p className="text-xs text-slate-500">Terms</p>
                <p className="font-medium text-slate-800">{invoice.paymentTerms || '—'}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Days</p>
                <p className="font-semibold text-slate-900">{days != null ? `${days} days` : '—'}</p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Due date</p>
                <p className="font-medium text-slate-800">{invoice.dueDate || '—'}</p>
              </div>
            </div>
          ) : null}
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Payment Date <span className="text-red-500">*</span>
            </label>
            <input
              type="date"
              value={formData.paymentDate}
              onChange={(e) => handleInputChange('paymentDate', e.target.value)}
              max={new Date().toISOString().split('T')[0]}
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5] ${
                errors.paymentDate ? 'border-red-300 bg-red-50' : 'border-gray-300'
              }`}
            />
            {errors.paymentDate && <p className="mt-1 text-sm text-red-600">{errors.paymentDate}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Payment Mode <span className="text-red-500">*</span>
            </label>
            <select
              value={formData.paymentMode}
              onChange={(e) => handleInputChange('paymentMode', e.target.value)}
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5] ${
                errors.paymentMode ? 'border-red-300 bg-red-50' : 'border-gray-300'
              }`}
            >
              <option value="">Select payment mode</option>
              <option value="NEFT">NEFT</option>
              <option value="RTGS">RTGS</option>
              <option value="IMPS">IMPS</option>
              <option value="Cheque">Cheque</option>
              <option value="Advance">Advance</option>
            </select>
            {errors.paymentMode && <p className="mt-1 text-sm text-red-600">{errors.paymentMode}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Bank Account <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={formData.bankAccount}
              onChange={(e) => handleInputChange('bankAccount', e.target.value)}
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5] ${
                errors.bankAccount ? 'border-red-300 bg-red-50' : 'border-gray-300'
              }`}
            />
            {errors.bankAccount && <p className="mt-1 text-sm text-red-600">{errors.bankAccount}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              UTR / Reference Number <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={formData.utrReference}
              onChange={(e) => handleInputChange('utrReference', e.target.value)}
              placeholder="Enter UTR or transaction reference number"
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5] ${
                errors.utrReference ? 'border-red-300 bg-red-50' : 'border-gray-300'
              }`}
            />
            {errors.utrReference && <p className="mt-1 text-sm text-red-600">{errors.utrReference}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Amount paid this UTR <span className="text-red-500">*</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500">₹</span>
              <input
                type="number"
                min={0}
                step="0.01"
                value={formData.amountPaid}
                onChange={(e) => handleInputChange('amountPaid', parseFloat(e.target.value) || 0)}
                className={`w-full pl-8 pr-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5] ${
                  errors.amountPaid ? 'border-red-300 bg-red-50' : 'border-gray-300'
                }`}
              />
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Already paid ₹{Number(invoice.totalPaid || 0).toLocaleString('en-IN')} · open ₹
              {openAmount.toLocaleString('en-IN')}
            </p>
            {errors.amountPaid && <p className="mt-1 text-sm text-red-600">{errors.amountPaid}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Payment receipt <span className="text-red-500">*</span>
            </label>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const file = e.dataTransfer.files[0];
                if (file) handleFileSelect(file);
              }}
              className={`rounded-lg border-2 border-dashed p-4 text-center ${
                isDragging ? 'border-[#1E88E5] bg-blue-50' : 'border-gray-300'
              }`}
            >
              {formData.receiptFile ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="truncate">{formData.receiptFile.name}</span>
                  <button
                    type="button"
                    onClick={() => handleInputChange('receiptFile', null)}
                    className="text-red-600"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <label className="cursor-pointer text-sm text-[#1E88E5]">
                  Drop file or browse
                  <input
                    type="file"
                    accept=".pdf,image/*"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleFileSelect(file);
                    }}
                  />
                </label>
              )}
            </div>
            {errors.receiptFile && <p className="mt-1 text-sm text-red-600">{errors.receiptFile}</p>}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">Remarks</label>
            <textarea
              value={formData.remarks}
              onChange={(e) => handleInputChange('remarks', e.target.value)}
              rows={2}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="rounded-lg border px-4 py-2 text-sm">
              Cancel
            </button>
            <button type="submit" className="rounded-lg bg-[#1E88E5] px-4 py-2 text-sm font-semibold text-white">
              Save UTR
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
