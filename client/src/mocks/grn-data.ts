import type { PoLedger } from '../components/feature/PoLedger';

export type GRNStatus = 'Pending Receipt' | 'Partially Received' | 'Fully Received' | 'Quality Rejected' | 'Cancelled';

export interface GRNLineAttachment {
  id: number;
  fileName: string;
  size?: number;
  mimeType?: string | null;
}

export interface GRNLineItem {
  id: string;
  poLineItemId?: number;
  description: string;
  orderedQty: number;
  receivedQty: number;
  pendingQty: number;
  unitPrice: number;
  poQuantity?: number;
  poUnitPrice?: number;
  total: number;
  condition: 'Good' | 'Damaged' | 'Pending Inspection';
  attachments?: GRNLineAttachment[];
  /** Refused at the gate: not accepted, still to be supplied. */
  rejectedQty?: number;
  /** Accepted first and sent back later. */
  returnedQty?: number;
  batchNumber?: string;
  expiryDate?: string;
  remarks?: string;
}

export interface GRNData {
  /** Server id; missing while the PO is still awaiting its GRN. */
  id?: number;
  /** Result of the PO vs GRN check. */
  reviewStatus?: 'approved' | 'rejected' | null;
  /** Raw status of the invoice created from this GRN. */
  invoiceStatus?: string | null;
  statusRaw?: string;
  /** This GRN's place among the deliveries on its PO. */
  deliveryNo?: number;
  deliveryCount?: number;
  /** Advance in the payment plan that has to be paid before goods are received. */
  advanceDue?: number;
  challanNumber?: string;
  vehicleNumber?: string;
  ewayBillNumber?: string;
  returns?: { returnNumber: string; date: string; reason: string; replacement: boolean; amount: number; items: string; noteNumber: string }[];
  canCancel?: boolean;
  /** Goods on this GRN without an invoice, with GST. */
  unbilled?: number;
  /** All GRNs, invoices and payments on the PO. */
  ledger?: PoLedger;
  grnNumber: string;
  poNumber: string;
  poId?: number;
  prId: string;
  prTitle: string;
  vendor: string;
  department: string;
  requester: string;
  poDate: string;
  expectedDeliveryDate: string;
  receivedDate: string | null;
  deliveryAddress: string;
  paymentTerms: string;
  lineItems: GRNLineItem[];
  subtotal: number;
  gstPercentage: number;
  taxAmount: number;
  grandTotal: number;
  receivedValue: number;
  status: GRNStatus;
  priority: 'high' | 'medium' | 'low';
  receivedBy: string | null;
  inspectedBy: string | null;
  remarks: string;
  /** True when row is a vendor-accepted PO waiting for GRN entry */
  awaitingEntry?: boolean;
  receiptHistory: {
    action: string;
    performedBy: string;
    role: string;
    date: string;
    notes: string;
  }[];
}

/** Mock list removed — GRN register loads vendor-accepted POs from API */
export const grnData: GRNData[] = [];
