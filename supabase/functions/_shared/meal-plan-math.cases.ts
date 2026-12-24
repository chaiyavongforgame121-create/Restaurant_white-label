// The meal plan case table (docs/phase2/wave4-catering-meal-plans.md §13): one table for every reader of
// these rules, so none can drift.
//   - ./meal-plan-math.test.ts (deno test) runs it against ./meal-plan-math.ts, the server;
//   - packages/shared/src/utils/meal-plan-edge.test.ts (vitest) runs it against that file and the
//     storefront's copy (packages/shared/src/utils/meal-plan.ts).
// The dry run of 20261223130000_meal_plans.sql pins its SQL helpers to the same rows. Expected values are
// worked out by hand; the DEADLINE_CASES instants are Postgres's own `at time zone` answers.
//
// Test data only: no function imports it at run time.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import type { CreditRow, DayAction, PlanRules } from './meal-plan-math.ts';

/** A weekday lunch plan; every case overrides what it is about. */
export const PLAN: PlanRules = {
  kind: 'fixed',
  meal_price: 12.5,
  days_per_cycle: 5,
  weekdays: [1, 2, 3, 4, 5],
  term_cycles: 1,
  service_time: '11:30',
  deadline_mode: 'day_before_at',
  deadline_time: '18:00',
  deadline_hours: 24,
  delivery_fee_mode: 'included',
  pack_price: null,
  pack_credit: null,
  bonus_days: null,
};

export const TERM_CASES: ReadonlyArray<{
  name: string;
  plan: Partial<PlanRules>;
  members: number;
  taxRate: number;
  deliveryFee: number;
  expect: { meals: number; days: number; food: number; tax: number; delivery: number; total: number };
}> = [
  {
    name: 'fixed, one person, one cycle',
    plan: {},
    members: 1,
    taxRate: 0.0725,
    deliveryFee: 0,
    expect: { meals: 5, days: 5, food: 62.5, tax: 4.53, delivery: 0, total: 67.03 },
  },
  {
    name: 'choose, 3 people, 4 cycles of 7 days, a fee per date (not per person)',
    plan: { kind: 'choose', meal_price: 14.99, days_per_cycle: 7, term_cycles: 4, weekdays: [0, 1, 2, 3, 4, 5, 6], delivery_fee_mode: 'per_day' },
    members: 3,
    taxRate: 0.08875,
    deliveryFee: 4.5,
    expect: { meals: 84, days: 28, food: 1259.16, tax: 111.75, delivery: 126, total: 1496.91 },
  },
  {
    name: '8.875% on $20.00 is $1.78 (a half cent goes up)',
    plan: { meal_price: 20, days_per_cycle: 1 },
    members: 1,
    taxRate: 0.08875,
    deliveryFee: 0,
    expect: { meals: 1, days: 1, food: 20, tax: 1.78, delivery: 0, total: 21.78 },
  },
  {
    name: '7.25% on $2.00 is $0.15 (a float product gives 14.499999999999998 cents)',
    plan: { meal_price: 1, days_per_cycle: 1 },
    members: 2,
    taxRate: 0.0725,
    deliveryFee: 0,
    expect: { meals: 2, days: 1, food: 2, tax: 0.15, delivery: 0, total: 2.15 },
  },
  {
    name: 'delivery in the price: the branch fee is not added',
    plan: { days_per_cycle: 2 },
    members: 1,
    taxRate: 0,
    deliveryFee: 4.5,
    expect: { meals: 2, days: 2, food: 25, tax: 0, delivery: 0, total: 25 },
  },
  {
    name: 'credit pack: its price, untaxed, no days',
    plan: { kind: 'credit_pack', meal_price: null, days_per_cycle: null, pack_price: 100, pack_credit: 110 },
    members: 0,
    taxRate: 0.08875,
    deliveryFee: 4.5,
    expect: { meals: 0, days: 0, food: 100, tax: 0, delivery: 0, total: 100 },
  },
];

export const ALLOCATE_CASES: ReadonlyArray<readonly [totalCents: number, n: number, expect: readonly number[]]> = [
  [1000, 3, [334, 333, 333]],
  [1001, 3, [334, 334, 333]],
  [100, 4, [25, 25, 25, 25]],
  [5, 7, [1, 1, 1, 1, 1, 0, 0]],
  [0, 2, [0, 0]],
  [1259, 1, [1259]],
];

export const SERVICE_DATE_CASES: ReadonlyArray<{
  name: string;
  from: string;
  weekdays: readonly number[];
  count: number;
  taken?: readonly string[];
  expect: readonly string[];
}> = [
  {
    name: 'Mon/Wed/Fri across a month end',
    from: '2027-01-27',
    weekdays: [1, 3, 5],
    count: 5,
    expect: ['2027-01-27', '2027-01-29', '2027-02-01', '2027-02-03', '2027-02-05'],
  },
  {
    name: 'weekdays across a year end',
    from: '2026-12-30',
    weekdays: [1, 2, 3, 4, 5],
    count: 4,
    expect: ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-04'],
  },
  { name: 'a leap day', from: '2028-02-28', weekdays: [0, 1, 2, 3, 4, 5, 6], count: 3, expect: ['2028-02-28', '2028-02-29', '2028-03-01'] },
  { name: 'Sundays (0) over the DST start', from: '2027-03-13', weekdays: [0], count: 2, expect: ['2027-03-14', '2027-03-21'] },
  {
    name: 'taken dates are passed over',
    from: '2027-01-27',
    weekdays: [1, 3, 5],
    count: 3,
    taken: ['2027-01-29', '2027-02-01', '2027-01-28'],
    expect: ['2027-01-27', '2027-02-03', '2027-02-05'],
  },
  { name: 'no weekday, no date', from: '2027-01-27', weekdays: [], count: 3, expect: [] },
  { name: 'none asked', from: '2027-01-27', weekdays: [3], count: 0, expect: [] },
];

/** 60 Fridays asked from 2027-01-01: 400 dates (2027-01-01 … 2028-02-04) hold 58. */
export const SERVICE_DATE_HORIZON = { from: '2027-01-01', weekdays: [5], count: 60, length: 58, last: '2028-02-04' } as const;

const LA = 'America/Los_Angeles';
const NY = 'America/New_York';
type Deadline = Pick<PlanRules, 'service_time' | 'deadline_mode' | 'deadline_time' | 'deadline_hours'>;
const dayBefore = (deadline_time: string): Deadline => ({ service_time: '11:30', deadline_mode: 'day_before_at', deadline_time, deadline_hours: 24 });
const hoursBefore = (service_time: string, deadline_hours: number): Deadline => ({
  service_time,
  deadline_mode: 'hours_before',
  deadline_time: '18:00',
  deadline_hours,
});

/** US clocks: 2027-03-14 2 AM jumps to 3 AM; 2027-11-07 1-2 AM happens twice. */
export const DEADLINE_CASES: ReadonlyArray<{ name: string; date: string; rules: Deadline; timeZone: string; expect: string }> = [
  { name: 'LA, the DST start day, cutoff the evening before', date: '2027-03-14', rules: dayBefore('18:00'), timeZone: LA, expect: '2027-03-14T02:00:00.000Z' },
  { name: 'LA, the day after the start', date: '2027-03-15', rules: dayBefore('18:00'), timeZone: LA, expect: '2027-03-15T01:00:00.000Z' },
  { name: 'LA, a cutoff the clocks skip', date: '2027-03-15', rules: dayBefore('02:30'), timeZone: LA, expect: '2027-03-14T10:30:00.000Z' },
  { name: 'LA, the DST end day', date: '2027-11-07', rules: dayBefore('18:00'), timeZone: LA, expect: '2027-11-07T01:00:00.000Z' },
  { name: 'LA, the day after the end', date: '2027-11-08', rules: dayBefore('18:00'), timeZone: LA, expect: '2027-11-08T02:00:00.000Z' },
  { name: 'LA, a cutoff that happens twice', date: '2027-11-08', rules: dayBefore('01:30'), timeZone: LA, expect: '2027-11-07T09:30:00.000Z' },
  { name: 'LA, 24 real hours before 6 PM on the start day', date: '2027-03-14', rules: hoursBefore('18:00', 24), timeZone: LA, expect: '2027-03-14T01:00:00.000Z' },
  { name: 'LA, 24 real hours before 6 PM on the end day', date: '2027-11-07', rules: hoursBefore('18:00', 24), timeZone: LA, expect: '2027-11-07T02:00:00.000Z' },
  { name: 'NY, the DST start day, cutoff the evening before', date: '2027-03-14', rules: dayBefore('18:00'), timeZone: NY, expect: '2027-03-13T23:00:00.000Z' },
  { name: 'NY, the day after the start', date: '2027-03-15', rules: dayBefore('18:00'), timeZone: NY, expect: '2027-03-14T22:00:00.000Z' },
  { name: 'NY, a cutoff the clocks skip', date: '2027-03-15', rules: dayBefore('02:30'), timeZone: NY, expect: '2027-03-14T07:30:00.000Z' },
  { name: 'NY, the DST end day', date: '2027-11-07', rules: dayBefore('18:00'), timeZone: NY, expect: '2027-11-06T22:00:00.000Z' },
  { name: 'NY, a cutoff that happens twice', date: '2027-11-08', rules: dayBefore('01:30'), timeZone: NY, expect: '2027-11-07T06:30:00.000Z' },
  { name: 'NY, 24 real hours before 6 PM on the start day', date: '2027-03-14', rules: hoursBefore('18:00', 24), timeZone: NY, expect: '2027-03-13T22:00:00.000Z' },
  { name: 'NY, 48 real hours over the end', date: '2027-11-08', rules: hoursBefore('11:30', 48), timeZone: NY, expect: '2027-11-06T16:30:00.000Z' },
  { name: 'a zone with no DST, seconds in the time (a Postgres time)', date: '2027-03-15', rules: dayBefore('18:00:00'), timeZone: 'Asia/Bangkok', expect: '2027-03-14T11:00:00.000Z' },
];

const DAILY = [0, 1, 2, 3, 4, 5, 6];
/** 2026-12-28 is a Monday; 6 PM there is 02:00Z on the 29th. */
export const FIRST_START_CASES: ReadonlyArray<{ name: string; today: string; plan: Partial<PlanRules>; now: string; expect: string }> = [
  { name: 'bought 5:30 PM with a 6 PM cutoff: tomorrow is too close', today: '2026-12-28', plan: { weekdays: DAILY }, now: '2026-12-29T01:30:00Z', expect: '2026-12-30' },
  { name: 'exactly 1 hour before is too close', today: '2026-12-28', plan: { weekdays: DAILY }, now: '2026-12-29T01:00:00Z', expect: '2026-12-30' },
  { name: '61 minutes before is fine', today: '2026-12-28', plan: { weekdays: DAILY }, now: '2026-12-29T00:59:00Z', expect: '2026-12-29' },
  { name: 'the next allowed weekday', today: '2026-12-28', plan: { weekdays: [1] }, now: '2026-12-28T20:00:00Z', expect: '2027-01-04' },
  {
    name: 'hours before: today still counts',
    today: '2026-12-28',
    plan: { weekdays: DAILY, deadline_mode: 'hours_before', deadline_hours: 2 },
    now: '2026-12-28T15:00:00Z',
    expect: '2026-12-28',
  },
];

const CREATED = '2026-12-01T10:00:00+00:00';
const row = (id: string, amount: number, over: Partial<CreditRow> = {}): CreditRow => ({
  id,
  amount,
  kind: amount > 0 ? 'purchase' : 'redeem',
  expires_at: null,
  created_at: CREATED,
  subscription_id: null,
  ...over,
});
const bonus = (id: string, amount: number, expires_at: string, over: Partial<CreditRow> = {}) => row(id, amount, { kind: 'bonus', expires_at, ...over });

export const CREDIT_NOW = '2026-12-28T00:00:00Z';
/** `lots` as [id, left] in spending order. */
export const CREDIT_CASES: ReadonlyArray<{ name: string; rows: readonly CreditRow[]; lots: readonly (readonly [string, number])[]; available: number }> = [
  { name: 'no rows', rows: [], lots: [], available: 0 },
  {
    name: 'expiring bonus is spent before paid credit',
    rows: [row('p', 50), bonus('b', 10, '2027-01-10T00:00:00Z'), row('r', -55)],
    lots: [['b', 0], ['p', 5]],
    available: 5,
  },
  {
    name: 'an expired lot is not available',
    rows: [row('p', 50), bonus('b', 10, '2026-12-20T00:00:00Z')],
    lots: [['b', 10], ['p', 50]],
    available: 50,
  },
  {
    name: 'a lot that expires this moment is not available',
    rows: [bonus('b', 10, CREDIT_NOW)],
    lots: [['b', 10]],
    available: 0,
  },
  {
    name: 'its expire row closes the unspent part only',
    rows: [row('p', 50), bonus('b', 10, '2026-12-20T00:00:00Z'), row('r', -4), row('x', -6, { kind: 'expire' })],
    lots: [['b', 0], ['p', 50]],
    available: 50,
  },
  {
    name: 'the earliest expiry first, whatever was created first',
    rows: [
      bonus('late', 5, '2027-03-01T00:00:00Z', { created_at: '2026-12-01T00:00:00+00:00' }),
      bonus('soon', 10, '2027-01-05T00:00:00Z', { created_at: '2026-12-10T00:00:00+00:00' }),
      row('r', -12),
    ],
    lots: [['soon', 0], ['late', 3]],
    available: 3,
  },
  {
    name: 'the same expiry: oldest first, by microsecond, then by id',
    rows: [
      row('d', 1, { created_at: '2026-12-02T10:00:00.123456+00:00' }),
      row('c', 1, { created_at: '2026-12-02T10:00:00.123+00:00' }),
      row('b', 1),
      row('a', 1),
      row('r', -3),
    ],
    lots: [['a', 0], ['b', 0], ['c', 0], ['d', 1]],
    available: 1,
  },
  {
    name: 'earmarked rows are the plan’s, not general credit',
    rows: [row('e', 200, { subscription_id: 's1' }), row('m', -40, { subscription_id: 's1', kind: 'meal' }), row('p', 7.25)],
    lots: [['p', 7.25]],
    available: 7.25,
  },
  {
    name: 'whole cents: 0.10 + 0.20 - 0.30 is nothing',
    rows: [row('a', 0.1), row('b', 0.2), row('r', -0.3)],
    lots: [['a', 0], ['b', 0]],
    available: 0,
  },
];

export const ACTION_NOW = '2026-12-28T12:00:00Z';
const AHEAD = '2026-12-28T12:00:01Z';
const PASSED = ACTION_NOW; // the tick orders at deadline_at <= now
type Refusal = 'deadline_passed' | 'not_scheduled' | 'refund_not_allowed' | 'not_choose_plan';
/** §4.4, row by row. `expect` null = allowed. planKind is 'choose' and refunds are allowed unless said. */
export const DAY_ACTION_CASES: ReadonlyArray<{
  action: DayAction;
  who: 'customer' | 'staff';
  status: string;
  deadline_at: string;
  order_id?: string;
  planKind?: string;
  refundAllowed?: boolean;
  expect: Refusal | null;
}> = [
  // Scheduled, before the deadline: a customer may do everything.
  { action: 'pick', who: 'customer', status: 'scheduled', deadline_at: AHEAD, expect: null },
  { action: 'move', who: 'customer', status: 'scheduled', deadline_at: AHEAD, expect: null },
  { action: 'skip_credit', who: 'customer', status: 'scheduled', deadline_at: AHEAD, expect: null },
  { action: 'skip_refund', who: 'customer', status: 'scheduled', deadline_at: AHEAD, expect: null },
  { action: 'pause', who: 'customer', status: 'scheduled', deadline_at: AHEAD, expect: null },
  // After it: nothing.
  { action: 'pick', who: 'customer', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  { action: 'move', who: 'customer', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  { action: 'skip_credit', who: 'customer', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  { action: 'skip_refund', who: 'customer', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  { action: 'pause', who: 'customer', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  // Staff, until the order exists. Pausing a day the tick is about to order is for nobody.
  { action: 'pick', who: 'staff', status: 'scheduled', deadline_at: PASSED, expect: null },
  { action: 'move', who: 'staff', status: 'scheduled', deadline_at: PASSED, expect: null },
  { action: 'skip_credit', who: 'staff', status: 'scheduled', deadline_at: PASSED, expect: null },
  { action: 'skip_refund', who: 'staff', status: 'scheduled', deadline_at: PASSED, expect: null },
  { action: 'pause', who: 'staff', status: 'scheduled', deadline_at: PASSED, expect: 'deadline_passed' },
  // Paused: skip only.
  { action: 'skip_credit', who: 'customer', status: 'paused', deadline_at: AHEAD, expect: null },
  { action: 'skip_refund', who: 'customer', status: 'paused', deadline_at: AHEAD, expect: null },
  { action: 'skip_credit', who: 'customer', status: 'paused', deadline_at: PASSED, expect: 'deadline_passed' },
  { action: 'skip_credit', who: 'staff', status: 'paused', deadline_at: PASSED, expect: null },
  { action: 'pick', who: 'customer', status: 'paused', deadline_at: AHEAD, expect: 'not_scheduled' },
  { action: 'move', who: 'staff', status: 'paused', deadline_at: AHEAD, expect: 'not_scheduled' },
  { action: 'pause', who: 'customer', status: 'paused', deadline_at: AHEAD, expect: 'not_scheduled' },
  // Settled or ordered days are closed to everyone.
  { action: 'skip_credit', who: 'staff', status: 'credited', deadline_at: AHEAD, expect: 'not_scheduled' },
  { action: 'skip_refund', who: 'staff', status: 'refunded', deadline_at: AHEAD, expect: 'not_scheduled' },
  { action: 'skip_credit', who: 'staff', status: 'ordered', deadline_at: PASSED, order_id: 'o1', expect: 'not_scheduled' },
  { action: 'skip_credit', who: 'staff', status: 'scheduled', deadline_at: PASSED, order_id: 'o1', expect: 'not_scheduled' },
  // The plan's own rules.
  { action: 'pick', who: 'customer', status: 'scheduled', deadline_at: AHEAD, planKind: 'fixed', expect: 'not_choose_plan' },
  { action: 'pick', who: 'staff', status: 'scheduled', deadline_at: AHEAD, planKind: 'fixed', expect: 'not_choose_plan' },
  { action: 'move', who: 'customer', status: 'scheduled', deadline_at: AHEAD, planKind: 'fixed', expect: null },
  { action: 'skip_refund', who: 'customer', status: 'scheduled', deadline_at: AHEAD, refundAllowed: false, expect: 'refund_not_allowed' },
  { action: 'skip_refund', who: 'staff', status: 'scheduled', deadline_at: AHEAD, refundAllowed: false, expect: 'refund_not_allowed' },
  { action: 'skip_credit', who: 'customer', status: 'scheduled', deadline_at: AHEAD, refundAllowed: false, expect: null },
];

type Dish = { quantity: number; calories?: number | null; protein_g?: number | null; carbs_g?: number | null; fat_g?: number | null; sodium_mg?: number | null; sugar_g?: number | null };
const UNKNOWN = { calories: null, protein_g: null, carbs_g: null, fat_g: null, sodium_mg: null, sugar_g: null };
export const NUTRITION_CASES: ReadonlyArray<{ name: string; items: readonly Dish[]; expect: Record<keyof typeof UNKNOWN, number | null> }> = [
  { name: 'no dishes', items: [], expect: UNKNOWN },
  { name: 'a dish with nothing filled in', items: [{ quantity: 2, calories: null }], expect: UNKNOWN },
  {
    name: 'sums × quantity, null only when no dish has the field, 0 stays 0',
    items: [
      { quantity: 2, calories: 500, protein_g: 20.1, sugar_g: 0 },
      { quantity: 1, calories: null, protein_g: 10.2, fat_g: 5 },
    ],
    expect: { ...UNKNOWN, calories: 1000, protein_g: 50.4, fat_g: 5, sugar_g: 0 },
  },
  { name: 'no float dust', items: [{ quantity: 3, fat_g: 0.1 }], expect: { ...UNKNOWN, fat_g: 0.3 } },
];
