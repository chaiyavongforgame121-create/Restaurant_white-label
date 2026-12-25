// Meal plan money, dates and credit with no I/O (docs/phase2/wave4-catering-meal-plans.md §3.2): what a
// term costs, which days it delivers, when each day locks, what is left of a customer's credit.
//
// Imports only ./order-pricing.ts. packages/shared/src/utils/meal-plan.ts is the storefront's hand copy;
// the four small SQL helpers of 20261223130000_meal_plans.sql (§6.2: allocate_even_cents,
// meal_service_dates, meal_day_deadline, meal_credit_lots) mirror the functions of the same job here.
// ./meal-plan-math.cases.ts holds one case table for all of them: change all or none.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import { rateOfCents, roundHalfUp } from './order-pricing.ts';

/** The rules of a meal_plans row (or a subscription's plan_snapshot). Times are 'HH:MM', or Postgres's 'HH:MM:SS'. */
export interface PlanRules {
  kind: 'fixed' | 'choose' | 'credit_pack';
  meal_price: number | null;
  days_per_cycle: number | null;
  /** 0 = Sunday. */
  weekdays: number[];
  term_cycles: number;
  service_time: string | null;
  deadline_mode: 'day_before_at' | 'hours_before';
  deadline_time: string;
  deadline_hours: number;
  delivery_fee_mode: 'included' | 'per_day';
  pack_price: number | null;
  pack_credit: number | null;
  bonus_days: number | null;
}

/** The auto-renew checkbox text the customer ticked (meal_plan_subscriptions.auto_renew_consent_version). */
export const MEAL_PLAN_RENEW_CONSENT_VERSION = 'meal_renew_v1';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** As private.meal_service_dates: only the first 400 dates are looked at. */
const HORIZON_DAYS = 400;

const cents = (v: number | null) => roundHalfUp(Number(v ?? 0) * 100);

/**
 * What one term costs, in whole cents until the answer (dollars). Tax is on the food as one amount;
 * delivery is untaxed, as place-order. A credit pack is untaxed when bought (Q11): its credit pays the
 * taxed orders later. `deliveryFee` is per delivery date and counts for 'per_day' plans only.
 */
export function termAmounts(
  p: PlanRules,
  members: number,
  taxRate: number,
  deliveryFee: number,
): { meals: number; days: number; food: number; tax: number; delivery: number; total: number } {
  if (p.kind === 'credit_pack') {
    const price = cents(p.pack_price) / 100;
    return { meals: 0, days: 0, food: price, tax: 0, delivery: 0, total: price };
  }
  const days = (p.days_per_cycle ?? 0) * p.term_cycles;
  const meals = days * members;
  const food = cents(p.meal_price) * meals;
  const tax = rateOfCents(food, taxRate);
  const delivery = p.delivery_fee_mode === 'per_day' ? cents(deliveryFee) * days : 0;
  return { meals, days, food: food / 100, tax: tax / 100, delivery: delivery / 100, total: (food + tax + delivery) / 100 };
}

/** totalCents in n whole-cent parts that sum to it; the first parts take the odd cents. */
export function allocateEven(totalCents: number, n: number): number[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || !Number.isSafeInteger(n) || n < 1) {
    throw new RangeError('allocate_invalid');
  }
  const base = Math.floor(totalCents / n);
  const odd = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < odd ? 1 : 0));
}

// Calendar dates are 'YYYY-MM-DD' and counted in UTC, where every day has 24 hours.
const dateMs = (date: string) => Date.parse(`${date}T00:00:00Z`);
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The first `count` dates from fromDate on (itself included) on an allowed weekday and not taken.
 * Fewer when 400 days are not enough: a caller that sold `count` days must check the length.
 */
export function nextServiceDates(
  fromDate: string,
  weekdays: readonly number[],
  count: number,
  taken: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < HORIZON_DAYS && out.length < count; i++) {
    const ms = dateMs(fromDate) + i * DAY_MS;
    const date = dateOf(ms);
    if (weekdays.includes(new Date(ms).getUTCDay()) && !taken.has(date)) out.push(date);
  }
  return out;
}

/** A term's delivery dates. */
export function termDates(startDate: string, weekdays: readonly number[], count: number): string[] {
  return nextServiceDates(startDate, weekdays, count, new Set());
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** What the zone's clock is ahead of UTC at that instant. */
function zoneOffsetMs(ms: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormats.set(timeZone, format);
  }
  const part: Record<string, number> = {};
  for (const p of format.formatToParts(ms)) part[p.type] = Number(p.value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) - ms;
}

/**
 * A wall-clock time in the zone as an instant, resolved as Postgres's `at time zone`: a time the clocks
 * skip reads with the offset before the change, a time that happens twice is its second occurrence.
 */
function localToUtcMs(date: string, time: string, timeZone: string): number {
  const wall = Date.parse(`${date}T${time.slice(0, 5)}:00Z`);
  const after = zoneOffsetMs(wall + DAY_MS, timeZone);
  if (zoneOffsetMs(wall - after, timeZone) === after) return wall - after;
  return wall - zoneOffsetMs(wall - DAY_MS, timeZone);
}

/** When a delivery date locks (meal_plan_days.deadline_at). `hours_before` counts real hours, a DST change included. */
export function dayDeadline(
  date: string,
  p: Pick<PlanRules, 'service_time' | 'deadline_mode' | 'deadline_time' | 'deadline_hours'>,
  timeZone: string,
): Date {
  if (p.deadline_mode === 'day_before_at') {
    return new Date(localToUtcMs(dateOf(dateMs(date) - DAY_MS), p.deadline_time, timeZone));
  }
  if (!p.service_time) throw new RangeError('service_time_missing');
  return new Date(localToUtcMs(date, p.service_time, timeZone) - p.deadline_hours * HOUR_MS);
}

/** The first allowed date whose deadline is more than 1 hour ahead. */
export function firstStartDate(todayInZone: string, p: PlanRules, timeZone: string, nowMs: number): string {
  for (const date of termDates(todayInZone, p.weekdays, HORIZON_DAYS)) {
    if (dayDeadline(date, p, timeZone).getTime() > nowMs + HOUR_MS) return date;
  }
  throw new RangeError('no_service_date');
}

/** A meal_credit_ledger row. */
export interface CreditRow {
  id: string;
  amount: number;
  kind: string;
  expires_at: string | null;
  created_at: string;
  /** Set: earmarked for that plan. Null: general credit. */
  subscription_id: string | null;
}
export interface CreditLot {
  id: string;
  amount: number;
  left: number;
  expires_at: string | null;
  kind: string;
}

const compare = (a: number | string, b: number | string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * General credit as lots: spending eats the lot that expires first, then the oldest. `available` is what
 * is left of the lots that have not expired. An expired lot must get its `expire` row before anything more
 * is spent: until then new spending eats the dead lot first and leaves live credit unspent.
 */
export function creditLots(rows: readonly CreditRow[], nowMs: number): { lots: CreditLot[]; available: number } {
  const general = rows.filter((r) => r.subscription_id === null);
  const expiry = (r: CreditRow) => (r.expires_at === null ? Number.POSITIVE_INFINITY : Date.parse(r.expires_at));
  const credits = general
    .filter((r) => r.amount > 0)
    // The text decides within one millisecond: Postgres keeps microseconds.
    .sort((a, b) =>
      compare(expiry(a), expiry(b)) ||
      compare(Date.parse(a.created_at), Date.parse(b.created_at)) ||
      compare(a.created_at, b.created_at) ||
      compare(a.id, b.id)
    );
  let spent = general.reduce((sum, r) => sum + (r.amount < 0 ? -cents(r.amount) : 0), 0);
  let available = 0;
  const lots = credits.map((r) => {
    const amount = cents(r.amount);
    const used = Math.min(amount, spent);
    spent -= used;
    if (expiry(r) > nowMs) available += amount - used;
    return { id: r.id, amount: amount / 100, left: (amount - used) / 100, expires_at: r.expires_at, kind: r.kind };
  });
  return { lots, available: available / 100 };
}

export type DayAction = 'pick' | 'move' | 'skip_credit' | 'skip_refund' | 'pause';

/**
 * §4.4 for one meal day. Customers act before the deadline; staff any time before the order exists, except
 * pause (only days still ahead of their deadline pause, whoever asks). `refundAllowed` is the caller's
 * answer: the term was paid by a completed Stripe card payment and, for a customer, the plan allows it.
 */
export function dayActionAllowed(
  d: { status: string; deadline_at: string; order_id: string | null },
  a: DayAction,
  who: 'customer' | 'staff',
  o: { nowMs: number; refundAllowed: boolean; planKind: string },
): { ok: true } | { ok: false; reason: 'deadline_passed' | 'not_scheduled' | 'refund_not_allowed' | 'not_choose_plan' } {
  const skip = a === 'skip_credit' || a === 'skip_refund';
  if (d.order_id !== null || !(d.status === 'scheduled' || (skip && d.status === 'paused'))) return { ok: false, reason: 'not_scheduled' };
  if (a === 'pick' && who === 'customer' && o.planKind !== 'choose') return { ok: false, reason: 'not_choose_plan' };
  // The tick orders at deadline_at <= now.
  if ((who === 'customer' || a === 'pause') && Date.parse(d.deadline_at) <= o.nowMs) return { ok: false, reason: 'deadline_passed' };
  if (a === 'skip_refund' && !o.refundAllowed) return { ok: false, reason: 'refund_not_allowed' };
  return { ok: true };
}

const NUTRIENTS = ['calories', 'protein_g', 'carbs_g', 'fat_g', 'sodium_mg', 'sugar_g'] as const;
type Nutrient = (typeof NUTRIENTS)[number];

/** A day's nutrition: each dish × its quantity. A field no dish has is null (unknown, not zero). */
export function dayNutrition(
  items: readonly ({ quantity: number } & Partial<Record<Nutrient, number | null>>)[],
): Record<Nutrient, number | null> {
  const total = (key: Nutrient): number | null => {
    const known = items.filter((i) => i[key] != null);
    if (known.length === 0) return null;
    return roundHalfUp(known.reduce((sum, i) => sum + Number(i[key]) * i.quantity, 0) * 100) / 100;
  };
  return {
    calories: total('calories'),
    protein_g: total('protein_g'),
    carbs_g: total('carbs_g'),
    fat_g: total('fat_g'),
    sodium_mg: total('sodium_mg'),
    sugar_g: total('sugar_g'),
  };
}
