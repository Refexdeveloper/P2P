import { useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { InvoiceUploadForm, type InvoicePayload } from '../../../components/invoice/InvoiceUploadForm';
import { accountsApi } from '../../../services/api';
import '../../../styles/dashboard-fx.css';
import '../../../styles/purchase-flow.css';

type InvData = {
  invoiceNumber?: string;
  poNumber: string;
  grnNumber?: string;
  vendorName?: string;
  paymentTerms?: string;
  amount?: number;
  taxAmount?: number;
  partOfPo?: boolean;
  stageLabel?: string;
  dueDate?: string;
  canSubmit?: boolean;
  status?: string;
};

/** Opened by the vendor from the emailed link, without signing in. */
export default function VendorInvoiceSubmitPage() {
  const { token = '' } = useParams();
  const [data, setData] = useState<InvData | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    accountsApi
      .getVendorInvoiceByToken(token)
      .then((res) => !cancelled && setData(res.data as InvData))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : 'This link is not valid'));
    return () => {
      cancelled = true;
    };
  }, [token]);

  const submit = async (payload: InvoicePayload) => {
    await accountsApi.submitVendorInvoiceByToken(token, payload);
    setDone(true);
  };

  const message = (icon: string, tone: string, title: string, text: ReactNode) => (
    <div className="px-6 py-12 text-center" role="status">
      <i className={`${icon} text-5xl`} style={{ color: tone }} aria-hidden></i>
      <h2 className="mt-3 text-xl font-bold text-[#0e1726]">{title}</h2>
      <p className="mx-auto mt-2 max-w-[44ch] text-[15px] text-[#3a4656]">{text}</p>
    </div>
  );

  return (
    <main className="pf-public font-sans">
      <div className="pf-modal">
        <div className="pf-modal-h">
          <div className="min-w-0">
            <h1 className="text-[22px] font-bold">Submit your invoice</h1>
            <p>{data && !error ? [data.vendorName, data.poNumber, data.grnNumber].filter(Boolean).join(' · ') : 'SIPL Procurement'}</p>
          </div>
        </div>
        {error ? (
          message('ri-link-unlink-m', '#b91f38', 'This link does not work', `${error}. Please ask your SIPL contact for a new link.`)
        ) : !data ? (
          <p className="px-6 py-12 text-center text-[15px] text-[#3a4656]">Loading…</p>
        ) : done ? (
          message('ri-checkbox-circle-fill', '#0c9f68', 'Invoice submitted', 'Thank you. The accounts team will now check it.')
        ) : !data.canSubmit ? (
          message('ri-lock-line', '#0f6b7a', 'Invoice already received', `You can no longer change it here. Current status: ${data.status}.`)
        ) : (
          <InvoiceUploadForm
            context={{ expected: data.amount || 0, expectedTax: data.taxAmount || 0, partOfPo: data.partOfPo, stageLabel: data.stageLabel, dueDate: data.dueDate, invoiceNumber: data.invoiceNumber }}
            onSubmit={submit}
            submitLabel="Submit invoice"
          />
        )}
      </div>
    </main>
  );
}
