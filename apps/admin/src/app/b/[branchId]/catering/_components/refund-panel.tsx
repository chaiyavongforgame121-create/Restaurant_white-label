'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Undo2 } from 'lucide-react';
import { cateringRefundSuggestion, currencySymbol, formatCurrency } from '@favornoms/shared';
import { Button, Card, useConfirm } from '@favornoms/ui';
import { getBrowserClient } from '@favornoms/database/client';
import { cardRefundErrorKey } from '../../orders/_components/card-refund';
import { loadCardPayment, newIdempotencyKey, requestCardRefund } from '../../orders/_components/card-refund-client';
import { staffRpc, useCateringError } from './quote-client';
import { INPUT_CLS, Labeled } from './quote-lines';
import {
  openRefundParts,
  parseMoney,
  policyPayments,
  refundLeft,
  refundOutcome,
  refundParts,
  refundTurnedAway,
  type RefundPart,
  type RefundPayment,
  type RefundSuggestion,
} from './quote-model';

interface Props {
  quoteId: string;
  orderId: string;
  suggestion: RefundSuggestion;
  cancelledAt: string | null;
  currency: string;
  /** The refund is settled: read the event again. */
  onDone: () => void;
}

interface Money {
  cards: RefundPayment[];
  /** Taken in cash or by transfer: only staff can hand it back. */
  otherCents: number;
  /** Card refunds of the payments the policy covers, made since the event was cancelled. */
  sentCents: number;
}

const cents = (dollars: number | string) => Math.round(Number(dollars) * 100);
const sumCents = (parts: readonly { cents: number }[]) => parts.reduce((sum, p) => sum + p.cents, 0);
const refundableOf = (money: Money) => money.cards.reduce((sum, p) => sum + p.refundableCents, 0);

const partsKey = (quoteId: string) => `catering-refund:${quoteId}`;
/** The refunds of this event asked for in this browser and never answered. */
function readParts(quoteId: string, cards: RefundPayment[]): RefundPart[] | null {
  try {
    return openRefundParts(localStorage.getItem(partsKey(quoteId)), cards, Date.now());
  } catch {
    return null;
  }
}
function writeParts(quoteId: string, parts: RefundPart[]): void {
  try {
    if (parts.length > 0) localStorage.setItem(partsKey(quoteId), JSON.stringify(parts));
    else localStorage.removeItem(partsKey(quoteId));
  } catch {
    // Storage is full or blocked: the parts live as long as the page.
  }
}

async function readMoney(orderId: string, cancelledAt: string | null): Promise<Money | null> {
  const [card, payments] = await Promise.all([
    loadCardPayment(orderId),
    getBrowserClient().from('payments').select('id, amount, status, refund_due, created_at, paid_at, installment_id').eq('order_id', orderId).in('status', ['completed', 'refunded']),
  ]);
  if (card.error || payments.error) return null;
  const byId = new Map((payments.data ?? []).map((p) => [p.id, p]));
  const lines = card.lines.filter((l) => !l.hold);
  const covered = cancelledAt ? policyPayments(payments.data ?? [], cancelledAt) : new Set<string>();
  return {
    cards: lines.flatMap((l) => {
      const p = byId.get(l.paymentId);
      if (!p) return [];
      return [{
        id: p.id,
        createdAt: p.created_at,
        // refund_due is already on its way back on its own (an installment paid twice).
        refundableCents: Math.max(0, Math.min(cents(l.refundable), cents(p.amount) - cents(p.refund_due ?? 0))),
        refundCents: l.refunds.map((r) => cents(r.amount)),
      }];
    }),
    otherCents: [...byId.values()]
      .filter((p) => p.status === 'completed' && !lines.some((l) => l.paymentId === p.id))
      .reduce((sum, p) => sum + cents(p.amount), 0),
    sentCents: lines
      .filter((l) => covered.has(l.paymentId))
      .flatMap((l) => l.refunds)
      .filter((r) => (r.status === 'succeeded' || r.status === 'pending') && !!cancelledAt && Date.parse(r.createdAt) >= Date.parse(cancelledAt))
      .reduce((sum, r) => sum + cents(r.amount), 0),
  };
}

/** The refund of a cancelled event: the policy's amount, changed or not, back to the cards that paid. */
export function RefundPanel({ quoteId, orderId, suggestion, cancelledAt, currency, onDone }: Props) {
  const t = useTranslations('catering.refund');
  const tRefund = useTranslations('orders.cardRefund');
  const errorText = useCateringError();
  const confirm = useConfirm();
  const [money, setMoney] = React.useState<Money | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [amount, setAmount] = React.useState('');
  const [busy, setBusy] = React.useState<'refund' | 'done' | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // The refunds of one press while an answer is missing (see RefundPart): the next press asks for the same ones.
  const [unanswered, setUnanswered] = React.useState<RefundPart[] | null>(null);

  // What this visit refunded: a refund Stripe made may reach payment_refunds a little later.
  const sentHere = React.useRef(0);

  const suggested = cateringRefundSuggestion({
    percent: suggestion.percent,
    deductionPercent: suggestion.deduction_percent,
    depositPaidCents: suggestion.deposit_paid_cents,
    otherPaidCents: suggestion.other_paid_cents,
  });
  const show = (c: number) => formatCurrency(c / 100, currency);

  const load = React.useCallback(async () => {
    const next = await readMoney(orderId, cancelledAt);
    setFailed(!next);
    if (next) next.sentCents = Math.max(next.sentCents, sentHere.current);
    setMoney(next);
    if (next) {
      const open = readParts(quoteId, next.cards);
      writeParts(quoteId, open ?? []);
      setUnanswered(open);
      const left = open ? sumCents(open) : refundLeft(suggested, next.sentCents, refundableOf(next));
      setAmount((left / 100).toFixed(2));
    }
  }, [quoteId, orderId, cancelledAt, suggested]);
  React.useEffect(() => void load(), [load]);

  // After a reload the kept refunds say it themselves.
  const problem = error ?? (unanswered && busy === null ? tRefund('errors.unreachable') : null);
  const refundable = money ? refundableOf(money) : 0;
  const typed = parseMoney(amount);

  const finish = async (): Promise<boolean> => {
    const res = await staffRpc('catering_refund_done', { p_quote_id: quoteId });
    if (res.error) setError(errorText(res.error));
    else onDone();
    return !res.error;
  };

  const refund = async () => {
    if (!money) return;
    const wanted = cents(typed ?? 0);
    if (!unanswered && (wanted <= 0 || wanted > refundable)) {
      setError(t('amountRange', { amount: show(refundable) }));
      return;
    }
    const parts = unanswered ?? refundParts(money.cards, wanted, newIdempotencyKey, Date.now());
    const total = sumCents(parts);
    if (!(await confirm({ title: t('confirmTitle', { amount: show(total) }), body: tRefund('whereItGoes'), confirmLabel: t('button'), destructive: true }))) return;
    setBusy('refund');
    setError(null);
    if (!unanswered) {
      // Another tab or another person may have sent it since this was read: show that, and ask for nothing.
      const now = await readMoney(orderId, cancelledAt);
      const kept = now && readParts(quoteId, now.cards);
      if (!now || kept || refundableOf(now) !== refundable) {
        await load();
        if (now && !kept) setError(t('changed'));
        setBusy(null);
        return;
      }
    }
    sentHere.current = Math.max(sentHere.current, money.sentCents);
    for (const [i, part] of parts.entries()) {
      // Before it is asked for: a reload in the middle loses the answer too.
      writeParts(quoteId, parts.slice(i));
      const res = await requestCardRefund({
        orderId,
        paymentId: part.id,
        amount: part.cents / 100,
        reason: 'Catering event cancelled',
        idempotencyKey: part.key,
      });
      // Only the first of the kept parts was asked for before.
      const outcome = refundOutcome(part, unanswered !== null && i === 0, res);
      if (outcome === 'sent') {
        sentHere.current += part.cents;
        continue;
      }
      const open = outcome === 'unknown' ? parts.slice(i) : null;
      writeParts(quoteId, open ?? []);
      setUnanswered(open);
      setError(
        res.ok || (open && !refundTurnedAway(res))
          ? tRefund('errors.unreachable')
          : tRefund(`errors.${cardRefundErrorKey(res.status, res.body)}`, { amount: formatCurrency(res.body?.refundable ?? 0, currency) }),
      );
      if (!open) await load();
      setBusy(null);
      return;
    }
    writeParts(quoteId, []);
    setUnanswered(null);
    // Less than the policy's amount, or cash still to be handed back: staff close the refund themselves then. Not
    // closed, the payments are read again, so what just went back is not offered again.
    const settled = money.otherCents === 0 && refundLeft(suggested, sentHere.current, refundable - total) === 0;
    if (!settled || !(await finish())) await load();
    setBusy(null);
  };

  const close = async () => {
    if (!(await confirm({ title: t('doneTitle'), body: t('doneBody'), confirmLabel: t('done') }))) return;
    setBusy('done');
    setError(null);
    await finish();
    setBusy(null);
  };

  return (
    <Card className="border-2 border-warning p-5">
      <h2 className="font-display text-lg font-semibold">{t('title')}</h2>
      <p className="mt-1 text-sm">{t('suggested', { amount: show(suggested) })}</p>
      {failed ? (
        <p role="alert" className="mt-3 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">{t('loadFailed')}</p>
      ) : !money ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">{tRefund('checking')}</p>
      ) : (
        <>
          <ul className="mt-3 space-y-1 text-sm">
            {money.cards.map((p, i) => (
              <li key={p.id}>{t('card', { n: i + 1, amount: show(p.refundableCents) })}</li>
            ))}
            {money.otherCents > 0 && <li>{t('cash', { amount: show(money.otherCents) })}</li>}
            {money.sentCents > 0 && <li>{tRefund('alreadyRefunded', { amount: show(money.sentCents) })}</li>}
          </ul>
          {refundable > 0 && (
            <Labeled label={t('amount', { symbol: currencySymbol(currency) })} className="mt-3 block max-w-48">
              <input
                className={INPUT_CLS}
                type="number"
                inputMode="decimal"
                min={0}
                max={refundable / 100}
                step={0.01}
                value={amount}
                disabled={busy !== null || unanswered !== null}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Labeled>
          )}
        </>
      )}
      {problem && <p role="alert" className="mt-3 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">{problem}</p>}
      <div className="mt-4 flex flex-wrap gap-3">
        {(refundable > 0 || unanswered) && (
          <Button variant="danger" onClick={refund} loading={busy === 'refund'} disabled={busy !== null} leftIcon={<Undo2 className="h-4 w-4" />}>
            {t('button')}
          </Button>
        )}
        <Button variant="ghost" onClick={close} loading={busy === 'done'} disabled={busy !== null || unanswered !== null}>
          {t('done')}
        </Button>
      </div>
    </Card>
  );
}
