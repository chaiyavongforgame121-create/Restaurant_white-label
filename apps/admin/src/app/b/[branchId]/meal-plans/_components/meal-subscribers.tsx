'use client';

import * as React from 'react';
import Form from 'next/form';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Search, Users } from 'lucide-react';
import { formatCurrency } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, Sheet, cn, useAlert, useConfirm, usePrompt } from '@favornoms/ui';
import type { InstallmentStatus } from '../../catering/_components/quote-model';
import { useMealAction } from './meal-client';
import { MealCreditSheet, type CreditAccess, type CreditOwner } from './meal-credit-sheet';
import { SUBSCRIPTION_STATUSES, type PlanKind, type SubscriptionStatus } from './meal-plan-model';
import { Done, Problem } from './meal-plans-view';

/** One subscription, its dates and amounts already written by the server. */
export interface SubscriberRow {
  id: string;
  customerId: string;
  customer: string;
  phone: string | null;
  plan: string;
  kind: PlanKind;
  status: SubscriptionStatus;
  members: number;
  term: string | null;
  next: string | null;
  /** Meals still to come, held ones too; a day for two people is two. */
  mealsLeft: number;
  mealsFailed: number;
  /** The Days tab where the failed ones are. */
  failedHref: string;
  autoRenew: boolean;
  /** What a cancel gives back. */
  balance: string;
  /** A card paid for every meal left, so a cancel can go back to it. */
  refundOk: boolean;
  due: { id: string; amount: string; date: string; status: InstallmentStatus } | null;
}

export interface SubscriberRights {
  refund: boolean;
  recordPayment: boolean;
}

interface Props {
  basePath: string;
  filter: { status: SubscriptionStatus | null; q: string; page: number };
  pageSize: number;
  /** Null when the read failed. */
  list: { total: number; rows: SubscriberRow[] } | null;
  rights: SubscriberRights;
  credit: CreditAccess;
}

const STATUS_VARIANT: Record<SubscriptionStatus, React.ComponentProps<typeof Badge>['variant']> = {
  pending: 'warning',
  active: 'success',
  paused: 'info',
  ended: 'neutral',
  cancelled: 'neutral',
  completed: 'neutral',
};
/** record_installment_payment takes these; 'processing' is the customer's card being charged right now. */
const PAYABLE: readonly InstallmentStatus[] = ['scheduled', 'link_sent', 'retry', 'failed'];
const payable = (r: SubscriberRow) => !!r.due && PAYABLE.includes(r.due.status);
const FIELD =
  'h-11 rounded-xl border border-border bg-background px-3 text-sm outline-none transition-colors focus-visible:border-primary';
const PAGE_LINK =
  'focus-ring inline-flex min-h-touch items-center rounded-full border border-border bg-card px-4 text-xs font-semibold hover:bg-muted';

export function MealSubscribers({ basePath, filter, pageSize, list, rights, credit }: Props) {
  const t = useTranslations('mealPlans');
  const tPager = useTranslations('customers.pager');
  const tCommon = useTranslations('common');
  const [open, setOpen] = React.useState<SubscriberRow | null>(null);
  const [creditOf, setCreditOf] = React.useState<CreditOwner | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState({ status: filter.status ?? '', q: filter.q });
  React.useEffect(() => setDraft({ status: filter.status ?? '', q: filter.q }), [filter.status, filter.q]);
  const pages = Math.max(1, Math.ceil((list?.total ?? 0) / pageSize));
  const pageHref = (page: number) =>
    `${basePath}?${new URLSearchParams({ tab: 'subscribers', status: filter.status ?? '', q: filter.q, page: String(page) })}`;

  const detail = (r: SubscriberRow) => (
    <>
      {r.next && <span className="block">{t('subs.next', { date: r.next })}</span>}
      {r.kind !== 'credit_pack' && r.mealsLeft > 0 && <span className="block">{t('subs.mealsLeft', { count: r.mealsLeft })}</span>}
      {r.autoRenew && <span className="block text-muted-foreground">{t('subs.autoRenew')}</span>}
      {r.mealsFailed > 0 && (
        <Link href={r.failedHref} className="focus-ring block rounded font-semibold text-danger underline">
          {t('subs.failed', { count: r.mealsFailed })}
        </Link>
      )}
    </>
  );
  const manage = (r: SubscriberRow) =>
    (rights.refund || (rights.recordPayment && payable(r))) && (
      <Button variant="soft" size="sm" className="max-md:min-h-touch" aria-label={`${t('subs.manage')}: ${r.customer}, ${r.plan}`} onClick={() => { setDone(null); setOpen(r); }}>
        {t('subs.manage')}
      </Button>
    );

  return (
    <>
      <Done text={done} />
      <Form action={basePath} className="mb-4 flex flex-wrap gap-2">
        <input type="hidden" name="tab" value="subscribers" />
        <select
          name="status"
          aria-label={t('subs.statusLabel')}
          value={draft.status}
          onChange={(e) => setDraft({ ...draft, status: e.target.value as SubscriptionStatus | '' })}
          className={cn(FIELD, 'max-sm:w-full')}
        >
          <option value="">{t('subs.all')}</option>
          {SUBSCRIPTION_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
        </select>
        <input
          type="search"
          name="q"
          maxLength={80}
          value={draft.q}
          onChange={(e) => setDraft({ ...draft, q: e.target.value })}
          aria-label={t('subs.search')}
          placeholder={t('subs.search')}
          className={cn(FIELD, 'min-w-0 flex-1')}
        />
        <Button type="submit" variant="soft" leftIcon={<Search className="h-4 w-4" />}>{tCommon('search')}</Button>
      </Form>

      {list === null ? (
        <Problem>{t('loadFailed')}</Problem>
      ) : list.rows.length === 0 ? (
        <Card className="p-8">
          <EmptyState icon={<Users className="h-8 w-8" />} title={t(filter.q || filter.status ? 'subs.noMatch' : 'subs.empty')} />
        </Card>
      ) : (
        <>
          <ul className="space-y-3 lg:hidden">
            {list.rows.map((r) => (
              <li key={r.id}>
                <Card className="p-4 text-sm">
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0 break-words text-base font-semibold">{r.customer}</span>
                    <Badge variant={STATUS_VARIANT[r.status]}>{t(`status.${r.status}`)}</Badge>
                  </span>
                  {r.phone && <span className="block text-muted-foreground">{r.phone}</span>}
                  <span className="mt-1 block font-medium">{r.plan}</span>
                  {r.term && <span className="block text-muted-foreground">{r.term}</span>}
                  {detail(r)}
                  <DueLine due={r.due} />
                  <span className="mt-3 block">{manage(r)}</span>
                </Card>
              </li>
            ))}
          </ul>
          <Card className="hidden overflow-x-auto lg:block">
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('subs.customer')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('subs.plan')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('subs.meals')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('subs.statusLabel')}</th>
                  <th scope="col" className="px-4 py-3"><span className="sr-only">{t('subs.manage')}</span></th>
                </tr>
              </thead>
              <tbody>
                {list.rows.map((r) => (
                  <tr key={r.id} className="border-b border-border align-top last:border-0">
                    <th scope="row" className="px-4 py-3 text-left font-semibold">
                      {r.customer}
                      <span className="block font-normal text-muted-foreground">{r.phone}</span>
                    </th>
                    <td className="px-4 py-3">{r.plan}<span className="block text-muted-foreground">{r.term}</span></td>
                    <td className="px-4 py-3">{detail(r)}</td>
                    <td className="px-4 py-3">
                      <Badge variant={STATUS_VARIANT[r.status]}>{t(`status.${r.status}`)}</Badge>
                      <DueLine due={r.due} />
                    </td>
                    <td className="px-4 py-3 text-right">{manage(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
      {list && pages > 1 && (
        <nav aria-label={t('subs.pages')} className="mt-4 flex items-center justify-end gap-3 text-sm text-muted-foreground">
          {filter.page > 1 && <Link href={pageHref(filter.page - 1)} className={PAGE_LINK}>{tPager('previous')}</Link>}
          <span className="tabular-nums">{tPager('page', { page: filter.page, pages })}</span>
          {filter.page < pages && <Link href={pageHref(filter.page + 1)} className={PAGE_LINK}>{tPager('next')}</Link>}
        </nav>
      )}

      {open && (
        <SubscriberSheet
          row={open}
          rights={rights}
          currency={credit.currency}
          onClose={() => setOpen(null)}
          onDone={(text) => { setOpen(null); setDone(text); }}
          onCredit={() => { setOpen(null); setCreditOf({ id: open.customerId, name: open.customer, subscriptionId: open.id }); }}
        />
      )}
      {creditOf && (
        <MealCreditSheet
          customer={creditOf}
          access={credit}
          onClose={() => setCreditOf(null)}
          onDone={(text) => { setCreditOf(null); setDone(text); }}
        />
      )}
    </>
  );
}

function DueLine({ due }: { due: SubscriberRow['due'] }) {
  const t = useTranslations('catering.installment');
  if (!due) return null;
  // 'retry': the card was declined. 'failed': the pay link ran out.
  const trouble = due.status === 'retry' || due.status === 'failed';
  return (
    <span className={cn('mt-1 block', trouble && 'font-semibold text-danger')}>
      {due.amount} · {t('due', { date: due.date })} · {t(`status.${due.status}`)}
    </span>
  );
}

function SubscriberSheet({ row, rights, currency, onClose, onDone, onCredit }: {
  row: SubscriberRow;
  rights: SubscriberRights;
  currency: string;
  onClose: () => void;
  onDone: (text: string) => void;
  onCredit: () => void;
}) {
  const t = useTranslations('mealPlans');
  const tMethod = useTranslations('orders.paymentMethod');
  const confirm = useConfirm();
  const prompt = usePrompt();
  const notify = useAlert();
  const { run, busy, error } = useMealAction();
  const who = { name: row.customer, plan: row.plan };

  const act = async (action: string, args: Record<string, string> = {}) => {
    const done = await run('staff_meal_subscription_action', { p_subscription_id: row.id, p_action: action, p_args: args });
    if (done) onDone(t(action.startsWith('cancel') ? 'subs.doneCancelled' : 'subs.doneSaved', who));
    return done;
  };
  const ask = async (action: 'pause' | 'resume' | 'auto_renew_off', label: string) => {
    if (await confirm({ title: `${label}: ${row.customer}`, body: t(`subs.body_${action}`), confirmLabel: label })) await act(action);
  };
  const cancel = async (mode: 'credit' | 'refund' | 'cash', label: string) => {
    const title = `${label}: ${row.customer}`;
    const body = t(`subs.body_cancel_${mode}`, { count: row.mealsLeft, amount: row.balance });
    if (mode === 'cash') {
      const note = await prompt({ title, body, placeholder: t('subs.cashNote'), confirmLabel: label });
      const done = note !== null && (await act('cancel_cash', { note }));
      if (!done) return;
      // The kitchen may have got a meal since this page was read.
      const amount = formatCurrency((done.data as { amount?: number }).amount ?? 0, currency);
      if (amount !== row.balance) await notify({ title: t('subs.cashDue', { amount }), body: t('subs.cashChanged') });
    } else if (await confirm({ title, body, confirmLabel: label, destructive: true })) await act(`cancel_${mode}`);
  };
  const record = async (method: 'cash' | 'transfer') => {
    if (!row.due) return;
    const label = tMethod(method);
    const ok = await confirm({
      title: t('subs.recordTitle', { amount: row.due.amount, method: label }),
      body: t('subs.recordBody'),
      confirmLabel: t('subs.recordPayment'),
    });
    if (ok && (await run('record_installment_payment', { p_installment_id: row.due.id, p_method: method }))) onDone(t('subs.doneRecorded', { amount: row.due.amount }));
  };

  const live = row.status === 'active' || row.status === 'paused';
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={row.customer} ariaLabel={row.customer}>
      <div className="space-y-6 px-5 pb-8 pt-2 text-sm">
        <p>
          <span className="block font-semibold">{row.plan}</span>
          {row.phone && <span className="block text-muted-foreground">{row.phone}</span>}
          <span className="block text-muted-foreground">{[t(`status.${row.status}`), row.term].filter(Boolean).join(' · ')}</span>
          {row.kind !== 'credit_pack' && <span className="block">{t('subs.people', { count: row.members })}</span>}
          {live && <span className="block">{t('subs.mealsLeft', { count: row.mealsLeft })} · {t('subs.balance', { amount: row.balance })}</span>}
          <DueLine due={row.due} />
        </p>
        {error && <Problem>{error}</Problem>}

        {payable(row) && rights.recordPayment && (
          <section aria-label={t('subs.recordPayment')} className="space-y-2">
            <h3 className="font-semibold">{t('subs.recordPayment')}</h3>
            <p className="text-muted-foreground">{t('subs.recordHint')}</p>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="soft" disabled={busy} onClick={() => record('cash')}>{tMethod('cash')}</Button>
              <Button variant="soft" disabled={busy} onClick={() => record('transfer')}>{tMethod('transfer')}</Button>
            </div>
          </section>
        )}

        {rights.refund && (
          <div className="grid gap-2">
            {row.status === 'active' && row.kind !== 'credit_pack' && (
              <Button variant="soft" disabled={busy} onClick={() => ask('pause', t('subs.pause'))}>{t('subs.pause')}</Button>
            )}
            {row.status === 'paused' && <Button variant="soft" disabled={busy} onClick={() => ask('resume', t('subs.resume'))}>{t('subs.resume')}</Button>}
            {row.autoRenew && <Button variant="soft" disabled={busy} onClick={() => ask('auto_renew_off', t('subs.autoRenewOff'))}>{t('subs.autoRenewOff')}</Button>}
            <Button variant="soft" disabled={busy} onClick={onCredit}>{t('credits.manage')}</Button>
            {row.status === 'pending' && (
              // Nothing is paid yet, so nothing comes back whatever the mode.
              <Button
                variant="ghost"
                className="text-danger"
                disabled={busy}
                onClick={async () => {
                  if (await confirm({ title: `${t('subs.cancelPending')}: ${row.customer}`, body: t('subs.body_cancel_pending'), confirmLabel: t('subs.cancelPending'), destructive: true })) await act('cancel_credit');
                }}
              >
                {t('subs.cancelPending')}
              </Button>
            )}
            {live && (
              <>
                <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => cancel('credit', t('subs.cancelCredit'))}>{t('subs.cancelCredit')}</Button>
                {row.refundOk && <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => cancel('refund', t('subs.cancelCard'))}>{t('subs.cancelCard')}</Button>}
                <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => cancel('cash', t('subs.cancelCash'))}>{t('subs.cancelCash')}</Button>
              </>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
