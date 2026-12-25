'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { agingBuckets, formatMoney, localDay } from '@favornoms/shared';
import type { CorporateInvoiceRow, CorporateManagerView, CorporatePortal } from '@favornoms/database/queries';
import { Badge, Card, useUiLocale } from '@favornoms/ui';
import { billDate, INVOICE_BADGE } from '../../../invoice/[token]/_components/invoice-document';
import { PrintButton } from '../../../invoice/[token]/_components/invoice-pay-button';

const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
const balanceCents = (i: CorporateInvoiceRow) => Math.round(i.total * 100) - Math.round(i.amount_paid * 100);

/** The company's invoices, and the statement of what is still owed (docs/phase2/wave5-corporate.md §11.3). */
export function CompanyInvoices({ portal, store, timezone }: { portal: CorporatePortal & CorporateManagerView; store: string; timezone: string }) {
  const t = useTranslations('corporate');
  const locale = useUiLocale();
  const { invoices } = portal;
  const [today] = React.useState(() => localDay(Date.now(), timezone));
  const day = (value: string) => billDate(value, locale, timezone);
  const period = (i: CorporateInvoiceRow) => `${day(i.period_start)} – ${day(i.period_end)}`;

  const owed = invoices.filter((i) => (i.status === 'open' || i.status === 'overdue') && balanceCents(i) > 0);
  const aging = agingBuckets(owed.map((i) => ({ dueDate: i.due_date, balanceCents: balanceCents(i) })), today);
  const payments = invoices
    .flatMap((i) => i.payments.map((p) => ({ ...p, number: i.number })))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

  const number = (i: CorporateInvoiceRow) => (
    <Link href={i.invoice_path} className="focus-ring inline-flex min-h-touch items-center font-semibold text-primary underline">
      {i.number}
    </Link>
  );

  const status = (i: CorporateInvoiceRow) => <Badge variant={INVOICE_BADGE[i.status]}>{t(`status.${i.status}`)}</Badge>;

  if (invoices.length === 0) return <Card className="p-5 text-sm text-muted-foreground">{t('portal.noInvoices')}</Card>;
  return (
    <>
      <Card className="p-5 print:hidden">
        <h3 className="font-display text-lg font-semibold">{t('portal.tabs.invoices')}</h3>
        <ul className="mt-2 divide-y divide-border text-sm md:hidden">
          {invoices.map((i) => (
            <li key={i.id} className="py-3">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                {number(i)}
                {status(i)}
              </div>
              <p className="break-words text-muted-foreground">{i.branch_name} · {period(i)}</p>
              <p>{t('portal.col.due')}: {day(i.due_date)}</p>
              <p className="tabular-nums">
                {t('portal.col.total')}: {formatMoney(i.total)} · {t('portal.col.paid')}: {formatMoney(i.amount_paid)}
              </p>
            </li>
          ))}
        </ul>
        <table className="mt-2 hidden w-full text-left text-sm md:table">
          <thead>
            <tr className="border-b border-border">
              {(['number', 'store', 'period', 'due', 'status'] as const).map((c) => (
                <th key={c} scope="col" className="py-2 pr-3 font-semibold">{t(`portal.col.${c}`)}</th>
              ))}
              <th scope="col" className="py-2 pr-3 text-right font-semibold">{t('portal.col.total')}</th>
              <th scope="col" className="py-2 text-right font-semibold">{t('portal.col.paid')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {invoices.map((i) => (
              <tr key={i.id}>
                <td className="pr-3">{number(i)}</td>
                <td className="break-words pr-3">{i.branch_name}</td>
                <td className="pr-3">{period(i)}</td>
                <td className="whitespace-nowrap pr-3">{day(i.due_date)}</td>
                <td className="pr-3">{status(i)}</td>
                <td className="pr-3 text-right tabular-nums">{formatMoney(i.total)}</td>
                <td className="text-right tabular-nums">{formatMoney(i.amount_paid)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card className="print-sheet space-y-5 p-5 print:border-0 print:p-0 print:shadow-none">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-display text-lg font-semibold">{t('portal.statement')}</h3>
            <p className="break-words text-sm">{portal.account.name}</p>
            <p className="break-words text-sm text-muted-foreground">{store} · {t('portal.asOf', { date: day(today) })}</p>
          </div>
          <PrintButton label={t('portal.print')} />
        </header>

        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-5">
          {BUCKETS.map((b) => (
            <div key={b} className="flex items-baseline justify-between gap-3 lg:block">
              <dt className="text-muted-foreground">{t(`aging.${b}`)}</dt>
              <dd className="font-semibold tabular-nums">{formatMoney(aging[b] / 100)}</dd>
            </div>
          ))}
        </dl>

        <section>
          <h4 className="text-sm font-semibold">{t('portal.openInvoices')}</h4>
          {owed.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">{t('portal.allPaid')}</p>
          ) : (
            <ul className="mt-1 divide-y divide-border text-sm">
              {owed.map((i) => (
                <li key={i.id} className="flex flex-wrap justify-between gap-x-3 py-2">
                  <span className="min-w-0 break-words">{i.number} · {i.branch_name} · {t('portal.col.due')}: {day(i.due_date)} · {t(`status.${i.status}`)}</span>
                  <span className="font-semibold tabular-nums">{formatMoney(balanceCents(i) / 100)}</span>
                </li>
              ))}
              <li className="flex justify-between gap-3 py-2 font-semibold">
                <span>{t('invoice.balance')}</span>
                <span className="tabular-nums">{formatMoney(owed.reduce((sum, i) => sum + balanceCents(i), 0) / 100)}</span>
              </li>
            </ul>
          )}
        </section>

        <section>
          <h4 className="text-sm font-semibold">{t('invoice.payments')}</h4>
          {payments.length === 0 ? (
            <p className="mt-1 text-sm text-muted-foreground">{t('portal.noPayments')}</p>
          ) : (
            <ul className="mt-1 divide-y divide-border text-sm">
              {payments.map((p) => (
                <li key={p.id} className="flex flex-wrap justify-between gap-x-3 py-2">
                  <span className="min-w-0 break-words">
                    {[day(p.created_at), p.number, t(`invoice.method.${p.method}`), p.reference].filter(Boolean).join(' · ')}
                  </span>
                  <span className="tabular-nums">{formatMoney(p.amount)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </Card>
    </>
  );
}
