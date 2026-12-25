// The storefront's and the admin's copy of the company account math (docs/phase2/wave5-corporate.md §5).
// supabase/functions/_shared/corporate-math.ts is the source, which Deno functions import and this package
// cannot. corporate-edge.test.ts runs the shared case table through both, so a screen can never show one
// split and the server bill another. Change both or neither.
// Money is integer cents. A day is 'YYYY-MM-DD'.

import { zoneOffsetMs } from './zoned-time';

export const STRIPE_MIN_CENTS = 50;
export type ShareLimit = 'allowance' | 'department' | 'credit' | null;

/**
 * One person's order (D3): the company pays up to the smallest of the three limits, the employee the
 * rest by card. company + employee = total. A card part is never 1-49 cents: Stripe refuses it, so the
 * company's part drops until it is 50.
 */
export function companyShare(i: {
  totalCents: number;
  allowanceLeftCents: number;
  /** null: the department has no monthly budget. */
  deptLeftCents: number | null;
  creditLeftCents: number;
}): { companyCents: number; employeeCents: number; limitedBy: ShareLimit } {
  const total = i.totalCents;
  const dept = i.deptLeftCents ?? Number.POSITIVE_INFINITY;
  const limit = Math.min(i.allowanceLeftCents, dept, i.creditLeftCents);
  if (limit >= total) return { companyCents: total, employeeCents: 0, limitedBy: null };
  let companyCents = Math.max(0, limit);
  if (total - companyCents < STRIPE_MIN_CENTS) companyCents = Math.max(0, total - STRIPE_MIN_CENTS);
  return {
    companyCents,
    employeeCents: total - companyCents,
    limitedBy: limit === i.allowanceLeftCents ? 'allowance' : limit === dept ? 'department' : 'credit',
  };
}

/** What is left of a person's allowance on a day, never below 0. */
export function allowanceLeftOn(
  allowanceCents: number,
  spentByDay: readonly { day: string; amountCents: number }[],
  day: string,
): number {
  return Math.max(0, spentByDay.reduce((left, s) => (s.day === day ? left - s.amountCents : left), allowanceCents));
}

/** What is left of the department's budget in the month of `day`, never below 0; null = no budget. */
export function deptLeftOn(
  budgetCents: number | null,
  /** `month` is 'YYYY-MM', or any day of the month. */
  spentByMonth: readonly { month: string; amountCents: number }[],
  day: string,
): number | null {
  if (budgetCents === null) return null;
  const month = day.slice(0, 7);
  return Math.max(0, spentByMonth.reduce((left, s) => (s.month.slice(0, 7) === month ? left - s.amountCents : left), budgetCents));
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// Days are counted in UTC, where every day has 24 hours.
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The local day of an instant. */
export function localDay(ms: number, timeZone: string): string {
  return dayOf(ms + zoneOffsetMs(new Date(ms), timeZone));
}

export function addDays(day: string, n: number): string {
  return dayOf(dayMs(day) + n * DAY_MS);
}

/** ISO: 1 = Monday, 7 = Sunday. */
const weekdayOf = (day: string) => new Date(dayMs(day)).getUTCDay() || 7;

export type Cadence = 'monthly' | 'weekly';

/** The calendar month, or the Monday-Sunday week, that contains `day`. */
export function periodOf(cadence: Cadence, day: string): { start: string; end: string } {
  if (cadence === 'weekly') {
    const start = addDays(day, 1 - weekdayOf(day));
    return { start, end: addDays(start, 6) };
  }
  const [year, month] = day.split('-').map(Number);
  return { start: `${day.slice(0, 7)}-01`, end: dayOf(Date.UTC(year!, month!, 0)) };
}

/** An office's drop times: 'HH:MM' local times per ISO weekday ('1' = Monday). */
export type DropTimes = Partial<Record<'1' | '2' | '3' | '4' | '5' | '6' | '7', string[]>>;

/** A wall-clock time as an instant: the first one when the clocks go back over it, null when they skip it. */
function localToUtcMs(day: string, time: string, timeZone: string): number | null {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const before = zoneOffsetMs(new Date(wall - DAY_MS), timeZone);
  const after = zoneOffsetMs(new Date(wall + DAY_MS), timeZone);
  if (before === after || zoneOffsetMs(new Date(wall - before), timeZone) === before) return wall - before;
  return zoneOffsetMs(new Date(wall - after), timeZone) === after ? wall - after : null;
}

/** Drop instants (epoch ms, ascending) from `fromMs + leadMin`: on that local day and the `days` days after it. */
export function dropSlots(t: DropTimes, fromMs: number, timeZone: string, leadMin: number, days: number): number[] {
  const earliest = fromMs + leadMin * MINUTE_MS;
  const first = localDay(earliest, timeZone);
  const slots: number[] = [];
  for (let i = 0; i <= days; i++) {
    const day = addDays(first, i);
    for (const time of t[String(weekdayOf(day)) as keyof DropTimes] ?? []) {
      const at = localToUtcMs(day, time, timeZone);
      if (at !== null && at >= earliest) slots.push(at);
    }
  }
  return slots.sort((a, b) => a - b);
}

/** Statement aging: open balances by days past due. */
export function agingBuckets(
  inv: readonly { dueDate: string; balanceCents: number }[],
  today: string,
): { current: number; d1_30: number; d31_60: number; d61_90: number; d90_plus: number } {
  const out = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
  for (const { dueDate, balanceCents } of inv) {
    const late = (dayMs(today) - dayMs(dueDate)) / DAY_MS;
    out[late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : late <= 90 ? 'd61_90' : 'd90_plus'] += balanceCents;
  }
  return out;
}
