// Entitlements — what a restaurant has actually paid for.
//
// The authority is public.billing_entitlements, one resolved row per restaurant,
// recomputed by private.billing_compute() on every billing write. Nothing here
// decides access on its own: the SQL triggers (orders / payments / deliveries /
// branches) are the real gate. This module exists so the UI and the server
// components agree with the database instead of guessing.
//
// Every function in this file fails CLOSED. A missing row, a missing key, a
// parse error or a lapsed deadline all read as "no".
//
// Pricing model of 2026-10-24 — see docs/PACKAGING-2026-10-24.md. One plan, every
// feature included, paid once AND every month. As of that date billing_products says
// $199 once for the FavorNoms Plan (it includes the first branch) and $89 once for each
// branch after it; then $49 a month for every branch, the first one included. Delivery
// is part of the plan and not sold any more, but it is still answered PER BRANCH: a
// merchant can switch it off at one branch (docs §3). So an Entitlements payload loaded
// for a branch answers features.delivery for THAT branch, and carries deliveryBranchIds
// for the whole restaurant.
//
// Prices live in billing_products and nowhere else. Nothing here hardcodes a
// number; every function takes the catalog. The server re-prices everything
// anyway (private.billing_price_one_time, public.request_package_change) — this
// module exists so the page shows the same figure before the server says it.

import { DEFAULT_UI_LOCALE, isUiLocale, type UiLocale } from '../i18n';

// Phase 2 keys are appended so existing UI order is unchanged. The edge copy
// (supabase/functions/_shared/entitlements.ts EDGE_FEATURE_KEYS) and the SQL allow-list in
// public.platform_set_feature_override must list the same keys.
export const FEATURE_KEYS = [
  'card_payment',
  'ai_menu_import',
  'delivery',
  'ai_suite',
  'digital_signage',
  'ai_voice',
  'group_ordering',
  'catering',
  'meal_plans',
  'corporate',
  'saved_cards',
  'courier_delivery',
  'ai_analyst',
  'customer_map',
  'link_tracking',
  'pos_integration',
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** Product codes seeded in public.billing_products. */
export const PLAN_BASE = 'base';
export const PLAN_TRIAL = 'trial';
export const PRODUCT_EXTRA_BRANCH = 'extra_branch';
/** The delivery feature key: answered per branch, included in the plan. */
export const FEATURE_DELIVERY = 'delivery';
/** @deprecated delivery is not sold any more; kept so old rows and callers still parse. */
export const ADDON_DELIVERY = FEATURE_DELIVERY;
// The AI Suite was withdrawn on 2026-09-23 and its product code went with it: nothing sells
// it, so nothing should be able to name it as something to sell. FEATURE_KEYS above keeps
// 'ai_suite' so old rows and platform overrides still parse.

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'cancelled'
  | 'expired'
  | 'none';

export interface Entitlements {
  restaurantId: string;
  /** 'base' | 'trial' | 'none' */
  planCode: string;
  status: SubscriptionStatus | string;
  /** entitledThrough is set and still in the future. */
  entitled: boolean;
  /** The deadline. Suspension is simply "null or in the past" — no flag, no cron. */
  entitledThrough: string | null;
  trialEndsAt: string | null;
  branchSeats: number;
  branchesUsed: number;
  /**
   * What the restaurant pays every month: NET of its running monthly discount since
   * 20261212100000 (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md §4). The catalog
   * price × branches is `monthlyListTotal`; the two are equal whenever no discount runs.
   */
  monthlyTotal: number;
  /**
   * The monthly bill before the running discount (subscription_items stay at catalog prices).
   * A payload from before monthly discounts has no key and no discount, so it reads as
   * `monthlyTotal`.
   */
  monthlyListTotal: number;
  /**
   * What the running discount (public.billing_subscription_discounts) takes off each month, on
   * the package the restaurant has now. 0 when none runs — the only value an older payload gives.
   */
  monthlyDiscount: number;
  /** The code that discount came from, for the merchant to recognise it by; null when none. */
  monthlyDiscountCode: string | null;
  /** How many months it was given for; null means every month for as long as the plan runs. */
  monthlyDiscountMonths: number | null;
  /** When it stops coming off; null when it never does (or when there is none). */
  monthlyDiscountEndsAt: string | null;
  /**
   * RAW grants (what was bought). Use hasFeature(), which also checks the deadline.
   *
   * When this payload was loaded for a BRANCH (get_branch_entitlements), `delivery`
   * is that branch's own answer. Loaded for a restaurant it keeps the account-wide
   * meaning: "the plan includes delivery", not "every branch delivers" — a merchant
   * can switch it off at one branch.
   */
  features: Record<string, boolean>;
  addons: string[];
  /**
   * Every branch of the restaurant that delivers now: paid up, delivery in the plan, and its
   * delivery switch not turned off. Present on both payloads.
   */
  deliveryBranchIds: string[];
  /**
   * How the restaurant pays the platform (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md §9.9).
   * 'stripe' while a live card subscription renews the package by itself, 'manual' otherwise.
   *
   * It is here, and not only in the owner's billing overview, because every staff member's
   * dashboard decides from it whether to count down to the deadline: on the card rail that
   * deadline moves forward every month, and "the storefront stops on {date}" would be false.
   * Anything but 'stripe' — an older payload, a typo — reads as 'manual', the rail that warns.
   */
  billingRail: BillingRail;
  /**
   * On the card rail, when a subscription that is set to end (cancelled in the portal, or a
   * cancel date set in Stripe) ends; null while it renews (§10.10, ui-rr-3). The server fills it
   * in only when the end falls on or before the next renewal — the same rule as the owner's "next
   * charge" — so a far-off cancel date is not read as the end.
   *
   * It is here for the same reason as `billingRail`: every staff member's dashboard warns before
   * the storefront switches off, and the owner's billing overview is the owner's alone. Not
   * sensitive — a date, no Stripe ids. Absent (an older payload) reads as null: no warning.
   */
  billingEndsAt: string | null;
}

export type BillingRail = 'stripe' | 'manual';

const NO_FEATURES: Record<string, boolean> = Object.freeze({});

/** The value every read path falls back to. Never grants anything. */
export const DENIED_ENTITLEMENTS: Entitlements = Object.freeze({
  restaurantId: '',
  planCode: 'none',
  status: 'none',
  entitled: false,
  entitledThrough: null,
  trialEndsAt: null,
  branchSeats: 0,
  branchesUsed: 0,
  monthlyTotal: 0,
  monthlyListTotal: 0,
  monthlyDiscount: 0,
  monthlyDiscountCode: null,
  monthlyDiscountMonths: null,
  monthlyDiscountEndsAt: null,
  features: NO_FEATURES,
  addons: [] as string[],
  deliveryBranchIds: [] as string[],
  billingRail: 'manual',
  billingEndsAt: null,
}) as Entitlements;

function asNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asIsoOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** asIsoOrNull(), and the string must also parse as a date. */
function asReadableIsoOrNull(v: unknown): string | null {
  const s = asIsoOrNull(v);
  return s !== null && Number.isFinite(Date.parse(s)) ? s : null;
}

/** A jsonb array of ids; anything that is not one reads as "none". */
function asIdList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Parse the jsonb returned by get_entitlements / get_branch_entitlements.
 * Never throws — anything unrecognised becomes DENIED_ENTITLEMENTS.
 */
export function parseEntitlements(raw: unknown): Entitlements {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DENIED_ENTITLEMENTS;
  const r = raw as Record<string, unknown>;

  const features: Record<string, boolean> = {};
  const rawFeatures = r.features;
  if (rawFeatures && typeof rawFeatures === 'object' && !Array.isArray(rawFeatures)) {
    for (const [k, v] of Object.entries(rawFeatures as Record<string, unknown>)) {
      // Only an explicit `true` counts. Truthy strings do not.
      if (v === true) features[k] = true;
    }
  }

  const entitledThrough = asIsoOrNull(r.entitled_through);
  // Trust the server's own verdict when present, but re-derive it from the
  // deadline as well: a stale cached payload must not keep granting access.
  const deadlineOk = entitledThrough !== null && Date.parse(entitledThrough) > Date.now();
  const entitled = r.entitled === true && deadlineOk;

  const monthlyTotal = asNumber(r.monthly_total);
  // An older payload carries none of the discount keys: no discount, and the list price is the
  // net one. A discount without its list total (a payload nobody should send) adds back up.
  const monthlyDiscount = Math.max(0, asNumber(r.monthly_discount));
  const listRaw = r.monthly_list_total;
  const monthlyListTotal =
    listRaw === undefined || listRaw === null
      ? monthlyTotal + monthlyDiscount
      : Math.max(0, asNumber(listRaw, monthlyTotal + monthlyDiscount));
  const discountMonths = Math.trunc(asNumber(r.monthly_discount_months, NaN));

  return {
    restaurantId: typeof r.restaurant_id === 'string' ? r.restaurant_id : '',
    planCode: typeof r.plan_code === 'string' ? r.plan_code : 'none',
    status: typeof r.status === 'string' ? r.status : 'none',
    entitled,
    entitledThrough,
    trialEndsAt: asIsoOrNull(r.trial_ends_at),
    branchSeats: Math.max(0, Math.trunc(asNumber(r.branch_seats))),
    branchesUsed: Math.max(0, Math.trunc(asNumber(r.branches_used))),
    monthlyTotal,
    monthlyListTotal,
    monthlyDiscount,
    // The code, the months and the end date describe a discount; with none running they are
    // noise, so they are only read beside one.
    monthlyDiscountCode:
      monthlyDiscount > 0 && typeof r.monthly_discount_code === 'string' && r.monthly_discount_code
        ? r.monthly_discount_code
        : null,
    monthlyDiscountMonths:
      monthlyDiscount > 0 && Number.isFinite(discountMonths) && discountMonths >= 1 ? discountMonths : null,
    monthlyDiscountEndsAt: monthlyDiscount > 0 ? asReadableIsoOrNull(r.monthly_discount_ends_at) : null,
    features,
    addons: asIdList(r.addons),
    // delivery_unlocked_branch_ids is still in the payload for old readers and deliberately
    // not read: since 2026-10-24 there is no delivery unlock to buy.
    deliveryBranchIds: asIdList(r.delivery_branch_ids),
    billingRail: r.billing_rail === 'stripe' ? 'stripe' : 'manual',
    // A date nobody can read is no date: the dashboard would count down to nothing.
    billingEndsAt: asReadableIsoOrNull(r.billing_ends_at),
  };
}

/** True only when the restaurant is paid up AND owns the feature. */
export function hasFeature(e: Entitlements | null | undefined, key: FeatureKey): boolean {
  if (!e || !e.entitled) return false;
  return e.features[key] === true;
}

/** Owns the feature, regardless of whether the subscription has lapsed. */
export function ownsFeature(e: Entitlements | null | undefined, key: FeatureKey): boolean {
  return e?.features[key] === true;
}

// --- per-branch opt-in switches ----------------------------------------------
//
// Setup features are also switched on per branch by the merchant, in branches.settings
// (docs/phase2/wave0-foundation.md §2.2). Absent means the default: group ordering is on
// unless the branch turns it off; the others are off until it turns them on. Keys with no
// switch are on whenever granted. Mirrors private.branch_switch_on and the edge's
// edgeBranchSwitchOn; branches_settings_valid keeps these values booleans in the database.
// `settings` is the raw branches.settings jsonb (snake_case). The parsed BranchSettings drops
// these keys, so passing it silently reads every switch as its default.

/** The boolean opt-ins: on only when the setting is exactly `true`. */
const BRANCH_OPT_IN_SETTINGS: Partial<Record<FeatureKey, string>> = {
  catering: 'catering_enabled',
  meal_plans: 'meal_plans_enabled',
  corporate: 'corporate_enabled',
  pos_integration: 'pos_integration_enabled',
  digital_signage: 'signage_enabled',
};

/** The merchant's per-branch switch for a feature. Mirrors private.branch_switch_on. */
export function branchSwitchOn(settings: unknown, key: FeatureKey): boolean {
  const s = (settings && typeof settings === 'object' ? settings : {}) as Record<string, unknown>;
  if (key === 'group_ordering') return s.group_orders_enabled !== false;
  if (key === 'courier_delivery') return typeof s.courier_mode === 'string' && s.courier_mode !== 'off';
  const setting = BRANCH_OPT_IN_SETTINGS[key];
  return setting ? s[setting] === true : true;
}

/** Granted to the restaurant, paid up, and switched on at this branch. Mirrors private.branch_feature_on. */
export function branchFeatureOn(
  e: Entitlements | null | undefined,
  settings: unknown,
  key: FeatureKey,
): boolean {
  return hasFeature(e, key) && branchSwitchOn(settings, key);
}

// --- per-restaurant overrides ------------------------------------------------
//
// restaurants.feature_overrides is a switch the platform operator controls, kept
// deliberately separate from the package: `on` grants a key the plan never sold,
// `off` hides a key it did, and `plan` (the key absent) follows the package.
// private.billing_compute() folds it into billing_entitlements.features, so
// hasFeature() already reflects it — this is only for rendering the switch.

export type FeatureOverrideState = 'on' | 'off' | 'plan';

/** Parse restaurants.feature_overrides. Non-boolean values are dropped. */
export function parseFeatureOverrides(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function featureOverrideState(
  overrides: Record<string, boolean> | null | undefined,
  key: string,
): FeatureOverrideState {
  const v = overrides?.[key];
  if (v === true) return 'on';
  if (v === false) return 'off';
  return 'plan';
}

export function isEntitled(e: Entitlements | null | undefined): boolean {
  return e?.entitled === true;
}

export function isTrialing(e: Entitlements | null | undefined): boolean {
  return e?.status === 'trialing';
}

/** Whole days remaining in the trial (0 on the last day), or null if not trialing. */
export function trialDaysLeft(e: Entitlements | null | undefined): number | null {
  if (!e || !isTrialing(e)) return null;
  const ends = e.trialEndsAt ?? e.entitledThrough;
  if (!ends) return null;
  const ms = Date.parse(ends) - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.ceil(ms / 86_400_000));
}

/** A seat is free. Adding a branch beyond this is blocked until one is bought. */
export function canAddBranch(e: Entitlements | null | undefined): boolean {
  if (!e || !e.entitled) return false;
  return e.branchesUsed < e.branchSeats;
}

// --- catalog / pricing -------------------------------------------------------

export interface BillingProduct {
  code: string;
  name: string;
  kind: 'plan' | 'addon' | 'seat' | string;
  /** $49 for the plan and for an additional branch, so every branch costs the same. */
  monthly_price: number;
  /** Paid once, ever. 199 for the plan (first branch included), 89 for each branch after it. */
  one_time_price: number;
  included_seats: number;
  seats_per_unit: number;
  trial_days: number;
  is_quantity: boolean;
  features: Record<string, boolean>;
  stripe_price_id: string | null;
  is_active: boolean;
  sort_order: number;
  description: string | null;
}

export interface PackageSelection {
  /** 'base'. The trial is granted at signup, never selected. */
  planCode: string;
  /** Branches paid for, >= 1. */
  branchSeats: number;
}

/**
 * What is already bought, so nothing one-time is charged twice.
 *
 * Bought means PAID (private.billing_paid_state). The charges on a request that is still
 * waiting for the platform are on order, not bought: they are not in here, and the plan page
 * shows them from the request itself (BillingRequest.one_time_total). Counting them used to
 * make the page say "everything is already paid for" to a merchant who had paid nothing.
 */
export interface BillingPaidState {
  basePaid: boolean;
  /** Branch seats already paid for, the base's included branch included. */
  seatsPaid: number;
}

/** Nothing is bought yet. What a brand-new account prices against. */
export const NOTHING_PAID: BillingPaidState = Object.freeze({
  basePaid: false,
  seatsPaid: 0,
}) as BillingPaidState;

export interface PriceLine {
  code: string;
  label: string;
  qty: number;
  unit: number;
  total: number;
  /**
   * Set on a line that belongs to one branch. Nothing here raises one any more — the
   * per-branch delivery unlock was the only such line — but readers still key on it.
   */
  branchId?: string;
}

/** @deprecated Use PriceLine. Kept so the current plan page compiles. */
export type PackageLine = PriceLine;

function findProduct(catalog: BillingProduct[], code: string): BillingProduct | undefined {
  return catalog.find((p) => p.code === code);
}

/**
 * The plan a selection names, and only if it IS a plan. Mirrors private.billing_apply_selection,
 * which looks the code up with kind = 'plan': a selection naming the extra-branch product, or the
 * withdrawn delivery add-on, prices nothing rather than billing an add-on as if it were the plan.
 */
function findPlan(catalog: BillingProduct[], code: string): BillingProduct | undefined {
  const plan = findProduct(catalog, code);
  return plan && plan.kind === 'plan' ? plan : undefined;
}

/** Whole branches, never fewer than one. */
function seatsOf(sel: PackageSelection): number {
  return Math.max(1, Math.trunc(sel.branchSeats || 1));
}

/**
 * What one branch costs a month.
 *
 * Every paid branch is billed at the extra-branch price — which is also what the
 * plan's own $49 covers for the first one (the catalog keeps the two equal, docs
 * §4.1) — so the per-branch figures add up to the package total. A trial branch is
 * free, and the plan's own price is the fallback for a catalog with no seat product.
 */
function seatPrice(plan: BillingProduct | undefined, catalog: BillingProduct[]): number {
  if ((plan?.trial_days ?? 0) > 0) return plan?.monthly_price ?? 0;
  const seat = findProduct(catalog, PRODUCT_EXTRA_BRANCH);
  return seat ? seat.monthly_price : (plan?.monthly_price ?? 0);
}

/**
 * The monthly bill, expanded into the lines the database actually stores.
 *
 * Mirrors private.billing_apply_selection exactly: one plan line and one extra-branch
 * line of (seats − plan.included_seats). Nothing else — delivery is in the plan, and a
 * product that is neither the plan nor extra_branch (the withdrawn delivery row, say)
 * never becomes a line, whatever the catalog holds. Use branchMonthly() for the
 * per-branch view.
 */
export function monthlyLines(sel: PackageSelection, catalog: BillingProduct[]): PriceLine[] {
  const lines: PriceLine[] = [];
  const plan = findPlan(catalog, sel.planCode);
  if (!plan) return lines;

  lines.push({
    code: plan.code,
    label: plan.name,
    qty: 1,
    unit: plan.monthly_price,
    total: plan.monthly_price,
  });

  // seatPrice(), not seat.monthly_price: a trial is $0 with everything on, extra branches
  // included. Charging the catalog's seat price here made a two-branch trial read "$49 every
  // month" while branchMonthly() — which does go through seatPrice() — priced each of its
  // branches at 0, so the page's per-branch lines and its total disagreed.
  // private.billing_apply_selection writes the same 0 into the seat line's unit_price, and the
  // two must stay in step.
  const seat = findProduct(catalog, PRODUCT_EXTRA_BRANCH);
  const extra = Math.max(seatsOf(sel) - (plan.included_seats ?? 0), 0);
  if (seat && extra > 0) {
    const unit = seatPrice(plan, catalog);
    lines.push({
      code: seat.code,
      label: seat.name,
      qty: extra,
      unit,
      total: unit * extra,
    });
  }

  return lines;
}

/** @deprecated Use monthlyLines. Kept so the current plan page compiles. */
export const packageLines = monthlyLines;

/** $49 × branches. */
export function packageMonthlyTotal(sel: PackageSelection, catalog: BillingProduct[]): number {
  return monthlyLines(sel, catalog).reduce((sum, l) => sum + l.total, 0);
}

/** What one branch adds to the monthly bill: $49, the same for every branch; 0 on the trial. */
export function branchMonthly(sel: PackageSelection, catalog: BillingProduct[]): number {
  const plan = findPlan(catalog, sel.planCode);
  if (!plan) return 0;
  return seatPrice(plan, catalog);
}

/**
 * What this change adds to the "pay once today" total — only what is NOT bought yet.
 *
 * Mirrors private.billing_price_one_time. The plan INCLUDES the first branch, so a
 * first-time buyer of one branch pays 199 and not 199 + 89; once the plan is paid,
 * what is covered is what the ledger says. Nothing else is ever charged once.
 *
 * The server writes one billing_charges row per seat; this returns one line of
 * quantity N, because that is what the merchant reads.
 *
 * A product with no one-time price raises no line: a "$0" line would read as something
 * to pay, or keep "Nothing to pay once" from showing.
 */
export function oneTimeLines(
  sel: PackageSelection,
  catalog: BillingProduct[],
  paid: BillingPaidState,
): PriceLine[] {
  const lines: PriceLine[] = [];
  const plan = findPlan(catalog, sel.planCode);
  // The trial is granted once at signup and never sold, so it raises nothing.
  if (!plan || (plan.trial_days ?? 0) > 0) return lines;

  if (!paid.basePaid && plan.one_time_price > 0) {
    lines.push({
      code: plan.code,
      label: plan.name,
      qty: 1,
      unit: plan.one_time_price,
      total: plan.one_time_price,
    });
  }

  const covered = paid.basePaid ? Math.max(0, paid.seatsPaid) : (plan.included_seats ?? 0);
  const seat = findProduct(catalog, PRODUCT_EXTRA_BRANCH);
  const extra = Math.max(seatsOf(sel) - covered, 0);
  if (seat && extra > 0 && seat.one_time_price > 0) {
    lines.push({
      code: seat.code,
      label: seat.name,
      qty: extra,
      unit: seat.one_time_price,
      total: seat.one_time_price * extra,
    });
  }

  return lines;
}

/** The "pay once today" figure, before any discount code. */
export function packageOneTimeTotal(
  sel: PackageSelection,
  catalog: BillingProduct[],
  paid: BillingPaidState,
): number {
  return oneTimeLines(sel, catalog, paid).reduce((sum, l) => sum + l.total, 0);
}

/**
 * Does THIS branch deliver? Give it a payload loaded for a branch
 * (get_branch_entitlements / getEntitlementsForBranch) — a restaurant payload
 * answers "the plan includes delivery", which is a different question: the branch's
 * own delivery switch may be off.
 */
export function deliversHere(e: Entitlements | null | undefined): boolean {
  return hasFeature(e, FEATURE_DELIVERY);
}

/**
 * Feature keys a selection would grant, before it is paid for: the plan's own map, so
 * {card_payment, delivery} for the FavorNoms Plan however many branches it has.
 */
export function selectionFeatures(sel: PackageSelection, catalog: BillingProduct[]): Set<string> {
  const out = new Set<string>();
  for (const line of monthlyLines(sel, catalog)) {
    const product = findProduct(catalog, line.code);
    if (!product) continue;
    for (const [k, v] of Object.entries(product.features ?? {})) {
      if (v === true) out.add(k);
    }
  }
  return out;
}

/**
 * The selection a restaurant is currently on, for pre-filling the plan page.
 *
 * The trial is not a purchasable plan — it is granted once at signup and never
 * sold. Seeding the builder with `trial` would let a trialing merchant "buy"
 * $0/mo with every feature on, so a trial always pre-fills as the FavorNoms Plan
 * instead, with the branches it already has.
 */
export function currentSelection(e: Entitlements | null | undefined): PackageSelection {
  const plan = e?.planCode;
  const purchasable = plan && plan !== 'none' && plan !== PLAN_TRIAL;
  return {
    planCode: purchasable ? plan : PLAN_BASE,
    branchSeats: Math.max(1, e?.branchSeats ?? 1),
  };
}

// --- error decoding ----------------------------------------------------------

/**
 * Why a discount code did not apply, as the server says it to a merchant
 * (private.billing_discount_refusal / billing_discount_quote). validate_billing_discount
 * answers with the reason; request_package_change returns it and requestPackageChange
 * throws it as 'discount_invalid:<reason>'. Never an error the page has to parse itself.
 *
 * - invalid_code: no such code, switched off, or not started yet. One answer for all three
 *   on purpose: those are the states a guesser learns from, and an honest merchant cannot
 *   act on the difference.
 * - code_expired / code_exhausted / per_restaurant_limit_reached: a code only reaches these
 *   after it was handed out, so the merchant holding it was given it and needs the reason.
 * - not_applicable: a real code that covers nothing in this purchase.
 * - nothing_to_discount: there is nothing to pay once, so no code has anything to come off.
 * - rate_limited: 10 unsuccessful code checks in 15 minutes; every check, a good code
 *   included, is refused until the window passes.
 * - monthly_needs_invoice: the code also comes off the monthly bill, and the restaurant pays
 *   the platform by card. Monthly discounts ride on the invoice rail only (Stripe would charge
 *   the full monthly price), so the code is refused rather than quietly losing its monthly part
 *   (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md §7).
 */
export const DISCOUNT_REASONS = [
  'invalid_code',
  'code_expired',
  'code_exhausted',
  'per_restaurant_limit_reached',
  'not_applicable',
  'nothing_to_discount',
  'rate_limited',
  'monthly_needs_invoice',
] as const;

export type DiscountReason = (typeof DISCOUNT_REASONS)[number];

export type BillingError =
  | { kind: 'inactive'; scope: string }
  | { kind: 'feature'; feature: string }
  | { kind: 'seats'; current: number; limit: number }
  | { kind: 'discount'; reason: string }
  | { kind: 'dormant' };

/**
 * Decode the error contract raised by the SQL triggers (P0001) and returned by
 * the edge functions (402 / 403 / 503). Returns null for anything else.
 */
export function describeBillingError(err: unknown): BillingError | null {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof err === 'object' && err !== null
          ? String(
              (err as { message?: unknown; error?: unknown }).message ??
                (err as { error?: unknown }).error ??
                '',
            )
          : '';
  if (!msg) return null;

  const seats = msg.match(/plan_limit_exceeded:branches:(\d+)\/(-?\d+)/);
  if (seats) return { kind: 'seats', current: Number(seats[1]), limit: Number(seats[2]) };

  // request_package_change refuses a code that went stale between quoting and submitting
  // (requestPackageChange throws it in this shape). Approval no longer refuses a code at all:
  // the use is reserved when the merchant submits, so there is no approval-time reason.
  const discount = msg.match(/discount_invalid:([a-z_]+)/);
  if (discount) return { kind: 'discount', reason: discount[1] ?? 'invalid_code' };

  const inactive = msg.match(/billing_inactive(?::([a-z_]+))?/);
  if (inactive) return { kind: 'inactive', scope: inactive[1] ?? 'account' };

  const feature = msg.match(/feature_not_entitled(?::([a-z_]+))?/);
  if (feature) return { kind: 'feature', feature: feature[1] ?? 'unknown' };

  if (/delivery_not_entitled/.test(msg)) return { kind: 'feature', feature: 'delivery' };
  if (/stripe_not_configured/.test(msg)) return { kind: 'dormant' };

  return null;
}

// --- labels and messages, per interface language -----------------------------
//
// Display only. Feature keys and error codes stay the stable values above; nothing here is
// stored or compared.

const FEATURE_LABELS: Record<UiLocale, Record<string, string>> = {
  en: {
    card_payment: 'Card payment',
    ai_menu_import: 'AI menu import',
    delivery: 'Delivery',
    ai_suite: 'AI Suite',
    digital_signage: 'Digital Signage',
    ai_voice: 'AI Voice Assistant',
    group_ordering: 'Group ordering',
    catering: 'Catering',
    meal_plans: 'Meal plans',
    corporate: 'Corporate accounts',
    saved_cards: 'Saved cards',
    courier_delivery: 'Courier delivery',
    ai_analyst: 'AI analyst',
    customer_map: 'Customer map',
    link_tracking: 'Link tracking',
    pos_integration: 'POS integration',
  },
  es: {
    card_payment: 'Pago con tarjeta',
    ai_menu_import: 'Importación de menú con IA',
    delivery: 'Entrega a domicilio',
    ai_suite: 'AI Suite',
    digital_signage: 'Señalización digital',
    ai_voice: 'Asistente de voz con IA',
    group_ordering: 'Pedidos en grupo',
    catering: 'Catering',
    meal_plans: 'Planes de comidas',
    corporate: 'Cuentas corporativas',
    saved_cards: 'Tarjetas guardadas',
    courier_delivery: 'Entrega por mensajería',
    ai_analyst: 'Analista IA',
    customer_map: 'Mapa de clientes',
    link_tracking: 'Seguimiento de enlaces',
    pos_integration: 'Integración con POS',
  },
  vi: {
    card_payment: 'Thanh toán bằng thẻ',
    ai_menu_import: 'Nhập thực đơn bằng AI',
    delivery: 'Giao hàng',
    ai_suite: 'AI Suite',
    digital_signage: 'Bảng hiệu kỹ thuật số',
    ai_voice: 'Trợ lý giọng nói AI',
    group_ordering: 'Đặt món theo nhóm',
    catering: 'Đặt tiệc (catering)',
    meal_plans: 'Gói bữa ăn',
    corporate: 'Tài khoản doanh nghiệp',
    saved_cards: 'Thẻ đã lưu',
    courier_delivery: 'Giao qua đơn vị vận chuyển',
    ai_analyst: 'Trợ lý phân tích AI',
    customer_map: 'Bản đồ khách hàng',
    link_tracking: 'Theo dõi liên kết',
    pos_integration: 'Kết nối POS',
  },
  th: {
    card_payment: 'ชำระเงินด้วยบัตร',
    ai_menu_import: 'นำเข้าเมนูด้วย AI',
    delivery: 'การจัดส่ง',
    ai_suite: 'AI Suite',
    digital_signage: 'ป้ายดิจิทัล',
    ai_voice: 'ผู้ช่วยเสียง AI',
    group_ordering: 'สั่งอาหารแบบกลุ่ม',
    catering: 'จัดเลี้ยง (Catering)',
    meal_plans: 'แพ็กเกจมื้ออาหาร',
    corporate: 'บัญชีองค์กร',
    saved_cards: 'บัตรที่บันทึกไว้',
    courier_delivery: 'ส่งผ่านบริษัทขนส่ง',
    ai_analyst: 'ผู้ช่วยวิเคราะห์ AI',
    customer_map: 'แผนที่ลูกค้า',
    link_tracking: 'ติดตามลิงก์',
    pos_integration: 'เชื่อมต่อ POS',
  },
};

/**
 * A feature key as people read it, in `locale` (English when omitted). Unknown keys come back
 * unchanged.
 *
 * Overloaded so `keys.map(featureLabel)` keeps compiling: map passes the index as the second
 * argument, and anything that is not an interface language reads as English.
 */
export function featureLabel(key: string): string;
export function featureLabel(key: string, locale: UiLocale | undefined): string;
export function featureLabel(key: string, locale?: unknown): string {
  const loc = isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE;
  return FEATURE_LABELS[loc][key] ?? FEATURE_LABELS.en[key] ?? key;
}

interface BillingErrorCopy {
  inactive: string;
  feature: (feature: string) => string;
  /**
   * feature_not_entitled:delivery. Delivery is in the plan, so a branch refused it has its
   * delivery switch off (or the platform switched it off): point at branch settings, never
   * at the package as if delivery were something to buy.
   */
  deliveryOff: string;
  seats: (current: number, limit: number) => string;
  dormant: string;
  discount: Record<DiscountReason | 'unknown', string>;
}

const BILLING_ERROR_COPY: Record<UiLocale, BillingErrorCopy> = {
  en: {
    inactive: 'Your subscription is not active. Choose a package to continue.',
    feature: (feature) => `${feature} is not included in your current package.`,
    deliveryOff: 'Delivery is switched off at this branch. Turn it on in branch settings.',
    seats: (current, limit) =>
      `You are using ${current} of ${limit} branch seats. Add a seat to create another branch.`,
    dormant: 'Online payment is not configured yet. Your request has been sent for manual activation.',
    discount: {
      invalid_code: 'That code is not valid. Check it and try again.',
      code_expired: 'That code has expired.',
      code_exhausted: 'That code has been used the maximum number of times.',
      per_restaurant_limit_reached: 'You have already used that code.',
      not_applicable: 'That code does not apply to anything in this purchase.',
      nothing_to_discount: 'There is nothing to pay once today, so this code has nothing to come off.',
      rate_limited: 'Too many codes tried. Wait 15 minutes, then try again.',
      monthly_needs_invoice:
        'This code also comes off the monthly bill, which only works when the FavorNoms team invoices you. You pay by card, so ask the FavorNoms team about it.',
      unknown: 'That code could not be applied.',
    },
  },
  es: {
    inactive: 'Tu suscripción no está activa. Elige un paquete para continuar.',
    feature: (feature) => `${feature} no está incluido en tu paquete actual.`,
    deliveryOff:
      'La entrega a domicilio está desactivada en esta sucursal. Actívala en la configuración de la sucursal.',
    seats: (current, limit) =>
      `Cupos de sucursal en uso: ${current} de ${limit}. Agrega un cupo para crear otra sucursal.`,
    dormant: 'El pago en línea aún no está configurado. Enviamos tu solicitud para activarlo manualmente.',
    discount: {
      invalid_code: 'Ese código no es válido. Revísalo y vuelve a intentarlo.',
      code_expired: 'Ese código ya caducó.',
      code_exhausted: 'Ese código alcanzó su número máximo de usos.',
      per_restaurant_limit_reached: 'Ya usaste ese código.',
      not_applicable: 'Ese código no se aplica a nada de esta compra.',
      nothing_to_discount: 'Hoy no hay ningún pago único, así que este código no tiene nada que descontar.',
      rate_limited: 'Probaste demasiados códigos. Espera 15 minutos y vuelve a intentarlo.',
      monthly_needs_invoice:
        'Este código también descuenta la factura mensual, y eso solo funciona cuando el equipo de FavorNoms te factura. Pagas con tarjeta, así que consúltalo con el equipo de FavorNoms.',
      unknown: 'No se pudo aplicar ese código.',
    },
  },
  vi: {
    inactive: 'Gói đăng ký của bạn chưa hoạt động. Hãy chọn một gói để tiếp tục.',
    feature: (feature) => `${feature} không có trong gói hiện tại của bạn.`,
    deliveryOff: 'Giao hàng đang tắt ở chi nhánh này. Hãy bật lại trong phần cài đặt chi nhánh.',
    seats: (current, limit) =>
      `Bạn đang dùng ${current}/${limit} suất chi nhánh. Hãy thêm suất để tạo chi nhánh mới.`,
    dormant: 'Thanh toán trực tuyến chưa được thiết lập. Yêu cầu của bạn đã được gửi để kích hoạt thủ công.',
    discount: {
      invalid_code: 'Mã này không hợp lệ. Vui lòng kiểm tra và thử lại.',
      code_expired: 'Mã này đã hết hạn.',
      code_exhausted: 'Mã này đã được dùng hết số lần cho phép.',
      per_restaurant_limit_reached: 'Bạn đã dùng mã này rồi.',
      not_applicable: 'Mã này không áp dụng cho khoản nào trong lần mua này.',
      nothing_to_discount: 'Hôm nay không có khoản thanh toán một lần nào, nên mã này không có gì để giảm.',
      rate_limited: 'Bạn đã thử quá nhiều mã. Vui lòng đợi 15 phút rồi thử lại.',
      monthly_needs_invoice:
        'Mã này cũng giảm phí hằng tháng, điều này chỉ áp dụng khi đội ngũ FavorNoms gửi hóa đơn cho bạn. Bạn đang thanh toán bằng thẻ, vì vậy hãy liên hệ đội ngũ FavorNoms.',
      unknown: 'Không thể áp dụng mã này.',
    },
  },
  th: {
    inactive: 'การสมัครสมาชิกของคุณไม่ได้เปิดใช้งานอยู่ โปรดเลือกแพ็กเกจเพื่อดำเนินการต่อ',
    feature: (feature) => `${feature} ไม่รวมอยู่ในแพ็กเกจปัจจุบันของคุณ`,
    deliveryOff: 'สาขานี้ปิดการจัดส่งอยู่ เปิดได้ที่การตั้งค่าสาขา',
    seats: (current, limit) =>
      `คุณใช้สิทธิ์สาขาไปแล้ว ${current} จาก ${limit} สิทธิ์ เพิ่มสิทธิ์สาขาเพื่อสร้างสาขาใหม่`,
    dormant: 'ยังไม่ได้ตั้งค่าการชำระเงินออนไลน์ เราได้ส่งคำขอของคุณเพื่อเปิดใช้งานให้แล้ว',
    discount: {
      invalid_code: 'รหัสนี้ใช้ไม่ได้ โปรดตรวจสอบแล้วลองอีกครั้ง',
      code_expired: 'รหัสนี้หมดอายุแล้ว',
      code_exhausted: 'รหัสนี้ถูกใช้ครบจำนวนครั้งที่กำหนดแล้ว',
      per_restaurant_limit_reached: 'คุณใช้รหัสนี้ไปแล้ว',
      not_applicable: 'รหัสนี้ใช้กับรายการในการซื้อครั้งนี้ไม่ได้',
      nothing_to_discount: 'วันนี้ไม่มียอดที่ต้องชำระครั้งเดียว รหัสนี้จึงไม่มีส่วนใดให้ลด',
      rate_limited: 'ลองรหัสหลายครั้งเกินไป โปรดรอ 15 นาทีแล้วลองอีกครั้ง',
      monthly_needs_invoice:
        'รหัสนี้ลดค่ารายเดือนด้วย ซึ่งใช้ได้เฉพาะร้านที่ทีม FavorNoms ออกใบแจ้งหนี้ให้ ร้านของคุณจ่ายด้วยบัตร จึงใช้รหัสนี้ไม่ได้ โปรดติดต่อทีม FavorNoms',
      unknown: 'ไม่สามารถใช้รหัสนี้ได้',
    },
  },
};

/**
 * Why a discount code did not apply, in `locale`. The reason codes come from
 * validate_billing_discount; an unrecognised one reads as a plain refusal rather
 * than leaking a database string onto the page.
 */
export function discountReasonMessage(
  reason: string | null | undefined,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): string {
  const loc = isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE;
  const copy = BILLING_ERROR_COPY[loc].discount;
  const key = (DISCOUNT_REASONS as readonly string[]).includes(reason ?? '')
    ? (reason as DiscountReason)
    : 'unknown';
  return copy[key];
}

/** Human-readable copy for a decoded billing error, in `locale` (English when omitted). */
export function billingErrorMessage(e: BillingError, locale: UiLocale = DEFAULT_UI_LOCALE): string {
  const loc = isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE;
  const copy = BILLING_ERROR_COPY[loc];
  switch (e.kind) {
    case 'inactive':
      return copy.inactive;
    case 'feature':
      return e.feature === FEATURE_DELIVERY
        ? copy.deliveryOff
        : copy.feature(featureLabel(e.feature, loc));
    case 'seats':
      return copy.seats(e.current, e.limit);
    case 'discount':
      return discountReasonMessage(e.reason, loc);
    case 'dormant':
      return copy.dormant;
  }
}
