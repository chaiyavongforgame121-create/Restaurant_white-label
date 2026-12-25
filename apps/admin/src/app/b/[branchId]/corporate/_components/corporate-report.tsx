import * as React from 'react';
import Form from 'next/form';
import { useTranslations } from 'next-intl';
import { formatMoney } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import { sumOf, type ReportCompany } from './corporate-model';

const COLUMNS = ['billed', 'paid', 'open_balance', 'overdue'] as const;
const HEADING = { billed: 'col.billed', paid: 'col.paid', open_balance: 'col.balance', overdue: 'col.overdue' } as const;
const FIELD = 'h-11 rounded-xl border border-border bg-background px-3 text-sm outline-none transition-colors focus-visible:border-primary';

/** Orders and money per company over some months: this branch's, or every branch's for whoever may see them all. */
export function CorporateReport({ basePath, months, range, allBranches, companies, currency }: {
  basePath: string;
  /** Newest first, with their names. */
  months: { value: string; label: string }[];
  range: { from: string; to: string };
  /** Null: this person sees one branch at a time. */
  allBranches: boolean | null;
  /** Null when the read failed: an empty table would read as "nothing billed". */
  companies: ReportCompany[] | null;
  currency: string;
}) {
  const t = useTranslations('corporate');
  const tRange = useTranslations('reports.range');
  const money = (n: number) => formatMoney(n, currency);
  const month = (name: 'from' | 'to') => (
    <select name={name} aria-label={`${t('report.range')}: ${t(`report.${name}`)}`} defaultValue={range[name]} className={FIELD}>
      {months.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
    </select>
  );

  return (
    <>
      {/* The key: a new address gives the fields its own values. */}
      <Form key={`${range.from}:${range.to}:${allBranches}`} action={basePath} className="mb-4 flex flex-wrap items-center gap-2">
        <input type="hidden" name="tab" value="report" />
        {month('from')}
        <span className="text-sm">{tRange('between')}</span>
        {month('to')}
        {allBranches !== null && (
          <label className="flex min-h-touch cursor-pointer items-center gap-2 px-2 text-sm">
            <input type="checkbox" name="all" value="1" defaultChecked={allBranches} className="h-5 w-5 accent-primary" />
            {t('report.allBranches')}
          </label>
        )}
        <Button type="submit" variant="soft">{t('report.show')}</Button>
      </Form>

      {companies === null ? (
        <Problem>{t('loadFailed')}</Problem>
      ) : companies.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">{t('report.empty')}</Card>
      ) : (
        <Card className="overflow-x-auto" tabIndex={0} role="region" aria-label={t('tabs.report')}>
          <table className="w-full text-sm">
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3 text-left font-semibold">{t('col.name')}</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.orders')}</th>
                {COLUMNS.map((c) => <th key={c} scope="col" className="px-4 py-3 text-right font-semibold">{t(HEADING[c])}</th>)}
              </tr>
            </thead>
            {companies.map((c) => (
              <tbody key={c.account_id} className="border-b border-border">
                <tr>
                  <th scope="row" className="px-4 py-3 text-left font-semibold">{c.name}</th>
                  <td className="px-4 py-3 text-right tabular-nums">{c.orders}</td>
                  {COLUMNS.map((k) => (
                    <td key={k} className={`px-4 py-3 text-right tabular-nums ${k === 'overdue' && c.overdue > 0 ? 'font-semibold text-danger' : ''}`}>
                      {money(c[k])}
                    </td>
                  ))}
                </tr>
                {(c.by_branch ?? []).map((b) => (
                  <tr key={b.branch_id} className="text-muted-foreground">
                    <th scope="row" className="px-4 pb-2 pl-8 text-left font-normal">{b.branch_name}</th>
                    <td />
                    <td className="px-4 pb-2 text-right tabular-nums">{money(b.billed)}</td>
                    <td className="px-4 pb-2 text-right tabular-nums">{money(b.paid)}</td>
                    <td colSpan={2} />
                  </tr>
                ))}
              </tbody>
            ))}
            {companies.length > 1 && (
              <tfoot>
                <tr className="font-semibold">
                  <th scope="row" className="px-4 py-3 text-left">{t('col.total')}</th>
                  <td className="px-4 py-3 text-right tabular-nums">{companies.reduce((n, c) => n + c.orders, 0)}</td>
                  {COLUMNS.map((k) => <td key={k} className="px-4 py-3 text-right tabular-nums">{money(sumOf(companies, (c) => c[k]))}</td>)}
                </tr>
              </tfoot>
            )}
          </table>
        </Card>
      )}
      <p className="mt-3 text-xs text-muted-foreground">{t('report.hint')}</p>
    </>
  );
}
