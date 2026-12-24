// The rows catering-math.ts and its web copy (packages/shared/src/utils/catering.ts) are both run through:
// here by ./catering-math.test.ts (Deno), there by catering-edge.test.ts (Vitest). Data only, plus types.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import type { CateringSettings, PlannedInstallment, QuoteTotals, SellUnit } from './catering-math.ts';

/** §2.6's defaults; private.catering_settings('{}') answers the same (supabase/tests/catering.sql, check 1). */
export const DEFAULT_SETTINGS: CateringSettings = {
  requireQuote: false,
  minLeadHours: 24,
  maxDaysAhead: 180,
  depositPercent: 25,
  balanceDays: 3,
  quoteDays: 7,
  refundTiers: [
    { minDays: 7, percent: 100 },
    { minDays: 3, percent: 50 },
    { minDays: 0, percent: 0 },
  ],
  deductionPercent: 0,
  serviceChargePercent: 0,
  serviceChargeTaxed: true,
  maxEventsPerDay: 0,
  prepMinutes: 60,
};

/** Whole-number settings: key, name, lowest, highest. One past either end, a fraction or a string is the default. */
export const SETTING_RANGES: ReadonlyArray<readonly [key: string, name: keyof CateringSettings, lo: number, hi: number]> = [
  ['catering_min_lead_hours', 'minLeadHours', 1, 720],
  ['catering_max_days_ahead', 'maxDaysAhead', 7, 365],
  ['catering_deposit_percent', 'depositPercent', 0, 100],
  ['catering_balance_days', 'balanceDays', 0, 30],
  ['catering_quote_days', 'quoteDays', 1, 30],
  ['catering_max_events_per_day', 'maxEventsPerDay', 0, 50],
  ['catering_prep_minutes', 'prepMinutes', 0, 10080],
];

const tier = (min_days: unknown, percent: unknown) => ({ min_days, percent });

export const SETTINGS_CASES: ReadonlyArray<{ name: string; settings: unknown; expect: Partial<CateringSettings> }> = [
  { name: 'nothing set', settings: {}, expect: {} },
  { name: 'no settings at all', settings: null, expect: {} },
  { name: 'not an object', settings: 'catering', expect: {} },
  { name: 'the switches', settings: { catering_require_quote: true, catering_service_charge_taxed: false }, expect: { requireQuote: true, serviceChargeTaxed: false } },
  { name: 'only the booleans themselves count', settings: { catering_require_quote: 'true', catering_service_charge_taxed: 0 }, expect: {} },
  { name: 'percents may have a fraction', settings: { catering_service_charge_percent: 18.5, catering_processing_deduction_percent: 2.9 }, expect: { serviceChargePercent: 18.5, deductionPercent: 2.9 } },
  { name: 'percents at their ends', settings: { catering_service_charge_percent: 30, catering_processing_deduction_percent: 10 }, expect: { serviceChargePercent: 30, deductionPercent: 10 } },
  { name: 'percents past their ends', settings: { catering_service_charge_percent: 30.5, catering_processing_deduction_percent: -1 }, expect: {} },
  { name: 'not a number', settings: { catering_service_charge_percent: Number.NaN, catering_deposit_percent: Infinity }, expect: {} },
  {
    name: 'tiers come back highest day first',
    settings: { catering_refund_tiers: [tier(0, 10), tier(14, 90)] },
    expect: { refundTiers: [{ minDays: 14, percent: 90 }, { minDays: 0, percent: 10 }] },
  },
  { name: 'one tier, for any day', settings: { catering_refund_tiers: [tier(0, 0)] }, expect: { refundTiers: [{ minDays: 0, percent: 0 }] } },
  { name: 'tiers without a day 0', settings: { catering_refund_tiers: [tier(5, 80)] }, expect: {} },
  { name: 'no tiers', settings: { catering_refund_tiers: [] }, expect: {} },
  { name: 'six tiers', settings: { catering_refund_tiers: [0, 1, 2, 3, 4, 5].map((d) => tier(d, 10)) }, expect: {} },
  { name: 'a tier over 100%', settings: { catering_refund_tiers: [tier(7, 101), tier(0, 0)] }, expect: {} },
  { name: 'a tier with half a day', settings: { catering_refund_tiers: [tier(2.5, 50), tier(0, 0)] }, expect: {} },
  { name: 'a tier that is not one', settings: { catering_refund_tiers: [null, tier(0, 0)] }, expect: {} },
];

const line = (line_total: number, quantity = 1, serves: number | null = null) => ({ line_total, quantity, serves });
const plain = { taxRate: 0, discount: 0, deliveryFee: 0, serviceChargePercent: 0, serviceChargeTaxed: true };

export const QUOTE_TOTALS_CASES: ReadonlyArray<{
  name: string;
  lines: ReturnType<typeof line>[];
  options: typeof plain;
  expect: Pick<QuoteTotals, 'subtotal' | 'discount' | 'service_charge' | 'delivery_fee' | 'tax' | 'total' | 'serves_total'>;
}> = [
  {
    name: '8.875% of $20.00 is $1.78, not the $1.77 a float gives',
    lines: [line(20)],
    options: { ...plain, taxRate: 0.08875 },
    expect: { subtotal: 20, discount: 0, service_charge: 0, delivery_fee: 0, tax: 1.78, total: 21.78, serves_total: null },
  },
  {
    name: '10% service on $10.05 is $1.01',
    lines: [line(10.05)],
    options: { ...plain, serviceChargePercent: 10 },
    expect: { subtotal: 10.05, discount: 0, service_charge: 1.01, delivery_fee: 0, tax: 0, total: 11.06, serves_total: null },
  },
  {
    name: 'the dry run\'s quote: a taxed service charge',
    lines: [line(200, 4, 10), line(25)],
    options: { ...plain, taxRate: 0.0701, serviceChargePercent: 10 },
    expect: { subtotal: 225, discount: 0, service_charge: 22.5, delivery_fee: 0, tax: 17.35, total: 264.85, serves_total: 40 },
  },
  {
    name: 'the same with the service charge untaxed',
    lines: [line(200, 4, 10), line(25)],
    options: { ...plain, taxRate: 0.0701, serviceChargePercent: 10, serviceChargeTaxed: false },
    expect: { subtotal: 225, discount: 0, service_charge: 22.5, delivery_fee: 0, tax: 15.77, total: 263.27, serves_total: 40 },
  },
  {
    name: 'the discount comes off before the service charge and the tax',
    lines: [line(100)],
    options: { ...plain, taxRate: 0.08875, discount: 10, serviceChargePercent: 18.5 },
    expect: { subtotal: 100, discount: 10, service_charge: 16.65, delivery_fee: 0, tax: 9.47, total: 116.12, serves_total: null },
  },
  {
    name: 'a discount over the food takes the food, not the delivery',
    lines: [line(20)],
    options: { taxRate: 0.08875, discount: 50, deliveryFee: 5.5, serviceChargePercent: 10, serviceChargeTaxed: true },
    expect: { subtotal: 20, discount: 20, service_charge: 0, delivery_fee: 5.5, tax: 0, total: 5.5, serves_total: null },
  },
  {
    name: 'a negative discount is none',
    lines: [line(20)],
    options: { ...plain, discount: -5 },
    expect: { subtotal: 20, discount: 0, service_charge: 0, delivery_fee: 0, tax: 0, total: 20, serves_total: null },
  },
  {
    name: 'delivery is not taxed',
    lines: [line(100)],
    options: { ...plain, taxRate: 0.0725, deliveryFee: 12.34 },
    expect: { subtotal: 100, discount: 0, service_charge: 0, delivery_fee: 12.34, tax: 7.25, total: 119.59, serves_total: null },
  },
  {
    name: '0.10 + 0.20 is 0.30',
    lines: [line(0.1), line(0.2)],
    options: plain,
    expect: { subtotal: 0.3, discount: 0, service_charge: 0, delivery_fee: 0, tax: 0, total: 0.3, serves_total: null },
  },
  {
    name: 'people fed: only the lines that say',
    lines: [line(10, 2, 10), line(10, 3, 20), line(10, 7)],
    options: plain,
    expect: { subtotal: 30, discount: 0, service_charge: 0, delivery_fee: 0, tax: 0, total: 30, serves_total: 80 },
  },
];

export const TIP_LIMIT_CASES: ReadonlyArray<readonly [subtotal: number, limit: number]> = [
  [0, 0],
  [0.05, 0.02],
  [225, 67.5],
  [10.05, 3.02],
  [19.99, 6],
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const NOW_MS = Date.UTC(2026, 11, 28, 18, 0, 0);
const at = (ms: number) => new Date(NOW_MS + ms).toISOString();

const PLAN = { totalCents: 26485, depositPercent: 25, balanceDays: 3, eventAtMs: NOW_MS + 10 * DAY, nowMs: NOW_MS, cardReady: true, autoCard: false };
const charge = (amount: number): PlannedInstallment[] => [
  { seq: 1, kind: 'charge', amount, due_at: at(HOUR), collect: 'link', blocks_release: true },
];
const twoParts = (deposit: number, balance: number, balanceDue = at(7 * DAY), collect: PlannedInstallment['collect'] = 'link'): PlannedInstallment[] => [
  { seq: 1, kind: 'deposit', amount: deposit, due_at: at(HOUR), collect: 'link', blocks_release: true },
  { seq: 2, kind: 'balance', amount: balance, due_at: balanceDue, collect, blocks_release: false },
];

export const INSTALLMENT_CASES: ReadonlyArray<{ name: string; input: typeof PLAN; expect: PlannedInstallment[] }> = [
  { name: 'a deposit now, the balance by link 3 days before', input: PLAN, expect: twoParts(66.21, 198.64) },
  { name: 'the balance on the saved card', input: { ...PLAN, autoCard: true }, expect: twoParts(66.21, 198.64, undefined, 'auto_card') },
  { name: 'no card payments: at the event', input: { ...PLAN, cardReady: false, autoCard: true }, expect: [] },
  { name: 'no deposit: the whole on the balance day, never a card nobody saved', input: { ...PLAN, depositPercent: 0, autoCard: true }, expect: [{ seq: 1, kind: 'balance', amount: 264.85, due_at: at(7 * DAY), collect: 'link', blocks_release: false }] },
  { name: 'a 100% deposit is one charge', input: { ...PLAN, depositPercent: 100 }, expect: charge(264.85) },
  { name: 'the balance day has come: one charge', input: { ...PLAN, eventAtMs: NOW_MS + 2 * DAY }, expect: charge(264.85) },
  { name: 'the balance would be due with the deposit', input: { ...PLAN, eventAtMs: NOW_MS + 3 * DAY + HOUR }, expect: charge(264.85) },
  { name: 'a millisecond later it is two parts', input: { ...PLAN, eventAtMs: NOW_MS + 3 * DAY + HOUR + 1 }, expect: twoParts(66.21, 198.64, at(HOUR + 1)) },
  { name: 'no deposit inside the balance window: one charge', input: { ...PLAN, depositPercent: 0, eventAtMs: NOW_MS + DAY }, expect: charge(264.85) },
  { name: 'the balance on the day itself', input: { ...PLAN, balanceDays: 0 }, expect: twoParts(66.21, 198.64, at(10 * DAY)) },
  { name: 'a deposit under 50 cents', input: { ...PLAN, totalCents: 196 }, expect: charge(1.96) },
  { name: 'a deposit of 49.5 cents is 50', input: { ...PLAN, totalCents: 198 }, expect: twoParts(0.5, 1.48) },
  { name: 'a balance under 50 cents', input: { ...PLAN, totalCents: 480, depositPercent: 90 }, expect: charge(4.8) },
  { name: 'exactly the smallest charge', input: { ...PLAN, totalCents: 50 }, expect: charge(0.5) },
  { name: 'a total no card can take', input: { ...PLAN, totalCents: 49 }, expect: [] },
  { name: 'nothing to pay', input: { ...PLAN, totalCents: 0 }, expect: [] },
];

export const REFUND_SUGGESTION_CASES: ReadonlyArray<{
  name: string;
  input: { percent: number; deductionPercent: number; depositPaidCents: number; otherPaidCents: number };
  expect: number;
}> = [
  { name: '7 days or more: the deposit back', input: { percent: 100, deductionPercent: 0, depositPaidCents: 25000, otherPaidCents: 0 }, expect: 25000 },
  { name: '3-7 days: half', input: { percent: 50, deductionPercent: 0, depositPaidCents: 25000, otherPaidCents: 0 }, expect: 12500 },
  { name: 'half, less 3% for processing', input: { percent: 50, deductionPercent: 3, depositPaidCents: 25000, otherPaidCents: 0 }, expect: 12125 },
  { name: 'half a cent goes to the customer, the deduction to a whole one', input: { percent: 50, deductionPercent: 2.9, depositPaidCents: 6621, otherPaidCents: 0 }, expect: 3215 },
  { name: 'a balance paid early comes back in full', input: { percent: 50, deductionPercent: 3, depositPaidCents: 25000, otherPaidCents: 75000 }, expect: 87125 },
  { name: 'under 3 days: nothing, the early balance included', input: { percent: 0, deductionPercent: 0, depositPaidCents: 25000, otherPaidCents: 75000 }, expect: 0 },
  { name: 'the restaurant cancels: everything', input: { percent: 100, deductionPercent: 0, depositPaidCents: 25000, otherPaidCents: 75000 }, expect: 100000 },
  { name: 'nothing paid', input: { percent: 100, deductionPercent: 3, depositPaidCents: 0, otherPaidCents: 0 }, expect: 0 },
];

const DEPOSIT = { id: 'deposit', refundableCents: 6621, createdAt: '2026-12-01T10:00:00.123456+00:00' };
const BALANCE = { id: 'balance', refundableCents: 19864, createdAt: '2026-12-20T10:00:00+00:00' };

export const SPLIT_REFUND_CASES: ReadonlyArray<{
  name: string;
  payments: { id: string; refundableCents: number; createdAt: string }[];
  cents: number;
  expect: { id: string; cents: number }[];
}> = [
  { name: 'the newest payment first', payments: [DEPOSIT, BALANCE], cents: 5000, expect: [{ id: 'balance', cents: 5000 }] },
  { name: 'then the one before it', payments: [DEPOSIT, BALANCE], cents: 26000, expect: [{ id: 'balance', cents: 19864 }, { id: 'deposit', cents: 6136 }] },
  { name: 'everything', payments: [BALANCE, DEPOSIT], cents: 26485, expect: [{ id: 'balance', cents: 19864 }, { id: 'deposit', cents: 6621 }] },
  { name: 'more than there is', payments: [DEPOSIT, BALANCE], cents: 99999, expect: [{ id: 'balance', cents: 19864 }, { id: 'deposit', cents: 6621 }] },
  { name: 'a 20-cent end is made 50 from the part before it', payments: [DEPOSIT, BALANCE], cents: 19884, expect: [{ id: 'balance', cents: 19834 }, { id: 'deposit', cents: 50 }] },
  { name: 'unless that part would fall under 50 itself', payments: [DEPOSIT, { ...BALANCE, refundableCents: 60 }], cents: 80, expect: [{ id: 'balance', cents: 60 }, { id: 'deposit', cents: 20 }] },
  { name: 'a payment with cents left is used last', payments: [DEPOSIT, { ...BALANCE, refundableCents: 30 }], cents: 6651, expect: [{ id: 'deposit', cents: 6621 }, { id: 'balance', cents: 30 }] },
  { name: 'and not at all when the rest is enough', payments: [DEPOSIT, { ...BALANCE, refundableCents: 30 }], cents: 1000, expect: [{ id: 'deposit', cents: 1000 }] },
  { name: 'a small refund is one part', payments: [DEPOSIT, BALANCE], cents: 30, expect: [{ id: 'balance', cents: 30 }] },
  { name: 'a payment already given back is left out', payments: [DEPOSIT, { ...BALANCE, refundableCents: 0 }], cents: 500, expect: [{ id: 'deposit', cents: 500 }] },
  { name: 'nothing to give', payments: [DEPOSIT, BALANCE], cents: 0, expect: [] },
  { name: 'nothing to give it from', payments: [], cents: 500, expect: [] },
];

export const SUGGEST_QUANTITY_CASES: ReadonlyArray<{
  name: string;
  item: { sell_unit: SellUnit; serves: number | null; min_qty: number };
  guests: number;
  sizeServes?: number | null;
  expect: number | null;
}> = [
  { name: 'per person: one each', item: { sell_unit: 'per_person', serves: null, min_qty: 1 }, guests: 40, expect: 40 },
  { name: 'per person, under the minimum', item: { sell_unit: 'per_person', serves: null, min_qty: 50 }, guests: 40, expect: 50 },
  { name: 'trays for 10, 45 guests', item: { sell_unit: 'tray', serves: 10, min_qty: 1 }, guests: 45, expect: 5 },
  { name: 'an exact fit', item: { sell_unit: 'tray', serves: 10, min_qty: 1 }, guests: 40, expect: 4 },
  { name: 'the minimum wins', item: { sell_unit: 'box', serves: 10, min_qty: 6 }, guests: 45, expect: 6 },
  { name: 'the chosen size feeds more', item: { sell_unit: 'tray', serves: 10, min_qty: 1 }, guests: 45, sizeServes: 20, expect: 3 },
  { name: 'a size that does not say', item: { sell_unit: 'tray', serves: 10, min_qty: 1 }, guests: 45, sizeServes: null, expect: 5 },
  { name: 'only the size says', item: { sell_unit: 'set', serves: null, min_qty: 1 }, guests: 45, sizeServes: 15, expect: 3 },
  { name: 'nobody says', item: { sell_unit: 'item', serves: null, min_qty: 2 }, guests: 45, expect: null },
];
