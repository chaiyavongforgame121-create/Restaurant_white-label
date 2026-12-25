'use client';

// The manual activation rail.
//
// While Stripe is dormant this page is the ONLY thing that turns a paying
// customer on. billing_set_package writes the subscription + its line items and
// recomputes entitlements synchronously, so a save here is live for the merchant
// on their next request — no cron, no cache purge.
//
// Since 2026-10-24 (docs/PACKAGING-2026-10-24.md) there is one plan with every feature
// included, so a package is a plan and a branch count and nothing else. Delivery is in
// the plan at every branch; whether one branch delivers is the merchant's own switch in
// branch settings, which nothing on this page reads or writes.
//
// Two money figures live on this card and they are NEVER added together: what the
// restaurant pays every month, and what it has already paid once. Applying a
// package here raises no one-time charge at all — what an operator grants by hand
// is not owed — so the one-time panel is history, not a bill.
//
// Since 2026-09-26 a restaurant can pay by card through Stripe instead
// (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md). Its package then lives in Stripe:
// billing_set_package refuses it with `stripe_managed`, so its card has no editor —
// it shows what Stripe holds (next charge, card, a failing invoice) and links to it.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, ExternalLink, Minus, Plus, Search } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import {
  setFeatureOverride,
  setRestaurantPackage,
  type BillingCharge,
  type RestaurantSubscriptionRow,
} from '@favornoms/database/queries';
import {
  DEFAULT_UI_LOCALE,
  FEATURE_KEYS,
  PLAN_BASE,
  currentSelection,
  featureLabel,
  featureOverrideState,
  intlLocaleFor,
  isUiLocale,
  monthlyLines,
  packageMonthlyTotal,
  type BillingProduct,
  type FeatureKey,
  type FeatureOverrideState,
  type PackageSelection,
  type UiLocale,
} from '@favornoms/shared';
import { Badge, Button, Card, useConfirm } from '@favornoms/ui';
import { PlatformNav } from '../../_components/platform-nav';
import {
  isPreviewFeature,
  isWithdrawnFeature,
  sellableCatalog,
  type PlatformBranchLite,
} from '../../_components/platform-billing';
import { RailChip } from '../../_components/rail-chip';
import {
  cardBrandName,
  cardExpired,
  cardExpiry,
  isStripeManagedError,
  monthlyFigure,
  nextChargeView,
  safeHttpsUrl,
  stripeCancelling,
  stripeCancelsLater,
  stripeEndsOn,
  stripeObjectLinks,
} from '../../_components/stripe-rail';
import { addOneMonthUtc } from '../../_components/tenant-health';

const INPUT_CLS =
  'h-11 w-full rounded-xl border border-border bg-background px-3 text-base outline-none transition-colors focus-visible:border-primary';

const STATUSES = ['active', 'trialing', 'past_due', 'cancelled', 'expired'] as const;
type Status = (typeof STATUSES)[number];
const isStatus = (value: string): value is Status => (STATUSES as readonly string[]).includes(value);

// billing_compute grants entitled_through = greatest(period_end, trial_end) to
// past_due and cancelled exactly as it does to active, so picking either one to
// close a store switched nothing off. The option text (subscriptions.statusOption)
// says so before it is chosen, and subscriptions.statusHint repeats it after.
const HINTED_STATUSES: readonly Status[] = ['past_due', 'cancelled', 'expired'];

const CHARGE_STATUSES = ['pending', 'paid', 'void'] as const;
const isChargeStatus = (s: string): s is (typeof CHARGE_STATUSES)[number] =>
  (CHARGE_STATUSES as readonly string[]).includes(s);

// Whole dollars as "$89", cents kept when there are any: a discounted one-time fee can be
// $49.50, and a rounded figure here would disagree with the ledger it summarises.
const money = (n: number) => {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '$0';
  return Number.isInteger(v) ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`;
};

// Pin the locale: an unpinned toLocaleDateString() renders in whatever locale the
// *server* runs under (a Thai dev box turned "8/8/2026" into the Buddhist-calendar
// "8/8/2569"). Pinning to the reader's interface language (Gregorian in Thai, via
// intlLocaleFor) and the zone to UTC keeps SSR and the client agreeing (Vercel runs in UTC and
// the operator's browser does not), so there's no hydration mismatch.
const date = (v: string, locale: UiLocale) =>
  new Date(v).toLocaleDateString(intlLocaleFor(locale), { timeZone: 'UTC' });

// Same day on server and browser, as above.
const fmtDate = (v: string | null | undefined, locale: UiLocale) =>
  v
    ? new Intl.DateTimeFormat(intlLocaleFor(locale), {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date(v))
    : '—';

/** Raw PostgREST text is for the logs, never the screen. */
function saveErrorKey(raw: string | undefined): string {
  if (!raw) return 'errors.saveFailed';
  console.error('[platform/subscriptions] save failed:', raw);
  // The card hides the editor for a card-paying store, but a tab opened before the
  // merchant paid still has it: say why the database refused, not "could not save".
  if (isStripeManagedError(raw)) return 'stripe.errors.managed';
  if (/forbidden|not[ _]authori[sz]ed|permission denied|platform[ _]admin/i.test(raw)) {
    return 'errors.permission';
  }
  if (/failed to fetch|fetch failed|networkerror|network request failed/i.test(raw)) {
    return 'errors.network';
  }
  return 'errors.saveFailed';
}

function useUiLocale(): UiLocale {
  const rawLocale = useLocale();
  return isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
}

/** A product's own name, or the stored code when the catalog does not carry it. */
function productName(catalog: BillingProduct[], code: string): string {
  return catalog.find((p) => p.code === code)?.name ?? code;
}

export function SubscriptionsManager({
  rows,
  catalog,
  branches,
  charges,
  initialQuery = '',
  nowMs,
}: {
  rows: RestaurantSubscriptionRow[];
  /** The full catalog, withdrawn products included so an old charge still reads by its
   *  product's name. Only the active products are offered or priced (sellableCatalog). */
  catalog: BillingProduct[];
  /** Every branch of each restaurant, keyed by restaurant id, oldest first, so a one-time
   *  charge raised for one branch (the old delivery unlock) still names it. */
  branches: Record<string, PlatformBranchLite[]>;
  /** The one-time ledger, keyed by restaurant id. `null` means the read FAILED —
   *  which must not render as "this restaurant has never paid anything". */
  charges: Record<string, BillingCharge[]> | null;
  /** A slug arriving from /platform's "Fix billing" — prefills the search and
   *  opens that restaurant's editor, so the deep link lands on the control. */
  initialQuery?: string;
  /** The server clock, so the "blank = …" date renders identically on both sides. */
  nowMs: number;
}) {
  const t = useTranslations('platformBilling');
  const [q, setQ] = React.useState(initialQuery);
  const focusSlug = initialQuery.trim().toLowerCase();
  const filtered = rows.filter((r) => {
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return (
      r.restaurant_name.toLowerCase().includes(needle) ||
      r.restaurant_slug.toLowerCase().includes(needle)
    );
  });

  return (
    <div className="container max-w-5xl py-8">
      <header className="mb-2">
        <h1 className="font-display text-3xl font-bold">{t('subscriptions.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('subscriptions.subtitle')}</p>
      </header>
      <PlatformNav />

      <label className="relative mb-4 block">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('subscriptions.searchPlaceholder')}
          className={`${INPUT_CLS} pl-9`}
        />
      </label>

      <div className="space-y-4">
        {filtered.map((row) => (
          <SubscriptionCard
            key={row.restaurant_id}
            row={row}
            catalog={catalog}
            branches={branches[row.restaurant_id] ?? []}
            charges={charges ? (charges[row.restaurant_id] ?? []) : null}
            nowMs={nowMs}
            defaultOpen={focusSlug === row.restaurant_slug.toLowerCase()}
          />
        ))}
        {filtered.length === 0 && (
          <p className="py-12 text-center text-muted-foreground">{t('subscriptions.noMatches')}</p>
        )}
      </div>
    </div>
  );
}

function SubscriptionCard({
  row,
  catalog,
  branches,
  charges,
  nowMs,
  defaultOpen = false,
}: {
  row: RestaurantSubscriptionRow;
  catalog: BillingProduct[];
  branches: PlatformBranchLite[];
  charges: BillingCharge[] | null;
  nowMs: number;
  defaultOpen?: boolean;
}) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const locale = useUiLocale();
  const ent = row.entitlements;
  const [open, setOpen] = React.useState(defaultOpen);
  const [sel, setSel] = React.useState<PackageSelection>(() => currentSelection(ent));
  const [status, setStatus] = React.useState<Status>(
    (STATUSES as readonly string[]).includes(ent.status) ? (ent.status as Status) : 'active',
  );
  const [periodEnd, setPeriodEnd] = React.useState('');
  const [featuresOpen, setFeaturesOpen] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);
  const stripe = row.billing.rail === 'stripe';
  const stripeLinks = stripeObjectLinks(row.stripe_customer_id, row.stripe_subscription_id);

  // Offered and priced from the active products only: a withdrawn row is history, and one with
  // a price left on it (Delivery, say) must never add to the figure the operator applies.
  const sellable = sellableCatalog(catalog);
  const plans = sellable.filter((p) => p.kind === 'plan');
  const total = packageMonthlyTotal(sel, sellable);
  const lines = monthlyLines(sel, sellable);
  const minSeats = Math.max(1, ent.branchesUsed);

  // What a blank "Paid through" actually writes (billing_apply_selection): the
  // period restarts at now() and ends after the plan's trial days or one month.
  // "Blank = +1 month" read as "one more month on top", so adding a branch to a
  // store paid well ahead quietly handed back less time than it already had.
  const trialDays = catalog.find((p) => p.code === sel.planCode)?.trial_days ?? 0;
  const blankEnd = trialDays > 0 ? new Date(nowMs + trialDays * 86_400_000) : addOneMonthUtc(nowMs);
  const currentEnd = ent.entitledThrough ? Date.parse(ent.entitledThrough) : NaN;
  const blankShortens = !periodEnd && Number.isFinite(currentEnd) && currentEnd > blankEnd.getTime();
  const statusHint = HINTED_STATUSES.includes(status) ? t(`subscriptions.statusHint.${status}`) : null;

  const paidOnce = charges
    ? charges.filter((c) => c.status === 'paid').reduce((sum, c) => sum + c.netAmount, 0)
    : null;

  const perMonth = (amount: string) =>
    t.rich('perMonth', {
      amount,
      unit: (chunks) => <span className="ml-1 text-sm font-normal text-muted-foreground">{chunks}</span>,
    });

  // Both plans grant every feature at every branch, so a plan change carries nothing but the code.
  const changePlan = (planCode: string) => setSel((s) => ({ ...s, planCode }));

  const save = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    const res = await setRestaurantPackage(
      getBrowserClient(),
      row.restaurant_id,
      { ...sel, branchSeats: Math.max(minSeats, sel.branchSeats) },
      status,
      periodEnd ? new Date(periodEnd).toISOString() : null,
    );
    setSaving(false);
    if (res.ok !== true) {
      setError(t(saveErrorKey(res.error)));
      return;
    }
    setSaved(true);
    router.refresh();
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold">{row.restaurant_name}</h2>
          <p className="font-mono text-xs text-muted-foreground">{row.restaurant_slug}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={ent.entitled ? 'success' : 'danger'}>
            {ent.entitled ? t('subscriptions.live') : t('subscriptions.suspended')}
          </Badge>
          <RailChip billing={row.billing} className="px-2.5 text-xs" />
          <Badge variant="muted">{ent.planCode}</Badge>
          <Badge variant="outline">
            {isStatus(ent.status) ? t(`subscriptionStatus.${ent.status}`) : ent.status}
          </Badge>
        </div>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
        {/* A card store's monthly figure is what Stripe bills, not the catalog-priced total. */}
        <Stat label={t('subscriptions.stats.monthly')} value={money(monthlyFigure(row.billing, ent.monthlyTotal))} />
        <Stat label={t('subscriptions.stats.seats')} value={`${ent.branchesUsed} / ${ent.branchSeats}`} />
        <Stat
          label={t('subscriptions.stats.paidThrough')}
          value={ent.entitledThrough ? date(ent.entitledThrough, locale) : '—'}
        />
        <Stat
          label={t('subscriptions.stats.trialEnds')}
          value={ent.trialEndsAt ? date(ent.trialEndsAt, locale) : '—'}
        />
        {/* Never added to the monthly figure beside it: one is every month, the
            other was paid once. */}
        <Stat
          label={t('subscriptions.stats.paidOnce')}
          value={paidOnce === null ? '—' : money(paidOnce)}
        />
      </dl>

      {/* The manual rail's Monthly figure is NET of the restaurant's running monthly discount
          (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md): a store on a 100% code reads
          $0, so the code and the list price it comes off are said beside it. A card store's
          figure is Stripe's, and the card rail carries no monthly discount. */}
      {!stripe && ent.monthlyDiscount > 0 && (
        // break-words: a code is one word of up to 40 characters, wider than a phone's card.
        <p className="mt-2 break-words text-xs text-success">
          {ent.monthlyDiscountEndsAt
            ? t('subscriptions.monthlyDiscountUntil', {
                code: ent.monthlyDiscountCode ?? '—',
                amount: money(ent.monthlyDiscount),
                list: money(ent.monthlyListTotal),
                date: date(ent.monthlyDiscountEndsAt, locale),
              })
            : t('subscriptions.monthlyDiscountEvery', {
                code: ent.monthlyDiscountCode ?? '—',
                amount: money(ent.monthlyDiscount),
                list: money(ent.monthlyListTotal),
              })}
        </p>
      )}

      {stripe && <StripeBilling row={row} nowMs={nowMs} locale={locale} />}

      <div className="mt-3 flex flex-wrap gap-4">
        {/* No editor for a card-paying store: billing_set_package would refuse it, and
            a package set here would disagree with what Stripe charges next month. */}
        {!stripe && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="text-sm text-primary underline-offset-2 hover:underline"
          >
            {open ? t('subscriptions.close') : t('subscriptions.changePackage')}
          </button>
        )}
        <button
          type="button"
          onClick={() => setHistoryOpen((o) => !o)}
          className="text-sm text-primary underline-offset-2 hover:underline"
        >
          {historyOpen ? t('subscriptions.close') : t('subscriptions.oneTime.show')}
        </button>
        <button
          type="button"
          onClick={() => setFeaturesOpen((o) => !o)}
          className="text-sm text-primary underline-offset-2 hover:underline"
        >
          {featuresOpen ? t('subscriptions.close') : t('subscriptions.featureSwitches')}
        </button>
        {/* Also for a store that USED to pay by card: its customer and old subscription
            are still where its invoices are. */}
        {stripeLinks.map((link) => (
          <a
            key={link.kind}
            href={link.href}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-sm text-primary underline-offset-2 hover:underline"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
            {t(`stripe.links.${link.kind}`)}
          </a>
        ))}
      </div>

      {historyOpen && (
        <OneTimeHistory charges={charges} branches={branches} catalog={catalog} locale={locale} />
      )}

      {featuresOpen && <FeatureSwitches row={row} />}

      {open && !stripe && (
        <div className="mt-4 space-y-4 border-t border-border pt-4">
          {error && (
            <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {error}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t('subscriptions.plan')}
              </span>
              <select
                value={sel.planCode}
                onChange={(e) => changePlan(e.target.value)}
                className={INPUT_CLS}
              >
                {plans.length === 0 && <option value={PLAN_BASE}>{PLAN_BASE}</option>}
                {plans.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.name} — {money(p.monthly_price)}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t('subscriptions.status')}
              </span>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as Status)}
                className={INPUT_CLS}
              >
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(`subscriptions.statusOption.${s}`)}
                  </option>
                ))}
              </select>
              {statusHint && (
                <span className="mt-1 block text-[11px] text-muted-foreground">{statusHint}</span>
              )}
            </label>

            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t('subscriptions.paidThrough')}
              </span>
              <input
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
                className={INPUT_CLS}
              />
              <span className="mt-1 block text-[11px] text-muted-foreground">
                {trialDays > 0
                  ? t('subscriptions.blankTrial', {
                      days: trialDays,
                      date: fmtDate(blankEnd.toISOString(), locale),
                    })
                  : t('subscriptions.blankMonth', { date: fmtDate(blankEnd.toISOString(), locale) })}
              </span>
              {blankShortens && (
                <span className="mt-1 block text-[11px] font-medium text-danger">
                  {t('subscriptions.blankShortens', { date: fmtDate(ent.entitledThrough, locale) })}
                </span>
              )}
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-muted-foreground">
                {t('subscriptions.branchSeats')}
              </span>
              <button
                type="button"
                aria-label={t('subscriptions.removeSeat')}
                disabled={sel.branchSeats <= minSeats}
                onClick={() => setSel((s) => ({ ...s, branchSeats: s.branchSeats - 1 }))}
                className="focus-ring grid h-9 w-9 place-items-center rounded-full border border-border disabled:opacity-40"
              >
                <Minus className="h-4 w-4" />
              </button>
              <span className="w-6 text-center font-display text-lg font-bold tabular-nums">
                {sel.branchSeats}
              </span>
              <button
                type="button"
                aria-label={t('subscriptions.addSeat')}
                onClick={() => setSel((s) => ({ ...s, branchSeats: Math.min(99, s.branchSeats + 1) }))}
                className="focus-ring grid h-9 w-9 place-items-center rounded-full border border-border"
              >
                <Plus className="h-4 w-4" />
              </button>
              {minSeats > 1 && (
                <span className="text-[11px] text-muted-foreground">
                  {t('subscriptions.minSeats', { count: minSeats })}
                </span>
              )}
            </div>

            <p className="font-display text-xl font-bold">{perMonth(money(total))}</p>
          </div>

          {/* The monthly bill, itemised exactly as billing_apply_selection stores
              it: one plan line (the first branch) and one additional-branch line
              whose quantity is every branch after it. */}
          <ul className="space-y-1 text-sm">
            {lines.map((l) => (
              <li key={l.code} className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">
                  {l.qty > 1 ? `${l.label} × ${l.qty}` : l.label}
                </span>
                <span className="tabular-nums">{money(l.total)}</span>
              </li>
            ))}
            <li className="text-[11px] text-muted-foreground">{t('subscriptions.noOneTimeCharge')}</li>
          </ul>

          <div className="flex items-center gap-3">
            <Button size="sm" onClick={save} loading={saving}>
              {t('subscriptions.applyPackage')}
            </Button>
            {saved && (
              <span className="flex items-center gap-1 text-sm text-success">
                <Check className="h-4 w-4" /> {t('subscriptions.saved')}
              </span>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

/**
 * What Stripe holds for a card-paying restaurant. Read-only on purpose: the package
 * changes when the merchant changes it on their plan page (charged to the card then),
 * and a cancellation or refund is done in Stripe, which is one click away.
 */
function StripeBilling({
  row,
  nowMs,
  locale,
}: {
  row: RestaurantSubscriptionRow;
  nowMs: number;
  locale: UiLocale;
}) {
  const t = useTranslations('platformBilling');
  const { billing, open_invoice: invoice } = row;
  const status = row.entitlements.status;
  const card = billing.card;
  const expiry = card ? cardExpiry(card) : null;
  const expired = card ? cardExpired(card, nowMs) : false;
  // Set to cancel either way Stripe records it: cancel_at_period_end, or a cancel_at that
  // comes before the next renewal (the Dashboard's "cancel on a custom date").
  const cancelling = status === 'cancelled' || stripeCancelling(billing);
  const next = nextChargeView(billing, status);
  // Cancelled on a custom date after the next renewal: that charge still happens (shown
  // above), and the store stops on the later date.
  const cancelsLater = status === 'cancelled' ? null : stripeCancelsLater(billing);
  const invoiceUrl = safeHttpsUrl(invoice?.hostedInvoiceUrl);

  return (
    <div className="mt-3 space-y-3 rounded-xl border border-border p-3">
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <Stat
          label={t('stripe.subscriptions.nextCharge')}
          value={
            // A store set to cancel is not charged again, whatever the monthly total says.
            // The amount is Stripe's recurring total, never re-priced from the catalog.
            next.kind === 'none'
              ? t('stripe.subscriptions.noNextCharge')
              : next.kind === 'charge'
                ? next.amount !== null
                  ? t('stripe.subscriptions.chargeOn', {
                      amount: money(next.amount),
                      date: fmtDate(next.at, locale),
                    })
                  : fmtDate(next.at, locale)
                : '—'
          }
        />
        <div>
          <dt className="text-xs text-muted-foreground">{t('stripe.subscriptions.card')}</dt>
          <dd className={`font-semibold ${expired ? 'text-danger' : ''}`}>
            {card
              ? t('stripe.card.value', { brand: cardBrandName(card.brand), last4: card.last4 })
              : t('stripe.card.none')}
            {expiry && (
              <span className="ml-1 text-xs font-normal">
                {expired ? t('stripe.card.expired', { expiry }) : t('stripe.card.expires', { expiry })}
              </span>
            )}
          </dd>
        </div>
        {status === 'past_due' ? (
          <Stat
            label={t('stripe.subscriptions.graceUntil')}
            value={fmtDate(billing.graceUntil ?? row.entitlements.entitledThrough, locale)}
          />
        ) : cancelling ? (
          <Stat
            label={t('stripe.subscriptions.cancelsOn')}
            value={fmtDate(stripeEndsOn(billing, status, row.entitlements.entitledThrough), locale)}
          />
        ) : (
          <Stat
            label={t('stripe.subscriptions.lastPayment')}
            value={
              billing.lastInvoice && billing.lastInvoice.paidAt
                ? t('stripe.subscriptions.paidOn', {
                    amount: money(billing.lastInvoice.amountPaid),
                    date: fmtDate(billing.lastInvoice.paidAt, locale),
                  })
                : '—'
            }
          />
        )}
      </dl>

      {cancelsLater && (
        <p className="text-sm text-muted-foreground">
          {t('stripe.subscriptions.cancelsLater', { date: fmtDate(cancelsLater, locale) })}
        </p>
      )}

      {status === 'past_due' && (
        <p className="rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
          {t('stripe.subscriptions.pastDue', {
            date: fmtDate(billing.graceUntil ?? row.entitlements.entitledThrough, locale),
          })}
        </p>
      )}

      {invoice && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
          <span>
            {t('stripe.subscriptions.openInvoice', {
              amount: money(invoice.amountDue),
              count: invoice.attemptCount,
            })}
          </span>
          {invoiceUrl && (
            <a
              href={invoiceUrl}
              target="_blank"
              rel="noreferrer"
              className="font-medium underline-offset-2 hover:underline"
            >
              {t('stripe.links.invoice')}
            </a>
          )}
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('stripe.subscriptions.managedNote')}</p>
    </div>
  );
}

/**
 * The one-time ledger for this restaurant: what was bought once, and whether the
 * money for it has landed. A `null` list means the read failed — saying "nothing
 * yet" there would invite an operator to charge a merchant twice.
 */
function OneTimeHistory({
  charges,
  branches,
  catalog,
  locale,
}: {
  charges: BillingCharge[] | null;
  branches: PlatformBranchLite[];
  catalog: BillingProduct[];
  locale: UiLocale;
}) {
  const t = useTranslations('platformBilling');
  const branchName = (id: string | null) =>
    id ? (branches.find((b) => b.id === id)?.name ?? null) : null;

  if (charges === null) {
    return (
      <p className="mt-4 rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning">
        {t('subscriptions.oneTime.unavailable')}
      </p>
    );
  }

  if (charges.length === 0) {
    return (
      <p className="mt-4 border-t border-border pt-4 text-sm text-muted-foreground">
        {t('subscriptions.oneTime.empty')}
      </p>
    );
  }

  return (
    <div className="mt-4 border-t border-border pt-4">
      <p className="text-xs uppercase tracking-wider text-muted-foreground">
        {t('subscriptions.oneTime.title')}
      </p>
      <ul className="mt-2 divide-y divide-border text-sm">
        {charges.map((c) => {
          const name = branchName(c.branchId);
          return (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {name
                    ? t('subscriptions.oneTime.lineForBranch', {
                        product: productName(catalog, c.code),
                        branch: name,
                      })
                    : productName(catalog, c.code)}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {fmtDate(c.createdAt, locale)}
                  {c.discountCode
                    ? ` · ${t('subscriptions.oneTime.discount', {
                        code: c.discountCode,
                        amount: money(c.discountAmount),
                      })}`
                    : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="tabular-nums">{money(c.netAmount)}</span>
                <Badge
                  variant={c.status === 'paid' ? 'success' : c.status === 'pending' ? 'warning' : 'muted'}
                >
                  {isChargeStatus(c.status) ? t(`chargeStatus.${c.status}`) : c.status}
                </Badge>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// Per-restaurant feature switches.
//
// Separate from the package on purpose: the operator can switch one feature off (or on) for
// one customer without repricing the plan everyone else is on. "Plan" is the default and
// means: follow the package. Only a platform admin may write these (docs/PACKAGING-2026-10-24.md
// §2), so this is the one place a restaurant can be given more than the plan includes.
//
// The withdrawn features (AI Suite, AI Voice) stay switchable
// here — a deliberate exception for one restaurant is a real decision — but they read as
// withdrawn, and forcing one On asks first, because nothing else sells them and one stray click
// would otherwise open an AI function to a restaurant nobody meant to give it to.
// Preview features (Phase 2, docs/phase2/wave0-foundation.md F2) are in no plan yet; this switch
// is how one restaurant (the demo store during rollout) gets one, so they carry a badge and a
// hint but no confirm.
// Labels are switches.states.<value>.
const STATES: FeatureOverrideState[] = ['plan', 'on', 'off'];

function FeatureSwitches({ row }: { row: RestaurantSubscriptionRow }) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const locale = useUiLocale();
  const confirm = useConfirm();
  // Seeded from the server row, then advanced from each RPC reply — the reply
  // carries the recomputed entitlements, so the "Merchant sees" column stays
  // truthful without waiting for router.refresh() to land.
  const [overrides, setOverrides] = React.useState(row.feature_overrides);
  const [granted, setGranted] = React.useState(row.entitlements.features);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const apply = async (feature: FeatureKey, state: FeatureOverrideState) => {
    if (state === 'on' && isWithdrawnFeature(feature) && featureOverrideState(overrides, feature) !== 'on') {
      const name = featureLabel(feature, locale);
      const ok = await confirm({
        title: t('switches.grantWithdrawn.title', { feature: name, restaurant: row.restaurant_name }),
        body: t('switches.grantWithdrawn.body', { feature: name }),
        confirmLabel: t('switches.grantWithdrawn.confirm'),
      });
      if (!ok) return;
    }
    setBusy(feature);
    setError(null);
    const res = await setFeatureOverride(getBrowserClient(), row.restaurant_id, feature, state);
    setBusy(null);
    if (!res.ok) {
      setError(t(saveErrorKey(res.error)));
      return;
    }
    if (res.overrides) setOverrides(res.overrides);
    if (res.entitlements) setGranted(res.entitlements.features);
    router.refresh();
  };

  return (
    <div className="mt-4 space-y-3 border-t border-border pt-4">
      <p className="text-xs text-muted-foreground">
        {t.rich('switches.intro', { strong: (chunks) => <strong>{chunks}</strong> })}
      </p>

      {error && (
        <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}

      <ul className="divide-y divide-border">
        {FEATURE_KEYS.map((key) => {
          const state = featureOverrideState(overrides, key);
          // The package's own answer, i.e. what "Plan" would resolve to. Derived
          // by undoing the switch rather than re-querying the catalog.
          const effective = granted[key] === true;
          const fromPlan = state === 'plan' ? effective : null;
          const label = featureLabel(key, locale);
          const withdrawn = isWithdrawnFeature(key);
          const preview = isPreviewFeature(key);
          const visibility =
            state !== 'plan'
              ? effective
                ? 'switches.visibleOverridden'
                : 'switches.hiddenOverridden'
              : fromPlan === false
                ? 'switches.hiddenNotInPackage'
                : 'switches.visible';
          return (
            <li key={key} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div>
                <p className={`text-sm font-medium ${withdrawn ? 'text-muted-foreground' : ''}`}>
                  {withdrawn ? t('plans.featureWithdrawn', { feature: label }) : label}
                  {preview && (
                    <Badge variant="info" className="ml-2 align-middle">
                      {t('switches.previewBadge')}
                    </Badge>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">{t(visibility)}</p>
                {withdrawn && (
                  <p className="text-xs text-muted-foreground">{t('switches.withdrawnHint')}</p>
                )}
                {preview && (
                  <p className="text-xs text-muted-foreground">{t('switches.previewHint')}</p>
                )}
              </div>
              <div
                role="group"
                aria-label={t('switches.groupLabel', { feature: label })}
                className="inline-flex rounded-full border border-border bg-muted/50 p-0.5"
              >
                {STATES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={state === value}
                    disabled={busy === key}
                    onClick={() => apply(key, value)}
                    className={`focus-ring rounded-full px-3 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                      state === value
                        ? value === 'off'
                          ? 'bg-destructive text-destructive-foreground'
                          : 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t(`switches.states.${value}`)}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
