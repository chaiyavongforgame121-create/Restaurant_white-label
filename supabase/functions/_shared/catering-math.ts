// Catering's money rules with no I/O (docs/phase2/wave4-catering-meal-plans.md §3.1): the branch's
// settings, a quote's totals, how an accepted quote is paid, what a cancel gives back, and how many of a
// dish feed the guests.
//
// Worked in whole cents (roundHalfUp(x * 100)); dollars only in the answers. No float product decides a cent.
//
// Imports only ./order-pricing.ts and ./payment-policy.ts: deploy both with it. The web copy is
// packages/shared/src/utils/catering.ts (a Deno function cannot be imported there): change both or neither.
// ./catering-math.cases.ts runs through both.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import { rateOfCents, roundHalfUp, sumMoney } from './order-pricing.ts';
// @ts-ignore TS5097: as above.
import { customerCancelRefundCents, DEFAULT_REFUND_TIERS } from './payment-policy.ts';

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
  const tiersOk = tiers.length >= 1 && tiers.length <= 5 &&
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

/** The most a customer can tip: 30% of the food. catering_accept checks round(subtotal * 0.30, 2), the same cent. */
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

/**
 * How an accepted quote (tip included) is paid; [] = at the event. The parts add up to totalCents.
 * The first part is due in an hour, so the payments worker leaves it to the edge function's own link and
 * sends one itself only when that link never went out.
 */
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

export type CateringRefusal = {
  error:
    | 'not_on_catering_menu'
    | 'item_unavailable'
    | 'modifier_selection_invalid'
    | 'below_min_qty'
    | 'needs_lead_time'
    | 'bad_request';
  item_id?: string;
  [k: string]: unknown;
};
