'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { DEFAULT_UI_LOCALE, formatCurrency, intlLocaleFor, isUiLocale, localInputToUtcIso } from '@favornoms/shared';
import { getBrowserClient } from '@favornoms/database/client';
import { Button, Sheet, useConfirm } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { parseMoney } from '../../catering/_components/quote-model';
import { useMealAction } from './meal-client';
import { Problem } from './meal-plans-view';

/** The same for every customer of the branch. */
export interface CreditAccess {
  timeZone: string;
  currency: string;
  symbol: string;
}

/** Whose credit it is, and the plan it was opened from: only that plan's payments are offered then. */
export interface CreditOwner {
  id: string;
  name: string;
  subscriptionId?: string;
}

/** One row of get_meal_plan_payments. */
interface PlanPayment {
  id: string;
  amount: number;
  /** What can still go back to the card; 0 for cash and transfer. */
  refundable: number;
  paid_at: string | null;
}

async function cardPayments(customerId: string, subscriptionId: string | undefined): Promise<PlanPayment[]> {
  const { data, error } = await getBrowserClient().rpc('get_meal_plan_payments', {
    // null asks for all of the customer's; the generated types cannot say an argument takes null.
    p_subscription_id: (subscriptionId ?? null) as string,
    p_customer_id: customerId,
  });
  if (error) throw error;
  return (data as unknown as PlanPayment[]).filter((p) => p.refundable > 0);
}

/** One customer's meal credit: give or take back some, or send it back to the card that bought it. For staff with orders.refund. */
export function MealCreditSheet({ customer, access, onClose, onDone }: {
  customer: CreditOwner;
  access: CreditAccess;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const t = useTranslations('mealPlans');
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const confirm = useConfirm();
  const { run, busy, error, setError } = useMealAction();
  /** The form last sent, so its error shows beside its button: the two do not fit one phone screen. */
  const [sent, setSent] = React.useState<'adjust' | 'refund'>('adjust');
  const [take, setTake] = React.useState(false);
  const [amount, setAmount] = React.useState('');
  const [note, setNote] = React.useState('');
  const [expires, setExpires] = React.useState('');
  const [payments, setPayments] = React.useState<PlanPayment[] | 'loading' | 'failed'>('loading');
  const [paymentId, setPaymentId] = React.useState('');
  const [refund, setRefund] = React.useState('');

  React.useEffect(() => {
    let live = true;
    cardPayments(customer.id, customer.subscriptionId).then(
      (list) => {
        if (!live) return;
        setPayments(list);
        setPaymentId(list[0]?.id ?? '');
      },
      (failed) => {
        console.error('[meal-plans] card payments read failed', failed);
        if (live) setPayments('failed');
      },
    );
    return () => {
      live = false;
    };
  }, [customer.id, customer.subscriptionId]);

  const money = (n: number) => formatCurrency(n, access.currency);
  const adjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setSent('adjust');
    const value = parseMoney(amount);
    if (!value || value > 10_000) return setError(t('err.amount'));
    if (!note.trim()) return setError(t('err.note'));
    // Good to the end of that day at the branch.
    const until = !take && expires ? localInputToUtcIso(`${expires}T23:59`, access.timeZone) : null;
    if (!take && expires && (!until || Date.parse(until) <= Date.now())) return setError(t('err.expires'));
    const ok = await confirm({
      title: t(take ? 'credits.takeTitle' : 'credits.giveTitle', { amount: money(value), name: customer.name }),
      confirmLabel: t('credits.adjust'),
    });
    if (!ok) return;
    const args = { p_customer_id: customer.id, p_amount: take ? -value : value, p_note: note.trim(), p_expires_at: until ?? undefined };
    if (await run('adjust_meal_credit', args)) onDone(t('credits.doneAdjusted', { name: customer.name }));
  };
  const refundCard = async (e: React.FormEvent) => {
    e.preventDefault();
    const payment = Array.isArray(payments) ? payments.find((p) => p.id === paymentId) : undefined;
    if (busy || !payment) return;
    setSent('refund');
    const value = parseMoney(refund);
    if (!value) return setError(t('err.amount'));
    if (value > payment.refundable) return setError(t('err.refund_too_large'));
    const ok = await confirm({
      title: t('credits.refundTitle', { amount: money(value), name: customer.name }),
      body: t('credits.refundBody'),
      confirmLabel: t('credits.refund'),
      destructive: true,
    });
    if (!ok) return;
    if (await run('refund_meal_credit', { p_customer_id: customer.id, p_amount: value, p_payment_id: payment.id })) {
      onDone(t('credits.doneRefunded', { amount: money(value) }));
    }
  };
  // Read after a click, never in the server's HTML, so the browser's own date words are fine.
  const day = new Intl.DateTimeFormat(intlLocaleFor(locale), { timeZone: access.timeZone, dateStyle: 'medium' });

  const title = `${t('credits.manage')}: ${customer.name}`;
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <div className="space-y-8 px-5 pb-8 pt-2 text-sm">
        <form noValidate onSubmit={adjust} className="space-y-4">
          <h3 className="text-base font-semibold">{t('credits.adjust')}</h3>
          <Labeled label={t('credits.direction')}>
            <select className={INPUT_CLS} value={take ? 'take' : 'give'} onChange={(e) => setTake(e.target.value === 'take')}>
              <option value="give">{t('credits.give')}</option>
              <option value="take">{t('credits.take')}</option>
            </select>
          </Labeled>
          <Labeled label={t('credits.amount', { symbol: access.symbol })}>
            <input className={INPUT_CLS} inputMode="decimal" maxLength={8} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Labeled>
          <Labeled label={t('credits.note')}>
            <input className={INPUT_CLS} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
          </Labeled>
          {!take && (
            <Labeled label={t('credits.expires')}>
              <input className={INPUT_CLS} type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
            </Labeled>
          )}
          {error && sent === 'adjust' && <Problem>{error}</Problem>}
          <Button type="submit" fullWidth loading={busy && sent === 'adjust'} disabled={busy}>{t('credits.adjust')}</Button>
        </form>

        <form noValidate onSubmit={refundCard} className="space-y-4 border-t border-border pt-6">
          <h3 className="text-base font-semibold">{t('credits.refund')}</h3>
          {payments === 'loading' && <p role="status" className="text-muted-foreground">{t('credits.loadingPayments')}</p>}
          {payments === 'failed' && <Problem>{t('loadFailed')}</Problem>}
          {Array.isArray(payments) && payments.length === 0 && <p className="text-muted-foreground">{t('credits.noPayments')}</p>}
          {Array.isArray(payments) && payments.length > 0 && (
            <>
              <Labeled label={t('credits.payment')}>
                <select className={INPUT_CLS} value={paymentId} onChange={(e) => setPaymentId(e.target.value)}>
                  {payments.map((p) => (
                    <option key={p.id} value={p.id}>
                      {t('credits.paymentLine', {
                        date: p.paid_at ? day.format(new Date(p.paid_at)) : '—',
                        amount: money(p.amount),
                        left: money(p.refundable),
                      })}
                    </option>
                  ))}
                </select>
              </Labeled>
              <Labeled label={t('credits.amount', { symbol: access.symbol })}>
                <input className={INPUT_CLS} inputMode="decimal" maxLength={8} value={refund} onChange={(e) => setRefund(e.target.value)} />
              </Labeled>
              {error && sent === 'refund' && <Problem>{error}</Problem>}
              <Button type="submit" variant="danger" fullWidth loading={busy && sent === 'refund'} disabled={busy}>{t('credits.refund')}</Button>
            </>
          )}
        </form>
      </div>
    </Sheet>
  );
}
