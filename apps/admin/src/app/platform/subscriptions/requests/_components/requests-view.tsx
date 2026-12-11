'use client';

// Merchant package-change queue.
//
// Approving calls decide_billing_request, which applies the package and marks that
// request's one-time charges paid in the same transaction that marks the request
// approved — so the queue can never report "approved" for a package that failed to
// apply. A discount code's use is not taken here: request_package_change reserved it
// when the merchant sent the request, approving keeps it and rejecting gives it back,
// so a code switched off or expired since the merchant was quoted never blocks Approve.
//
// Approving also REPLACES the whole package: billing_apply_selection deletes every
// line item the request does not name and restarts the month from now(). The card used
// to show only the request, so an old request read like an upgrade while it would have
// taken seats away or thrown out days already paid for. Each pending card shows what
// the store has today and what approving takes away, and a loss has to be confirmed.
// Since 2026-10-24 (docs/PACKAGING-2026-10-24.md) there is one plan with every feature,
// delivery at every branch included, so a request is a plan and a branch count and
// nothing else; an old request's delivery branch list is history and is not read.
//
// The two money figures are shown apart and never summed (the owner's rule): what
// is payable ONCE if this is approved — already net of any code — and what the
// store will pay every month afterwards, net of a monthly discount, with the list
// price beside it (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md).
//
// A request that a discount brings to $0 today and $0 a month never waits here: the
// server activates it the moment it is filed (auto_approved). It still shows under
// Approved, labelled as activated automatically, so nobody goes looking for who
// approved it.
//
// Card payments (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md) settle themselves: a request
// the merchant is paying by card (rail 'stripe') is approved by the payment, never by
// hand, and a restaurant that already pays by card cannot have a package approved here
// at all — decide_billing_request refuses both with `stripe_managed`. So neither card
// offers Approve. Reject stays for a Checkout: it is how an abandoned checkout is
// cleared, and a stale checkout that is paid anyway is refunded automatically (D12).
// A card CHANGE waiting on its invoice (3-D Secure, a declined card) offers no Reject while
// its payment window is open: the payment can still go through and Stripe would then bill
// the new package every month while the database never granted it. The server refuses it
// (`payment_in_progress`, §9.3). After 23 h the server treats that hold as released, and the
// card offers Reject to clear it ("Payment window expired"); a late payment is refunded
// (§10.1). With card billing switched off, a Checkout already opened stays "Awaiting card
// payment" until the merchant pays it or sends it to the team from their plan page, and the
// card says so. requestRailView decides all of this; the card only renders it.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, ExternalLink, X } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import {
  decideBillingRequest,
  type BillingRequest,
  type RestaurantSubscriptionRow,
} from '@favornoms/database/queries';
import {
  DEFAULT_UI_LOCALE,
  FEATURE_KEYS,
  billingErrorMessage,
  featureLabel,
  intlLocaleFor,
  isUiLocale,
  selectionFeatures,
  type BillingProduct,
  type PackageSelection,
  type UiLocale,
} from '@favornoms/shared';
import { Badge, Button, Card, useConfirm } from '@favornoms/ui';
import { PlatformNav } from '../../../_components/platform-nav';
import {
  billingErrorOf,
  decisionErrorKey,
  cents,
  formatMoney,
  requestMonthly,
  requestOneTime,
  requestSeats,
  sellableCatalog,
  sellableMonthlyTotal,
} from '../../../_components/platform-billing';
import {
  isPaymentInProgressError,
  isStripeManagedError,
  railKey,
  requestRailView,
  stripeInvoiceLink,
} from '../../../_components/stripe-rail';
import { addOneMonthUtc } from '../../../_components/tenant-health';

type T = ReturnType<typeof useTranslations<'platformBilling'>>;

const money = formatMoney;

const DAY = 86_400_000;

// Same day on server and browser: Vercel runs in UTC and the operator's browser does not.
const fmtDate = (v: string | null | undefined, locale: UiLocale) =>
  v
    ? new Intl.DateTimeFormat(intlLocaleFor(locale), {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date(v))
    : '—';

/** Filter values go in the URL; the label is requests.filters.<key>. */
const FILTERS = [
  { value: 'pending', key: 'pending' },
  { value: 'approved', key: 'approved' },
  { value: 'rejected', key: 'rejected' },
  { value: '', key: 'all' },
] as const;

const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
const isRequestStatus = (s: string): s is (typeof REQUEST_STATUSES)[number] =>
  (REQUEST_STATUSES as readonly string[]).includes(s);

function useUiLocale(): UiLocale {
  const rawLocale = useLocale();
  return isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
}

export function RequestsView({
  requests,
  status,
  packages,
  catalog,
  nowMs,
  cardPayments = false,
  cardSwitchOn = null,
}: {
  requests: BillingRequest[];
  status: string;
  /** Each requesting restaurant's package today, keyed by restaurant id. A missing
   *  key means the read failed, not that the store has no package. */
  packages: Record<string, RestaurantSubscriptionRow>;
  /** The full catalog, inactive products included so every name resolves. Only its
   *  active products are ever priced (sellableCatalog). */
  catalog: BillingProduct[];
  /** The server clock, so dates render identically on both sides. */
  nowMs: number;
  /**
   * Some requests settle by card without anyone here: card billing is on, or a restaurant
   * still pays by card after it was switched off.
   */
  cardPayments?: boolean;
  /**
   * The platform's card switch (true on, false off), or null when no restaurant row was
   * there to read it from. Off, a Checkout already opened waits on the merchant.
   */
  cardSwitchOn?: boolean | null;
}) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const [error, setError] = React.useState<string | null>(null);

  return (
    <div className="container max-w-4xl py-8">
      <header className="mb-2">
        <h1 className="font-display text-3xl font-bold">{t('requests.title')}</h1>
        <p className="mt-1 text-muted-foreground">
          {cardPayments ? t('stripe.requests.subtitle') : t('requests.subtitle')}
        </p>
      </header>
      <PlatformNav />

      {/* Wraps: four pills in Spanish or Vietnamese are wider than a 375px phone. Each is 44px
          tall below lg, a thumb's target; from lg they keep their compact height. */}
      <div className="mb-4 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            onClick={() =>
              router.push(`/platform/subscriptions/requests${f.value ? `?status=${f.value}` : ''}`)
            }
            className={`focus-ring rounded-full px-3 py-1.5 text-sm font-medium transition-colors max-lg:inline-flex max-lg:min-h-touch max-lg:items-center ${
              status === f.value
                ? 'bg-primary/10 text-primary'
                : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            {t(`requests.filters.${f.key}`)}
          </button>
        ))}
      </div>

      {error && (
        <p className="mb-4 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </p>
      )}

      {requests.length === 0 ? (
        <p className="py-16 text-center text-muted-foreground">{t('requests.empty')}</p>
      ) : (
        <div className="space-y-4">
          {requests.map((r) => (
            <RequestCard
              key={r.id}
              request={r}
              current={packages[r.restaurant_id] ?? null}
              catalog={catalog}
              nowMs={nowMs}
              cardSwitchOn={cardSwitchOn}
              onError={setError}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function RequestCard({
  request,
  current,
  catalog,
  nowMs,
  cardSwitchOn,
  onError,
}: {
  request: BillingRequest;
  current: RestaurantSubscriptionRow | null;
  catalog: BillingProduct[];
  nowMs: number;
  cardSwitchOn: boolean | null;
  onError: (m: string | null) => void;
}) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const locale = useUiLocale();
  const confirm = useConfirm();
  const [busy, setBusy] = React.useState<'approve' | 'reject' | null>(null);
  const [note, setNote] = React.useState('');

  const pending = request.status === 'pending';
  const rail = requestRailView(request, current ? railKey(current.billing) : null, {
    invoiceUrl: current?.billing.pendingInvoiceUrl ?? null,
    nowMs,
    // One platform setting, read once for the page: a single unreadable row (which parses as
    // "off") must not make its card claim the switch is off.
    cardSwitchOn,
  });
  const invoiceHref = stripeInvoiceLink(rail.invoiceId);
  const name = request.restaurant_name ?? t('requests.thisRestaurant');
  const noPackage = t('requests.noPackage');
  const diff = React.useMemo(
    () => (pending && current ? packageDiff(request, current, catalog, nowMs, locale, noPackage) : null),
    [pending, request, current, catalog, nowMs, locale, noPackage],
  );

  const seats = requestSeats(request.branch_seats);
  const oneTime = requestOneTime(request);
  const monthly = requestMonthly(request);
  // Activated by the server when it was filed: a discount brought it to $0 today and $0 a month.
  const autoApproved = request.auto_approved && request.status === 'approved';

  const perMonth = (amount: string) =>
    t.rich('perMonth', {
      amount,
      unit: (chunks) => <span className="ml-1 text-sm font-normal text-muted-foreground">{chunks}</span>,
    });

  const decide = async (approve: boolean) => {
    if (approve) {
      const question = approvalQuestion(name, diff, t, locale);
      if (question && !(await confirm(question))) return;
    } else if (!rail.canReject) {
      // Never offered (a change waiting on its invoice); the server would refuse it anyway.
      return;
    } else if (rail.confirmReject) {
      // The merchant may be on Stripe's checkout page paying this right now, or may still
      // pay an expired change's invoice. Rejecting is right for a checkout they abandoned or
      // a payment window that closed; say what happens if they pay it anyway.
      const ok = await confirm({
        title: t('stripe.requests.rejectTitle', { name }),
        body:
          rail.badge === 'paymentExpired'
            ? t('stripe.requests.rejectExpiredBody')
            : t('stripe.requests.rejectBody'),
        confirmLabel: t('stripe.requests.rejectConfirm'),
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(approve ? 'approve' : 'reject');
    onError(null);
    const res = await decideBillingRequest(
      getBrowserClient(),
      request.id,
      approve,
      note.trim() || undefined,
    );
    setBusy(null);
    if (res.ok !== true) {
      onError(decisionMessage(res.error, t, locale));
      // The card was opened before the merchant's card change began waiting on its invoice:
      // reload it so it shows "Payment in progress" instead of a Reject that cannot work.
      if (isPaymentInProgressError(res.error)) router.refresh();
      return;
    }
    router.refresh();
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold">
            {request.restaurant_name ?? request.restaurant_id}
          </h2>
          <p className="text-xs text-muted-foreground">
            {new Date(request.created_at).toLocaleString(intlLocaleFor(locale))}
          </p>
        </div>
        {rail.badge ? (
          <Badge
            variant={
              rail.badge === 'paidByCard'
                ? 'success'
                : rail.badge === 'paymentInProgress' || rail.badge === 'paymentExpired'
                  ? 'warning'
                  : 'info'
            }
          >
            {t(`stripe.requests.${rail.badge}`)}
          </Badge>
        ) : autoApproved ? (
          <Badge variant="success">{t('requests.status.autoApproved', { zero: money(0) })}</Badge>
        ) : (
          <Badge
            variant={
              request.status === 'pending'
                ? 'warning'
                : request.status === 'approved'
                  ? 'success'
                  : 'muted'
            }
          >
            {isRequestStatus(request.status) ? t(`requests.status.${request.status}`) : request.status}
          </Badge>
        )}
      </div>

      {pending && (
        <p className="mt-3 text-xs uppercase tracking-wider text-muted-foreground">
          {t('requests.requested')}
        </p>
      )}
      {/* What is being asked for: the plan and how many branches. Every feature comes
          with the plan, so there is nothing else to ask for. */}
      <div className={`${pending ? 'mt-1.5' : 'mt-3'} flex flex-wrap items-center gap-2 text-sm`}>
        <Badge variant="outline">{planName(catalog, request.plan_code, noPackage)}</Badge>
        <span>{t('requests.asking', { seats })}</span>
      </div>

      {/* Two totals, never one. Paid once today, then every month. min-w-0 and break-words on
          the code lines: a code is one word of up to 40 characters, and a grid item is otherwise as
          wide as its longest word — wider than a phone's single column. */}
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 rounded-xl bg-muted/50 px-3 py-2.5">
          <p className="text-xs uppercase tracking-wider text-muted-foreground">
            {t('requests.payOnce')}
          </p>
          <p className="font-display text-xl font-bold tabular-nums">{money(oneTime.net)}</p>
          {oneTime.code ? (
            <p className="mt-0.5 break-words text-xs text-success">
              {t('requests.discountApplied', {
                code: oneTime.code,
                amount: money(oneTime.discount),
                list: money(oneTime.gross),
              })}
            </p>
          ) : request.discount_code ? (
            // A code was typed and took nothing off — worth saying, because the
            // merchant may well believe they got a discount.
            <p className="mt-0.5 break-words text-xs text-muted-foreground">
              {t('requests.discountNothingOff', { code: request.discount_code })}
            </p>
          ) : oneTime.net === 0 ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{t('requests.nothingOnce')}</p>
          ) : null}
        </div>
        <div className="min-w-0 rounded-xl bg-muted/50 px-3 py-2.5">
          <p className="text-xs uppercase tracking-wider text-muted-foreground">
            {t('requests.thenMonthly')}
          </p>
          <p className="font-display text-xl font-bold tabular-nums">
            {perMonth(money(monthly.net))}
          </p>
          {monthly.discount > 0 && (
            // What comes off each month and for how long, with the list price it comes off.
            <p className="mt-0.5 text-xs text-success">
              {monthly.months === null
                ? t('requests.monthlyOffEvery', { amount: money(monthly.discount), list: money(monthly.list) })
                : t('requests.monthlyOffFor', {
                    amount: money(monthly.discount),
                    list: money(monthly.list),
                    count: monthly.months,
                  })}
            </p>
          )}
        </div>
      </div>

      {request.note && (
        <p className="mt-3 rounded-xl bg-muted px-3 py-2 text-sm">{request.note}</p>
      )}
      {autoApproved ? (
        // Nobody decided it, so there is no decision note to show — only why it started itself.
        <p className="mt-3 rounded-xl bg-success/10 px-3 py-2 text-sm text-success">
          {t('requests.autoApprovedNote', { zero: money(0) })}
        </p>
      ) : (
        request.decision_note && (
          <p className="mt-3 text-sm text-muted-foreground">
            {t('requests.decisionNote', { note: request.decision_note })}
          </p>
        )
      )}

      {rail.note && (
        <p
          className={`mt-4 rounded-xl px-3 py-2 text-sm ${
            rail.note === 'paidByCard'
              ? 'bg-success/10 text-success'
              : rail.note === 'paymentExpired'
                ? 'bg-warning/10 text-warning'
                : 'bg-info/10 text-info'
          }`}
        >
          {rail.note === 'paidByCard'
            ? t('stripe.requests.paidByCardNote', { date: fmtDate(request.paid_at, locale) })
            : rail.note === 'managedRestaurant'
              ? t('stripe.requests.managedRestaurantNote', { name })
              : rail.note === 'paymentInProgress'
                ? t('stripe.requests.paymentInProgressNote', { name })
                : rail.note === 'paymentExpired'
                  ? t('stripe.requests.paymentExpiredNote', { name })
                  : rail.note === 'awaitingCardPaused'
                    ? t('stripe.requests.awaitingCardPausedNote', { name })
                    : t('stripe.requests.awaitingCardNote')}
          {invoiceHref && (
            <a
              href={invoiceHref}
              target="_blank"
              rel="noreferrer"
              className="ml-2 inline-flex items-center gap-1 font-medium underline-offset-2 hover:underline"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              {t('stripe.links.invoiceInStripe')}
            </a>
          )}
        </p>
      )}

      {/* The comparison describes a MANUAL approval (the month restarts from now()), so
          it is only shown where Approve is. */}
      {rail.showDiff &&
        (diff ? (
          <PackageComparison diff={diff} />
        ) : (
          <p className="mt-4 rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning">
            {t('requests.loadFailed', { name })}
          </p>
        ))}

      {/* No note field when there is nothing to decide: a change waiting on its invoice
          while its payment window is open. */}
      {pending && (rail.canApprove || rail.canReject) && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {/* A row of its own on a phone (Approve and Reject wrap below it), the old 12rem floor
              from sm up. 16px text below lg: iOS zooms the page into a smaller field on focus. From
              lg it is the compact size it always was; a touch screen that wide (an iPad) still gets
              16px from the pointer: coarse rule in app/globals.css. */}
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('requests.notePlaceholder')}
            className="h-11 w-full min-w-0 rounded-xl border border-border bg-background px-3 text-base outline-none focus-visible:border-primary sm:w-auto sm:min-w-[12rem] sm:flex-1 lg:h-10 lg:text-sm"
          />
          {rail.canApprove && (
            <Button
              size="sm"
              className="h-11 lg:h-9"
              loading={busy === 'approve'}
              disabled={busy !== null}
              onClick={() => decide(true)}
              leftIcon={<Check className="h-4 w-4" />}
            >
              {t('requests.approve')}
            </Button>
          )}
          {rail.canReject && (
            <Button
              size="sm"
              variant="ghost"
              className="h-11 lg:h-9"
              loading={busy === 'reject'}
              disabled={busy !== null}
              onClick={() => decide(false)}
              leftIcon={<X className="h-4 w-4" />}
            >
              {t('requests.reject')}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function PackageComparison({ diff }: { diff: PackageDiff }) {
  const t = useTranslations('platformBilling');
  const locale = useUiLocale();
  const seatClass =
    diff.seatsTo < diff.seatsFrom ? 'text-danger' : diff.seatsTo > diff.seatsFrom ? 'text-success' : '';
  const bold = (chunks: React.ReactNode) => <span className="font-semibold">{chunks}</span>;
  const paidFrom = diff.paidFrom ? fmtDate(diff.paidFrom, locale) : t('requests.lapsed');
  const paidTo = fmtDate(diff.paidTo, locale);
  return (
    <div className="mt-4 space-y-3 border-t border-border pt-4 text-sm">
      <div>
        <p className="text-xs uppercase tracking-wider text-muted-foreground">
          {t('requests.currently')}
        </p>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Badge variant="outline">{diff.planFrom}</Badge>
          <span>{t('requests.asking', { seats: diff.seatsFrom })}</span>
          <span className="ml-auto font-display text-lg font-bold">
            {t.rich('perMonth', {
              amount: money(diff.totalFrom),
              unit: (chunks) => (
                <span className="ml-1 text-sm font-normal text-muted-foreground">{chunks}</span>
              ),
            })}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {diff.paidFrom
            ? t('requests.paidThroughDate', { date: fmtDate(diff.paidFrom, locale) })
            : t('requests.notLive')}
        </p>
      </div>

      <div>
        <p className="text-xs uppercase tracking-wider text-muted-foreground">
          {t('requests.approving')}
        </p>
        <ul className="mt-1.5 space-y-1">
          {diff.removes.length > 0 && (
            <li className="font-semibold text-danger">
              {t('requests.removes', { items: diff.removes.join(', ') })}
            </li>
          )}
          {diff.adds.length > 0 && (
            <li className="font-semibold text-success">
              {t('requests.adds', { items: diff.adds.join(', ') })}
            </li>
          )}
          {diff.planFrom !== diff.planTo && (
            <li>{t('requests.planChange', { from: diff.planFrom, to: diff.planTo })}</li>
          )}
          <li className={seatClass}>
            {diff.seatsFrom === diff.seatsTo
              ? t('requests.seatsSame', { count: diff.seatsTo })
              : t('requests.seatsChange', { from: diff.seatsFrom, to: diff.seatsTo })}
          </li>
          <li>
            {diff.totalTo !== diff.requestedTotal
              ? t.rich('requests.newTotalRequested', {
                  to: money(diff.totalTo),
                  from: money(diff.totalFrom),
                  requested: money(diff.requestedTotal),
                  b: bold,
                })
              : t.rich('requests.newTotal', {
                  to: money(diff.totalTo),
                  from: money(diff.totalFrom),
                  b: bold,
                })}
          </li>
          {/* The one-time side of approving: the pending charges become paid. Never
              added to the monthly figure — and not mentioned at all when there is
              nothing one-time to settle. The code's use is not TAKEN here: it was
              reserved when the merchant sent the request and approving keeps it, so a
              code switched off since then still honours the price they were quoted. */}
          {diff.oneTimeNet > 0 && (
            <li>{t('requests.marksPaid', { amount: money(diff.oneTimeNet) })}</li>
          )}
          {diff.discountCode && (
            <li>{t('requests.keepsCode', { code: diff.discountCode })}</li>
          )}
          <li className={diff.daysLost > 0 ? 'text-danger' : ''}>
            {diff.daysLost > 0
              ? t('requests.paidThroughChangeFewer', { from: paidFrom, to: paidTo, days: diff.daysLost })
              : t('requests.paidThroughChange', { from: paidFrom, to: paidTo })}
          </li>
        </ul>
      </div>
    </div>
  );
}

interface PackageDiff {
  planFrom: string;
  planTo: string;
  /** Feature labels approving takes away and adds (the plan's own map, overrides applied). */
  removes: string[];
  adds: string[];
  seatsFrom: number;
  seatsTo: number;
  totalFrom: number;
  totalTo: number;
  requestedTotal: number;
  /** Payable once on approval, already net of the code. */
  oneTimeNet: number;
  /** The code that took something off, whose use was reserved when the merchant sent this. */
  discountCode: string | null;
  /** The current deadline, only while it is still ahead. */
  paidFrom: string | null;
  paidTo: string;
  daysLost: number;
}

/**
 * What the request's selection costs each month at today's catalog prices, after the monthly
 * discount it was filed with. The discount is the amount the server priced then; when the list
 * has not moved, this is exactly the request's own net figure.
 */
function netMonthly(listToday: number | null, request: BillingRequest): number {
  const filed = requestMonthly(request);
  if (listToday === null) return filed.net;
  return cents(Math.max(0, listToday - filed.discount));
}

function planName(catalog: BillingProduct[], code: string, noPackage: string): string {
  if (code === 'none') return noPackage;
  return catalog.find((p) => p.code === code)?.name ?? code;
}

function packageDiff(
  request: BillingRequest,
  current: RestaurantSubscriptionRow,
  catalog: BillingProduct[],
  nowMs: number,
  locale: UiLocale,
  /** The reader's words for plan code 'none'. */
  noPackage: string,
): PackageDiff {
  const ent = current.entitlements;
  // The request's plan and seats, nothing else: its delivery_branch_ids (an old request's) is
  // ignored by the server, so it is ignored here too.
  const next: PackageSelection = {
    planCode: request.plan_code,
    branchSeats: requestSeats(request.branch_seats),
  };
  // Money and grants come from the active products only. The full catalog is read so every
  // name resolves, and a withdrawn row with a price left on it must not add to "New total".
  const sellable = sellableCatalog(catalog);

  // Feature-level loss: the plan's own map, compared with what the store has today. Both
  // plans grant the same two features, so this is quiet unless the catalog changes or a store
  // still carries a grant a withdrawn product gave it. Delivery is in the restaurant-wide map
  // like any other key (whether each branch delivers is its own switch, which approving never
  // touches). Skipped when no active product loaded — every feature would read as removed.
  let lostFeatures: string[] = [];
  let gainedFeatures: string[] = [];
  if (sellable.length > 0) {
    const after = selectionFeatures(next, sellable);
    // billing_compute applies the platform switch last, so an On/Off override
    // survives approval and must not be reported as a change.
    for (const [key, on] of Object.entries(current.feature_overrides)) {
      if (on) after.add(key);
      else after.delete(key);
    }
    lostFeatures = FEATURE_KEYS.filter((k) => ent.features[k] === true && !after.has(k));
    gainedFeatures = FEATURE_KEYS.filter((k) => ent.features[k] !== true && after.has(k));
  }

  // What billing_apply_selection writes on approval: start = now(), end = the
  // plan's trial length or now() + 1 month, whatever the store had before.
  const trialDays = catalog.find((p) => p.code === next.planCode)?.trial_days ?? 0;
  const paidTo = trialDays > 0 ? new Date(nowMs + trialDays * DAY) : addOneMonthUtc(nowMs);
  const deadline = ent.entitledThrough ? Date.parse(ent.entitledThrough) : NaN;
  const live = Number.isFinite(deadline) && deadline > nowMs;
  const daysLost = live ? Math.max(0, Math.floor((deadline - paidTo.getTime()) / DAY)) : 0;

  return {
    planFrom: planName(catalog, ent.planCode, noPackage),
    planTo: planName(catalog, next.planCode, noPackage),
    removes: lostFeatures.map((k) => featureLabel(k, locale)),
    adds: gainedFeatures.map((k) => featureLabel(k, locale)),
    seatsFrom: ent.branchSeats,
    seatsTo: next.branchSeats,
    // Net to net: entitlements and the request both carry the monthly total after the running
    // discount (or the request's own), so the catalog's list price has that discount taken off
    // before it is compared. With no active product to price from, the request's own figure
    // stands in rather than $0.
    totalFrom: ent.monthlyTotal,
    totalTo: netMonthly(sellableMonthlyTotal(next, catalog), request),
    requestedTotal: requestMonthly(request).net,
    oneTimeNet: requestOneTime(request).net,
    discountCode: requestOneTime(request).code,
    paidFrom: live ? ent.entitledThrough : null,
    paidTo: paidTo.toISOString(),
    daysLost,
  };
}

/**
 * A failed decision, in the operator's language.
 *
 * The contract errors (a stale discount code, a seat count the branches no longer
 * fit into) carry their own sentence; everything else falls back to a key. The raw
 * PostgREST text is logged by decisionErrorKey, never shown.
 */
function decisionMessage(raw: string | undefined, t: T, locale: UiLocale): string {
  // First, before the shared decoder: a card-paying store or a card-paid request is
  // settled by Stripe, and retrying the approval would be refused every time (D11).
  if (isStripeManagedError(raw)) {
    console.error('[platform/requests] decide_billing_request refused:', raw);
    return t('stripe.errors.managed');
  }
  // A card change waiting on its invoice: the payment could still go through, so it cannot
  // be rejected (§9.3). A card opened before the merchant started paying still has Reject.
  if (isPaymentInProgressError(raw)) {
    console.error('[platform/requests] decide_billing_request refused:', raw);
    return t('stripe.errors.paymentInProgress');
  }
  const decoded = billingErrorOf(raw);
  if (decoded) {
    // A code's use is reserved when the merchant submits (decide_billing_request only
    // confirms the reservation), so approval never refuses over a discount code any more.
    console.error('[platform/requests] decide_billing_request failed:', raw);
    return billingErrorMessage(decoded, locale);
  }
  return t(decisionErrorKey(raw));
}

/** The question "Approve & activate" must ask first, or null when nothing is lost. */
function approvalQuestion(
  name: string,
  diff: PackageDiff | null,
  t: T,
  locale: UiLocale,
): { title: string; body: string; confirmLabel: string; destructive: true } | null {
  if (!diff) {
    return {
      title: t('requests.confirm.blindTitle', { name }),
      body: t('requests.confirm.blindBody'),
      confirmLabel: t('requests.confirm.approveAnyway'),
      destructive: true,
    };
  }

  // Approving never touches a branch's delivery switch, so a lost feature is the only removal
  // to name here.
  const lost = diff.removes;
  const removes = lost.length > 0;
  const cutsSeats = diff.seatsTo < diff.seatsFrom;
  const shortens = diff.daysLost > 0 && diff.paidFrom !== null;
  if (!removes && !cutsSeats && !shortens) return null;

  const items = lost.join(', ');
  return {
    title: removes
      ? t('requests.confirm.removeTitle', { items })
      : t('requests.confirm.smallerTitle'),
    body: t('requests.confirm.body', {
      name,
      removes: removes ? 'yes' : 'no',
      items,
      seats: cutsSeats ? 'yes' : 'no',
      seatsFrom: diff.seatsFrom,
      seatsTo: diff.seatsTo,
      shortens: shortens ? 'yes' : 'no',
      paidFrom: fmtDate(diff.paidFrom, locale),
      paidTo: fmtDate(diff.paidTo, locale),
      days: diff.daysLost,
    }),
    confirmLabel: t('requests.confirm.approveRemove'),
    destructive: true,
  };
}
