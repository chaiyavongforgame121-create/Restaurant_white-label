// The meal plan screens' rules and shapes: the plan form and what save_meal_plan takes, the dates the
// Days tab reads, the credit report as a file. The database checks everything again
// (20261223130000_meal_plans.sql); the checks here only say it before the round trip.

import type { Json } from '@favornoms/database/types';
import { minutesFromHHMM, type MinuteRange, type ModifierGroup, type PlanRules } from '@favornoms/shared';
import { addDays } from '../../reports/_components/report-range';
import { parseMoney, parseWhole } from '../../catering/_components/quote-model';

export const PLAN_KINDS = ['fixed', 'choose', 'credit_pack'] as const;
export type PlanKind = PlanRules['kind'];
type Channel = 'pickup' | 'delivery';

/** One row of list_meal_plans_admin. A credit pack has no meal fields, a meal plan no pack fields. */
export interface PlanRow extends Omit<PlanRules, 'weekdays'> {
  id: string;
  name: string;
  description: string | null;
  name_translations: Json;
  description_translations: Json;
  image_url: string | null;
  is_active: boolean;
  weekdays: number[] | null;
  channel: Channel | null;
  max_members: number;
  picks_per_meal: number;
  allowed_item_ids: string[];
  default_menu: { day: number; items: string[] }[];
  allow_card_refund: boolean;
  auto_renew_allowed: boolean;
  active_subscribers: number;
}

/** 'hidden': off the menu, so no plan offers it now. 'needs_options': a plan has nowhere to choose them. */
export interface PlanDish {
  id: string;
  name: string;
  state: 'ok' | 'hidden' | 'needs_options';
}

/** As private.dish_needs_options; the groups list active options only (listBranchModifierTree). */
export function needsOptions(groups: readonly ModifierGroup[]): boolean {
  return groups.some((g) => (g.kind === 'size' || g.is_required || g.min_select > 0) && g.options.length > 0);
}

/** The editor's fields as typed. */
export interface PlanForm {
  kind: PlanKind;
  name: string;
  description: string;
  imageUrl: string | null;
  mealPrice: string;
  daysPerCycle: string;
  weekdays: number[];
  termCycles: string;
  serviceTime: string;
  channel: Channel;
  feeMode: PlanRules['delivery_fee_mode'];
  maxPeople: string;
  picks: number;
  /** Dish ids by day of the cycle, then by place; '' is a place left empty. */
  menu: string[][];
  allowed: string[];
  deadlineMode: PlanRules['deadline_mode'];
  deadlineTime: string;
  deadlineHours: string;
  cardRefund: boolean;
  autoRenew: boolean;
  packPrice: string;
  packCredit: string;
  bonusDays: string;
}

const text = (n: number | null) => (n === null ? '' : String(n));

/** The form of a plan, or of a new one. A dish deleted since is left out, so its place asks for another. */
export function formOf(plan: PlanRow | null, dishes: readonly PlanDish[] | null): PlanForm {
  const known = (id: string) => !dishes || dishes.some((d) => d.id === id);
  return {
    kind: plan?.kind ?? 'fixed',
    name: plan?.name ?? '',
    description: plan?.description ?? '',
    imageUrl: plan?.image_url ?? null,
    mealPrice: text(plan?.meal_price ?? null),
    daysPerCycle: text(plan?.days_per_cycle ?? 5),
    weekdays: plan?.weekdays ?? [1, 2, 3, 4, 5],
    termCycles: text(plan?.term_cycles ?? 1),
    serviceTime: (plan?.service_time ?? '12:00').slice(0, 5),
    channel: plan?.channel ?? 'pickup',
    feeMode: plan?.delivery_fee_mode ?? 'included',
    maxPeople: text(plan?.max_members ?? 10),
    picks: plan?.picks_per_meal ?? 1,
    menu: Array.from({ length: plan?.days_per_cycle ?? 0 }, (_, i) =>
      (plan?.default_menu.find((d) => d.day === i + 1)?.items ?? []).filter(known)),
    allowed: (plan?.allowed_item_ids ?? []).filter(known),
    deadlineMode: plan?.deadline_mode ?? 'day_before_at',
    deadlineTime: (plan?.deadline_time ?? '18:00').slice(0, 5),
    deadlineHours: text(plan?.deadline_hours ?? 24),
    cardRefund: plan?.allow_card_refund ?? true,
    autoRenew: plan?.auto_renew_allowed ?? false,
    packPrice: text(plan?.pack_price ?? null),
    packCredit: text(plan?.pack_credit ?? null),
    bonusDays: text(plan?.bonus_days ?? null),
  };
}

export const cycleDays = (f: PlanForm): number | null => parseWhole(f.daysPerCycle, 1, 31);

/** The dishes of each day that counts: fewer days or dishes a day keep the rest in the form only. */
function menuOf(f: PlanForm): string[][] {
  return Array.from({ length: cycleDays(f) ?? 0 }, (_, i) => (f.menu[i] ?? []).slice(0, f.picks).filter(Boolean));
}

export type PlanProblem =
  | 'name' | 'bad_price' | 'pack_credit' | 'bonus_days' | 'bad_days' | 'time' | 'people' | 'allowed' | 'bad_menu'
  | 'dish_needs_options' | 'hours';

/** The first thing save_meal_plan would refuse, or null. */
export function planProblem(f: PlanForm, dishes: readonly PlanDish[]): PlanProblem | null {
  if (!f.name.trim()) return 'name';
  if (f.kind === 'credit_pack') {
    const price = parseMoney(f.packPrice);
    const credit = parseMoney(f.packCredit);
    if (price === null || price < 0.5 || price > 10_000) return 'bad_price';
    if (credit === null || credit < price || credit > 20_000) return 'pack_credit';
    return f.bonusDays.trim() && parseWhole(f.bonusDays, 1, 3650) === null ? 'bonus_days' : null;
  }
  const price = parseMoney(f.mealPrice);
  if (price === null || price < 0.5 || price > 1000) return 'bad_price';
  const days = cycleDays(f);
  const cycles = parseWhole(f.termCycles, 1, 12);
  // 400 days hold 57 of each weekday: a longer term could not be dated.
  if (days === null || cycles === null || f.weekdays.length === 0 || days * cycles > 57 * f.weekdays.length) return 'bad_days';
  if (!f.serviceTime || (f.deadlineMode === 'day_before_at' && !f.deadlineTime)) return 'time';
  if (parseWhole(f.maxPeople, 1, 50) === null) return 'people';
  if (f.kind === 'choose' && (f.allowed.length === 0 || f.allowed.length > 200)) return 'allowed';
  const menu = menuOf(f);
  if (menu.some((items) => items.length === 0)) return 'bad_menu';
  const used = new Set([...menu.flat(), ...(f.kind === 'choose' ? f.allowed : [])]);
  if (dishes.some((d) => d.state === 'needs_options' && used.has(d.id))) return 'dish_needs_options';
  return f.deadlineMode === 'hours_before' && parseWhole(f.deadlineHours, 1, 168) === null ? 'hours' : null;
}

/**
 * p_plan of save_meal_plan, for a form with no problem. It replaces every field, so what the editor does not show goes
 * back as it came; only the on-sale state is not its to change (set_meal_plan_active).
 */
export function planPayload(f: PlanForm, plan: PlanRow | null): Json {
  const about = {
    ...(plan && {
      id: plan.id,
      name_translations: plan.name_translations,
      description_translations: plan.description_translations,
    }),
    kind: f.kind,
    name: f.name.trim(),
    description: f.description.trim() || null,
    image_url: f.imageUrl,
    allow_card_refund: f.cardRefund,
  };
  if (f.kind === 'credit_pack') {
    return {
      ...about,
      pack_price: parseMoney(f.packPrice),
      pack_credit: parseMoney(f.packCredit),
      bonus_days: parseWhole(f.bonusDays, 1, 3650),
    };
  }
  return {
    ...about,
    meal_price: parseMoney(f.mealPrice),
    days_per_cycle: cycleDays(f),
    weekdays: [...f.weekdays].sort(),
    term_cycles: parseWhole(f.termCycles, 1, 12),
    service_time: f.serviceTime,
    channel: f.channel,
    delivery_fee_mode: f.channel === 'delivery' ? f.feeMode : 'included',
    max_members: parseWhole(f.maxPeople, 1, 50),
    picks_per_meal: f.picks,
    allowed_item_ids: f.kind === 'choose' ? f.allowed : [],
    default_menu: menuOf(f).map((items, i) => ({ day: i + 1, items })),
    deadline_mode: f.deadlineMode,
    // The one not in use keeps the database's default when it cannot be read.
    deadline_time: f.deadlineTime || null,
    deadline_hours: parseWhole(f.deadlineHours, 1, 168),
    auto_renew_allowed: f.autoRenew,
  };
}

/** When the branch takes orders for each channel: the open minutes of every weekday, Sunday first. */
export type PlanHours = Record<Channel, MinuteRange[][]>;

/** The chosen weekdays the branch is closed on at the ready time: the kitchen order of such a day would be refused. */
export function closedWeekdays(f: Pick<PlanForm, 'kind' | 'serviceTime' | 'weekdays' | 'channel'>, hours: PlanHours): number[] {
  if (f.kind === 'credit_pack' || !f.serviceTime) return [];
  const at = minutesFromHHMM(f.serviceTime);
  return [...f.weekdays].sort().filter((day) => !(hours[f.channel][day] ?? []).some(([from, to]) => at >= from && at < to));
}

/** What staff can put on a meal. */
export interface MealMenu {
  dishes: { id: string; name: string }[];
  /** Dishes a meal takes. */
  picks: number;
}

/**
 * get_meal_plan_days names a meal's plan but not its dishes, so they are read from the plan as it is now, or
 * from every plan of its kind once it has been renamed, with the dishes already on its meals (`onMeals`): a plan
 * edited since keeps selling them to who bought it before. A fixed plan has no list to choose from: staff may give
 * any dish that can be cooked. The database checks a pick against what the customer bought.
 */
export function mealMenu(
  plan: { name: string; kind: PlanKind },
  plans: readonly PlanRow[],
  dishes: readonly PlanDish[],
  onMeals: readonly string[] = [],
): MealMenu {
  const alike = plans.filter((p) => p.kind === plan.kind);
  const named = alike.filter((p) => p.name === plan.name);
  const from = named.length > 0 ? named : alike;
  const allowed = new Set([...from.flatMap((p) => p.allowed_item_ids), ...onMeals]);
  return {
    dishes: dishes.filter((d) => d.state === 'ok' && (plan.kind === 'fixed' || allowed.has(d.id))).map(({ id, name }) => ({ id, name })),
    picks: Math.max(1, ...from.map((p) => p.picks_per_meal)),
  };
}

/**
 * The form's places as it opens: a dish still offered stays, '' asks for another. Never fewer places than the
 * meal has dishes: the customer paid for each.
 */
export function startPicks(items: readonly string[], menu: MealMenu): string[] {
  return Array.from({ length: Math.max(menu.picks, items.length) }, (_, i) => menu.dishes.find((d) => d.id === items[i])?.id ?? '');
}

/** A real calendar day: Date.parse alone takes 2026-02-31, which the database then refuses. */
export const isDay = (v: string | undefined): v is string =>
  !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`)) && addDays(v, 0) === v;

/** The dates with the other end moved when get_meal_plan_days (31 days at most) cannot read the two together. */
export function fitDays(range: { from: string; to: string }, changed: 'from' | 'to'): { from: string; to: string } {
  const last = addDays(range.from, 30);
  if (range.from <= range.to && range.to <= last) return range;
  return changed === 'from' ? { from: range.from, to: last } : { from: addDays(range.to, -30), to: range.to };
}

/** What meal_credit_liability answers. */
export interface CreditReport {
  as_of: string;
  earmarked: number;
  general_paid: number;
  general_bonus: number;
  expiring_30d: number;
  by_month: { month: string; purchased: number; spent: number; refunded: number; expired: number }[];
  top_customers: { customer_id: string; name: string | null; phone: string | null; earmarked: number; general: number }[];
}

/** Money as a number with two decimals; text is quoted, and one a spreadsheet would run as a formula starts with '. */
function csvCell(value: string | number): string {
  if (typeof value === 'number') return value.toFixed(2);
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** `word` gives a column or figure its name in the reader's language. */
export function creditCsv(r: CreditReport, word: (key: string) => string): string {
  const rows: (string | number)[][] = [
    [word('asOf'), r.as_of],
    [word('earmarked'), r.earmarked],
    [word('general'), r.general_paid],
    [word('bonus'), r.general_bonus],
    [word('expiring'), r.expiring_30d],
    [],
    ['month', 'purchased', 'spent', 'refunded', 'expired'].map(word),
    ...r.by_month.map((m) => [m.month, m.purchased, m.spent, m.refunded, m.expired]),
    [],
    ['customer', 'phone', 'earmarked', 'credit'].map(word),
    ...r.top_customers.map((c) => [c.name ?? '', c.phone ?? '', c.earmarked, c.general]),
  ];
  // The mark makes Excel read the file as UTF-8.
  return `\ufeff${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export const SUBSCRIPTION_STATUSES = ['pending', 'active', 'paused', 'ended', 'cancelled', 'completed'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
