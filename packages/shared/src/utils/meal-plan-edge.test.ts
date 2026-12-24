import { describe, expect, it } from 'vitest';
import {
  ACTION_NOW,
  ALLOCATE_CASES,
  CREDIT_CASES,
  CREDIT_NOW,
  DAY_ACTION_CASES,
  DEADLINE_CASES,
  FIRST_START_CASES,
  NUTRITION_CASES,
  PLAN,
  SERVICE_DATE_CASES,
  SERVICE_DATE_HORIZON,
  TERM_CASES,
} from '../../../../supabase/functions/_shared/meal-plan-math.cases';
import * as edge from '../../../../supabase/functions/_shared/meal-plan-math';
import { MEAL_CREDIT_CASES, RATE_OF_CENTS_CASES } from '../../../../supabase/functions/_shared/order-pricing.cases';
import { mealCreditOf as edgeMealCreditOf } from '../../../../supabase/functions/_shared/order-pricing';
import * as web from './meal-plan';

// The buy page, the calendar and the checkout quote with meal-plan.ts, a hand copy of what the meal-plans
// function and place-order charge with (a Deno function cannot import this package). Every row of the
// shared case tables goes through both.

describe.each([
  ['edge', edge],
  ['web', web],
] as const)('%s meal plan math', (_, m) => {
  it.each(TERM_CASES)('termAmounts: $name', (c) => {
    expect(m.termAmounts({ ...PLAN, ...c.plan }, c.members, c.taxRate, c.deliveryFee)).toEqual(c.expect);
  });

  it.each(ALLOCATE_CASES)('allocateEven(%i, %i)', (total, n, parts) => {
    expect(m.allocateEven(total, n)).toEqual(parts);
  });

  it('allocateEven refuses what cannot be split', () => {
    for (const [total, n] of [[-1, 2], [1.5, 2], [10, 0]] as const) expect(() => m.allocateEven(total, n)).toThrow('allocate_invalid');
  });

  it.each(SERVICE_DATE_CASES)('nextServiceDates: $name', (c) => {
    expect(m.nextServiceDates(c.from, c.weekdays, c.count, new Set(c.taken))).toEqual(c.expect);
    if (!c.taken) expect(m.termDates(c.from, c.weekdays, c.count)).toEqual(c.expect);
  });

  it('nextServiceDates looks at 400 dates and no further', () => {
    const { from, weekdays, count, length, last } = SERVICE_DATE_HORIZON;
    const dates = m.termDates(from, weekdays, count);
    expect([dates.length, dates.at(-1)]).toEqual([length, last]);
  });

  it.each(DEADLINE_CASES)('dayDeadline: $name', (c) => {
    expect(m.dayDeadline(c.date, c.rules, c.timeZone).toISOString()).toBe(c.expect);
  });

  it.each(FIRST_START_CASES)('firstStartDate: $name', (c) => {
    expect(m.firstStartDate(c.today, { ...PLAN, ...c.plan }, 'America/Los_Angeles', Date.parse(c.now))).toBe(c.expect);
  });

  it.each(CREDIT_CASES)('creditLots: $name', (c) => {
    const { lots, available } = m.creditLots(c.rows, Date.parse(CREDIT_NOW));
    expect(lots.map((l) => [l.id, l.left])).toEqual(c.lots);
    expect(available).toBe(c.available);
  });

  it('dayActionAllowed: every row of §4.4', () => {
    for (const c of DAY_ACTION_CASES) {
      const got = m.dayActionAllowed({ status: c.status, deadline_at: c.deadline_at, order_id: c.order_id ?? null }, c.action, c.who, {
        nowMs: Date.parse(ACTION_NOW),
        refundAllowed: c.refundAllowed ?? true,
        planKind: c.planKind ?? 'choose',
      });
      expect(got, JSON.stringify(c)).toEqual(c.expect === null ? { ok: true } : { ok: false, reason: c.expect });
    }
  });

  it.each(NUTRITION_CASES)('dayNutrition: $name', (c) => {
    expect(m.dayNutrition(c.items)).toEqual(c.expect);
  });

  // rateOfCents is private to the web copy: one meal of that many cents, taxed at that rate.
  it.each(RATE_OF_CENTS_CASES)('tax on %i cents at %f', (cents, rate, tax) => {
    expect(m.termAmounts({ ...PLAN, meal_price: cents / 100, days_per_cycle: 1 }, 1, rate, 0).tax).toBe(tax / 100);
  });
});

it('the consent version is the same text on both sides', () => {
  expect(web.MEAL_PLAN_RENEW_CONSENT_VERSION).toBe(edge.MEAL_PLAN_RENEW_CONSENT_VERSION);
});

describe('mealCreditOf', () => {
  it.each(MEAL_CREDIT_CASES)('$name', ({ input: i, expect: want }) => {
    for (const credit of [web.mealCreditOf, edgeMealCreditOf]) {
      expect(credit(i.available, i.taxableBase, i.giftCardCredit, i.tax, i.deliveryFee)).toBe(want.mealCredit);
    }
  });
});
