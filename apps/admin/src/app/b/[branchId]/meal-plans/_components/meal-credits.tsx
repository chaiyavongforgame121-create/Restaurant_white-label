'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Download } from 'lucide-react';
import { formatCurrency } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { MealCreditSheet, type CreditAccess, type CreditOwner } from './meal-credit-sheet';
import { creditCsv, type CreditReport } from './meal-plan-model';
import { Done, Problem } from './meal-plans-view';

interface Props {
  /** Null when the read failed: zeros would read as "nothing owed". */
  report: CreditReport | null;
  /** The report's time and months in words, written by the server; months as in report.by_month. */
  asOf: string;
  months: string[];
  /** The branch's date, for the file's name. */
  today: string;
  canAdjust: boolean;
  credit: CreditAccess;
}

const MONTH_COLUMNS = ['purchased', 'spent', 'refunded', 'expired'] as const;

export function MealCredits({ report, asOf, months, today, canAdjust, credit }: Props) {
  const t = useTranslations('mealPlans');
  const [open, setOpen] = React.useState<CreditOwner | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  if (!report) return <Problem>{t('loadFailed')}</Problem>;

  const money = (n: number) => formatCurrency(n, credit.currency);
  const download = () => {
    const url = URL.createObjectURL(new Blob([creditCsv(report, (key) => t(`report.${key}`))], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `meal-credit-${today}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const figures = [
    ['earmarked', report.earmarked],
    ['general', report.general_paid],
    ['bonus', report.general_bonus],
    ['expiring', report.expiring_30d],
  ] as const;

  return (
    <>
      <Done text={done} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t('report.asOf')}: {asOf}</p>
        <Button variant="soft" leftIcon={<Download className="h-4 w-4" />} onClick={download}>{t('credits.csv')}</Button>
      </div>
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {figures.map(([key, value]) => (
          <Card key={key} className="p-4">
            <dt className="text-xs text-muted-foreground">{t(`report.${key}`)}</dt>
            <dd className="mt-1 text-xl font-bold tabular-nums">{money(value)}</dd>
          </Card>
        ))}
      </dl>

      <h2 className="mt-8 text-base font-semibold">{t('credits.customers')}</h2>
      {report.top_customers.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">{t('credits.noCustomers')}</p>
      ) : (
        <Card className="mt-2 px-4">
          <ul className="divide-y divide-border text-sm">
            {report.top_customers.map((c) => {
              const name = c.name || c.phone || t('subs.noName');
              return (
                <li key={c.customer_id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="break-words font-semibold">{name}</p>
                    {c.name && c.phone && <p className="text-muted-foreground">{c.phone}</p>}
                    <p className="tabular-nums">
                      {t('report.earmarked')}: {money(c.earmarked)}
                      <br />
                      {t('report.credit')}: {money(c.general)}
                    </p>
                  </div>
                  {canAdjust && (
                    <Button
                      variant="soft"
                      size="sm"
                      className="max-md:min-h-touch"
                      aria-label={`${t('credits.manage')}: ${name}`}
                      onClick={() => { setDone(null); setOpen({ id: c.customer_id, name }); }}
                    >
                      {t('credits.manage')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <h2 className="mt-8 text-base font-semibold">{t('credits.byMonth')}</h2>
      <p className="text-xs text-muted-foreground">{t('credits.byMonthHint')}</p>
      <Card className="mt-2 overflow-x-auto" tabIndex={0} role="region" aria-label={t('credits.byMonth')}>
        <table className="w-full text-sm">
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-3 text-left font-semibold">{t('report.month')}</th>
              {MONTH_COLUMNS.map((key) => <th key={key} scope="col" className="px-4 py-3 text-right font-semibold">{t(`report.${key}`)}</th>)}
            </tr>
          </thead>
          <tbody>
            {report.by_month.map((m, i) => (
              <tr key={m.month} className="border-b border-border last:border-0">
                <th scope="row" className="whitespace-nowrap px-4 py-3 text-left font-normal">{months[i]}</th>
                {MONTH_COLUMNS.map((key) => <td key={key} className="px-4 py-3 text-right tabular-nums">{money(m[key])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {open && (
        <MealCreditSheet
          customer={open}
          access={credit}
          onClose={() => setOpen(null)}
          onDone={(text) => { setOpen(null); setDone(text); }}
        />
      )}
    </>
  );
}
