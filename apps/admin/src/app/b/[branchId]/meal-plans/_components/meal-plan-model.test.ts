import { describe, expect, it } from 'vitest';
import type { ModifierGroup } from '@favornoms/shared';
import {
  closedWeekdays,
  creditCsv,
  fitDays,
  formOf,
  isDay,
  mealMenu,
  needsOptions,
  planPayload,
  planProblem,
  startPicks,
  type CreditReport,
  type PlanDish,
  type PlanForm,
  type PlanRow,
} from './meal-plan-model';

const dishes: PlanDish[] = [
  { id: 'a', name: 'Pad Thai', state: 'ok' },
  { id: 'b', name: 'Green curry', state: 'ok' },
  { id: 'h', name: 'Old soup', state: 'hidden' },
  { id: 'o', name: 'Pizza', state: 'needs_options' },
];
const saved: PlanRow = {
  id: 'p1', kind: 'choose', name: 'Lunch', description: null, name_translations: { th: 'มื้อเที่ยง' }, description_translations: {},
  image_url: null, is_active: false, meal_price: 12.5, days_per_cycle: 2, weekdays: [1, 3], term_cycles: 4, service_time: '11:30:00',
  channel: 'delivery', delivery_fee_mode: 'per_day', max_members: 6, picks_per_meal: 2, allowed_item_ids: ['a', 'b'],
  default_menu: [{ day: 2, items: ['b'] }, { day: 1, items: ['a', 'a'] }], deadline_mode: 'hours_before', deadline_time: '18:00:00',
  deadline_hours: 12, allow_card_refund: false, auto_renew_allowed: true, pack_price: null, pack_credit: null, bonus_days: null,
  active_subscribers: 3,
};
const form = (over: Partial<PlanForm> = {}): PlanForm => ({ ...formOf(saved, dishes), ...over });
const pack = (over: Partial<PlanForm> = {}) => form({ kind: 'credit_pack', packPrice: '100', packCredit: '110', ...over });

describe('the plan form', () => {
  it('sends a plan nobody changed back as it was, translations too, but never whether it is on sale', () => {
    const { active_subscribers: _, is_active: _a, pack_price: _p, pack_credit: _c, bonus_days: _b, ...row } = saved;
    expect(planProblem(form(), dishes)).toBeNull();
    expect(planPayload(form(), saved)).toEqual({
      ...row,
      service_time: '11:30',
      deadline_time: '18:00',
      default_menu: [{ day: 1, items: ['a', 'a'] }, { day: 2, items: ['b'] }],
    });
  });

  it('starts a new plan that only misses its name, price and menu', () => {
    const fresh = formOf(null, dishes);
    expect(planProblem(fresh, dishes)).toBe('name');
    expect(planProblem({ ...fresh, name: 'Week' }, dishes)).toBe('bad_price');
    expect(planProblem({ ...fresh, name: 'Week', mealPrice: '9.99' }, dishes)).toBe('bad_menu');
    const ready = { ...fresh, name: 'Week', mealPrice: '9.99', menu: Array.from({ length: 5 }, () => ['a']) };
    expect(planProblem(ready, dishes)).toBeNull();
    expect(planPayload(ready, null)).not.toHaveProperty('id');
  });

  it('stops what save_meal_plan would refuse', () => {
    const cases: [Partial<PlanForm>, string][] = [
      [{ mealPrice: '0.49' }, 'bad_price'],
      [{ mealPrice: '1000.01' }, 'bad_price'],
      [{ daysPerCycle: '32' }, 'bad_days'],
      [{ weekdays: [] }, 'bad_days'],
      [{ daysPerCycle: '29', weekdays: [1] }, 'bad_days'],
      [{ serviceTime: '' }, 'time'],
      [{ deadlineMode: 'day_before_at', deadlineTime: '' }, 'time'],
      [{ maxPeople: '51' }, 'people'],
      [{ allowed: [] }, 'allowed'],
      [{ daysPerCycle: '3' }, 'bad_menu'],
      [{ menu: [['', ''], ['a']] }, 'bad_menu'],
      [{ allowed: ['a', 'o'] }, 'dish_needs_options'],
      [{ menu: [['o'], ['a']] }, 'dish_needs_options'],
      [{ deadlineHours: '169' }, 'hours'],
    ];
    for (const [over, problem] of cases) expect(planProblem(form(over), dishes), JSON.stringify(over)).toBe(problem);
    // A dish off the menu may stay in a plan, and a place or a day no longer counted is not looked at.
    expect(planProblem(form({ menu: [['h'], ['a', 'a', 'o'], ['o']] }), dishes)).toBeNull();
    expect(planProblem(form({ kind: 'fixed', allowed: ['o'] }), dishes)).toBeNull();
  });

  it('takes a deleted dish out, so its place asks for another', () => {
    const gone = formOf(saved, dishes.filter((d) => d.id !== 'b'));
    expect(gone.allowed).toEqual(['a']);
    expect(planProblem(gone, dishes)).toBe('bad_menu');
    expect(formOf(saved, null).allowed).toEqual(['a', 'b']);
  });

  it('checks and sends a credit pack without the meal fields', () => {
    expect(planProblem(pack({ packPrice: '' }), [])).toBe('bad_price');
    expect(planProblem(pack({ packCredit: '99.99' }), [])).toBe('pack_credit');
    expect(planProblem(pack({ bonusDays: '0' }), [])).toBe('bonus_days');
    expect(planProblem(pack({ mealPrice: '', menu: [] }), [])).toBeNull();
    expect(planPayload(pack({ bonusDays: '90' }), null)).toEqual({
      kind: 'credit_pack', name: 'Lunch', description: null, image_url: null, allow_card_refund: false,
      pack_price: 100, pack_credit: 110, bonus_days: 90,
    });
    expect(planPayload(pack(), null)).toMatchObject({ bonus_days: null });
  });

  it('charges no delivery fee per day on a pickup plan', () => {
    expect(planPayload(form({ channel: 'pickup' }), null)).toMatchObject({ channel: 'pickup', delivery_fee_mode: 'included' });
  });
});

it('names the weekdays the branch is closed on at the ready time', () => {
  const day = (from: number, to: number): [number, number][] => [[from * 60, to * 60]];
  // Pickup 9:00 to 11:30 but closed on Sunday; delivery overnight, so its tail is open on every early morning.
  const hours = {
    pickup: [[], ...Array.from({ length: 6 }, () => day(9, 11.5))],
    delivery: Array.from({ length: 7 }, (): [number, number][] => [[0, 120], [22 * 60, 1440]]),
  };
  const at = (serviceTime: string, over: Partial<PlanForm> = {}) => closedWeekdays(form({ serviceTime, weekdays: [3, 1, 0], channel: 'pickup', ...over }), hours);
  expect(at('09:00')).toEqual([0]);
  // Closing time itself is closed.
  expect(at('11:30')).toEqual([0, 1, 3]);
  expect(at('01:00', { channel: 'delivery' })).toEqual([]);
  expect(at('12:00', { channel: 'delivery' })).toEqual([0, 1, 3]);
  expect(at('')).toEqual([]);
  expect(at('23:00', { kind: 'credit_pack' })).toEqual([]);
});

it('offers a meal the dishes its plan allows, or any for a fixed plan, that can still be cooked without a choice', () => {
  const plan = (over: Partial<PlanRow>): PlanRow => ({ ...saved, ...over });
  const plans = [
    plan({ allowed_item_ids: ['b', 'h', 'o'] }),
    plan({ id: 'p2', name: 'Dinner', allowed_item_ids: ['a'], picks_per_meal: 3 }),
    plan({ id: 'p3', name: 'Fixed', kind: 'fixed', allowed_item_ids: [] }),
  ];
  const lunch = { name: 'Lunch', kind: 'choose' } as const;
  expect(mealMenu(lunch, plans, dishes)).toEqual({ dishes: [{ id: 'b', name: 'Green curry' }], picks: 2 });
  // Renamed since it was bought: every plan customers choose on.
  expect(mealMenu({ ...lunch, name: 'Old name' }, plans, dishes)).toEqual({ dishes: [{ id: 'a', name: 'Pad Thai' }, { id: 'b', name: 'Green curry' }], picks: 3 });
  expect(mealMenu(lunch, [], dishes)).toEqual({ dishes: [], picks: 1 });
  // Taken out of the plan since it was bought, still on this customer's meals and still cooked ('h' is off the menu).
  expect(mealMenu(lunch, plans, dishes, ['a', 'h'])).toEqual({ dishes: [{ id: 'a', name: 'Pad Thai' }, { id: 'b', name: 'Green curry' }], picks: 2 });
  // A fixed plan names no dishes to choose from ('o' needs options).
  expect(mealMenu({ name: 'Fixed', kind: 'fixed' }, plans, dishes)).toEqual({ dishes: [{ id: 'a', name: 'Pad Thai' }, { id: 'b', name: 'Green curry' }], picks: 2 });
});

it('keeps a place for every dish of the meal, and empties only the one that cannot be cooked', () => {
  const menu = { dishes: [{ id: 'a', name: 'Pad Thai' }, { id: 'b', name: 'Green curry' }], picks: 2 };
  expect(startPicks(['h', 'b'], menu)).toEqual(['', 'b']);
  expect(startPicks([], menu)).toEqual(['', '']);
  // The plan gives fewer dishes a meal now than when this one was bought.
  expect(startPicks(['a', 'b', 'a'], menu)).toEqual(['a', 'b', 'a']);
});

it('a dish needs options as the database says it does', () => {
  const group = (over: Partial<ModifierGroup>): ModifierGroup => ({
    id: 'g', name: 'g', selection_type: 'single', is_required: false, min_select: 0, max_select: 1, display_order: 0,
    options: [{ id: 'x', name: 'x', price_delta: 0, is_default: false, is_active: true, max_quantity: 1 }],
    ...over,
  });
  expect(needsOptions([])).toBe(false);
  expect(needsOptions([group({})])).toBe(false);
  expect(needsOptions([group({}), group({ is_required: true })])).toBe(true);
  expect(needsOptions([group({ min_select: 1 })])).toBe(true);
  expect(needsOptions([group({ kind: 'size' })])).toBe(true);
  expect(needsOptions([group({ is_required: true, options: [] })])).toBe(false);
});

it('the days read are real and 31 at most', () => {
  expect(isDay('2026-02-28')).toBe(true);
  for (const bad of ['2026-02-31', '2026-2-1', '', undefined]) expect(isDay(bad)).toBe(false);
  expect(fitDays({ from: '2026-12-01', to: '2026-12-31' }, 'to')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  expect(fitDays({ from: '2026-12-01', to: '2027-01-01' }, 'from')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  expect(fitDays({ from: '2026-12-01', to: '2027-01-01' }, 'to')).toEqual({ from: '2026-12-02', to: '2027-01-01' });
  expect(fitDays({ from: '2026-12-10', to: '2026-12-01' }, 'to')).toEqual({ from: '2026-11-01', to: '2026-12-01' });
});

it('the credit file keeps cents, quotes text and never carries a formula', () => {
  const report: CreditReport = {
    as_of: '2026-12-25T10:00:00Z', earmarked: 120.5, general_paid: 40, general_bonus: 5, expiring_30d: 0,
    by_month: [{ month: '2026-12', purchased: 200, spent: -3.1, refunded: 0, expired: 0 }],
    top_customers: [
      { customer_id: 'c1', name: 'Lee, "Ann"', phone: '+1 312 555 0100', earmarked: 120.5, general: 45 },
      { customer_id: 'c2', name: '=HYPERLINK("x")', phone: null, earmarked: 0, general: 0.1 },
    ],
  };
  expect(creditCsv(report, (k) => k).split('\r\n')).toEqual([
    '\ufeffasOf,2026-12-25T10:00:00Z', 'earmarked,120.50', 'general,40.00', 'bonus,5.00', 'expiring,0.00', '',
    'month,purchased,spent,refunded,expired', '2026-12,200.00,-3.10,0.00,0.00', '',
    'customer,phone,earmarked,credit',
    `"Lee, ""Ann""",'+1 312 555 0100,120.50,45.00`,
    `"'=HYPERLINK(""x"")",,0.00,0.10`,
    '',
  ]);
});
