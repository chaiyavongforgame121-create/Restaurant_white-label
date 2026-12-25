// The company account case table (docs/phase2/wave5-corporate.md §5, rows 1-34 in order): one table for every
// reader of these rules, so none can drift.
//   - ./corporate-math.test.ts (deno test) runs it against ./corporate-math.ts, the server;
//   - packages/shared/src/utils/corporate-edge.test.ts (vitest) runs it against that file and the
//     storefront's copy (packages/shared/src/utils/corporate.ts).
// Expected values are worked out by hand.
//
// Test data only: no function imports it at run time.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import type { Cadence, DropTimes, ReminderKind, ShareLimit, TickAccount, TickInvoice, TickPlan } from './corporate-math.ts';

const NY = 'America/New_York';
const LA = 'America/Los_Angeles';

/** 1-9: total, allowance left, department left, credit left → company, employee, limited by. */
export const SHARE_CASES: ReadonlyArray<[number, number, number | null, number, number, number, ShareLimit]> = [
  [1340, 1500, null, 10000, 1340, 0, null],
  [1840, 1500, null, 10000, 1500, 340, 'allowance'],
  [1530, 1500, null, 10000, 1480, 50, 'allowance'], // a 30-cent card part is raised to 50
  [40, 0, null, 10000, 0, 40, 'allowance'],
  [40, 30, null, 10000, 0, 40, 'allowance'],
  [2000, 1500, 900, 10000, 900, 1100, 'department'],
  [2000, 1500, 900, 500, 500, 1500, 'credit'],
  [2000, 1500, 1500, 10000, 1500, 500, 'allowance'], // a tie: allowance, then department, then credit
  [2000, 1500, null, 0, 0, 2000, 'credit'],
  // Beyond the spec's rows.
  [2000, 1500, 500, 500, 500, 1500, 'department'],
  [1500, 1500, 1500, 1500, 1500, 0, null], // exactly enough
  [2000, 1500, -300, -20, 0, 2000, 'department'], // over budget already
  [1550, 1500, null, 10000, 1500, 50, 'allowance'],
  [0, 1500, null, 10000, 0, 0, null],
];

/** 10-11 */
export const WHOLE_BILL_CASES: ReadonlyArray<[number, number | null, number, 'corporate_department_budget' | 'corporate_credit_limit' | null]> = [
  [5000, 4000, 9000, 'corporate_department_budget'],
  [5000, null, 4999, 'corporate_credit_limit'],
  [5000, 4000, 100, 'corporate_department_budget'],
  [5000, 5000, 5000, null],
  [5000, null, 5000, null],
];

/** 12: 1200 spent on 2027-01-05; an allowance, a day → left. */
export const SPENT_BY_DAY = [{ day: '2027-01-05', amountCents: 1200 }];
export const ALLOWANCE_CASES: ReadonlyArray<[number, string, number]> = [
  [1500, '2027-01-05', 300],
  [1500, '2027-01-06', 1500],
  [1000, '2027-01-05', 0], // the allowance was lowered after the order
];

/** A month as the database may write it, in either form; a budget, a day → left. */
export const SPENT_BY_MONTH = [{ month: '2027-01', amountCents: 15000 }, { month: '2027-02-01', amountCents: 2000 }];
export const DEPT_CASES: ReadonlyArray<[number | null, string, number | null]> = [
  [20000, '2027-01-31', 5000],
  [20000, '2027-02-01', 18000],
  [20000, '2027-03-01', 20000],
  [10000, '2027-01-02', 0],
  [null, '2027-01-02', null],
];

/** 13-14 */
export const PERIOD_CASES: ReadonlyArray<[Cadence, string, string, string]> = [
  ['monthly', '2027-02-14', '2027-02-01', '2027-02-28'],
  ['monthly', '2028-02-14', '2028-02-01', '2028-02-29'],
  ['monthly', '2026-12-31', '2026-12-01', '2026-12-31'],
  ['weekly', '2027-01-03', '2026-12-28', '2027-01-03'],
  ['weekly', '2026-12-28', '2026-12-28', '2027-01-03'],
];

/** 15 */
export const LOCAL_DAY_CASES: ReadonlyArray<[string, string, string]> = [
  ['2027-01-01T04:30:00Z', NY, '2026-12-31'],
  ['2027-01-01T04:30:00Z', LA, '2026-12-31'],
  ['2027-01-01T05:30:00Z', NY, '2027-01-01'],
  ['2027-01-01T05:00:00.500Z', NY, '2027-01-01'],
];

/** 16-18 */
export const DROP_SLOT_CASES: ReadonlyArray<{ name: string; times: DropTimes; from: string; leadMin: number; days: number; expect: string[] }> = [
  {
    name: 'today and a week from today, over the spring change',
    times: { '1': ['11:45'] },
    from: '2027-03-08T14:00:00Z', // Mon 09:00 EST
    leadMin: 30,
    days: 7,
    expect: ['2027-03-08T16:45:00.000Z', '2027-03-15T15:45:00.000Z'],
  },
  { name: 'inside the lead time', times: { '1': ['11:45'] }, from: '2027-03-08T16:30:00Z', leadMin: 30, days: 7, expect: ['2027-03-15T15:45:00.000Z'] },
  { name: 'exactly the lead time ahead', times: { '1': ['11:45'] }, from: '2027-03-08T16:15:00Z', leadMin: 30, days: 0, expect: ['2027-03-08T16:45:00.000Z'] },
  { name: 'a time that happens twice is its first, daylight time', times: { '7': ['01:30'] }, from: '2027-11-05T12:00:00Z', leadMin: 0, days: 6, expect: ['2027-11-07T05:30:00.000Z'] },
  { name: 'a time the clocks skip is no slot', times: { '7': ['02:30', '03:30'] }, from: '2027-03-12T12:00:00Z', leadMin: 0, days: 6, expect: ['2027-03-14T07:30:00.000Z'] },
  { name: 'in order, whatever order they are stored in', times: { '2': ['12:00', '11:00'], '1': ['12:00'] }, from: '2027-06-07T12:00:00Z', leadMin: 0, days: 1, expect: ['2027-06-07T16:00:00.000Z', '2027-06-08T15:00:00.000Z', '2027-06-08T16:00:00.000Z'] },
  { name: 'no times', times: {}, from: '2027-06-07T12:00:00Z', leadMin: 0, days: 7, expect: [] },
];

/** 19: Monday 11:45 and Sunday 01:30 in New York. */
export const DROP_TIMES: DropTimes = { '1': ['11:45'], '7': ['01:30'] };
export const IS_DROP_TIME_CASES: ReadonlyArray<[string, boolean]> = [
  ['2027-03-08T16:45:00Z', true],
  ['2027-03-08T16:46:00Z', false],
  ['2027-03-09T16:45:00Z', false], // Tuesday
  ['2027-03-15T15:45:00Z', true], // after the change
  ['2027-03-15T16:45:00Z', false],
  ['2027-11-07T05:30:00Z', true],
];

/** 20 */
export const DROP_TIMES_VALID_CASES: ReadonlyArray<[unknown, boolean]> = [
  [{ '8': ['11:00'] }, false],
  [{ '1': ['24:00'] }, false],
  [{ '1': ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00'] }, false],
  [{ '1': ['11:00', '11:00'] }, false],
  [{ '1': ['9:00'] }, false],
  [{ '1': '11:00' }, false],
  [{ '1': [1100] }, false],
  [[], false],
  [null, false],
  ['11:00', false],
  [{}, true],
  [{ '1': [], '7': ['00:00', '23:59'] }, true],
  [{ '3': ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00'] }, true],
];

export const INVOICE: TickInvoice = {
  id: 'i1',
  status: 'open',
  dueDate: '2027-02-15',
  issuedDay: '2027-01-31',
  balanceCents: 5000,
  reminders: [],
  timezone: NY,
};
export const ACCOUNT: TickAccount = {
  id: 'a1',
  cadence: 'monthly',
  netTermsDays: 15,
  graceDays: 0,
  blockedReason: null,
  unblockedUntilMs: null,
  branches: [],
  invoices: [],
};
/** The tick's hour (13:05 UTC) on a day. */
export const tickAt = (day: string) => Date.parse(`${day}T13:05:00Z`);

/** 21-23: cadence, the oldest day not invoiced, today → the invoice, or none. */
export const ISSUE_CASES: ReadonlyArray<[Cadence, string | null, string, { periodEnd: string; latestEnd: string; dueDate: string } | null]> = [
  ['monthly', '2027-01-20', '2027-02-01', { periodEnd: '2027-01-31', latestEnd: '2027-01-31', dueDate: '2027-02-16' }],
  ['monthly', '2027-02-03', '2027-02-10', null],
  ['monthly', '2026-11-05', '2027-02-01', { periodEnd: '2026-11-30', latestEnd: '2027-01-31', dueDate: '2027-02-16' }],
  ['monthly', '2027-01-20', '2027-01-31', null], // the last day is not over
  ['weekly', '2027-01-02', '2027-01-04', { periodEnd: '2027-01-03', latestEnd: '2027-01-03', dueDate: '2027-01-19' }],
  ['monthly', null, '2027-02-01', null],
];

/** 24-27 */
export const REMINDER_CASES: ReadonlyArray<[Partial<TickInvoice>, string, ReminderKind | null]> = [
  [{}, '2027-02-11', null],
  [{}, '2027-02-12', 'before_due'],
  [{}, '2027-02-15', 'due_today'],
  [{}, '2027-02-16', 'overdue_1'],
  [{}, '2027-02-22', 'overdue_7'],
  // Net 0: the invoice email itself is the reminder.
  [{ issuedDay: '2027-02-01', dueDate: '2027-02-01' }, '2027-02-01', null],
  [{ reminders: ['before_due'] }, '2027-02-13', null],
  [{}, '2027-02-23', 'overdue_7'],
  [{ reminders: ['overdue_7'] }, '2027-02-24', null], // overdue_1 was missed and stays unsent
  [{ issuedDay: '2027-02-12' }, '2027-02-13', null], // issued inside the 3 days
  [{ reminders: ['before_due'] }, '2027-02-15', 'due_today'],
];

/** 28-32 */
export const BLOCK_CASES: ReadonlyArray<{ name: string; account: Partial<TickAccount>; today: string; expect: 'set' | 'clear' | 'keep' }> = [
  { name: 'a day late, no grace', account: { invoices: [INVOICE] }, today: '2027-02-16', expect: 'set' },
  { name: 'due today', account: { invoices: [INVOICE] }, today: '2027-02-15', expect: 'keep' },
  { name: 'inside the grace days', account: { graceDays: 5, invoices: [INVOICE] }, today: '2027-02-19', expect: 'keep' },
  { name: 'the last grace day', account: { graceDays: 5, invoices: [INVOICE] }, today: '2027-02-20', expect: 'keep' },
  { name: 'after the grace days', account: { graceDays: 5, invoices: [INVOICE] }, today: '2027-02-21', expect: 'set' },
  { name: 'on hold, the invoice paid', account: { blockedReason: 'overdue' }, today: '2027-02-16', expect: 'clear' },
  { name: 'on hold, still late', account: { blockedReason: 'overdue', invoices: [INVOICE] }, today: '2027-02-16', expect: 'keep' },
  { name: 'lifted by staff until tomorrow', account: { unblockedUntilMs: tickAt('2027-02-17'), invoices: [INVOICE] }, today: '2027-02-16', expect: 'keep' },
  { name: 'lifted until yesterday', account: { unblockedUntilMs: tickAt('2027-02-15'), invoices: [INVOICE] }, today: '2027-02-16', expect: 'set' },
  { name: 'held by staff, late', account: { blockedReason: 'manual', invoices: [INVOICE] }, today: '2027-02-16', expect: 'keep' },
  { name: 'held by staff, nothing late', account: { blockedReason: 'manual' }, today: '2027-02-16', expect: 'keep' },
  { name: 'nothing left to pay', account: { invoices: [{ ...INVOICE, balanceCents: 0 }] }, today: '2027-02-16', expect: 'keep' },
];

/** 33 */
export const AGING_CASES: ReadonlyArray<{ today: string; invoices: { dueDate: string; balanceCents: number }[]; expect: [number, number, number, number, number] }> = [
  {
    today: '2027-06-10',
    invoices: [
      { dueDate: '2027-06-11', balanceCents: 100 },
      { dueDate: '2027-05-31', balanceCents: 200 },
      { dueDate: '2027-04-26', balanceCents: 300 },
      { dueDate: '2027-03-02', balanceCents: 400 },
    ],
    expect: [100, 200, 300, 0, 400],
  },
  {
    // Due today is not late; 30, 60 and 90 days are the last of their columns.
    today: '2027-06-10',
    invoices: [
      { dueDate: '2027-06-10', balanceCents: 1 },
      { dueDate: '2027-06-09', balanceCents: 2 },
      { dueDate: '2027-05-11', balanceCents: 4 },
      { dueDate: '2027-05-10', balanceCents: 8 },
      { dueDate: '2027-04-11', balanceCents: 16 },
      { dueDate: '2027-04-10', balanceCents: 32 },
      { dueDate: '2027-03-12', balanceCents: 64 },
      { dueDate: '2027-03-11', balanceCents: 128 },
    ],
    expect: [1, 6, 24, 96, 128],
  },
  { today: '2027-06-10', invoices: [], expect: [0, 0, 0, 0, 0] },
];

/** 34: 07:00 UTC on 1 February is still January in Los Angeles, so only the New York branch bills. */
export const PLAN_CASE: { nowMs: number; accounts: TickAccount[]; expect: TickPlan } = {
  nowMs: Date.parse('2027-02-01T07:00:00Z'),
  accounts: [
    {
      ...ACCOUNT,
      branches: [
        { branchId: 'ny', timezone: NY, oldestUninvoiced: '2027-01-20' },
        { branchId: 'la', timezone: LA, oldestUninvoiced: '2027-01-20' },
      ],
      invoices: [{ ...INVOICE, dueDate: '2027-01-31', issuedDay: '2027-01-16' }],
    },
    { ...ACCOUNT, id: 'a2', blockedReason: 'manual' },
  ],
  expect: {
    issue: [{ accountId: 'a1', branchId: 'ny', periodEnd: '2027-01-31', latestEnd: '2027-01-31', dueDate: '2027-02-16' }],
    overdue: ['i1'],
    remind: [{ invoiceId: 'i1', kind: 'overdue_1' }],
    block: [{ accountId: 'a1', reason: 'overdue' }],
  },
};
