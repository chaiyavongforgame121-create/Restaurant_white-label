// The apps' copy of catering's money rules (docs/phase2/wave4-catering-meal-plans.md §3.1): the storefront's
// estimate and payment plan, the admin's quote editor and refund panel. The source is
// supabase/functions/_shared/catering-math.ts, which a Deno function imports and this package cannot;
// rateOfCents, customerCancelRefundCents and refundPercentFor are copied from order-pricing.ts and
// payment-policy.ts there. catering-edge.test.ts runs every case through both, so an estimate can never show
// one cent and the quote another. Change both or neither. menuForScope is only here.

import type { MenuCategory } from '../types';
import { sumMoney } from './money';

export type SellUnit = 'item' | 'piece' | 'box' | 'tray' | 'set' | 'per_person';

/** One line of a quote as catering_quote_versions.lines keeps it. */
export interface QuoteLine {
  kind: 'menu' | 'custom';
  /** Menu lines only. */
  menu_item_id?: string;
  /** 1-80. A menu line: the dish and its size; a custom line: free text ("Setup fee"). */
  name: string;
  /** 1-999. */
  quantity: number;
  /** Base price of one; staff may set their own. */
  unit_price: number;
  /** What the picks add to ONE; 0 on a custom line. */
  modifier_total: number;
  /** Priced picks, the order_items.modifiers shape. */
  modifiers: unknown[];
  modifier_selections?: { option_id: string; quantity: number }[];
  sell_unit?: SellUnit;
  /** People one feeds: the chosen size's, else the dish's. */
  serves?: number | null;
  notes?: string;
  /** lineTotal(unit_price, modifier_total, quantity). */
  line_total: number;
}

/** catering_quote_versions.totals, in dollars. */
export interface QuoteTotals {
  subtotal: number;
  discount: number;
  service_charge: number;
  service_charge_percent: number;
  service_charge_taxed: boolean;
  delivery_fee: number;
  tax: number;
  tax_rate: number;
  /** Without the tip, which is chosen at acceptance. */
  total: number;
  /** Σ serves × quantity over the lines that say; null when none does. */
  serves_total: number | null;
}

export interface CateringSettings {
  requireQuote: boolean;
  minLeadHours: number;
  maxDaysAhead: number;
  depositPercent: number;
  balanceDays: number;
  quoteDays: number;
  /** Highest minDays first. */
  refundTiers: { minDays: number; percent: number }[];
  deductionPercent: number;
  serviceChargePercent: number;
  serviceChargeTaxed: boolean;
  maxEventsPerDay: number;
  prepMinutes: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Stripe's smallest USD charge, and payments_create_schedule's smallest installment. */
const MIN_CHARGE_CENTS = 50;
const DEFAULT_REFUND_TIERS = [
  { minDays: 7, percent: 100 },
  { minDays: 3, percent: 50 },
  { minDays: 0, percent: 0 },
] as const;

/** Postgres round(): half away from zero. `+ 0` turns a -0 into 0. */
function roundHalfUp(n: number): number {
  return (n < 0 ? -Math.round(-n) : Math.round(n)) + 0;
}

/** cents x rate to a whole cent, half-up; the rate to 6 decimals, so no float product decides a half cent. */
function rateOfCents(cents: number, rate: number): number {
  return roundHalfUp((cents * Math.round(rate * 1e6)) / 1e6);
}

const toCents = (dollars: number) => roundHalfUp(dollars * 100);

const inRange = (v: unknown, lo: number, hi: number, whole: boolean): v is number =>
  typeof v === 'number' && v >= lo && v <= hi && (!whole || Number.isInteger(v));

/** branches.settings with §2.6's clamps: absent, out of range or of the wrong type is the default. private.catering_settings has the same table. */
export function cateringSettings(settings: unknown): CateringSettings {
  const s = (settings && typeof settings === 'object' ? settings : {}) as Record<string, unknown>;
  const num = (key: string, lo: number, hi: number, fallback: number, whole = true) => {
    const v = s[key];
    return inRange(v, lo, hi, whole) ? v : fallback;
  };
  const raw = s.catering_refund_tiers;
  const tiers = (Array.isArray(raw) ? raw : []).map((t) => ({ minDays: t?.min_days as unknown, percent: t?.percent as unknown }));
  const tiersOk =
    tiers.length >= 1 &&
    tiers.length <= 5 &&
    tiers.every((t) => inRange(t.minDays, 0, 365, true) && inRange(t.percent, 0, 100, false)) &&
    tiers.some((t) => t.minDays === 0);
  return {
    requireQuote: s.catering_require_quote === true,
    minLeadHours: num('catering_min_lead_hours', 1, 720, 24),
    maxDaysAhead: num('catering_max_days_ahead', 7, 365, 180),
    depositPercent: num('catering_deposit_percent', 0, 100, 25),
    balanceDays: num('catering_balance_days', 0, 30, 3),
    quoteDays: num('catering_quote_days', 1, 30, 7),
    refundTiers: tiersOk
      ? (tiers as { minDays: number; percent: number }[]).sort((a, b) => b.minDays - a.minDays)
      : DEFAULT_REFUND_TIERS.map((t) => ({ ...t })),
    deductionPercent: num('catering_processing_deduction_percent', 0, 10, 0, false),
    serviceChargePercent: num('catering_service_charge_percent', 0, 30, 0, false),
    serviceChargeTaxed: s.catering_service_charge_taxed !== false,
    maxEventsPerDay: num('catering_max_events_per_day', 0, 50, 0),
    prepMinutes: num('catering_prep_minutes', 0, 10080, 60),
  };
}

/**
 * The service charge is on the food after the discount; tax is on that food plus the service charge when it
 * is taxed. Delivery is not taxed, as in place-order. The discount never exceeds the food.
 */
export function quoteTotals(
  lines: readonly Pick<QuoteLine, 'line_total' | 'quantity' | 'serves'>[],
  o: { taxRate: number; discount: number; deliveryFee: number; serviceChargePercent: number; serviceChargeTaxed: boolean },
): QuoteTotals {
  const sub = toCents(sumMoney(lines.map((l) => l.line_total)));
  const discount = Math.min(sub, Math.max(0, toCents(o.discount)));
  const service = rateOfCents(sub - discount, o.serviceChargePercent / 100);
  const tax = rateOfCents(sub - discount + (o.serviceChargeTaxed ? service : 0), o.taxRate);
  const delivery = toCents(o.deliveryFee);
  const feeding = lines.filter((l) => l.serves != null);
  return {
    subtotal: sub / 100,
    discount: discount / 100,
    service_charge: service / 100,
    service_charge_percent: o.serviceChargePercent,
    service_charge_taxed: o.serviceChargeTaxed,
    delivery_fee: delivery / 100,
    tax: tax / 100,
    tax_rate: o.taxRate,
    total: (sub - discount + service + delivery + tax) / 100,
    serves_total: feeding.length > 0 ? feeding.reduce((n, l) => n + l.serves! * l.quantity, 0) : null,
  };
}

/** The most a customer can tip: 30% of the food, the cent the server allows. */
export function tipLimit(subtotal: number): number {
  return rateOfCents(toCents(subtotal), 0.3) / 100;
}

/** payments_create_schedule's installment, amount in dollars. */
export interface PlannedInstallment {
  seq: number;
  kind: 'deposit' | 'balance' | 'charge';
  amount: number;
  due_at: string;
  collect: 'link' | 'auto_card';
  blocks_release: boolean;
}

/** How an accepted quote (tip included) will be paid; [] = at the event. The parts add up to totalCents. */
export function cateringInstallments(i: {
  totalCents: number;
  depositPercent: number;
  balanceDays: number;
  eventAtMs: number;
  nowMs: number;
  cardReady: boolean;
  /** The saved_cards key is on and the payer is signed in. */
  autoCard: boolean;
}): PlannedInstallment[] {
  // Under Stripe's minimum there is nothing a card can take.
  if (!i.cardReady || i.totalCents < MIN_CHARGE_CENTS) return [];
  const soonMs = i.nowMs + HOUR;
  const balanceDueMs = i.eventAtMs - i.balanceDays * DAY;
  const deposit = roundHalfUp((i.totalCents * i.depositPercent) / 100);
  const rest = i.totalCents - deposit;
  const tooSmall = (cents: number) => cents > 0 && cents < MIN_CHARGE_CENTS;
  const part = (
    seq: number,
    kind: PlannedInstallment['kind'],
    cents: number,
    dueMs: number,
    collect: PlannedInstallment['collect'],
    blocksRelease: boolean,
  ): PlannedInstallment => ({
    seq,
    kind,
    amount: cents / 100,
    due_at: new Date(dueMs).toISOString(),
    collect,
    blocks_release: blocksRelease,
  });

  if (i.depositPercent === 100 || balanceDueMs <= soonMs || tooSmall(deposit) || tooSmall(rest)) {
    return [part(1, 'charge', i.totalCents, soonMs, 'link', true)];
  }
  // No card is saved before it, so it can only be a link.
  if (deposit === 0) return [part(1, 'balance', i.totalCents, balanceDueMs, 'link', false)];
  return [
    part(1, 'deposit', deposit, soonMs, 'link', true),
    part(2, 'balance', rest, balanceDueMs, i.autoCard ? 'auto_card' : 'link', false),
  ];
}

/** The refund percent for cancelling now: the first tier, highest day first, that the days left reach; 0 once the event has begun. */
export function refundPercentFor(tiers: readonly { minDays: number; percent: number }[], eventMs: number, nowMs: number): number {
  const days = (eventMs - nowMs) / DAY;
  if (!(days >= 0)) return 0;
  const tier = [...tiers].sort((a, b) => b.minDays - a.minDays).find((t) => days >= t.minDays);
  return tier?.percent ?? 0;
}

/** base − round(base × deduction / 100), base = round(paid × percent / 100). */
function customerCancelRefundCents(paidCents: number, percent: number, deductionPercent: number): number {
  if (!Number.isSafeInteger(paidCents)) throw new RangeError('cents_not_integer');
  if (paidCents < 0) throw new RangeError('cents_negative');
  for (const p of [percent, deductionPercent]) {
    if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError('percent_invalid');
  }
  const base = Math.round((paidCents * percent) / 100);
  return base - Math.round((base * deductionPercent) / 100);
}

/** What staff are offered to refund: the tier's share of the deposit less the deduction, and all of a balance paid early unless the tier gives nothing. */
export function cateringRefundSuggestion(s: {
  percent: number;
  deductionPercent: number;
  depositPaidCents: number;
  otherPaidCents: number;
}): number {
  return customerCancelRefundCents(s.depositPaidCents, s.percent, s.deductionPercent) + (s.percent > 0 ? s.otherPaidCents : 0);
}

/**
 * A refund over the event's payments, newest first, each part within what its payment can still give back.
 * No part is left under 50 cents where that can be helped: such a remainder is used last, and a small last
 * part takes the difference from the part before it. More than everything refundable gives everything.
 */
export function splitRefund(
  payments: readonly { id: string; refundableCents: number; createdAt: string }[],
  cents: number,
): { id: string; cents: number }[] {
  const tiny = (p: { refundableCents: number }) => Number(p.refundableCents < MIN_CHARGE_CENTS);
  const from = payments
    .filter((p) => p.refundableCents > 0)
    .sort((a, b) => tiny(a) - tiny(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const parts: { id: string; cents: number }[] = [];
  let left = cents;
  for (const p of from) {
    if (left <= 0) break;
    const take = Math.min(left, p.refundableCents);
    parts.push({ id: p.id, cents: take });
    left -= take;
  }
  const last = parts[parts.length - 1];
  const before = parts[parts.length - 2];
  if (last && before && !tiny(from[parts.length - 1]!)) {
    const short = MIN_CHARGE_CENTS - last.cents;
    if (short > 0 && before.cents - short >= MIN_CHARGE_CENTS) {
      last.cents += short;
      before.cents -= short;
    }
  }
  return parts;
}

/** How many of a dish feed the guests, never under its minimum; null when nothing says how many one feeds. */
export function suggestQuantity(
  item: { sell_unit: SellUnit; serves: number | null; min_qty: number },
  guests: number,
  /** The chosen size option's, which wins over the dish's. */
  sizeServes?: number | null,
): number | null {
  if (item.sell_unit === 'per_person') return Math.max(item.min_qty, guests);
  const serves = sizeServes ?? item.serves;
  return serves ? Math.max(item.min_qty, Math.ceil(guests / serves)) : null;
}

/**
 * The menu one place sells. 'regular' (the storefront's menu) leaves out catering-only categories and their
 * dishes; a dish with no category, or in one not listed, stays as it always did. 'catering' keeps only
 * 'catering' and 'both' categories and the dishes in them. Order is kept.
 */
export function menuForScope<C extends Pick<MenuCategory, 'id' | 'menuScope'>, I extends { categoryId?: string | null }>(
  categories: readonly C[],
  items: readonly I[],
  scope: 'regular' | 'catering',
): { categories: C[]; items: I[] } {
  const shown = (c: C) => (scope === 'regular' ? c.menuScope !== 'catering' : c.menuScope === 'catering' || c.menuScope === 'both');
  const byId = new Map(categories.map((c) => [c.id, shown(c)]));
  return {
    categories: categories.filter(shown),
    items: items.filter((i) => (i.categoryId ? byId.get(i.categoryId) : undefined) ?? scope === 'regular'),
  };
}
