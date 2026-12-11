'use client';

// Discount codes, the platform's own.
//
// What a code comes off decides the whole screen. Always the ONE-TIME charges it
// names — the first-time setup, an additional branch's setup
// (docs/PACKAGING-2026-10-24.md §1). Off the monthly bill only when "Monthly bill
// too" is ticked on it, every month or for a set number of months, and then it
// rides on the restaurant's subscription rather than on one request
// (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md). A request that a code
// brings to $0 today and $0 a month activates itself, with nobody approving it. All
// of that is said on the page rather than left for an operator to discover by
// watching a total move, or not.
//
// A code is never deleted. billing_discount_redemptions points at it, and a code
// that has been given away has to keep its history — so the only way to stop one
// is to deactivate it, and the list keeps showing it.
//
// Nothing here prices anything. The operator sets the rule; the server quotes it
// (private.billing_discount_quote) and reserves a use the moment a merchant sends a
// request with it, so the caps hold at submission and a code switched off afterwards
// never strands a request the merchant was already quoted. Approving keeps the use;
// rejecting or replacing the request gives it back. Until then the use is shown as
// reserved, not as money given away.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { AlertTriangle, Plus, RotateCcw, Save, Ticket, X } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import {
  createDiscountCode,
  updateDiscountCode,
  type DiscountCode,
  type DiscountRedemption,
} from '@favornoms/database/queries';
import {
  DEFAULT_UI_LOCALE,
  PLAN_BASE,
  branchMonthly,
  intlLocaleFor,
  isUiLocale,
  type BillingProduct,
  type UiLocale,
} from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, useConfirm } from '@favornoms/ui';
import { PlatformNav } from '../../_components/platform-nav';
import { formatMoney } from '../../_components/platform-billing';
import {
  DISCOUNT_CODE_MAX_LENGTH,
  EMPTY_DRAFT,
  codeState,
  draftFrom,
  draftToInput,
  draftToPatch,
  normalizeCode,
  isReservedUse,
  MONTHLY_MONTHS_MAX,
  monthlyGiven,
  monthlyTerm,
  oneTimeChargeKey,
  remainingRedemptions,
  reservationWait,
  splitRedemptions,
  unsoldProducts,
  validateDraft,
  writeErrorKey,
  type CodeState,
  type DraftCode,
  type DraftError,
} from './discount-codes';

const INPUT_CLS =
  'h-11 w-full rounded-xl border border-border bg-background px-3 text-base outline-none transition-colors focus-visible:border-primary';

const money = formatMoney;

const STATE_VARIANT: Record<CodeState, 'success' | 'warning' | 'muted'> = {
  live: 'success',
  scheduled: 'warning',
  expired: 'muted',
  exhausted: 'muted',
  inactive: 'muted',
};

/** The badge on a reserved use, by what it waits for (reservationWait). */
const RESERVED_BADGE = {
  payment: 'discounts.reservedPayment',
  approval: 'discounts.reserved',
  open: 'discounts.reservedOpen',
} as const;

// Same day on server and browser: Vercel runs in UTC and the operator's browser
// does not, and the date inputs on this screen are read as UTC too.
const fmtDate = (v: string | null | undefined, locale: UiLocale) =>
  v
    ? new Intl.DateTimeFormat(intlLocaleFor(locale), {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date(v))
    : null;

function useUiLocale(): UiLocale {
  const rawLocale = useLocale();
  return isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
}

type ConsoleT = ReturnType<typeof useTranslations>;

/**
 * A product a code can name, as the console says it: the one-time CHARGE it comes off ("First-time
 * setup", "Additional branch setup", in the reader's language), the catalog's own name for
 * anything else, and the bare code for a product the catalog no longer has.
 */
function chargeName(t: ConsoleT, catalog: BillingProduct[], code: string): string {
  const product = catalog.find((p) => p.code === code);
  if (!product) return code;
  const key = oneTimeChargeKey(product);
  return key ? t(`discounts.charge.${key}`) : product.name;
}

export function DiscountsManager({
  codes,
  redemptions,
  pendingRequestIds,
  cardRequestIds,
  catalog,
  nowMs,
}: {
  /** Null when the list could not be read — not the same thing as no codes. */
  codes: DiscountCode[] | null;
  /**
   * Keyed by code id. A code with no uses is absent; a code whose uses could not be read is
   * null, so its card says "—" rather than "$0" given away.
   */
  redemptions: Record<string, DiscountRedemption[] | null>;
  /** Requests still waiting: a use tied to one is reserved, not yet given. */
  pendingRequestIds: string[];
  /** The pending requests the merchant is paying by card: they wait for a payment, not approval. */
  cardRequestIds: string[];
  /** The whole catalog, withdrawn products included, so an old code's product
   *  list can still be named. Prices come from here and nowhere else. */
  catalog: BillingProduct[];
  /** The server clock, so "Scheduled" and "Expired" agree on both sides. */
  nowMs: number;
}) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const [error, setError] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);

  // Only products with a one-time price can be discounted at all, and only the
  // active ones are worth offering on a new code.
  const oneTimeProducts = catalog.filter((p) => p.one_time_price > 0 && p.is_active);
  const taken = (codes ?? []).map((c) => c.code);
  const pendingIds = React.useMemo(() => new Set(pendingRequestIds), [pendingRequestIds]);
  const cardIds = React.useMemo(() => new Set(cardRequestIds), [cardRequestIds]);
  // What one branch adds to the monthly bill, from the active catalog — the figure a monthly
  // discount is taken from. Null when nothing active prices it (a failed catalog read), so the
  // form never shows a made-up price.
  const perBranchMonthly = React.useMemo(() => {
    const price = branchMonthly({ planCode: PLAN_BASE, branchSeats: 1 }, catalog.filter((p) => p.is_active));
    return price > 0 ? price : null;
  }, [catalog]);

  return (
    <div className="container max-w-5xl py-8">
      <header className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold">{t('discounts.title')}</h1>
          <p className="mt-1 text-muted-foreground">{t('discounts.subtitle')}</p>
        </div>
        {!creating && (
          <Button leftIcon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>
            {t('discounts.newCode')}
          </Button>
        )}
      </header>
      <PlatformNav />

      {/* What a code comes off, and when a request starts by itself: the two things an
          operator must know before handing a code out. */}
      <p className="mb-4 rounded-xl bg-primary/10 px-4 py-3 text-sm">
        {t.rich('discounts.howCodesWork', {
          strong: (chunks) => <strong>{chunks}</strong>,
          zero: money(0),
        })}
      </p>

      {error && (
        <p className="mb-4 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="space-y-4">
        {creating && (
          <Card className="p-5">
            <CodeEditor
              key="__new__"
              draft={EMPTY_DRAFT}
              isNew
              taken={taken}
              catalog={catalog}
              oneTimeProducts={oneTimeProducts}
              perBranchMonthly={perBranchMonthly}
              onCancel={() => setCreating(false)}
              onError={setError}
              onSaved={() => {
                setCreating(false);
                router.refresh();
              }}
            />
          </Card>
        )}

        {codes === null ? (
          // The read failed. "No codes yet" here would tell the operator that every code they
          // ever handed out is gone.
          <Card className="flex flex-wrap items-start gap-3 p-5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{t('discounts.loadFailedTitle')}</p>
              <p className="mt-1 text-sm text-muted-foreground">{t('discounts.loadFailedBody')}</p>
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                leftIcon={<RotateCcw className="h-4 w-4" />}
                onClick={() => router.refresh()}
              >
                {t('discounts.retry')}
              </Button>
            </div>
          </Card>
        ) : codes.length === 0 && !creating ? (
          <EmptyState
            icon={<Ticket className="h-7 w-7" aria-hidden />}
            title={t('discounts.emptyTitle')}
            description={t('discounts.emptyBody')}
            action={<Button onClick={() => setCreating(true)}>{t('discounts.newCode')}</Button>}
          />
        ) : (
          codes.map((code) => (
            <CodeCard
              key={code.id}
              code={code}
              redemptions={redemptions[code.id] ?? null}
              pendingIds={pendingIds}
              cardIds={cardIds}
              taken={taken}
              catalog={catalog}
              oneTimeProducts={oneTimeProducts}
              perBranchMonthly={perBranchMonthly}
              nowMs={nowMs}
              onError={setError}
            />
          ))
        )}
      </div>
    </div>
  );
}

function CodeCard({
  code,
  redemptions,
  pendingIds,
  cardIds,
  taken,
  catalog,
  oneTimeProducts,
  perBranchMonthly,
  nowMs,
  onError,
}: {
  code: DiscountCode;
  /**
   * null when nothing was read for this code: it has never been used, or the read failed. Its
   * redemption_count tells the two apart.
   */
  redemptions: DiscountRedemption[] | null;
  pendingIds: ReadonlySet<string>;
  cardIds: ReadonlySet<string>;
  taken: string[];
  catalog: BillingProduct[];
  oneTimeProducts: BillingProduct[];
  perBranchMonthly: number | null;
  nowMs: number;
  onError: (m: string | null) => void;
}) {
  const router = useRouter();
  const t = useTranslations('platformBilling');
  const locale = useUiLocale();
  const confirm = useConfirm();
  const [editing, setEditing] = React.useState(false);
  const [showUses, setShowUses] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const state = codeState(code, nowMs);
  const left = remainingRedemptions(code);

  // What has actually been given away, and what is only held for requests still waiting —
  // see splitRedemptions(). A code with uses but no rows on hand means the redemption read
  // failed — saying "$0" there would be a lie about money.
  const split = redemptions === null ? null : splitRedemptions(redemptions, pendingIds);
  const givenAway = split
    ? split.given
    : code.redemption_count > 0
      ? null
      : 0;
  const reservedAmount = split?.reserved ?? 0;
  // The monthly side of what was given, kept apart: a rate per month, not money given once.
  const monthly = redemptions === null ? null : monthlyGiven(redemptions, pendingIds);

  const gives =
    code.kind === 'percent'
      ? t('discounts.givesPercent', { value: code.value })
      : t('discounts.givesFixed', { amount: money(code.value) });

  const term = monthlyTerm(code);
  const appliesTo = [
    code.product_codes.length === 0
      ? t('discounts.appliesAll')
      : code.product_codes.map((c) => chargeName(t, catalog, c)).join(', '),
    ...(term === null
      ? []
      : [term === 'every' ? t('discounts.appliesMonthlyEvery') : t('discounts.appliesMonthlyFor', { count: term })]),
  ].join(' + ');
  // Products the code names that are not sold one-time any more: it can never come off them.
  const unsold = unsoldProducts(code.product_codes, catalog);

  const starts = fmtDate(code.starts_at, locale);
  const ends = fmtDate(code.ends_at, locale);
  const windowText = ends
    ? t('discounts.windowBetween', { from: starts ?? '—', to: ends })
    : t('discounts.windowFrom', { from: starts ?? '—' });

  const setActive = async (isActive: boolean) => {
    if (!isActive) {
      const ok = await confirm({
        title: t('discounts.confirmDeactivate.title', { code: code.code }),
        body: t('discounts.confirmDeactivate.body'),
        confirmLabel: t('discounts.confirmDeactivate.confirm'),
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    onError(null);
    try {
      await updateDiscountCode(getBrowserClient(), code.id, { is_active: isActive });
      router.refresh();
    } catch (e) {
      onError(t(writeErrorKey(e instanceof Error ? e.message : String(e))));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className={`p-5 ${state === 'live' ? '' : 'opacity-80'}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-base font-bold tracking-wide">{code.code}</span>
            <Badge variant={STATE_VARIANT[state]}>{t(`discounts.state.${state}`)}</Badge>
          </div>
          {code.description && (
            <p className="mt-1 text-sm text-muted-foreground">{code.description}</p>
          )}
        </div>
        <p className="font-display text-xl font-bold">{gives}</p>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <Stat label={t('discounts.stats.appliesTo')} value={appliesTo} />
        <Stat
          label={t('discounts.stats.used')}
          value={
            left === null
              ? t('discounts.usedUnlimited', { count: code.redemption_count })
              : t('discounts.usedOfMax', { count: code.redemption_count, max: code.max_redemptions ?? 0 })
          }
        />
        <Stat
          label={t('discounts.stats.perRestaurant')}
          value={t('discounts.perRestaurantValue', { count: code.per_restaurant_limit })}
        />
        {/* One-time money given away, never mixed with anything monthly: a monthly
            discount is a rate that keeps running, said on its own line below. */}
        <Stat
          label={t('discounts.stats.givenAway')}
          value={givenAway === null ? '—' : money(givenAway)}
        />
      </dl>

      {monthly && monthly.uses > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('discounts.monthlyGivenNote', { amount: money(monthly.perMonth), count: monthly.uses })}
        </p>
      )}

      {reservedAmount > 0 && (
        <p className="mt-2 text-xs text-warning">
          {t('discounts.reservedNote', { amount: money(reservedAmount) })}
        </p>
      )}
      {unsold.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-warning">
          <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>
            {t('discounts.unsoldNote', {
              names: unsold.map((c) => chargeName(t, catalog, c)).join(', '),
            })}
          </span>
        </p>
      )}
      <p className="mt-2 text-xs text-muted-foreground">{windowText}</p>

      <div className="mt-3 flex flex-wrap gap-4">
        <button
          type="button"
          onClick={() => setEditing((v) => !v)}
          className="text-sm text-primary underline-offset-2 hover:underline"
        >
          {editing ? t('discounts.close') : t('discounts.edit')}
        </button>
        {code.redemption_count > 0 && (
          <button
            type="button"
            onClick={() => setShowUses((v) => !v)}
            className="text-sm text-primary underline-offset-2 hover:underline"
          >
            {showUses
              ? t('discounts.close')
              : t('discounts.showUses', { count: code.redemption_count })}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => setActive(!code.is_active)}
          className="text-sm text-muted-foreground underline-offset-2 hover:underline disabled:opacity-50"
        >
          {code.is_active ? t('discounts.deactivate') : t('discounts.reactivate')}
        </button>
      </div>

      {showUses && (
        <Redemptions rows={redemptions} pendingIds={pendingIds} cardIds={cardIds} locale={locale} />
      )}

      {editing && (
        <div className="mt-4 border-t border-border pt-4">
          <CodeEditor
            draft={draftFrom(code)}
            codeId={code.id}
            taken={taken}
            catalog={catalog}
            oneTimeProducts={oneTimeProducts}
            perBranchMonthly={perBranchMonthly}
            onCancel={() => setEditing(false)}
            onError={onError}
            onSaved={() => {
              setEditing(false);
              router.refresh();
            }}
          />
        </div>
      )}
    </Card>
  );
}

/** Who used the code, on which request, and for how much — once, and each month when it did. */
function Redemptions({
  rows,
  pendingIds,
  cardIds,
  locale,
}: {
  rows: DiscountRedemption[] | null;
  pendingIds: ReadonlySet<string>;
  cardIds: ReadonlySet<string>;
  locale: UiLocale;
}) {
  const t = useTranslations('platformBilling');
  if (rows === null || rows.length === 0) {
    return (
      <p className="mt-4 border-t border-border pt-4 text-sm text-warning">
        {t('discounts.usesUnavailable')}
      </p>
    );
  }
  return (
    <div className="mt-4 border-t border-border pt-4">
      <p className="text-xs uppercase tracking-wider text-muted-foreground">
        {t('discounts.usesTitle')}
      </p>
      <ul className="mt-2 divide-y divide-border text-sm">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="truncate font-medium">
                {r.restaurant_name ?? t('discounts.unknownRestaurant')}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {fmtDate(r.redeemed_at, locale) ?? '—'}
                {r.request_id
                  ? ` · ${t('discounts.onRequest', { id: r.request_id.slice(0, 8) })}`
                  : ''}
              </p>
              {r.monthly_amount_off > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  {r.monthly_months === null
                    ? t('discounts.useMonthlyEvery', { amount: formatMoney(r.monthly_amount_off) })
                    : t('discounts.useMonthlyFor', {
                        amount: formatMoney(r.monthly_amount_off),
                        count: r.monthly_months,
                      })}
                </p>
              )}
            </div>
            {isReservedUse(r, pendingIds) ? (
              // Held for a request that is still waiting: given back if it is rejected, or if
              // the card payment it waits for is cancelled.
              <span className="flex items-center gap-2">
                <Badge variant="warning">
                  {t(RESERVED_BADGE[reservationWait(r, pendingIds, cardIds)])}
                </Badge>
                <span className="tabular-nums text-muted-foreground">
                  −{formatMoney(r.amount_off)}
                </span>
              </span>
            ) : (
              <span className="tabular-nums text-success">−{formatMoney(r.amount_off)}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CodeEditor({
  draft: initial,
  codeId,
  isNew,
  taken,
  catalog,
  oneTimeProducts,
  perBranchMonthly,
  onSaved,
  onError,
  onCancel,
}: {
  draft: DraftCode;
  /** Set when editing: the row to patch. */
  codeId?: string;
  isNew?: boolean;
  taken: string[];
  /** The whole catalog, to name a product the code still lists but that is no longer sold. */
  catalog: BillingProduct[];
  oneTimeProducts: BillingProduct[];
  /** What one branch adds to the monthly bill, for the "Monthly bill too" chip; null when unknown. */
  perBranchMonthly: number | null;
  onSaved: () => void;
  onError: (m: string | null) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('platformBilling');
  // The form as it opened: an edit sends only what differs from it (draftToPatch).
  const [opened] = React.useState<DraftCode>(initial);
  const [d, setD] = React.useState<DraftCode>(initial);
  const [problems, setProblems] = React.useState<DraftError[]>([]);
  const [saving, setSaving] = React.useState(false);
  const set = (patch: Partial<DraftCode>) => setD((v) => ({ ...v, ...patch }));
  // Products this code names that the chips below do not offer (withdrawn, or no longer sold
  // one-time). They are shown struck through, so the operator can see them and take them off.
  const unsold = unsoldProducts(d.productCodes, catalog);

  const toggleProduct = (code: string) =>
    setD((v) => ({
      ...v,
      productCodes: v.productCodes.includes(code)
        ? v.productCodes.filter((c) => c !== code)
        : [...v.productCodes, code],
    }));

  const save = async () => {
    onError(null);
    const found = validateDraft(d, taken, isNew ? undefined : initial.code);
    setProblems(found);
    if (found.length > 0) return;

    setSaving(true);
    try {
      if (isNew) {
        await createDiscountCode(getBrowserClient(), draftToInput(d));
      } else if (codeId) {
        const patch = draftToPatch(d, opened);
        // Nothing changed: nothing to send, and nothing for a colleague's edit to lose.
        if (Object.keys(patch).length > 0) {
          await updateDiscountCode(getBrowserClient(), codeId, patch);
        }
      }
      onSaved();
    } catch (e) {
      onError(t(writeErrorKey(e instanceof Error ? e.message : String(e))));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-xs uppercase tracking-wider text-muted-foreground">
        {isNew ? t('discounts.form.newTitle') : t('discounts.form.editTitle')}
      </p>

      {problems.length > 0 && (
        <ul className="space-y-1 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {problems.map((p) => (
            <li key={p}>{t(`discounts.errors.${p}`)}</li>
          ))}
        </ul>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.code')}
          </span>
          <input
            type="text"
            value={d.code}
            maxLength={DISCOUNT_CODE_MAX_LENGTH}
            disabled={!isNew}
            // Upper-cased as it is typed, because that is what is stored and
            // compared — seeing it change later reads as the form editing itself.
            onChange={(e) => set({ code: normalizeCode(e.target.value) })}
            className={`${INPUT_CLS} font-mono uppercase disabled:opacity-60`}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {isNew ? t('discounts.form.codeHint') : t('discounts.form.codeLocked')}
          </span>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.description')}
          </span>
          <input
            type="text"
            value={d.description}
            onChange={(e) => set({ description: e.target.value })}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {t('discounts.form.descriptionHint')}
          </span>
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">
              {t('discounts.form.kind')}
            </span>
            <select
              value={d.kind}
              onChange={(e) => set({ kind: e.target.value === 'fixed' ? 'fixed' : 'percent' })}
              className={INPUT_CLS}
            >
              <option value="percent">{t('discounts.form.kindPercent')}</option>
              <option value="fixed">{t('discounts.form.kindFixed')}</option>
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">
              {d.kind === 'percent' ? t('discounts.form.valuePercent') : t('discounts.form.valueFixed')}
            </span>
            <input
              type="number"
              min="1"
              step="1"
              value={d.value}
              onChange={(e) => set({ value: e.target.value })}
              className={INPUT_CLS}
            />
          </label>
        </div>
      </div>

      <fieldset>
        <legend className="mb-1 text-xs font-medium text-muted-foreground">
          {t('discounts.form.appliesTo')}
        </legend>
        <p className="mb-2 text-[11px] text-muted-foreground">{t('discounts.form.appliesToHint')}</p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={d.productCodes.length === 0}
            onClick={() => set({ productCodes: [] })}
            className={`focus-ring rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              d.productCodes.length === 0
                ? 'border-primary bg-primary/10 text-primary'
                : 'border-border text-muted-foreground hover:bg-muted'
            }`}
          >
            {t('discounts.appliesAll')}
          </button>
          {oneTimeProducts.map((p) => {
            const on = d.productCodes.includes(p.code);
            return (
              <button
                key={p.code}
                type="button"
                aria-pressed={on}
                onClick={() => toggleProduct(p.code)}
                className={`focus-ring rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                  on
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border text-muted-foreground hover:bg-muted'
                }`}
              >
                {t('discounts.form.productChip', {
                  name: chargeName(t, catalog, p.code),
                  amount: money(p.one_time_price),
                })}
              </button>
            );
          })}
          {unsold.map((c) => {
            const name = chargeName(t, catalog, c);
            return (
              <button
                key={c}
                type="button"
                aria-label={t('discounts.form.removeUnsold', { name })}
                onClick={() => toggleProduct(c)}
                className="focus-ring inline-flex items-center gap-1 rounded-full border border-warning/60 bg-warning/10 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-warning/20"
              >
                <span className="line-through">{name}</span>
                <X className="h-3 w-3" aria-hidden />
              </button>
            );
          })}
        </div>
        {unsold.length > 0 && (
          <p className="mt-2 text-[11px] text-warning">{t('discounts.form.unsoldHint')}</p>
        )}

        {/* The monthly part is opt-in per code: a separate switch, not a product, because it
            comes off the whole monthly bill whichever one-time charges are picked above. */}
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <button
            type="button"
            aria-pressed={d.monthly}
            // Switching off forgets the month count, as the server does.
            onClick={() => set(d.monthly ? { monthly: false, monthlyMonths: '' } : { monthly: true })}
            className={`focus-ring rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              d.monthly
                ? 'border-primary bg-primary/10 text-primary'
                : 'border-border text-muted-foreground hover:bg-muted'
            }`}
          >
            {perBranchMonthly === null
              ? t('discounts.form.monthlyChipPlain')
              : t('discounts.form.monthlyChip', { amount: money(perBranchMonthly) })}
          </button>
          {d.monthly && (
            <label className="block w-full sm:w-56">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t('discounts.form.monthlyMonths')}
              </span>
              <input
                type="number"
                min="1"
                max={MONTHLY_MONTHS_MAX}
                step="1"
                value={d.monthlyMonths}
                onChange={(e) => set({ monthlyMonths: e.target.value })}
                className={INPUT_CLS}
              />
            </label>
          )}
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          {d.monthly ? t('discounts.form.monthlyMonthsHint') : t('discounts.form.monthlyHint')}
        </p>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.maxRedemptions')}
          </span>
          <input
            type="number"
            min="1"
            step="1"
            value={d.maxRedemptions}
            onChange={(e) => set({ maxRedemptions: e.target.value })}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {t('discounts.form.maxRedemptionsHint')}
          </span>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.perRestaurant')}
          </span>
          <input
            type="number"
            min="1"
            step="1"
            value={d.perRestaurantLimit}
            onChange={(e) => set({ perRestaurantLimit: e.target.value })}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {t('discounts.form.perRestaurantHint')}
          </span>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.startsAt')}
          </span>
          <input
            type="date"
            value={d.startsAt}
            onChange={(e) => set({ startsAt: e.target.value })}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {t('discounts.form.startsAtHint')}
          </span>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t('discounts.form.endsAt')}
          </span>
          <input
            type="date"
            value={d.endsAt}
            onChange={(e) => set({ endsAt: e.target.value })}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">
            {t('discounts.form.endsAtHint')}
          </span>
        </label>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={d.isActive}
          onChange={(e) => set({ isActive: e.target.checked })}
          className="h-4 w-4 rounded border-border"
        />
        {t('discounts.form.isActive')}
      </label>

      <div className="flex items-center gap-3">
        <Button size="sm" onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {isNew ? t('discounts.form.create') : t('discounts.form.save')}
        </Button>
        <button
          type="button"
          onClick={onCancel}
          className="text-sm text-muted-foreground underline-offset-2 hover:underline"
        >
          {t('discounts.form.cancel')}
        </button>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-semibold">{value}</dd>
    </div>
  );
}
