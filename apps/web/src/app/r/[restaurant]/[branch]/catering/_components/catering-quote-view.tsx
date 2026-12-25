'use client';

import * as React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, Printer } from 'lucide-react';
import { formatOrderAddress, type CorporateCheckoutAccount } from '@favornoms/database/queries';
import {
  cateringRefundSuggestion,
  entryLabel,
  formatInZone,
  formatMoney,
  formatUnitPrice,
  isUiLocale,
  tipLimit,
  type QuoteLine,
  type SelectedModifier,
} from '@favornoms/shared';
import { Badge, Button, Card, cn, DialogProvider, useConfirm } from '@favornoms/ui';
import { cancellationReasonKey } from '@/lib/cancellation-reason';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import { companyErrorKey } from '../../checkout/_components/company-bill-card';
import { acceptQuote, cancelQuote, cateringErrorText, declineQuote, payQuote, type CateringError } from './catering-client';
import { cancelRefundCents, payableNow, paymentPlan, STATUS_BADGE, type CateringQuote, type Installment } from './catering-model';
import { TotalRows } from './total-rows';

interface Props {
  base: string;
  quote: CateringQuote;
  restaurant: { name: string; address: string; logoUrl: string | null };
  /** The ones this customer may bill an event to. */
  companies: CorporateCheckoutAccount[];
}

export function CateringQuoteView(props: Props) {
  return (
    <DialogProvider>
      <Quote {...props} />
    </DialogProvider>
  );
}

const TIP_CHOICES = [0, 10, 15, 20] as const;

/** On a phone the buttons are screens below the message that answers them. */
const showMessage = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'center' });

function Quote({ base, quote: q, restaurant, companies }: Props) {
  const t = useTranslations('catering');
  const tAll = useTranslations();
  const tc = useTranslations('common');
  const tr = useTranslations('orders.receipt');
  const tReason = useTranslations('tracking.closed.reasons');
  const locale = useLocale();
  const router = useRouter();
  const confirm = useConfirm();
  const [busy, setBusy] = React.useState<'accept' | 'decline' | 'pay' | 'cancel' | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Expiry, the payment plan and the refund estimate are read off the clock, so only after mount.
  const [now, setNow] = React.useState<number | null>(null);
  React.useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const path = `${base}/catering/${q.id}`;
  const day = (iso: string) => formatInZone(iso, q.timezone, { dateOnly: true }, isUiLocale(locale) ? locale : undefined);
  const { version } = q;
  const expired = q.status === 'expired' || (q.status === 'sent' && now !== null && !!q.expires_at && Date.parse(q.expires_at) <= now);
  const older = !!version && version.version !== (q.accepted_version ?? q.current_version);
  const open = q.status === 'sent' && !!version && !older && !expired;
  const live = q.status === 'accepted' && !!q.order && !['completed', 'cancelled', 'refunded'].includes(q.order.status);
  const next = payableNow(q);
  const reasonKey = cancellationReasonKey(q.cancel_reason);
  const suggestion = q.refund_suggestion;
  const refund = suggestion
    ? cateringRefundSuggestion({
        percent: suggestion.percent,
        deductionPercent: suggestion.deduction_percent,
        depositPaidCents: suggestion.deposit_paid_cents,
        otherPaidCents: suggestion.other_paid_cents,
      })
    : 0;

  /** A refusal says why, and the page then shows the quote as it stands now. */
  const refused = (e: CateringError) => {
    setBusy(null);
    if (e.code === 'not_signed_in' || e.code === 'auth_required') {
      router.push(`${base}/sign-in?next=${encodeURIComponent(path)}`);
      return;
    }
    const companyKey = companyErrorKey(e.code);
    setError(companyKey ? tAll(companyKey) : cateringErrorText(t, e));
    router.refresh();
  };
  const settled = (e: CateringError | null) => {
    if (e) return refused(e);
    setBusy(null);
    router.refresh();
  };

  const goPay = (payPath: string) => {
    router.push(payPath);
    // Back from the pay page must not show the quote as it was before it was accepted.
    router.refresh();
  };
  const accept = async (tip: number, agree: boolean, companyId: string | undefined) => {
    if (!version) return;
    setBusy('accept');
    setError(null);
    const res = await acceptQuote({ quote_id: q.id, version: version.version, tip, agree, bill_to: companyId ? { account_id: companyId } : undefined });
    if (res.error) refused(res.error);
    else if (res.data.pay_path) goPay(res.data.pay_path);
    else settled(null);
  };
  const pay = async () => {
    setBusy('pay');
    setError(null);
    const res = await payQuote(q.id);
    if (res.error) refused(res.error);
    else goPay(res.data.pay_path);
  };
  const decline = async () => {
    if (!(await confirm({ title: t('declineConfirm'), confirmLabel: t('decline'), cancelLabel: tc('back'), destructive: true }))) return;
    setBusy('decline');
    setError(null);
    settled(await declineQuote(q.id));
  };
  const cancel = async () => {
    const back = cancelRefundCents(q, Date.now());
    const ok = await confirm({
      title: t('cancelConfirm'),
      body: back === null ? undefined : t('cancelRefund', { amount: formatMoney(back / 100) }),
      confirmLabel: t('cancel'),
      cancelLabel: tc('back'),
      destructive: true,
    });
    if (!ok) return;
    setBusy('cancel');
    setError(null);
    settled(await cancelQuote(q.id));
  };

  const eventRows: [string, React.ReactNode][] = [
    [t('event.date'), bookedTimeLabel(q.event_at, q.timezone, locale)],
    [t('event.guests'), q.guests],
    q.channel === 'delivery'
      ? [t('event.delivery'), formatOrderAddress(q.event_address)]
      : [t('event.pickup'), `${bookedTimeLabel(q.ready_at, q.timezone, locale)} · ${restaurant.address}`],
    [t('event.contactName'), [q.onsite_contact_name, q.onsite_contact_phone].filter(Boolean).join(' · ')],
    [t('event.notes'), q.customer_notes],
    [t('equipment'), (q.equipment ?? []).join(', ')],
  ];

  return (
    <div className="catering-print container max-w-5xl space-y-5 py-6 print:max-w-none print:py-0">
      <div className="hidden items-center gap-4 print:flex">
        {/* `priority`: a lazy image that is not on screen would be missing from the paper. */}
        {restaurant.logoUrl && <Image src={restaurant.logoUrl} alt="" width={176} height={48} priority className="h-12 w-44 object-contain object-left" />}
        <div>
          <p className="font-display text-xl font-bold">{restaurant.name}</p>
          <p className="text-sm">{restaurant.address}</p>
        </div>
      </div>

      <header className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="min-w-0 break-words font-display text-2xl font-bold">{q.event_name}</h1>
          <Badge variant={STATUS_BADGE[q.board_status]} className="px-3 py-1 text-sm">
            {t(`status.${q.board_status}`)}
          </Badge>
        </div>
        {q.status === 'requested' && (
          <p className="text-sm text-muted-foreground" role="status">
            {t('inquiryNote')}
          </p>
        )}
        {open && q.expires_at && <p className="text-sm">{t('expires', { date: bookedTimeLabel(q.expires_at, q.timezone, locale) })}</p>}
        {expired && <p className="text-sm">{t('err.quote_expired')}</p>}
        {q.status === 'cancelled' && q.cancel_reason && (
          // The hourly job's own code, or the sentence an order screen stored; anything else is what the restaurant typed.
          <p className="break-words text-sm">
            {q.cancel_reason === 'deposit_unpaid' ? t('depositUnpaid') : reasonKey ? tReason(reasonKey) : q.cancel_reason}
          </p>
        )}
        {q.board_status === 'cancelled' && !!q.refunded_cents && (
          <p className="text-sm">{t('refundSent', { amount: formatMoney(q.refunded_cents / 100) })}</p>
        )}
        {/* Not open and never marked done: the card refund above was all of it. */}
        {refund > 0 && (suggestion?.done_at || q.refund_open !== false) && <p className="text-sm">{suggestion?.done_at ? t('refundDone') : t('cancelRefund', { amount: formatMoney(refund / 100) })}</p>}
        {error && (
          <p ref={showMessage} className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        {(expired || q.status === 'declined') && (
          <Link
            href={`${base}/catering?from=${q.id}`}
            className="focus-ring inline-flex min-h-touch items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground print:hidden"
          >
            {t('askAgain')}
          </Link>
        )}
      </header>

      {q.versions.length > 1 && (
        <nav aria-label={t('versions')} className="flex flex-wrap gap-2 print:hidden">
          {q.versions.map((v) => {
            const shown = v.version === version?.version;
            return (
              <Link
                key={v.version}
                href={v.version === (q.accepted_version ?? q.current_version) ? path : `${path}?v=${v.version}`}
                scroll={false}
                aria-current={shown ? 'page' : undefined}
                className={cn(
                  'focus-ring inline-flex min-h-touch items-center gap-1.5 rounded-full border px-4 text-sm font-medium',
                  shown ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:bg-muted',
                )}
              >
                {shown && <Check className="h-4 w-4" aria-hidden />}
                {t('version', { n: v.version })} · {formatMoney(v.total)}
              </Link>
            );
          })}
        </nav>
      )}
      {older && (
        <p className="text-sm text-muted-foreground" role="status">
          {t('olderVersion')}
        </p>
      )}

      <div className="gap-6 space-y-5 md:grid md:grid-cols-[3fr_2fr] md:items-start md:space-y-0 print:block print:space-y-5">
        <div className="space-y-5">
          <Card className="p-4 md:p-6 print:border-0 print:p-0 print:shadow-none">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              {eventRows
                .filter(([, value]) => !!value)
                .map(([label, value]) => (
                  <React.Fragment key={label}>
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 whitespace-pre-line break-words font-medium">{value}</dd>
                  </React.Fragment>
                ))}
            </dl>
          </Card>

          {version && (
            <Card className="p-4 md:p-6 print:border-0 print:p-0 print:shadow-none">
              <p className="text-sm text-muted-foreground">
                {t('version', { n: version.version })} · {day(version.sent_at)}
              </p>
              {version.message && (
                <p className="mt-3 whitespace-pre-line break-words rounded-xl bg-muted px-4 py-3 text-sm">
                  <span className="block font-semibold">{t('message')}</span>
                  {version.message}
                </p>
              )}
              <ul className="mt-2 divide-y divide-border/60">
                {version.lines.map((l, i) => (
                  <LineRow key={i} line={l} />
                ))}
              </ul>
            </Card>
          )}
        </div>

        <div className="space-y-5 md:sticky md:top-20 print:static">
          {version && (
            <Card className="p-4 md:p-6 print:border-0 print:p-0 print:shadow-none">
              {open ? (
                <AcceptForm key={version.version} quote={q} companies={companies} now={now} day={day} busy={busy} onAccept={accept} onDecline={decline} />
              ) : (
                // The tip belongs to the version that was accepted.
                <TotalRows totals={version.totals} tip={older ? 0 : Number(q.tip_amount ?? 0)} totalLabel={tr('total')} />
              )}
            </Card>
          )}

          {q.order && (
            <Card className="space-y-4 p-4 md:p-6 print:hidden">
              <Link href={`${base}/orders/${q.order.order_number}`} className="focus-ring inline-flex min-h-touch items-center font-semibold text-primary underline">
                {t('order', { number: q.order.order_number })}
              </Link>
              {q.installments.length > 0 && (
                <ul className="space-y-3">
                  {q.installments.map((i) => (
                    <li key={i.seq} className="text-sm">
                      <span className="flex justify-between gap-3 font-medium">
                        <span>{t(`installment.${i.kind}`)}</span>
                        <span className="tabular-nums">{formatMoney(Number(i.amount))}</span>
                      </span>
                      <span className="text-muted-foreground">{installmentText(t, i, day)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {next && (
                <Button fullWidth size="lg" loading={busy === 'pay'} disabled={busy !== null} onClick={pay}>
                  {t('pay', { amount: formatMoney(Number(next.amount)) })}
                </Button>
              )}
            </Card>
          )}

          <div className="flex flex-wrap gap-2 print:hidden">
            {version && (
              <Button variant="outline" onClick={() => window.print()} leftIcon={<Printer className="h-4 w-4" aria-hidden />}>
                {t('print')}
              </Button>
            )}
            {(live || q.status === 'requested') && (
              <Button variant="ghost" className="text-destructive" loading={busy === 'cancel'} disabled={busy !== null} onClick={cancel}>
                {t('cancel')}
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Paper gets the quote only, in dark ink: not the storefront's header, tab bar or banners (the last two are `fixed`). */}
      <style jsx global>{`
        @media print {
          .min-h-dynamic-screen > header,
          .fixed {
            display: none !important;
          }
          body {
            background: #fff !important;
          }
          .catering-print {
            --foreground: 20 30% 12%;
            --card-foreground: 20 30% 12%;
            --muted-foreground: 24 12% 32%;
            --card: 0 0% 100%;
            --muted: 0 0% 95%;
            --border: 0 0% 80%;
            color: hsl(20 30% 12%);
          }
        }
      `}</style>
    </div>
  );
}

function LineRow({ line: l }: { line: QuoteLine }) {
  const t = useTranslations('catering');
  // The size is already in the line's name.
  const options = (l.modifiers as SelectedModifier[]).filter((m) => !l.name.endsWith(`(${m.option_name})`)).map(entryLabel);
  return (
    <li className="flex justify-between gap-4 py-3 text-sm">
      <div className="min-w-0">
        <p className="font-medium">{l.name}</p>
        {options.length > 0 && <p className="text-muted-foreground">{options.join(', ')}</p>}
        {l.notes && <p className="break-words italic text-muted-foreground">{l.notes}</p>}
        <p className="tabular-nums text-muted-foreground">
          {l.quantity} × {formatUnitPrice(l.unit_price + l.modifier_total)}
          {l.sell_unit && ` ${t(`unit.${l.sell_unit}`)}`}
        </p>
      </div>
      <p className="shrink-0 font-semibold tabular-nums">{formatMoney(l.line_total)}</p>
    </li>
  );
}

type T = ReturnType<typeof useTranslations<'catering'>>;

function installmentText(t: T, i: Installment, day: (iso: string) => string): string {
  return i.status === 'scheduled' && i.collect === 'auto_card'
    ? t('installmentStatus.scheduledCard', { date: day(i.due_at) })
    : t(`installmentStatus.${i.status}`, { date: day(i.due_at) });
}

/** Totals with the tip, how it will be paid, the terms, Accept and Decline. */
function AcceptForm({
  quote: q,
  companies,
  now,
  day,
  busy,
  onAccept,
  onDecline,
}: {
  quote: CateringQuote;
  companies: CorporateCheckoutAccount[];
  now: number | null;
  day: (iso: string) => string;
  busy: string | null;
  onAccept: (tip: number, agree: boolean, companyId: string | undefined) => void;
  onDecline: () => void;
}) {
  const t = useTranslations('catering');
  const tc = useTranslations('checkout.tip');
  const tCheckout = useTranslations('checkout');
  const tCompany = useTranslations('corporate.checkout');
  const tr = useTranslations('orders.receipt');
  const totals = q.version!.totals;
  const [choice, setChoice] = React.useState<number | 'custom'>(0);
  const [custom, setCustom] = React.useState('');
  const [companyId, setCompanyId] = React.useState<string>();
  // One put on hold since it was chosen no longer pays.
  const company = companies.find((c) => c.account_id === companyId && !c.unusable);
  const limit = tipLimit(totals.subtotal);
  const typed = Number(custom);
  const tip =
    choice === 'custom'
      ? Number.isFinite(typed) ? Math.min(limit, Math.max(0, Math.round(typed * 100) / 100)) : 0
      : Math.round(totals.subtotal * choice) / 100;
  // A company gets an invoice: nothing to pay here, so no terms to agree to.
  const plan = now === null || company ? null : paymentPlan(q, tip, now);
  const atEvent = plan?.length === 0;
  const blocked = atEvent && !q.cash_allowed;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // The box is shown, and required, only with something to pay online. Never agreed to unseen: the function
        // then refuses, and the page comes back with the terms.
        onAccept(tip, !!plan?.length, company?.account_id);
      }}
      className="space-y-5"
    >
      <TotalRows totals={totals} tip={tip} totalLabel={tr('total')} />

      <fieldset className="print:hidden">
        <legend className="mb-2 text-sm font-medium">{t('tip')}</legend>
        <div className="flex flex-wrap gap-2">
          {[...TIP_CHOICES, 'custom' as const].map((p) => (
            <label key={p} className="cursor-pointer">
              <input type="radio" name="catering-tip" checked={choice === p} onChange={() => setChoice(p)} className="peer sr-only" />
              <span className="inline-flex min-h-touch items-center gap-1.5 rounded-full border border-border px-4 text-sm font-medium peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                {/* The chosen chip carries a tick, not only a colour. */}
                {choice === p && <Check className="h-4 w-4" aria-hidden />}
                {p === 0 ? t('tipNone') : p === 'custom' ? tc('custom') : `${p}%`}
              </span>
            </label>
          ))}
        </div>
        {choice === 'custom' && (
          <input
            type="number"
            inputMode="decimal"
            min={0}
            max={limit}
            step="0.01"
            aria-label={tc('customLabel')}
            placeholder={tc('customPlaceholder')}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            className="focus-ring mt-3 h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
          />
        )}
      </fieldset>

      {companies.length > 0 && (
        <fieldset className="min-w-0 space-y-2 print:hidden">
          <legend className="mb-2 text-sm font-medium">{tCheckout('paymentMethod')}</legend>
          {[undefined, ...companies].map((c) => {
            const selected = c?.account_id === company?.account_id;
            return (
              <label
                key={c?.account_id ?? ''}
                className={cn(
                  'flex min-h-touch items-center gap-3 rounded-xl border p-3 text-sm font-medium',
                  selected ? 'border-primary bg-primary/5' : 'border-border',
                  c?.unusable ? 'text-muted-foreground' : 'cursor-pointer',
                )}
              >
                <input
                  type="radio"
                  name="catering-pay"
                  checked={selected}
                  disabled={!!c?.unusable}
                  onChange={() => setCompanyId(c?.account_id)}
                  className="focus-ring h-4 w-4 shrink-0 accent-primary"
                />
                <span className="min-w-0 break-words">
                  {c ? t('billTo', { company: c.account_name }) : tCompany('youPay')}
                  {c && (
                    <span className="block font-normal text-muted-foreground">
                      {c.unusable ? tCompany(`unavailable.${c.unusable}`) : tCompany('department', { name: c.department.name })}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}

      {plan && (
        <ul className="space-y-1.5 text-sm">
          {atEvent && !blocked && <li>{t('plan.atEvent', { amount: formatMoney(totals.total + tip) })}</li>}
          {plan.map((p) => (
            <li key={p.seq}>
              {p.kind === 'deposit'
                ? t('plan.deposit', { amount: formatMoney(p.amount) })
                : p.kind === 'charge'
                  ? t('plan.full', { amount: formatMoney(p.amount) })
                  : t(p.collect === 'auto_card' ? 'plan.balanceCard' : 'plan.balanceLink', { amount: formatMoney(p.amount), date: day(p.due_at) })}
            </li>
          ))}
        </ul>
      )}

      {!!plan?.length && q.settings && (
        <div className="space-y-3">
          <ul className="space-y-1 text-sm text-muted-foreground">
            {q.settings.refund_tiers.map((tier) => (
              <li key={tier.min_days}>{t('tiers', { days: tier.min_days, percent: tier.percent })}</li>
            ))}
            {q.settings.deduction_percent > 0 && <li>{t('deduction', { percent: q.settings.deduction_percent })}</li>}
          </ul>
          <p className="text-xs text-muted-foreground">{t('legal.policy')}</p>
          <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm font-medium print:hidden">
            <input type="checkbox" required className="h-5 w-5 shrink-0 accent-primary" />
            {t('agree')}
          </label>
        </div>
      )}

      {blocked && (
        <p className="text-sm text-destructive" role="alert">
          {t('err.payment_unavailable')}
        </p>
      )}
      <div className="flex flex-wrap gap-2 print:hidden">
        <Button type="submit" size="lg" className="flex-1" loading={busy === 'accept'} disabled={busy !== null || (!plan && !company) || blocked}>
          {t(plan?.[0]?.kind === 'deposit' ? 'accept' : 'acceptAtEvent')}
        </Button>
        <Button type="button" size="lg" variant="ghost" loading={busy === 'decline'} disabled={busy !== null} onClick={onDecline}>
          {t('decline')}
        </Button>
      </div>
    </form>
  );
}
