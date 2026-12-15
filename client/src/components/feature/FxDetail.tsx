import type { ReactNode } from 'react';
import { formatPersonRoleSuffix } from '../../utils/roleDisplay';

/** Row-detail building blocks shared by 3-Way Match and GRN. Styles: styles/match-fx.css. */

export type DetailItem = { label: string; value?: ReactNode; wide?: boolean };

export function DetailList({ title, items }: { title?: string; items: DetailItem[] }) {
  return (
    <div>
      {title ? <h3 className="mfx-h mb-4">{title}</h3> : null}
      <dl className="mfx-dl">
        {items.map((item) => (
          <div key={item.label} className={item.wide ? 'wide' : undefined}>
            <dt>{item.label}</dt>
            <dd>{item.value || '—'}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function DetailTabs<K extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: { key: K; label: string }[];
  active: K;
  onChange: (key: K) => void;
}) {
  return (
    <div className="mfx-tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.key} type="button" role="tab" aria-selected={active === t.key} onClick={() => onChange(t.key)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

type HistoryItem = { action: string; performedBy: string; role: string; date: string; notes?: string };

function historyTone(action: string) {
  const a = action.toLowerCase();
  if (/reject|fail|discrepan/.test(a)) return { tone: 'red', icon: 'ri-close-line' };
  if (/partial|hold/.test(a)) return { tone: 'orange', icon: 'ri-pause-line' };
  if (/received|closed|confirmed|approved|verified|match|paid/.test(a)) return { tone: '', icon: 'ri-check-line' };
  return { tone: 'teal', icon: 'ri-time-line' };
}

export function HistoryTimeline({ items }: { items: HistoryItem[] }) {
  if (!items.length) return <p className="py-6 text-center text-sm text-slate-500">No history yet</p>;
  return (
    <ol className="mfx-time">
      {items.map((h, i) => {
        const { tone, icon } = historyTone(h.action);
        return (
          <li key={i}>
            <span className={`mfx-time-ic ${tone}`}>
              <i className={icon} aria-hidden></i>
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[#16222f]">{h.action}</p>
              <p className="mt-0.5 text-[13px] text-[#5f6b79]">
                {h.performedBy}
                {formatPersonRoleSuffix(h.role, h.performedBy)} · {h.date}
              </p>
              {h.notes ? <p className="mt-1 text-[13px] text-[#3a4656]">{h.notes}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
