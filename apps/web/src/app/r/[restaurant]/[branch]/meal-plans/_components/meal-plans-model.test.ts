import { describe, expect, it } from 'vitest';
import {
  calendarWeeks,
  canRenew,
  clockLabel,
  dateLabel,
  dayActions,
  dayState,
  deliveryProblem,
  dishesById,
  givesBack,
  menuByDay,
  moveDates,
  nutritionOf,
  payableNow,
  renewEveryDays,
  weekdaysLabel,
  type MealDay,
  type MealPlan,
  type MySubscription,
  type OpenInstallment,
  type PlanDish,
} from './meal-plans-model';
import { mealPlanErrorKey } from './meal-plans-client';

const dish = (id: string, over: Partial<PlanDish> = {}): PlanDish => ({
  id, name: id, image_url: null, calories: 500, protein_g: 30, carbs_g: 60, fat_g: 12, sodium_mg: null, sugar_g: null,
  allergens: null, dietary_tags: null, ...over,
});

/** Pinto's example in the spec: a meal every day, changes until 6 PM the day before. */
const plan: MealPlan = {
  id: 'plan', name: 'Pinto', description: null, image_url: null, kind: 'choose', meal_price: 12.5, days_per_cycle: 7,
  weekdays: [0, 1, 2, 3, 4, 5, 6], term_cycles: 1, service_time: '11:30:00', channel: 'delivery', delivery_fee_mode: 'per_day',
  max_members: 4, picks_per_meal: 1, allowed_item_ids: ['a', 'b'], default_menu: [{ day: 1, items: ['a'] }],
  deadline_mode: 'day_before_at', deadline_time: '18:00:00', deadline_hours: 24, allow_card_refund: true,
  auto_renew_allowed: true, pack_price: null, pack_credit: null, bonus_days: null,
};

/** 4 January 2027 is a Monday; New York is UTC-5, so 6 PM the day before is 23:00Z. */
const day = (n: number, member = 'm1', over: Partial<MealDay> = {}): MealDay => ({
  id: `${member}-${n}`, member_id: member, service_date: `2027-01-0${n}`, deadline_at: `2027-01-0${n - 1}T23:00:00+00:00`,
  items: [{ menu_item_id: 'a', name: 'a' }], status: 'scheduled', amount: 13.41, order_id: null, order_number: null, order_status: null, ...over,
});
const ordered = { status: 'ordered', order_id: 'o', order_number: 'A-1', order_status: 'confirmed' } as const;
/** Noon on Wednesday the 6th, day 3: days 1-3 are with the kitchen. */
const NOON_DAY_3 = Date.parse('2027-01-06T17:00:00Z');

const sub = (over: Partial<MySubscription> = {}): MySubscription => ({
  id: 's', branch_id: 'b', status: 'active', timezone: 'America/New_York', term_start: '2027-01-04', term_end: '2027-01-09',
  term_amounts: { days: 6, total: 100 }, delivery_address: null, delivery_fee_per_day: 4.5, auto_renew: false, card_ready: true,
  saved_cards: true, refund_ok: true, remaining: { days: 3, amount: 53.73 }, plan, members: [{ id: 'm1', name: 'Ann', note: null }],
  days: [day(4, 'm1', ordered), day(5, 'm1', ordered), day(6, 'm1', ordered), day(7), day(8), day(9)],
  installments: [], dishes: [dish('a'), dish('b')], ...over,
});

describe('what a day can still do', () => {
  it('keeps days 1-3 with the kitchen and days 4-6 open until each cutoff', () => {
    const s = sub();
    expect(s.days.map((d) => dayState(d, NOON_DAY_3))).toEqual(['sent', 'sent', 'sent', 'open', 'open', 'open']);
    expect(dayActions(s, s.days[2]!, NOON_DAY_3)).toEqual([]);
    expect(dayActions(s, s.days[3]!, NOON_DAY_3)).toEqual(['pick', 'move', 'skip_credit', 'skip_refund', 'pause']);
    // The cutoff itself is too late.
    const cutoff = Date.parse('2027-01-06T23:00:00Z');
    expect(dayState(s.days[3]!, cutoff)).toBe('locked');
    expect(dayActions(s, s.days[3]!, cutoff)).toEqual([]);
  });

  it('offers no dish change on a set menu, no card refund when none is allowed, and only skips while paused', () => {
    expect(dayActions(sub({ plan: { ...plan, kind: 'fixed' }, refund_ok: false }), day(7), NOON_DAY_3)).toEqual(['move', 'skip_credit', 'pause']);
    expect(dayActions(sub({ status: 'paused' }), day(7, 'm1', { status: 'paused' }), NOON_DAY_3)).toEqual(['skip_credit', 'skip_refund']);
  });

  it('says so when the order made for the day was cancelled', () => {
    expect(dayState(day(4, 'm1', { ...ordered, order_status: 'cancelled' }), NOON_DAY_3)).toBe('cancelled');
  });

  it('moves only to a free date still before its cutoff, at most 60 days after the term', () => {
    const s = sub({ days: [day(7), day(8), day(9, 'm1', { status: 'credited' }), day(9, 'm2')] });
    const dates = moveDates(s, s.days[0]!, NOON_DAY_3);
    // The 7th and 8th are this person's own; the 9th was skipped, so it is free again whoever else eats then.
    expect(dates.slice(0, 2)).toEqual(['2027-01-09', '2027-01-10']);
    expect(dates.at(-1)).toBe('2027-03-10');
  });
});

describe('what closing days gives back', () => {
  it('returns a date’s delivery fee only when nobody is left on it', () => {
    const s = sub({ days: [day(7), day(7, 'm2'), day(8)] });
    expect(givesBack(s, [s.days[0]!])).toBe(13.41);
    expect(givesBack(s, [s.days[2]!])).toBe(17.91);
    expect(givesBack(s, [s.days[0]!, s.days[1]!])).toBe(31.32);
  });
});

describe('the calendar', () => {
  it('starts its weeks on Sunday and keeps one entry per person, a skipped meal beside the one moved there', () => {
    const s = sub({
      members: [{ id: 'm1', name: 'Ann', note: null }, { id: 'm2', name: 'Bo', note: null }],
      days: [day(9), day(9, 'm1', { id: 'skipped', status: 'credited' }), { ...day(9, 'm2'), id: 'sun', service_date: '2027-01-10' }],
    });
    const weeks = calendarWeeks(s);
    expect(weeks.map((w) => [w.start, w.dates.map((d) => d.weekday)])).toEqual([['2027-01-03', [6]], ['2027-01-10', [0]]]);
    expect(weeks[0]!.dates[0]!.meals.map((m) => m.days.map((d) => d.id))).toEqual([['m1-9', 'skipped'], []]);
  });
});

describe('a plan', () => {
  it('drops a dish that is gone from its day, and fills an empty day with the first one', () => {
    const menu = menuByDay({ ...plan, dishes: [dish('a'), dish('b')], default_menu: [{ day: 1, items: ['b', 'gone', 'b'] }, { day: 2, items: ['gone'] }] });
    expect(menu.map((d) => d.dishes.map((x) => x.id))).toEqual([['b', 'b'], ['a']]);
  });

  it('counts every portion, and leaves unknown what no dish knows', () => {
    const n = nutritionOf(['a', 'a', 'gone'], dishesById([dish('a', { fat_g: null })]));
    expect([n.calories, n.protein_g, n.fat_g]).toEqual([1000, 60, null]);
  });

  it('says how many calendar days lie between two charges, not how many meals', () => {
    expect(renewEveryDays(plan)).toBe(7);
    expect(renewEveryDays({ ...plan, weekdays: [1, 2, 3, 4, 5], days_per_cycle: 5, term_cycles: 4 })).toBe(28);
  });

  it('explains an address it cannot be delivered to', () => {
    expect(deliveryProblem(null)).toBe('generic');
    expect(deliveryProblem({ deliverable: false, reason: 'invalid_coordinates' } as never)).toBe('address_unconfirmed');
    expect(deliveryProblem({ deliverable: false, reason: 'out_of_range' } as never)).toBe('out_of_range');
    expect(deliveryProblem({ deliverable: false, reason: 'delivery_not_entitled' } as never)).toBe('no_delivery');
    expect(deliveryProblem({ deliverable: true, fee: 4 } as never)).toBeNull();
  });
});

describe('labels', () => {
  it('writes dates and clocks each language’s way, with plain spaces', () => {
    expect(dateLabel('2027-01-05', 'en')).toBe('Tue, Jan 5');
    expect(weekdaysLabel([5, 1], 'en')).toBe('Mon, Fri');
    expect([clockLabel('18:00:00', 'en'), clockLabel('00:30', 'en'), clockLabel('12:00', 'es'), clockLabel('18:00', 'vi'), clockLabel('18:00', 'th')]).toEqual([
      '6:00 PM', '12:30 AM', '12:00 p. m.', '18:00', '18:00 น.',
    ]);
  });
});

describe('paying', () => {
  const installment = (over: Partial<OpenInstallment>): OpenInstallment => ({
    seq: 1, kind: 'charge', amount: 100, due_at: '2027-01-01T00:00:00+00:00', status: 'scheduled', ...over,
  });
  const later = '2027-01-08T00:00:00+00:00';

  it('leaves a renewal to the saved card until its day, and a running charge alone', () => {
    expect(payableNow({ installments: [installment({})] }, NOON_DAY_3)?.kind).toBe('charge');
    expect(payableNow({ installments: [installment({ status: 'processing' })] }, NOON_DAY_3)).toBeNull();
    expect(payableNow({ installments: [installment({ kind: 'renewal', due_at: later })] }, NOON_DAY_3)).toBeNull();
    expect(payableNow({ installments: [installment({ kind: 'renewal', status: 'link_sent' })] }, NOON_DAY_3)?.status).toBe('link_sent');
  });

  it('renews by hand from 14 days before the end, with nothing open', () => {
    expect(canRenew(sub(), NOON_DAY_3)).toBe(true);
    expect(canRenew(sub({ term_end: '2027-01-20' }), NOON_DAY_3)).toBe(true);
    expect(canRenew(sub({ term_end: '2027-01-21' }), NOON_DAY_3)).toBe(false);
    expect(canRenew(sub({ status: 'ended', term_end: '2026-12-01' }), NOON_DAY_3)).toBe(true);
    expect(canRenew(sub({ auto_renew: true }), NOON_DAY_3)).toBe(false);
    // The tick renews active plans only.
    expect(canRenew(sub({ status: 'ended', auto_renew: true }), NOON_DAY_3)).toBe(true);
    expect(canRenew(sub({ installments: [installment({})] }), NOON_DAY_3)).toBe(false);
    expect(canRenew(sub({ status: 'cancelled' }), NOON_DAY_3)).toBe(false);
  });
});

describe('refusals', () => {
  it('names the reason when there are words for it, and never shows a code', () => {
    const key = (code: string, detail = {}) => mealPlanErrorKey({ code, detail });
    expect(key('deadline_passed')).toBe('deadline_passed');
    expect(key('bad_request', { field: 'members', reason: 'duplicate_name' })).toBe('members');
    expect(key('feature_not_entitled', { feature: 'delivery' })).toBe('no_delivery');
    expect(key('feature_not_entitled')).toBe('feature_off');
    expect(key('out_of_range', { reason: 'invalid_coordinates' })).toBe('address_unconfirmed');
    expect(key('out_of_range', { reason: 'branch_unavailable' })).toBe('no_delivery');
    expect(key('out_of_range', { reason: 'out_of_range' })).toBe('out_of_range');
    expect(key('address_required')).toBe('stale');
    expect(key('constructor')).toBe('generic');
    expect(key('permission denied for table x')).toBe('generic');
  });
});
