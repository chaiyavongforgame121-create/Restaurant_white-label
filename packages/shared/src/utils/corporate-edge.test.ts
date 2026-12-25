import { describe, expect, it } from 'vitest';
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
} from '../../../../supabase/functions/_shared/corporate-math.cases';
import * as edge from '../../../../supabase/functions/_shared/corporate-math';
import * as web from './corporate';

// The checkout and the company pages split and count with corporate.ts, a hand copy of what place-order and
// the corporate function bill with (a Deno function cannot import this package). Every row of the shared
// case table goes through both.
const NY = 'America/New_York';

describe.each([
  ['edge', edge],
  ['web', web],
] as const)('%s company account math', (_, m) => {
  it.each(SHARE_CASES)('companyShare: %i of %i/%s/%i', (totalCents, allowanceLeftCents, deptLeftCents, creditLeftCents, companyCents, employeeCents, limitedBy) => {
    expect(m.companyShare({ totalCents, allowanceLeftCents, deptLeftCents, creditLeftCents })).toEqual({ companyCents, employeeCents, limitedBy });
  });

  it('what is left of an allowance and of a department budget', () => {
    for (const [allowance, day, want] of ALLOWANCE_CASES) expect(m.allowanceLeftOn(allowance, SPENT_BY_DAY, day), day).toBe(want);
    for (const [budget, day, want] of DEPT_CASES) expect(m.deptLeftOn(budget, SPENT_BY_MONTH, day), `${budget} ${day}`).toBe(want);
  });

  it('localDay and periodOf', () => {
    for (const [at, zone, want] of LOCAL_DAY_CASES) expect(m.localDay(Date.parse(at), zone), `${at} ${zone}`).toBe(want);
    for (const [cadence, day, start, end] of PERIOD_CASES) expect(m.periodOf(cadence, day), `${cadence} ${day}`).toEqual({ start, end });
  });

  it.each(DROP_SLOT_CASES)('dropSlots: $name', (c) => {
    const slots = m.dropSlots(c.times, Date.parse(c.from), NY, c.leadMin, c.days);
    expect(slots.map((ms) => new Date(ms).toISOString())).toEqual(c.expect);
    // What the storefront offers, place-order must take.
    for (const at of slots) expect(edge.isDropTime(c.times, at, NY)).toBe(true);
  });

  it.each(AGING_CASES)('agingBuckets', (c) => {
    expect(Object.values(m.agingBuckets(c.invoices, c.today))).toEqual(c.expect);
  });

  it('the smallest card charge', () => expect(m.STRIPE_MIN_CENTS).toBe(50));
});

describe('the server’s own rules', () => {
  it('wholeBillRefusal', () => {
    for (const [total, dept, credit, want] of WHOLE_BILL_CASES) expect(edge.wholeBillRefusal(total, dept, credit), `${total}/${dept}/${credit}`).toBe(want);
  });

  it('isDropTime and dropTimesValid', () => {
    for (const [at, want] of IS_DROP_TIME_CASES) expect(edge.isDropTime(DROP_TIMES, Date.parse(at), NY), at).toBe(want);
    for (const [value, want] of DROP_TIMES_VALID_CASES) expect(edge.dropTimesValid(value), JSON.stringify(value)).toBe(want);
  });

  it('the daily tick', () => {
    for (const [cadence, oldestUninvoiced, today, want] of ISSUE_CASES) {
      const branches = [{ branchId: 'b1', timezone: NY, oldestUninvoiced }];
      expect(edge.planTick([{ ...ACCOUNT, cadence, branches }], tickAt(today)).issue, `${cadence} ${oldestUninvoiced} on ${today}`).toEqual(
        want ? [{ accountId: 'a1', branchId: 'b1', ...want }] : [],
      );
    }
    for (const [over, today, want] of REMINDER_CASES) expect(edge.reminderFor({ ...INVOICE, ...over }, today), `${JSON.stringify(over)} on ${today}`).toBe(want);
    for (const c of BLOCK_CASES) expect(edge.blockFor({ ...ACCOUNT, ...c.account }, tickAt(c.today)), c.name).toBe(c.expect);
    expect(edge.planTick(PLAN_CASE.accounts, PLAN_CASE.nowMs)).toEqual(PLAN_CASE.expect);
  });
});
