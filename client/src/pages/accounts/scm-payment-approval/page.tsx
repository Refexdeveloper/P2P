import InvoiceVerificationPage from '../invoice-verification/page';

/** Payment Authorization: the manager's queue of checked invoices. */
export default function SCMPaymentApprovalPage() {
  return <InvoiceVerificationPage key="authorize" authorize />;
}
