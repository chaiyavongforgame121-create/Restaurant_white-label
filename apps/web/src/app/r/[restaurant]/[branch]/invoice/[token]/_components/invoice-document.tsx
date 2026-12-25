import * as React from 'react';
import { formatMoney, intlLocaleFor, type UiLocale } from '@favornoms/shared';
import type { CorporateInvoice, CorporateInvoiceStatus } from '@favornoms/database/queries';
import { Badge, type BadgeProps } from '@favornoms/ui';

/** The status chip's colour; the words always carry it too. */
export const INVOICE_BADGE: Record<CorporateInvoiceStatus, BadgeProps['variant']> = {
  open: 'info',
  overdue: 'danger',
  paid: 'success',
  void: 'muted',
  written_off: 'neutral',
};

/** "Jan 5, 2027", of a day ('YYYY-MM-DD') or of an instant in a time zone. The server's and the browser's spaces differ: made plain. */
export const billDate = (value: string, locale: UiLocale, timeZone: string) =>
  new Intl.DateTimeFormat(intlLocaleFor(locale), {
    timeZone: value.length === 10 ? 'UTC' : timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
    .format(new Date(value))
    .replace(/[\u00a0\u202f]/g, ' ');

interface Props {
  invoice: CorporateInvoice;
  /** The `corporate` texts in the invoice's language, which is not always the reader's. */
  t: (key: string, values?: Record<string, string | number>) => string;
  locale: UiLocale;
  timeZone: string;
  store: string;
}

/** The invoice itself, on screen and on paper (docs/phase2/wave5-corporate.md §11.4). */
export function InvoiceDocument({ invoice: i, t, locale, timeZone, store }: Props) {
  const date = (value: string) => billDate(value, locale, timeZone);
  const open = i.status === 'open' || i.status === 'overdue';
  const to = i.bill_to;
  const facts = [
    [t('invoice.issued'), date(i.issued_at)],
    [t('invoice.due'), date(i.due_date)],
    [t('invoice.period'), `${date(i.period_start)} – ${date(i.period_end)}`],
  ];
  return (
    <article className="print-sheet space-y-6 rounded-2xl border border-border bg-card p-5 text-sm md:p-8 print:border-0 print:p-0">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="break-words font-display text-2xl font-bold">{t('invoice.title', { number: i.number })}</h1>
          {i.status !== 'open' && (
            <Badge variant={INVOICE_BADGE[i.status]} className="mt-1 border border-current text-sm uppercase">
              {t(`status.${i.status}`)}
            </Badge>
          )}
        </div>
        <dl className="space-y-1">
          {facts.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </header>

      <div className="grid gap-4 sm:grid-cols-2 print:grid-cols-2">
        <section className="min-w-0 break-words">
          <h2 className="font-semibold text-muted-foreground">{t('invoice.from')}</h2>
          <p className="font-semibold">{i.restaurant_name}</p>
          <p>{i.branch.name}</p>
          {i.branch.address && <p className="whitespace-pre-line">{i.branch.address}</p>}
        </section>
        <section className="min-w-0 break-words">
          <h2 className="font-semibold text-muted-foreground">{t('invoice.billTo')}</h2>
          <p className="font-semibold">{to.legal_name || to.name}</p>
          {to.legal_name && to.legal_name !== to.name && <p>{to.name}</p>}
          {to.billing_address && <p className="whitespace-pre-line">{to.billing_address}</p>}
          {to.billing_email && <p>{to.billing_email}</p>}
          {to.tax_id && <p>{t('invoice.taxId', { id: to.tax_id })}</p>}
        </section>
      </div>

      <ul className="divide-y divide-border border-y border-border md:hidden print:hidden">
        {i.lines.map((l, n) => (
          <li key={n} className="flex justify-between gap-3 py-2">
            <div className="min-w-0 break-words">
              <p className="font-medium">{l.description}</p>
              <p className="text-muted-foreground">{[date(l.service_date), l.member_name, l.office_name].filter(Boolean).join(' · ')}</p>
            </div>
            <p className="shrink-0 tabular-nums">{formatMoney(l.amount)}</p>
          </li>
        ))}
      </ul>
      <table className="hidden w-full text-left md:table print:table">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="py-2 pr-3 font-semibold">{t('portal.col.date')}</th>
            <th scope="col" className="py-2 pr-3 font-semibold">{t('invoice.colDescription')}</th>
            <th scope="col" className="py-2 pr-3 font-semibold">{t('portal.col.person')}</th>
            <th scope="col" className="py-2 pr-3 font-semibold">{t('portal.col.office')}</th>
            <th scope="col" className="py-2 text-right font-semibold">{t('invoice.colAmount')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {i.lines.map((l, n) => (
            <tr key={n} className="break-inside-avoid align-top">
              <td className="whitespace-nowrap py-2 pr-3">{date(l.service_date)}</td>
              <td className="break-words py-2 pr-3">{l.description}</td>
              <td className="break-words py-2 pr-3">{l.member_name}</td>
              <td className="break-words py-2 pr-3">{l.office_name}</td>
              <td className="py-2 text-right tabular-nums">{formatMoney(l.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <dl className="ml-auto max-w-xs break-inside-avoid space-y-1">
        <Total label={t('invoice.total')} amount={i.total} />
        <Total label={t('invoice.paid')} amount={i.amount_paid} />
        {/* Nobody owes the rest of a voided or written-off invoice. */}
        {(open || i.status === 'paid') && <Total label={t('invoice.balance')} amount={i.balance} strong />}
      </dl>

      {i.payments.length > 0 && (
        <section className="break-inside-avoid">
          <h2 className="font-semibold">{t('invoice.payments')}</h2>
          <ul className="mt-1 divide-y divide-border">
            {i.payments.map((p, n) => (
              <li key={n} className="flex justify-between gap-3 py-2">
                <span>{date(p.created_at)} · {t(`invoice.method.${p.method}`)}</span>
                <span className="tabular-nums">{formatMoney(p.amount)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="break-inside-avoid space-y-2 border-t border-border pt-4 text-muted-foreground">
        {open && i.balance > 0 && !i.can_pay && <p className="font-medium text-foreground">{t('invoice.payOther', { store })}</p>}
        <p>{t('invoice.taxNote')}</p>
        <p>{t('invoice.terms', { days: i.net_terms_days })}</p>
        <p>{t('invoice.contact', { store })}</p>
      </footer>
    </article>
  );
}

function Total({ label, amount, strong }: { label: string; amount: number; strong?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-4 ${strong ? 'text-lg font-bold' : ''}`}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{formatMoney(amount)}</dd>
    </div>
  );
}
