// The storefront's meal plan rules, kept apart from React (docs/phase2/wave4-catering-meal-plans.md §9.2):
// what the RPCs answer, a plan's menu, the calendar, and what each day may still do. The database and the
// `meal-plans` function judge everything again.

import {
  dayActionAllowed,
  dayDeadline,
  dayNutrition,
  intlLocaleFor,
  nextServiceDates,
  utcToLocalInput,
  type DayAction,
  type DietaryTag,
  type PlanRules,
  type UiLocale,
} from '@favornoms/shared';
import type { DeliveryQuote } from '@favornoms/database/queries';

// ---------- What the RPCs answer ----------

export interface PlanDish {
  id: string;
  name: string;
  image_url: string | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  sodium_mg: number | null;
  sugar_g: number | null;
  allergens: string[] | null;
  dietary_tags: DietaryTag[] | null;
}

/** A meal_plans row, or a subscription's own copy of it from the day it was bought. */
export interface MealPlan extends PlanRules {
  id: string;
  name: string;
  description: string | null;
  image_url: string | null;
  channel: 'pickup' | 'delivery' | null;
  max_members: number;
  picks_per_meal: number;
  allowed_item_ids: string[];
  default_menu: { day: number; items: string[] }[];
  allow_card_refund: boolean;
  auto_renew_allowed: boolean;
}

/** public.meal_plans_setup. */
export type PlansSetup =
  | { enabled: false }
  | { enabled: true; card_ready: boolean; saved_cards: boolean; plans: (MealPlan & { dishes: PlanDish[] })[] };

export type SubscriptionStatus = 'pending' | 'active' | 'paused' | 'ended' | 'cancelled' | 'completed';

/** The status chip's colour; the words always carry it too. */
export const STATUS_BADGE: Record<SubscriptionStatus, 'warning' | 'success' | 'info' | 'muted'> = {
  pending: 'warning',
  active: 'success',
  paused: 'info',
  ended: 'muted',
  cancelled: 'muted',
  completed: 'muted',
};

/** public.list_my_meal_subscriptions. */
export interface MySubscriptions {
  credit: { available: number; bonus_expiring: { amount: number; expires_at: string }[] };
  subscriptions: {
    id: string;
    plan_name: string;
    kind: PlanRules['kind'];
    status: SubscriptionStatus;
    term_start: string | null;
    term_end: string | null;
    next_date: string | null;
    auto_renew: boolean;
  }[];
}

export interface Member {
  id: string;
  name: string;
  note: string | null;
}

/** One person's meal on one date. */
export interface MealDay {
  id: string;
  member_id: string;
  service_date: string;
  deadline_at: string;
  items: { menu_item_id: string; name: string }[];
  status: 'scheduled' | 'paused' | 'credited' | 'refunded' | 'ordered';
  /** Food and tax. */
  amount: number;
  order_id: string | null;
  order_number: string | null;
  order_status: string | null;
}

export interface OpenInstallment {
  seq: number;
  kind: string;
  amount: number;
  due_at: string;
  status: 'scheduled' | 'processing' | 'retry' | 'link_sent' | 'failed';
}

/** public.get_my_meal_subscription, as far as the storefront reads it. */
export interface MySubscription {
  id: string;
  branch_id: string;
  status: SubscriptionStatus;
  timezone: string;
  term_start: string | null;
  term_end: string | null;
  term_amounts: { days: number; total: number };
  delivery_address: unknown;
  delivery_fee_per_day: number;
  auto_renew: boolean;
  card_ready: boolean;
  saved_cards: boolean;
  /** The days left can go back to the card. */
  refund_ok: boolean;
  /** What cancelling now gives back: dates and dollars. Of every day, which `days` need not be (the RPC sends 400 rows at most). */
  remaining: { days: number; amount: number };
  plan: MealPlan;
  members: Member[];
  days: MealDay[];
  installments: OpenInstallment[];
  dishes: PlanDish[];
}

// ---------- Dates. A calendar date is 'YYYY-MM-DD', counted in UTC where every day has 24 hours. ----------

const DAY_MS = 86_400_000;
const dateMs = (date: string) => Date.parse(`${date}T00:00:00Z`);
const addDays = (date: string, days: number) => new Date(dateMs(date) + days * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (date: string) => new Date(dateMs(date)).getUTCDay();

/** The calendar date of an instant in the branch's zone. */
export const dateIn = (iso: string, timeZone: string) => utcToLocalInput(iso, timeZone).slice(0, 10);
export const todayIn = (timeZone: string, nowMs: number) => dateIn(new Date(nowMs).toISOString(), timeZone);

/** The server's and the browser's Intl may differ in the kind of space only: that would break hydration. */
const plainSpaces = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');

/** "Tue, Jan 5". */
export function dateLabel(date: string, locale: UiLocale): string {
  return plainSpaces(
    new Intl.DateTimeFormat(intlLocaleFor(locale), { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(dateMs(date)),
  );
}

/** "Mon, Tue, Wed" for 1, 2, 3 (0 = Sunday). */
export function weekdaysLabel(weekdays: readonly number[], locale: UiLocale): string {
  const name = new Intl.DateTimeFormat(intlLocaleFor(locale), { timeZone: 'UTC', weekday: 'short' });
  // 4 January 2026 is a Sunday.
  return [...weekdays].sort((a, b) => a - b).map((d) => name.format(Date.UTC(2026, 0, 4 + d))).join(', ');
}

/** 'HH:MM[:SS]' as each language writes a shop's clock, the way the shared describeRanges does. */
export function clockLabel(time: string, locale: UiLocale): string {
  const clock = time.slice(0, 5);
  if (locale === 'vi') return clock;
  if (locale === 'th') return `${clock} น.`;
  const hour = Number(clock.slice(0, 2));
  const [am, pm] = locale === 'es' ? ['a. m.', 'p. m.'] : ['AM', 'PM'];
  return `${hour % 12 || 12}${clock.slice(2)} ${hour < 12 ? am : pm}`;
}

// ---------- A plan ----------

/** Delivery days in one payment. */
export const termDays = (p: PlanRules) => (p.days_per_cycle ?? 0) * p.term_cycles;

/** Calendar days between two automatic charges: a term's delivery days spread over its weekdays. */
export const renewEveryDays = (p: PlanRules) => Math.round((termDays(p) * 7) / p.weekdays.length);

export const dishesById = (dishes: readonly PlanDish[]): ReadonlyMap<string, PlanDish> => new Map(dishes.map((d) => [d.id, d]));

/** The first cycle as it will be cooked: a dish no longer offered drops out, an empty day takes the first one, as activation does. */
export function menuByDay(plan: MealPlan & { dishes: PlanDish[] }): { day: number; dishes: PlanDish[] }[] {
  const byId = dishesById(plan.dishes);
  return plan.default_menu.map(({ day, items }) => {
    const dishes = items.flatMap((id) => byId.get(id) ?? []);
    return { day, dishes: dishes.length > 0 ? dishes : plan.dishes.slice(0, 1) };
  });
}

/** Every entry is one portion; a dish that is gone counts as unknown. */
export const nutritionOf = (ids: readonly string[], dishes: ReadonlyMap<string, PlanDish>) =>
  dayNutrition(ids.flatMap((id) => dishes.get(id) ?? []).map((d) => ({ ...d, quantity: 1 })));

/** Why a plan cannot be delivered to an address, as a mealPlans.err key; null when it can. */
export function deliveryProblem(quote: DeliveryQuote | null): 'address_unconfirmed' | 'out_of_range' | 'no_delivery' | 'generic' | null {
  if (!quote) return 'generic';
  if (quote.deliverable) return null;
  if (quote.reason === 'invalid_coordinates') return 'address_unconfirmed';
  return quote.reason === 'out_of_range' ? 'out_of_range' : 'no_delivery';
}

// ---------- The calendar ----------

export interface CalendarDate {
  date: string;
  /** 0 = Sunday, the week's first column. */
  weekday: number;
  /** One entry per member, in order. A date can hold two rows of one person: one skipped, one moved there since. */
  meals: { member: Member; days: MealDay[] }[];
}

export function calendarWeeks(sub: Pick<MySubscription, 'days' | 'members'>): { start: string; dates: CalendarDate[] }[] {
  const weeks: { start: string; dates: CalendarDate[] }[] = [];
  for (const date of [...new Set(sub.days.map((d) => d.service_date))].sort()) {
    const weekday = weekdayOf(date);
    const start = addDays(date, -weekday);
    if (weeks.at(-1)?.start !== start) weeks.push({ start, dates: [] });
    weeks.at(-1)!.dates.push({
      date,
      weekday,
      meals: sub.members.map((member) => ({
        member,
        days: sub.days.filter((d) => d.service_date === date && d.member_id === member.id),
      })),
    });
  }
  return weeks;
}

export type DayState = 'open' | 'locked' | 'sent' | 'cancelled' | 'paused' | 'credited' | 'refunded';

export function dayState(d: MealDay, nowMs: number): DayState {
  if (d.status === 'ordered') return d.order_status === 'cancelled' || d.order_status === 'refunded' ? 'cancelled' : 'sent';
  if (d.status !== 'scheduled') return d.status;
  return Date.parse(d.deadline_at) > nowMs ? 'open' : 'locked';
}

/** What this person's day can still do, in menu order. */
export function dayActions(sub: MySubscription, d: MealDay, nowMs: number): DayAction[] {
  const context = { nowMs, refundAllowed: sub.refund_ok, planKind: sub.plan.kind };
  return (['pick', 'move', 'skip_credit', 'skip_refund', 'pause'] as const).filter(
    (a) => dayActionAllowed(d, a, 'customer', context).ok && (a !== 'pause' || sub.status === 'active'),
  );
}

/** The dates a meal can move to: allowed weekdays still before their cutoff, that person free, at most 60 days after the term. */
export function moveDates(sub: MySubscription, day: MealDay, nowMs: number): string[] {
  const last = addDays(sub.term_end ?? day.service_date, 60);
  const taken = new Set(
    sub.days
      .filter((d) => d.member_id === day.member_id && ['scheduled', 'paused', 'ordered'].includes(d.status))
      .map((d) => d.service_date),
  );
  return nextServiceDates(todayIn(sub.timezone, nowMs), sub.plan.weekdays, 400, taken).filter(
    (date) => date <= last && dayDeadline(date, sub.plan, sub.timezone).getTime() > nowMs,
  );
}

const cents = (dollars: number | string) => Math.round(Number(dollars) * 100);

/**
 * What closing these days gives back, in dollars: each meal, and the delivery fee of a date nobody is left on
 * (private.meal_days_close). Shown before the question; the RPC's own answer is what is reported after it.
 */
export function givesBack(sub: Pick<MySubscription, 'days' | 'delivery_fee_per_day'>, closing: readonly MealDay[]): number {
  const kept = new Set(
    sub.days.filter((d) => !closing.includes(d) && ['scheduled', 'paused', 'ordered'].includes(d.status)).map((d) => d.service_date),
  );
  const freed = new Set(closing.map((d) => d.service_date).filter((date) => !kept.has(date)));
  return (closing.reduce((sum, d) => sum + cents(d.amount), 0) + cents(sub.delivery_fee_per_day) * freed.size) / 100;
}

// ---------- Paying ----------

/** What the customer can pay now. A renewal ahead of its day is left to the saved card, one being charged to the worker. */
export function payableNow(sub: Pick<MySubscription, 'installments'>, nowMs: number): OpenInstallment | null {
  const next = sub.installments.find((i) => i.status !== 'processing');
  return next && !(next.kind === 'renewal' && Date.parse(next.due_at) > nowMs) ? next : null;
}

/** Renewing by hand: from 14 days before the term ends, with nothing open. Auto-renew does it by itself, but never for a plan that has ended. */
export function canRenew(sub: Pick<MySubscription, 'status' | 'term_end' | 'auto_renew' | 'installments' | 'timezone'>, nowMs: number): boolean {
  if (sub.installments.length > 0) return false;
  if (sub.status === 'ended') return true;
  return !sub.auto_renew && sub.status === 'active' && sub.term_end !== null && sub.term_end <= addDays(todayIn(sub.timezone, nowMs), 14);
}
