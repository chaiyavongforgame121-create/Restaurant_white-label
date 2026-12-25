// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/corporate-math.test.ts
// No permissions, no network. The same rows run under Vitest, beside the storefront's copy, in
// packages/shared/src/utils/corporate-edge.test.ts.
import {
  ACCOUNT,
  AGING_CASES,
  ALLOWANCE_CASES,
  BLOCK_CASES,
  DEPT_CASES,
  DROP_SLOT_CASES,
  DROP_TIMES,
  DROP_TIMES_VALID_CASES,
  INVOICE,
  IS_DROP_TIME_CASES,
  ISSUE_CASES,
  LOCAL_DAY_CASES,
  PERIOD_CASES,
  PLAN_CASE,
  REMINDER_CASES,
  SHARE_CASES,
  SPENT_BY_DAY,
  SPENT_BY_MONTH,
  tickAt,
  WHOLE_BILL_CASES,
} from './corporate-math.cases.ts';
import {
  agingBuckets,
  allowanceLeftOn,
  blockFor,
  companyShare,
  deptLeftOn,
  dropSlots,
  dropTimesValid,
  isDropTime,
  localDay,
  periodOf,
  planTick,
  reminderFor,
  wholeBillRefusal,
} from './corporate-math.ts';

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
const NY = 'America/New_York';

Deno.test('companyShare', () => {
  for (const [totalCents, allowanceLeftCents, deptLeftCents, creditLeftCents, companyCents, employeeCents, limitedBy] of SHARE_CASES) {
    same(
      companyShare({ totalCents, allowanceLeftCents, deptLeftCents, creditLeftCents }),
      { companyCents, employeeCents, limitedBy },
      `${totalCents} of ${allowanceLeftCents}/${deptLeftCents}/${creditLeftCents}`,
    );
  }
});

Deno.test('companyShare: every total and limit near the minimum adds up, within the limit, no card part of 1-49 cents', () => {
  for (let totalCents = 0; totalCents <= 160; totalCents++) {
    for (let limit = -10; limit <= 170; limit++) {
      const { companyCents: c, employeeCents: e } = companyShare({ totalCents, allowanceLeftCents: limit, deptLeftCents: null, creditLeftCents: 1e6 });
      const what = `${totalCents} of ${limit}: ${c} + ${e}`;
      if (c + e !== totalCents || c < 0 || e < 0 || c > Math.max(0, limit)) throw new Error(what);
      // Under 50 cents in all there is no such split: the whole order is the employee's.
      if (e > 0 && e < 50 && c > 0) throw new Error(what);
    }
  }
});

Deno.test('wholeBillRefusal', () => {
  for (const [total, dept, credit, want] of WHOLE_BILL_CASES) same(wholeBillRefusal(total, dept, credit), want, `${total}/${dept}/${credit}`);
});

Deno.test('what is left of an allowance and of a department budget', () => {
  for (const [allowance, day, want] of ALLOWANCE_CASES) same(allowanceLeftOn(allowance, SPENT_BY_DAY, day), want, `${allowance} ${day}`);
  for (const [budget, day, want] of DEPT_CASES) same(deptLeftOn(budget, SPENT_BY_MONTH, day), want, `${budget} ${day}`);
});

Deno.test('localDay and periodOf', () => {
  for (const [at, zone, want] of LOCAL_DAY_CASES) same(localDay(Date.parse(at), zone), want, `${at} ${zone}`);
  for (const [cadence, day, start, end] of PERIOD_CASES) same(periodOf(cadence, day), { start, end }, `${cadence} ${day}`);
});

for (const c of DROP_SLOT_CASES) {
  Deno.test(`dropSlots: ${c.name}`, () => {
    const slots = dropSlots(c.times, Date.parse(c.from), NY, c.leadMin, c.days);
    same(slots.map((ms) => new Date(ms).toISOString()), c.expect);
    // What the storefront offers, place-order must take.
    for (const at of slots) same(isDropTime(c.times, at, NY), true, `isDropTime ${at}`);
  });
}

Deno.test('isDropTime and dropTimesValid', () => {
  for (const [at, want] of IS_DROP_TIME_CASES) same(isDropTime(DROP_TIMES, Date.parse(at), NY), want, at);
  for (const [value, want] of DROP_TIMES_VALID_CASES) same(dropTimesValid(value), want, JSON.stringify(value));
});

Deno.test('planTick: which period is billed', () => {
  for (const [cadence, oldestUninvoiced, today, want] of ISSUE_CASES) {
    const { issue } = planTick([{ ...ACCOUNT, cadence, branches: [{ branchId: 'b1', timezone: NY, oldestUninvoiced }] }], tickAt(today));
    same(issue, want ? [{ accountId: 'a1', branchId: 'b1', ...want }] : [], `${cadence} ${oldestUninvoiced} on ${today}`);
  }
});

Deno.test('reminderFor', () => {
  for (const [over, today, want] of REMINDER_CASES) same(reminderFor({ ...INVOICE, ...over }, today), want, `${JSON.stringify(over)} on ${today}`);
});

for (const c of BLOCK_CASES) {
  Deno.test(`blockFor: ${c.name}`, () => same(blockFor({ ...ACCOUNT, ...c.account }, tickAt(c.today)), c.expect));
}

Deno.test('agingBuckets', () => {
  for (const c of AGING_CASES) same(Object.values(agingBuckets(c.invoices, c.today)), c.expect);
});

Deno.test('planTick: everything at once, each branch on its own clock', () => same(planTick(PLAN_CASE.accounts, PLAN_CASE.nowMs), PLAN_CASE.expect));
