import AnimatedKpiCard from '../../../../components/feature/AnimatedKpiCard';
import type { InvoiceData } from '../../../../mocks/invoice-data';
import { isOverdue, isPartPaid, type PaymentFilter } from '../paymentStatus';

const compactInr = (n: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', notation: 'compact', maximumFractionDigits: 1 }).format(n);

interface Props {
  invoices: InvoiceData[];
  filter: PaymentFilter;
  onFilter: (key: PaymentFilter) => void;
}

export default function PaymentStatsCards({ invoices, filter, onFilter }: Props) {
  const due = invoices.filter((i) => i.paymentStatus !== 'Paid');
  const overdue = invoices.filter(isOverdue);
  const paid = invoices.filter((i) => i.paymentStatus === 'Paid');
  const part = invoices.filter(isPartPaid);
  const total = (rows: InvoiceData[], key: 'balance' | 'paidAmount') => compactInr(rows.reduce((s, i) => s + (i[key] || 0), 0));
  const sum = (rows: InvoiceData[]) => total(rows, 'balance');
  const cards = [
    { key: 'due', title: 'To pay', rows: due, variant: 'payments', sub: due.length ? `${sum(due)} to release` : 'Nothing to pay', live: due.length > 0 },
    { key: 'part', title: 'Part paid', rows: part, variant: 'hold', sub: part.length ? `${total(part, 'paidAmount')} paid, ${sum(part)} left` : 'No part payments', live: part.length > 0 },
    { key: 'overdue', title: 'Overdue', rows: overdue, variant: 'overdue', sub: overdue.length ? `${sum(overdue)} past due date` : 'Nothing overdue', live: overdue.length > 0 },
    { key: 'paid', title: 'Paid', rows: paid, variant: 'approved', sub: paid.length ? `${total(paid, 'paidAmount')} paid out` : 'None paid yet', live: false },
  ] as const;

  return (
    <div className="tfx-kpis-6 grid w-full min-w-0 grid-cols-1 items-stretch gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {cards.map((card, i) => (
        <AnimatedKpiCard
          key={card.key}
          title={card.title}
          value={card.rows.length}
          variant={card.variant}
          index={i}
          total={invoices.length}
          subtitle={card.sub}
          live={card.live}
          selected={filter === card.key}
          toastText={filter === card.key ? 'Showing all payments' : `Showing ${card.title.toLowerCase()}`}
          onClick={() => onFilter(filter === card.key ? 'all' : card.key)}
        />
      ))}
    </div>
  );
}
