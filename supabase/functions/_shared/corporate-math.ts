// Company account money and dates with no I/O (docs/phase2/wave5-corporate.md §5): what the company pays of
// an order, what is left of an allowance or a budget, an office's drop times, and what the daily tick does.
//
// Imports nothing. packages/shared/src/utils/corporate.ts is the storefront's hand copy of the functions
// marked "web"; ./corporate-math.cases.ts holds one case table for both: change both or neither.
// Money is integer cents. A day is 'YYYY-MM-DD'.

export const STRIPE_MIN_CENTS = 50;
export type ShareLimit = 'allowance' | 'department' | 'credit' | null;

/**
 * web. One person's order (D3): the company pays up to the smallest of the three limits, the employee the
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

/** Group, catering, meal plan: the company pays everything or refuses. */
export function wholeBillRefusal(
  totalCents: number,
  deptLeftCents: number | null,
  creditLeftCents: number,
): 'corporate_department_budget' | 'corporate_credit_limit' | null {
  if (deptLeftCents !== null && deptLeftCents < totalCents) return 'corporate_department_budget';
  return creditLeftCents < totalCents ? 'corporate_credit_limit' : null;
}

/** web. What is left of a person's allowance on a day, never below 0. */
export function allowanceLeftOn(
  allowanceCents: number,
  spentByDay: readonly { day: string; amountCents: number }[],
  day: string,
): number {
  return Math.max(0, spentByDay.reduce((left, s) => (s.day === day ? left - s.amountCents : left), allowanceCents));
}

/** web. What is left of the department's budget in the month of `day`, never below 0; null = no budget. */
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

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** What the zone's clock is ahead of UTC at that instant. */
function zoneOffsetMs(ms: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormats.set(timeZone, format);
  }
  const part: Record<string, number> = {};
  for (const p of format.formatToParts(ms)) part[p.type] = Number(p.value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) - ms;
}

/** web. The local day of an instant. */
export function localDay(ms: number, timeZone: string): string {
  return dayOf(ms + zoneOffsetMs(ms, timeZone));
}

/** web. */
export function addDays(day: string, n: number): string {
  return dayOf(dayMs(day) + n * DAY_MS);
}

/** ISO: 1 = Monday, 7 = Sunday. */
const weekdayOf = (day: string) => new Date(dayMs(day)).getUTCDay() || 7;

export type Cadence = 'monthly' | 'weekly';

/** web. The calendar month, or the Monday-Sunday week, that contains `day`. */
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

/** As private.corporate_drop_times_valid. */
export function dropTimesValid(v: unknown): v is DropTimes {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  return Object.entries(v).every(([weekday, times]) =>
    /^[1-7]$/.test(weekday) && Array.isArray(times) && times.length <= 6 && new Set(times).size === times.length &&
    times.every((t) => typeof t === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t))
  );
}

/** A wall-clock time as an instant: the first one when the clocks go back over it, null when they skip it. */
function localToUtcMs(day: string, time: string, timeZone: string): number | null {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const before = zoneOffsetMs(wall - DAY_MS, timeZone);
  const after = zoneOffsetMs(wall + DAY_MS, timeZone);
  if (before === after || zoneOffsetMs(wall - before, timeZone) === before) return wall - before;
  return zoneOffsetMs(wall - after, timeZone) === after ? wall - after : null;
}

/** web. Drop instants (epoch ms, ascending) from `fromMs + leadMin`: on that local day and the `days` days after it. */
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

/** place-order: is `atMs`, to the minute, one of the office's drop times on its local day? */
export function isDropTime(t: DropTimes, atMs: number, timeZone: string): boolean {
  const wall = new Date(atMs + zoneOffsetMs(atMs, timeZone)).toISOString();
  return t[String(weekdayOf(wall.slice(0, 10))) as keyof DropTimes]?.includes(wall.slice(11, 16)) ?? false;
}

export type ReminderKind = 'before_due' | 'due_today' | 'overdue_1' | 'overdue_7';
export interface TickInvoice {
  id: string;
  status: 'open' | 'overdue';
  dueDate: string;
  issuedDay: string;
  balanceCents: number;
  /** Kinds already sent. */
  reminders: string[];
  timezone: string;
}
export interface TickBranch {
  branchId: string;
  timezone: string;
  /** The oldest service day not on an invoice yet. */
  oldestUninvoiced: string | null;
}
export interface TickAccount {
  id: string;
  cadence: Cadence;
  netTermsDays: number;
  graceDays: number;
  blockedReason: 'overdue' | 'manual' | null;
  unblockedUntilMs: number | null;
  branches: TickBranch[];
  invoices: TickInvoice[];
}
export interface TickPlan {
  /**
   * One invoice per branch per run, oldest period first. `latestEnd` is the last period that is over: the
   * caller tries it when the oldest one comes to 0 or less, else a leftover credit would stop every later invoice.
   */
  issue: { accountId: string; branchId: string; periodEnd: string; latestEnd: string; dueDate: string }[];
  overdue: string[];
  remind: { invoiceId: string; kind: ReminderKind }[];
  block: { accountId: string; reason: 'overdue' | null }[];
}

/** The latest reminder that applies today, unless it was sent. An earlier one that was missed is not sent later. */
export function reminderFor(inv: TickInvoice, today: string): ReminderKind | null {
  const { dueDate, issuedDay } = inv;
  const notice = addDays(dueDate, -3);
  let kind: ReminderKind | null = null;
  if (today >= addDays(dueDate, 7)) kind = 'overdue_7';
  else if (today > dueDate) kind = 'overdue_1';
  else if (today === dueDate) kind = issuedDay < today ? 'due_today' : null;
  else if (today >= notice && issuedDay < notice) kind = 'before_due';
  return kind !== null && inv.reminders.includes(kind) ? null : kind;
}

/** Whether the account goes on hold, comes off it, or stays as it is. A manual hold is staff's alone. */
export function blockFor(acc: TickAccount, nowMs: number): 'set' | 'clear' | 'keep' {
  if (acc.blockedReason === 'manual') return 'keep';
  const late = acc.invoices.some((inv) =>
    inv.balanceCents > 0 && localDay(nowMs, inv.timezone) > addDays(inv.dueDate, acc.graceDays)
  );
  if (acc.blockedReason === 'overdue') return late ? 'keep' : 'clear';
  return late && (acc.unblockedUntilMs === null || acc.unblockedUntilMs <= nowMs) ? 'set' : 'keep';
}

export function planTick(accounts: readonly TickAccount[], nowMs: number): TickPlan {
  const plan: TickPlan = { issue: [], overdue: [], remind: [], block: [] };
  for (const acc of accounts) {
    for (const b of acc.branches) {
      if (b.oldestUninvoiced === null) continue;
      const today = localDay(nowMs, b.timezone);
      const periodEnd = periodOf(acc.cadence, b.oldestUninvoiced).end;
      if (periodEnd >= today) continue;
      plan.issue.push({
        accountId: acc.id,
        branchId: b.branchId,
        periodEnd,
        latestEnd: addDays(periodOf(acc.cadence, today).start, -1),
        dueDate: addDays(today, acc.netTermsDays),
      });
    }
    for (const inv of acc.invoices) {
      const today = localDay(nowMs, inv.timezone);
      if (inv.status === 'open' && today > inv.dueDate) plan.overdue.push(inv.id);
      const kind = reminderFor(inv, today);
      if (kind) plan.remind.push({ invoiceId: inv.id, kind });
    }
    const hold = blockFor(acc, nowMs);
    if (hold !== 'keep') plan.block.push({ accountId: acc.id, reason: hold === 'set' ? 'overdue' : null });
  }
  return plan;
}

/** web. Statement aging: open balances by days past due. */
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
