'use client';

import * as React from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { ExternalLink, FileText } from 'lucide-react';
import { formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, Sheet, cn, useConfirm, usePrompt } from '@favornoms/ui';
import { Done, Problem } from '../../meal-plans/_components/meal-plans-view';
import { useCorporateSave } from './corporate-client';
import { INVOICE_STATUSES, balanceOf, invoiceActions, paymentKey, type InvoiceRow, type InvoiceStatus } from './corporate-model';
import { RecordPaymentDialog } from './record-payment-dialog';

/** The same for every invoice of the page. */
export interface InvoiceAccess {
  branchId: string;
  /** The storefront's origin, for the invoice pages. */
  siteBase: string;
  currency: string;
  symbol: string;
  canDecide: boolean;
}

interface Props {
  invoices: InvoiceRow[];
  /** Every date of the invoices in words, written by the server. */
  dates: Record<string, string>;
  access: InvoiceAccess;
  /** The branch's list names each company; a company's page names the branches. */
  names: 'company' | 'branch';
}

const STATUS_VARIANT: Record<InvoiceStatus, React.ComponentProps<typeof Badge>['variant']> = {
  open: 'info',
  overdue: 'danger',
  paid: 'success',
  written_off: 'neutral',
  void: 'neutral',
};
const LINK = 'focus-ring inline-flex min-h-touch items-center gap-1.5 rounded font-semibold text-primary hover:underline';

function StatusBadge({ status }: { status: InvoiceStatus }) {
  const t = useTranslations('corporate.invoiceStatus');
  return <Badge variant={STATUS_VARIANT[status]}>{t(status)}</Badge>;
}

export function InvoicesTable({ invoices, dates, access, names }: Props) {
  const t = useTranslations('corporate');
  const [status, setStatus] = React.useState<InvoiceStatus | null>(null);
  const [open, setOpen] = React.useState<{ id: string; view: 'details' | 'payment' } | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  const money = (n: number) => formatMoney(n, access.currency);
  const shown = invoices.filter((i) => !status || i.status === status);
  // Read from the page again after each action, so an open sheet never shows an old balance.
  const current = open && invoices.find((i) => i.id === open.id);
  const finish = (text: string) => {
    setOpen(null);
    setDone(text);
  };
  const period = (i: InvoiceRow) => `${dates[i.period_start]} – ${dates[i.period_end]}`;
  const name = (i: InvoiceRow) =>
    names === 'branch' ? i.branch_name : (
      <Link href={`/b/${access.branchId}/corporate/${i.account_id}`} className="focus-ring rounded hover:underline">{i.account_name}</Link>
    );
  const overpaid = (i: InvoiceRow) =>
    balanceOf(i) < 0 && <span className="block font-semibold text-danger">{t('invoices.overpaid', { amount: money(-balanceOf(i)) })}</span>;
  const details = (i: InvoiceRow) => (
    <Button
      variant="soft"
      size="sm"
      className="max-md:min-h-touch"
      aria-label={`${t('invoices.details')}: ${i.number}`}
      onClick={() => { setDone(null); setOpen({ id: i.id, view: 'details' }); }}
    >
      {t('invoices.details')}
    </Button>
  );

  return (
    <>
      <Done text={done} />
      {invoices.length === 0 ? (
        <Card className="p-8"><EmptyState icon={<FileText className="h-8 w-8" />} title={t('invoices.empty')} /></Card>
      ) : (
        <>
          <div role="group" aria-label={t('col.status')} className="flex gap-2 overflow-x-auto pb-2">
            {[null, ...INVOICE_STATUSES].map((s) => {
              const count = s ? invoices.filter((i) => i.status === s).length : invoices.length;
              return (s === null || count > 0 || s === status) && (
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
                  {s ? t(`invoiceStatus.${s}`) : t('invoices.all')} <span className="tabular-nums">({count})</span>
                </button>
              );
            })}
          </div>

          <ul className="mt-2 space-y-3 md:hidden">
            {shown.map((i) => (
              <li key={i.id}>
                <Card className="p-4 text-sm">
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0 break-words text-base font-semibold">{name(i)}</span>
                    <StatusBadge status={i.status} />
                  </span>
                  <span className="block">{i.number} · {t('col.due')}: {dates[i.due_date]}</span>
                  <span className="block text-muted-foreground">{period(i)}</span>
                  <span className="block tabular-nums">
                    {t('col.total')}: {money(i.total)} · {t('col.paid')}: {money(i.amount_paid)}
                  </span>
                  {overpaid(i)}
                  <span className="mt-3 block">{details(i)}</span>
                </Card>
              </li>
            ))}
          </ul>

          <Card className="mt-2 hidden overflow-x-auto md:block" tabIndex={0} role="region" aria-label={t('tabs.invoices')}>
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('col.number')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t(names === 'branch' ? 'col.branch' : 'col.name')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('col.due')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.total')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.paid')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('col.status')}</th>
                  <th scope="col" className="px-4 py-3"><span className="sr-only">{t('invoices.details')}</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((i) => (
                  <tr key={i.id} className="border-b border-border align-top last:border-0">
                    <th scope="row" className="px-4 py-3 text-left font-semibold">
                      {i.number}
                      <span className="block font-normal text-muted-foreground">{period(i)}</span>
                    </th>
                    <td className="px-4 py-3">{name(i)}</td>
                    <td className="px-4 py-3">{dates[i.due_date]}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(i.total)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(i.amount_paid)}{overpaid(i)}</td>
                    <td className="px-4 py-3"><StatusBadge status={i.status} /></td>
                    <td className="px-4 py-3 text-right">{details(i)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}

      {current && open.view === 'details' && (
        <InvoiceSheet
          invoice={current}
          dates={dates}
          access={access}
          onClose={() => setOpen(null)}
          onRecord={() => setOpen({ id: current.id, view: 'payment' })}
          onDone={finish}
        />
      )}
      {current && open.view === 'payment' && (
        <RecordPaymentDialog
          branchId={access.branchId}
          invoice={current}
          currency={access.currency}
          symbol={access.symbol}
          onClose={() => setOpen(null)}
          onDone={finish}
        />
      )}
    </>
  );
}

function InvoiceSheet({ invoice, dates, access, onClose, onRecord, onDone }: {
  invoice: InvoiceRow;
  dates: Record<string, string>;
  access: InvoiceAccess;
  onClose: () => void;
  onRecord: () => void;
  onDone: (text: string) => void;
}) {
  const t = useTranslations('corporate');
  const locale = useLocale();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const { run, busy, error } = useCorporateSave(access.branchId);
  const money = (n: number) => formatMoney(n, access.currency);
  const can = invoiceActions(invoice, access.branchId);
  const balance = balanceOf(invoice);

  /** The reason is kept with the invoice and on the company's activity list. */
  const askReason = async (label: string, body: string) => {
    const reason = await prompt({ title: `${label}: ${invoice.number}`, body, placeholder: t('actions.reason'), confirmLabel: label, required: true });
    return reason?.trim().slice(0, 200) || null;
  };
  const close = async (action: 'void_invoice' | 'write_off', label: string, body: string) => {
    const reason = await askReason(label, body);
    if (reason && (await run(action, { invoice_id: invoice.id, reason }))) {
      onDone(t(action === 'write_off' ? 'done.writtenOff' : 'done.voided', { number: invoice.number }));
    }
  };
  const voidPayment = async (id: string, amount: number) => {
    const reason = await askReason(t('actions.voidPayment'), t('confirm.voidPayment', { amount: money(amount) }));
    if (reason && (await run('void_payment', { payment_row_id: id, reason }))) onDone(t('done.paymentVoided', { number: invoice.number }));
  };
  const newLink = async () => {
    const label = t('actions.newLink');
    if (!(await confirm({ title: `${label}: ${invoice.number}`, body: t('confirm.newLink'), confirmLabel: label }))) return;
    if (await run('new_link', { invoice_id: invoice.id })) onDone(t('done.newLink', { number: invoice.number }));
  };

  const facts = [
    [t('col.branch'), invoice.branch_name],
    [t('col.period'), `${dates[invoice.period_start]} – ${dates[invoice.period_end]}`],
    [t('invoices.issued'), dates[invoice.issued_at]],
    [t('col.due'), dates[invoice.due_date]],
    [t('col.total'), money(invoice.total)],
    [t('col.paid'), money(invoice.amount_paid)],
    [t('invoices.balance'), money(Math.max(balance, 0))],
  ];
  const title = `${t('invoices.title', { number: invoice.number })}`;
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <div className="space-y-6 px-5 pb-8 pt-2 text-sm">
        <div>
          <p className="flex items-start justify-between gap-3">
            <span className="min-w-0 break-words text-base font-semibold">{invoice.account_name}</span>
            <StatusBadge status={invoice.status} />
          </p>
          <dl className="mt-2 space-y-1">
            {facts.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-right tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {balance < 0 && <Problem className="mt-3">{t('invoices.overpaid', { amount: money(-balance) })} {t('invoices.overpaidHint')}</Problem>}
          <a href={`${access.siteBase}${invoice.invoice_path}?lang=${locale}`} target="_blank" rel="noopener noreferrer" className={cn(LINK, 'mt-2')}>
            <ExternalLink aria-hidden className="h-4 w-4" /> {t('actions.open')}
          </a>
        </div>

        <section aria-label={t('invoices.payments')}>
          <h3 className="font-semibold">{t('invoices.payments')}</h3>
          {invoice.payments.length === 0 ? (
            <p className="mt-1 text-muted-foreground">{t('invoices.noPayments')}</p>
          ) : (
            <ul className="mt-1 divide-y divide-border">
              {invoice.payments.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="min-w-0">
                    <span className="block font-medium tabular-nums">{money(p.amount)}</span>
                    <span className="block break-words text-muted-foreground">
                      {[dates[p.created_at], t(paymentKey(p)), p.reference].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {access.canDecide && can.here && !p.card_link && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-danger max-md:min-h-touch"
                      disabled={busy}
                      aria-label={`${t('actions.voidPayment')}: ${money(p.amount)}`}
                      onClick={() => voidPayment(p.id, p.amount)}
                    >
                      {t('actions.voidPayment')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {error && <Problem>{error}</Problem>}
        {access.canDecide && !can.here && <p className="text-muted-foreground">{t('invoices.otherBranch', { branch: invoice.branch_name })}</p>}
        {access.canDecide && can.here && (
          <div className="grid gap-2">
            {can.record && <Button disabled={busy} onClick={onRecord}>{t('actions.recordPayment')}</Button>}
            {can.newLink && <Button variant="soft" disabled={busy} onClick={newLink}>{t('actions.newLink')}</Button>}
            {can.void && (
              <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => close('void_invoice', t('actions.void'), t('confirm.void'))}>
                {t('actions.void')}
              </Button>
            )}
            {can.writeOff && (
              <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => close('write_off', t('actions.writeOff'), t('confirm.writeOff'))}>
                {t('actions.writeOff')}
              </Button>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
