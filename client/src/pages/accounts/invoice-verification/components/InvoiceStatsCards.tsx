import AnimatedKpiCard, { type KpiVariant } from '../../../../components/feature/AnimatedKpiCard';
import { InvoiceData, InvoiceStatus } from '../../../../mocks/invoice-data';

interface Props {
  invoices: InvoiceData[];
  /** Show only these cards. */
  only?: InvoiceStatus[];
  filter: 'all' | InvoiceStatus;
  onFilter: (key: 'all' | InvoiceStatus) => void;
}

const CARDS: Array<{
  status: InvoiceStatus;
  label: string;
  variant: KpiVariant;
  sub: string;
  empty: string;
  live?: boolean;
}> = [
  { status: 'Pending Verification', label: 'Pending Verification', variant: 'pending_approval', sub: 'Waiting for your check', empty: 'Nothing to verify', live: true },
  { status: 'Matched', label: 'Matched', variant: 'approved', sub: 'Ready to send on', empty: 'None matched yet' },
  { status: 'Pending Manager Approval', label: 'Pending Manager', variant: 'draft', sub: 'With Accounts Manager', empty: 'None with manager', live: true },
  { status: 'Discrepancy', label: 'Discrepancy', variant: 'mismatch', sub: 'Needs correction', empty: 'No discrepancies', live: true },
  { status: 'On Hold', label: 'On Hold', variant: 'hold', sub: 'Paused for now', empty: 'Nothing on hold' },
  { status: 'Approved for Payment', label: 'Approved', variant: 'payments', sub: 'Cleared for payment', empty: 'None approved yet' },
  { status: 'Paid', label: 'Paid', variant: 'ready', sub: 'Payment recorded', empty: 'None paid yet' },
];

export default function InvoiceStatsCards({ only, invoices, filter, onFilter }: Props) {
  // The main view keeps its six cards; Paid belongs to the manager's view.
  const cards = CARDS.filter((c) => (only ? only.includes(c.status) : c.status !== 'Paid'));
  return (
    <div className={`tfx-kpis-6 grid w-full min-w-0 grid-cols-1 items-stretch gap-3 sm:grid-cols-2 md:grid-cols-3 ${only ? '' : 'xl:grid-cols-6'}`}>
      {cards.map((card, i) => {
        const value = invoices.filter((inv) => inv.status === card.status).length;
        return (
          <AnimatedKpiCard
            key={card.status}
            title={card.label}
            value={value}
            variant={card.variant}
            index={i}
            total={invoices.length}
            subtitle={value ? card.sub : card.empty}
            live={Boolean(card.live && value)}
            selected={filter === card.status}
            toastText={filter === card.status ? 'Showing all invoices' : `Showing ${card.label.toLowerCase()} invoices`}
            onClick={() => onFilter(filter === card.status ? 'all' : card.status)}
          />
        );
      })}
    </div>
  );
}
