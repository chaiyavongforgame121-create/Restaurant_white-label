// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/meal-plan-math.test.ts
// No permissions, no network. The same rows run under Vitest, beside the storefront's copy, in
// packages/shared/src/utils/meal-plan-edge.test.ts.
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
} from './meal-plan-math.cases.ts';
import {
  allocateEven,
  type CreditRow,
  creditLots,
  dayActionAllowed,
  dayDeadline,
  dayNutrition,
  firstStartDate,
  nextServiceDates,
  termAmounts,
  termDates,
} from './meal-plan-math.ts';

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
function throws(run: () => unknown, message: string) {
  try {
    run();
  } catch (e) {
    return same((e as Error).message, message);
  }
  throw new Error(`did not throw ${message}`);
}
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const c of TERM_CASES) {
  Deno.test(`termAmounts: ${c.name}`, () => same(termAmounts({ ...PLAN, ...c.plan }, c.members, c.taxRate, c.deliveryFee), c.expect));
}

for (const [total, n, expected] of ALLOCATE_CASES) {
  Deno.test(`allocateEven(${total}, ${n})`, () => same(allocateEven(total, n), expected));
}
Deno.test('allocateEven refuses what cannot be split', () => {
  for (const [total, n] of [[-1, 2], [1.5, 2], [10, 0], [10, 1.5], [Number.NaN, 2]] as const) throws(() => allocateEven(total, n), 'allocate_invalid');
});

// §4.5: the days' shares plus the dates' fees are the term payment, to the cent.
Deno.test('500 generated terms: meal shares and date fees sum to the payment, no two shares more than a cent apart', () => {
  const rand = rng(20261228);
  for (let i = 0; i < 500; i++) {
    const members = 1 + Math.floor(rand() * 50);
    const fee = Math.floor(rand() * 1500) / 100;
    const t = termAmounts(
      {
        ...PLAN,
        meal_price: (50 + Math.floor(rand() * 5000)) / 100,
        days_per_cycle: 1 + Math.floor(rand() * 31),
        term_cycles: 1 + Math.floor(rand() * 12),
        delivery_fee_mode: rand() < 0.5 ? 'included' : 'per_day',
      },
      members,
      Math.floor(rand() * 120_000) / 1e6,
      fee,
    );
    const cents = (v: number) => Math.round(v * 100);
    const food = allocateEven(cents(t.food), t.meals);
    const tax = allocateEven(cents(t.tax), t.meals);
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const fees = t.delivery === 0 ? 0 : cents(fee) * t.days;
    same(sum(food) + sum(tax) + fees, cents(t.total), `#${i}`);
    for (const parts of [food, tax]) if (parts[0]! - parts[parts.length - 1]! > 1) throw new Error(`#${i} uneven`);
  }
});

for (const c of SERVICE_DATE_CASES) {
  Deno.test(`nextServiceDates: ${c.name}`, () => {
    same(nextServiceDates(c.from, c.weekdays, c.count, new Set(c.taken)), c.expect);
    if (!c.taken) same(termDates(c.from, c.weekdays, c.count), c.expect, 'termDates');
  });
}
Deno.test('nextServiceDates looks at 400 dates and no further', () => {
  const { from, weekdays, count, length, last } = SERVICE_DATE_HORIZON;
  const dates = termDates(from, weekdays, count);
  same([dates.length, dates[dates.length - 1]], [length, last]);
});

for (const c of DEADLINE_CASES) {
  Deno.test(`dayDeadline: ${c.name}`, () => same(dayDeadline(c.date, c.rules, c.timeZone).toISOString(), c.expect));
}
Deno.test('dayDeadline: hours_before needs a service time', () => {
  throws(() => dayDeadline('2027-01-01', { ...PLAN, service_time: null, deadline_mode: 'hours_before' }, 'UTC'), 'service_time_missing');
});

for (const c of FIRST_START_CASES) {
  Deno.test(`firstStartDate: ${c.name}`, () => {
    same(firstStartDate(c.today, { ...PLAN, ...c.plan }, 'America/Los_Angeles', Date.parse(c.now)), c.expect);
  });
}
Deno.test('firstStartDate: a plan with no weekday has no start', () => {
  throws(() => firstStartDate('2026-12-28', { ...PLAN, weekdays: [] }, 'UTC', 0), 'no_service_date');
});

for (const c of CREDIT_CASES) {
  Deno.test(`creditLots: ${c.name}`, () => {
    const { lots, available } = creditLots(c.rows, Date.parse(CREDIT_NOW));
    same(lots.map((l) => [l.id, l.left]), c.lots);
    same(available, c.available, 'available');
  });
}
Deno.test('creditLots: 300 generated ledgers, what is left is credit minus spending, never below 0', () => {
  const rand = rng(7);
  const now = Date.parse(CREDIT_NOW);
  for (let i = 0; i < 300; i++) {
    const rows: CreditRow[] = [];
    let balance = 0;
    for (let j = 0; j < 12; j++) {
      const credit = rand() < 0.5 || balance === 0;
      const amount = credit ? 1 + Math.floor(rand() * 5000) : -(1 + Math.floor(rand() * balance));
      balance += amount;
      rows.push({
        id: `r${j}`,
        amount: amount / 100,
        kind: credit ? 'purchase' : 'redeem',
        expires_at: credit && rand() < 0.4 ? new Date(now + (1 + Math.floor(rand() * 90)) * 86_400_000).toISOString() : null,
        created_at: new Date(now - (12 - j) * 1000).toISOString(),
        subscription_id: null,
      });
    }
    const { lots, available } = creditLots(rows, now);
    same(available, balance / 100, `#${i}`);
    if (lots.some((l) => l.left < 0 || l.left > l.amount)) throw new Error(`#${i} a lot out of range`);
  }
});

for (const c of DAY_ACTION_CASES) {
  const plan = c.planKind ?? 'choose';
  Deno.test(`dayActionAllowed: ${c.who} ${c.action}, ${c.status}, ${c.deadline_at}${c.order_id ? ', has an order' : ''}, ${plan}, refund ${c.refundAllowed ?? true}`, () => {
    same(
      dayActionAllowed({ status: c.status, deadline_at: c.deadline_at, order_id: c.order_id ?? null }, c.action, c.who, {
        nowMs: Date.parse(ACTION_NOW),
        refundAllowed: c.refundAllowed ?? true,
        planKind: plan,
      }),
      c.expect === null ? { ok: true } : { ok: false, reason: c.expect },
    );
  });
}

for (const c of NUTRITION_CASES) {
  Deno.test(`dayNutrition: ${c.name}`, () => same(dayNutrition(c.items), c.expect));
}
