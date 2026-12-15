import { useState } from 'react';
import type { InvoiceData } from '../../../../mocks/invoice-data';
import { accountsApi } from '../../../../services/api';
import { DetailList, DetailTabs, HistoryTimeline } from '../../../../components/feature/FxDetail';
import PoLedgerPanel, { PaymentLines, type LedgerActions } from '../../../../components/feature/PoLedger';
import { RecordFlow, flowProgress } from '../../../../components/feature/PurchaseFlow';
import { useFilePreview } from '../../../../components/feature/useFilePreview';
import { money, niceDate } from '../paymentStatus';

interface Props {
  invoice: InvoiceData;
  canDecide: boolean;
  onUploadPayment: (invoice: InvoiceData) => void;
  onSendBack: (invoice: InvoiceData) => void;
  actions: LedgerActions;
}

type Tab = 'payment' | 'po' | 'history';

export default function PaymentExpandedRow({ invoice, canDecide, onUploadPayment, onSendBack, actions }: Props) {
  const [tab, setTab] = useState<Tab>('payment');
  const [opening, setOpening] = useState('');
  const [fileError, setFileError] = useState('');
  const { openFile, preview } = useFilePreview();

  const paid = invoice.paymentStatus === 'Paid';
  const payments = invoice.payments || [];
  const settlements = invoice.settlements || [];
  const money0 = payments.filter((p) => !p.reversed).length + settlements.length === 0;
  const label = `${invoice.invoiceNumber} · ${invoice.vendor}`;
  const id = invoice.id || 0;

  const view = async (key: string, url: string, name: string) => {
    setOpening(key);
    setFileError('');
    try {
      await openFile(url, name);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : `Could not open ${name}`);
    } finally {
      setOpening('');
    }
  };

  const files = [
    invoice.hasInvoiceFile && {
      key: 'invoice',
      label: 'Vendor invoice',
      name: invoice.invoiceFileName || 'invoice.pdf',
      url: accountsApi.invoiceFileUrl(id),
      icon: 'ri-file-list-3-line',
    },
  ].filter((f): f is { key: string; label: string; name: string; url: string; icon: string } => Boolean(f));

  return (
    <div className="min-w-0 space-y-6">
      <RecordFlow
        needsGrn={invoice.needsGrn !== false}
        progress={flowProgress({ invoiceStatus: invoice.statusRaw, grnRejected: invoice.grnRejected, hasInvoiceFile: invoice.hasInvoiceFile, partPaid: Boolean(invoice.paidAmount) })}
      />
      <div className="mfx-bar">
        <DetailTabs<Tab>
          tabs={[
            { key: 'payment', label: payments.length ? `Payments (${payments.length})` : 'Payment' },
            { key: 'po', label: 'Whole PO' },
            { key: 'history', label: 'History' },
          ]}
          active={tab}
          onChange={setTab}
        />
        {(!paid || Boolean(invoice.retention)) && (
          <div className="mfx-actions">
            {invoice.ledger && !paid && (
              <button type="button" onClick={() => invoice.ledger && actions.ask({ kind: 'note', ledger: invoice.ledger, invoiceId: invoice.id })} className="tfx-btn secondary sm">
                <i className="ri-refund-2-line" aria-hidden></i> Credit or debit note
              </button>
            )}
            {(invoice.retention || 0) > 0 && (
              <button type="button" onClick={() => actions.ask({ kind: 'release', invoiceId: id, label, amount: invoice.retention || 0 })} className="tfx-btn secondary sm">
                <i className="ri-lock-unlock-line" aria-hidden></i> Pay kept-back money
              </button>
            )}
            {canDecide && !paid && money0 && (
              <button type="button" onClick={() => onSendBack(invoice)} className="tfx-btn mfx-danger sm">
                <i className="ri-arrow-go-back-line" aria-hidden></i> Send back
              </button>
            )}
            {!paid && !invoice.grnRejected && (
              <button type="button" onClick={() => onUploadPayment(invoice)} className="tfx-btn primary sm">
                <i className="ri-bank-card-line" aria-hidden></i> {money0 ? 'Record payment' : 'Pay the rest'}
              </button>
            )}
          </div>
        )}
      </div>

      {tab === 'po' && invoice.ledger ? (
        <PoLedgerPanel ledger={invoice.ledger} currentInvoiceId={invoice.id} canOpenProof actions={actions} />
      ) : tab === 'payment' ? (
        <>
          {!paid && invoice.discrepancies.length > 0 && (
            <p className="pf-note orange">
              <i className="ri-error-warning-line" aria-hidden></i>
              {invoice.discrepancies.join('. ')}
            </p>
          )}
          {payments.length + settlements.length > 0 && (
            <div className="space-y-4">
              <dl className="pl-facts">
                <div><dt>Invoice total</dt><dd>{money(invoice.invoiceGrandTotal)}</dd></div>
                <div><dt>Already paid</dt><dd className="!text-[#08764d]">{money(invoice.paidAmount || 0)}</dd></div>
                <div><dt>Left to pay</dt><dd>{money(invoice.balance || 0)}</dd></div>
                {(invoice.deducted || 0) > 0 && <div><dt>Deducted, for example TDS</dt><dd>{money(invoice.deducted || 0)}</dd></div>}
                {(invoice.retention || 0) > 0 && <div><dt>Kept back, still to pay</dt><dd>{money(invoice.retention || 0)}</dd></div>}
              </dl>
              <PaymentLines invoiceId={id} label={label} payments={payments} settlements={settlements} canOpen actions={actions} />
            </div>
          )}
          <div className={payments.length + settlements.length ? 'mfx-section' : undefined}>
            <DetailList
              title="Invoice"
              items={[
                ...(invoice.stage ? [{ label: 'Payment plan', value: `${invoice.stage.label} · payment ${invoice.stage.no} of ${invoice.stage.count}` }] : []),
                { label: 'Total with GST', value: money(invoice.invoiceGrandTotal) },
                { label: 'GST', value: money(invoice.invoiceGST) },
                { label: 'PO total', value: money(invoice.poGrandTotal) },
                { label: 'Invoice date', value: niceDate(invoice.invoiceDate) },
                { label: 'Due date', value: niceDate(invoice.dueDate) },
                { label: 'Payment terms', value: invoice.paymentTerms },
                { label: 'Requester', value: invoice.requester },
                { label: 'PR', value: [invoice.prId, invoice.prTitle].filter(Boolean).join(' · '), wide: true },
              ]}
            />
          </div>
          <div className="mfx-section space-y-2.5">
            <h3 className="mfx-h">Documents</h3>
            {fileError && <p className="pf-note red" role="alert">{fileError}</p>}
            {files.length === 0 && <p className="text-sm text-slate-600">No files on this invoice.</p>}
            {files.map((file) => (
              <div key={file.key} className="mfx-file">
                <span className="mfx-file-ic"><i className={file.icon} aria-hidden /></span>
                <div className="min-w-[160px] flex-1">
                  <p className="break-all text-sm font-semibold text-[#16222f]">{file.name}</p>
                  <p className="mt-0.5 text-[13px] text-[#5f6b79]">{file.label}</p>
                </div>
                <button type="button" disabled={Boolean(opening)} onClick={() => void view(file.key, file.url, file.name)} className="tfx-btn secondary mfx-rowbtn">
                  <i className="ri-eye-line" aria-hidden></i> {opening === file.key ? 'Opening…' : 'View'}
                </button>
              </div>
            ))}
          </div>
        </>
      ) : (
        <HistoryTimeline items={invoice.approvalHistory} />
      )}
      {preview}
    </div>
  );
}
