'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AlertTriangle, ChefHat } from 'lucide-react';
import { Badge, Card, EmptyState, cn } from '@favornoms/ui';
import { BOARD_STATUSES, boardDates, type BoardStatus, type InstallmentStatus } from './quote-model';

/** One event, its dates and amounts already written by the server. */
export interface BoardRow {
  id: string;
  name: string;
  when: string;
  customer: string;
  guests: number;
  total: string;
  paid: string;
  status: BoardStatus;
  due: { date: string; amount: string; status: InstallmentStatus; declined: boolean } | null;
  refundOpen: boolean;
}

interface Props {
  branchId: string;
  range: { from: string; to: string };
  /** By event time; null when the read failed: an empty board would read as "nothing booked". */
  rows: BoardRow[] | null;
  counts: Partial<Record<BoardStatus, number>>;
  days: { day: string; label: string; events: number }[];
  /** Events a day at most; 0 = no limit. */
  limit: number;
}

const STATUS_VARIANT: Record<BoardStatus, React.ComponentProps<typeof Badge>['variant']> = {
  inquiry: 'warning',
  quoted: 'info',
  accepted: 'warning',
  deposit_paid: 'info',
  balance_due: 'danger',
  paid: 'success',
  confirmed: 'success',
  completed: 'neutral',
  cancelled: 'neutral',
  closed: 'neutral',
};

export function StatusBadge({ status }: { status: BoardStatus }) {
  const t = useTranslations('catering.status');
  return <Badge variant={STATUS_VARIANT[status]}>{t(status)}</Badge>;
}

const DATE_CLS =
  'h-11 rounded-xl border border-border bg-background px-3 text-sm tabular-nums outline-none transition-colors focus-visible:border-primary';

export function CateringBoard({ branchId, range, rows, counts, days, limit }: Props) {
  const t = useTranslations('catering');
  const tRange = useTranslations('reports.range');
  const router = useRouter();
  const pathname = usePathname();
  const [status, setStatus] = React.useState<BoardStatus | null>(null);
  const [draft, setDraft] = React.useState(range);
  React.useEffect(() => setDraft({ from: range.from, to: range.to }), [range.from, range.to]);

  const setDate = (field: 'from' | 'to', value: string) => {
    const typed = { ...draft, [field]: value };
    // A year being typed passes through 0002, 0020 and 0202: nothing is read until it is a real one.
    if (![typed.from, typed.to].every((day) => /^2\d{3}-/.test(day))) return setDraft(typed);
    const next = boardDates(typed, field);
    setDraft(next);
    router.replace(`${pathname}?from=${next.from}&to=${next.to}`);
  };
  const href = (row: BoardRow) => `/b/${branchId}/catering/${row.id}`;
  const shown = (rows ?? []).filter((r) => !status || r.status === status);
  const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);

  // 'failed': the pay link ran out.
  const inTrouble = (r: BoardRow) => !!r.due && (r.due.declined || r.due.status === 'retry' || r.due.status === 'failed');
  const nextPayment = (r: BoardRow) => (
    <>
      {r.due && (
        <span className={cn('block', inTrouble(r) && 'font-semibold text-danger')}>
          {t('board.nextDue', { date: r.due.date })} · {r.due.amount}
          {r.due.declined && ` · ${t('board.cardDeclined')}`}
          {inTrouble(r) && ` · ${t(`installment.status.${r.due.status}`)}`}
        </span>
      )}
      {r.refundOpen && <span className="block font-semibold text-danger">{t('refund.title')}</span>}
    </>
  );

  return (
    <div className="container max-w-6xl py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="font-display text-3xl font-bold">{t('board.title')}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            aria-label={tRange('fromDate')}
            value={draft.from}
            onChange={(e) => setDate('from', e.target.value)}
            className={DATE_CLS}
          />
          <span aria-hidden>–</span>
          <input
            type="date"
            aria-label={tRange('toDate')}
            value={draft.to}
            onChange={(e) => setDate('to', e.target.value)}
            className={DATE_CLS}
          />
        </div>
      </header>

      {rows === null ? (
        <p role="alert" className="mt-6 flex items-center gap-2 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {t('loadFailed')}
        </p>
      ) : (
        <>
          <section aria-label={t('board.strip')} className="mt-6 hidden md:block">
            <h2 className="text-sm font-semibold text-muted-foreground">{t('board.strip')}</h2>
            <ol className="mt-2 grid grid-cols-7 gap-2">
              {days.map((d) => (
                <li
                  key={d.day}
                  className={cn(
                    'rounded-xl border border-border bg-card px-3 py-2 text-xs',
                    limit > 0 && d.events >= limit && 'border-warning bg-warning/10',
                  )}
                >
                  <span className="block text-muted-foreground">{d.label}</span>
                  <span className={cn('block tabular-nums', d.events > 0 && 'font-semibold')}>
                    {limit > 0 ? t('board.perDay', { count: d.events, limit }) : t('board.events', { count: d.events })}
                  </span>
                </li>
              ))}
            </ol>
          </section>

          <div role="group" aria-label={t('board.statusColumn')} className="mt-6 flex gap-2 overflow-x-auto pb-2">
            {[null, ...BOARD_STATUSES].map((s) => (
              <button
                key={s ?? 'all'}
                type="button"
                aria-pressed={status === s}
                onClick={() => setStatus(s)}
                className={cn(
                  'focus-ring min-h-touch shrink-0 rounded-full border px-4 text-sm font-semibold transition-colors',
                  status === s ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted',
                )}
              >
                {s ? t(`status.${s}`) : t('board.all')} <span className="tabular-nums">({s ? (counts[s] ?? 0) : total})</span>
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <Card className="mt-4 p-8">
              <EmptyState icon={<ChefHat className="h-8 w-8" />} title={t('board.empty')} />
            </Card>
          ) : (
            <>
              <ul className="mt-4 space-y-3 md:hidden">
                {shown.map((r) => (
                  <li key={r.id}>
                    <Link href={href(r)} className="focus-ring block rounded-2xl">
                      <Card className="p-4 text-sm">
                        <span className="flex items-start justify-between gap-3">
                          <span className="min-w-0 break-words text-base font-semibold">{r.name}</span>
                          <StatusBadge status={r.status} />
                        </span>
                        <span className="mt-1 block font-medium">{r.when}</span>
                        <span className="block text-muted-foreground">
                          {[t('board.guests', { count: r.guests }), r.customer].filter(Boolean).join(' · ')}
                        </span>
                        <span className="mt-2 block">{t('board.paidOf', { paid: r.paid, total: r.total })}</span>
                        {nextPayment(r)}
                      </Card>
                    </Link>
                  </li>
                ))}
              </ul>

              <Card className="mt-4 hidden overflow-x-auto md:block">
                <table className="w-full text-sm">
                  <thead className="border-b border-border text-left text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-3 font-semibold">{t('board.eventColumn')}</th>
                      <th scope="col" className="px-4 py-3 text-right font-semibold">{t('event.guests')}</th>
                      <th scope="col" className="px-4 py-3 text-right font-semibold">{t('totals.total')}</th>
                      <th scope="col" className="px-4 py-3 text-right font-semibold">{t('installment.status.paid')}</th>
                      <th scope="col" className="px-4 py-3 font-semibold">{t('board.nextPaymentColumn')}</th>
                      <th scope="col" className="px-4 py-3 font-semibold">{t('board.statusColumn')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr key={r.id} className="border-b border-border align-top last:border-0">
                        <th scope="row" className="px-4 py-3 text-left font-normal">
                          <Link href={href(r)} className="focus-ring rounded font-semibold text-primary hover:underline">
                            {r.name}
                          </Link>
                          <span className="block">{r.when}</span>
                          <span className="block text-muted-foreground">{r.customer}</span>
                        </th>
                        <td className="px-4 py-3 text-right tabular-nums">{r.guests}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.total}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.paid}</td>
                        <td className="px-4 py-3">{nextPayment(r)}</td>
                        <td className="px-4 py-3"><StatusBadge status={r.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  );
}
