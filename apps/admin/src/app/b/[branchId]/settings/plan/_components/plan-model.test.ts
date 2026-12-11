import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import {
  DENIED_ENTITLEMENTS,
  NOTHING_PAID,
  type BillingPaidState,
  type BillingProduct,
  type Entitlements,
  type PackageSelection,
} from '@favornoms/shared';
import {
  MAX_SEATS,
  activatesFree,
  addCalendarMonth,
  appliedMonthly,
  branchRows,
  canQuote,
  seatsOnSale,
  carriedQuote,
  carriedQuoteKey,
  carriesMonthlyDiscount,
  discountCoversMonth,
  fallbackOverview,
  isDirty,
  minimumSeats,
  monthlyQuote,
  needsCarriedQuote,
  netOneTime,
  normalizeSelection,
  openingSelection,
  planTotals,
  priceOf,
  sameSelection,
  selectionFromRequest,
  selectionKey,
  submittableCode,
  summaryFacts,
  withSeats,
  type PlanBranch,
} from './plan-model';

// The owner's own examples, from docs/PACKAGING-2026-10-24.md §1:
//
//   1 branch      $199 once, then  $49 / month
//   2 branches    $288 once, then  $98 / month
//   3 branches    $377 once, then $147 / month
//   one more branch for a restaurant that already paid: $89 once
//
// Every feature is in the plan, delivery included, so nothing here is priced per feature.
// Every number below comes from this catalog, never from the code under test — a price
// hardcoded in a component is exactly what rule 1 of the packaging doc forbids.

const product = (over: Partial<BillingProduct> & { code: string }): BillingProduct => ({
  name: over.code,
  kind: 'addon',
  monthly_price: 0,
  one_time_price: 0,
  included_seats: 0,
  seats_per_unit: 0,
  trial_days: 0,
  is_quantity: false,
  features: {},
  stripe_price_id: null,
  is_active: true,
  sort_order: 0,
  description: null,
  ...over,
});

/** What listBillingProducts returns since 2026-10-24: the active products only (§4.1). */
const CATALOG: BillingProduct[] = [
  product({
    code: 'base',
    name: 'FavorNoms Plan',
    kind: 'plan',
    monthly_price: 49,
    one_time_price: 199,
    included_seats: 1,
    features: { card_payment: true, delivery: true },
  }),
  product({
    code: 'extra_branch',
    name: 'Additional branch',
    monthly_price: 49,
    one_time_price: 89,
    seats_per_unit: 1,
    is_quantity: true,
  }),
  product({
    code: 'trial',
    name: 'Free trial',
    kind: 'plan',
    trial_days: 14,
    included_seats: 1,
    features: { card_payment: true, delivery: true },
  }),
];

/**
 * The same catalog with the withdrawn delivery row still in it at its old prices, as a read of
 * every product (the platform console's) or a stale cache would return it. It must change
 * nothing on the bill.
 */
const WITH_OLD_DELIVERY: BillingProduct[] = [
  ...CATALOG,
  product({
    code: 'delivery',
    name: 'Delivery',
    monthly_price: 30,
    one_time_price: 59,
    is_quantity: true,
    features: { delivery: true },
  }),
];

const BRANCH_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const BRANCH_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const BRANCH_C = 'cccccccc-0000-4000-8000-000000000003';

const branch = (id: string, name: string): PlanBranch => ({ id, name });

const TWO_BRANCHES = [branch(BRANCH_A, 'Food Thai Thai'), branch(BRANCH_B, 'Riverside')];
const THREE_BRANCHES = [...TWO_BRANCHES, branch(BRANCH_C, 'Old Town')];

const sel = (over: Partial<PackageSelection> = {}): PackageSelection => ({
  planCode: 'base',
  branchSeats: 1,
  ...over,
});

const paidState = (over: Partial<BillingPaidState> = {}): BillingPaidState => ({
  ...NOTHING_PAID,
  ...over,
});

// The page's clock for the monthly-discount cases: 2026-12-12, the day the feature was written.
const NOW = Date.parse('2026-12-12T12:00:00Z');

const ent = (over: Partial<Entitlements> = {}): Entitlements => ({
  ...DENIED_ENTITLEMENTS,
  restaurantId: 'r1',
  planCode: 'base',
  status: 'active',
  entitled: true,
  branchSeats: 1,
  branchesUsed: 1,
  ...over,
});

describe('the monthly bill', () => {
  it('is $49 for one branch', () => {
    expect(planTotals(sel(), CATALOG, [TWO_BRANCHES[0]!], NOTHING_PAID).monthlyTotal).toBe(49);
  });

  it('is $98 for two branches, $49 each', () => {
    const totals = planTotals(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES, NOTHING_PAID);
    expect(totals.monthlyTotal).toBe(98);
    expect(totals.perBranch).toEqual([
      { branchId: BRANCH_A, name: 'Food Thai Thai', monthly: 49 },
      { branchId: BRANCH_B, name: 'Riverside', monthly: 49 },
    ]);
  });

  it('is $147 for three branches', () => {
    expect(
      planTotals(sel({ branchSeats: 3 }), CATALOG, THREE_BRANCHES, NOTHING_PAID).monthlyTotal,
    ).toBe(147);
  });

  // The seat floor keeps the seats at or above the branches on screen, so the itemised
  // lines are the whole bill. A page whose arithmetic does not add up is exactly the
  // confusion the owner asked us to remove.
  it('adds up: the per-branch lines plus the unused seats ARE the total', () => {
    for (const [seats, branches] of [
      [1, [TWO_BRANCHES[0]!]],
      [2, TWO_BRANCHES],
      [3, THREE_BRANCHES],
      [5, TWO_BRANCHES],
    ] as Array<[number, PlanBranch[]]>) {
      const totals = planTotals(sel({ branchSeats: seats }), CATALOG, branches, NOTHING_PAID);
      const shown =
        totals.perBranch.reduce((sum, l) => sum + l.monthly, 0) +
        totals.unusedSeats * totals.seatMonthly;
      expect(shown).toBe(totals.monthlyTotal);
      expect(totals.monthlyTotal).toBe(49 * seats);
    }
  });

  it('counts a seat bought ahead of its branch', () => {
    const totals = planTotals(sel({ branchSeats: 3 }), CATALOG, TWO_BRANCHES, NOTHING_PAID);
    expect(totals.unusedSeats).toBe(1);
    expect(totals.seatMonthly).toBe(49);
    expect(totals.monthlyTotal).toBe(147);
  });

  it('stores the plan line and the additional branches, nothing else', () => {
    const lines = planTotals(sel({ branchSeats: 3 }), CATALOG, THREE_BRANCHES, NOTHING_PAID)
      .monthlyCatalogLines;
    expect(lines.map((l) => [l.code, l.qty, l.total])).toEqual([
      ['base', 1, 49],
      ['extra_branch', 2, 98],
    ]);
  });

  it('adds nothing for the withdrawn delivery product, even where a catalog still carries it', () => {
    for (const seats of [1, 2, 3]) {
      const branches = THREE_BRANCHES.slice(0, seats);
      const now = planTotals(sel({ branchSeats: seats }), CATALOG, branches, NOTHING_PAID);
      const stale = planTotals(sel({ branchSeats: seats }), WITH_OLD_DELIVERY, branches, NOTHING_PAID);
      expect(stale).toEqual(now);
      expect(stale.monthlyCatalogLines.some((l) => l.code === 'delivery')).toBe(false);
      expect(stale.oneTimeLines.some((l) => l.code === 'delivery')).toBe(false);
    }
  });
});

describe('what is paid once', () => {
  it('is $199 for a first purchase, the first branch included', () => {
    const totals = planTotals(sel(), CATALOG, [TWO_BRANCHES[0]!], NOTHING_PAID);
    expect(totals.oneTimeTotal).toBe(199);
    expect(totals.oneTimeLines.map((l) => l.code)).toEqual(['base']);
  });

  it('is $288 for two branches and $377 for three, bought at once', () => {
    expect(planTotals(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES, NOTHING_PAID).oneTimeTotal).toBe(288);
    const three = planTotals(sel({ branchSeats: 3 }), CATALOG, THREE_BRANCHES, NOTHING_PAID);
    expect(three.oneTimeTotal).toBe(377);
    expect(three.oneTimeLines.map((l) => [l.code, l.qty, l.total])).toEqual([
      ['base', 1, 199],
      ['extra_branch', 2, 178],
    ]);
  });

  it('is $89 to add a branch once the plan is paid', () => {
    const paid = paidState({ basePaid: true, seatsPaid: 1 });
    const totals = planTotals(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES, paid);
    expect(totals.oneTimeTotal).toBe(89);
    expect(totals.monthlyTotal).toBe(98);
  });

  it('charges nothing twice: branches already paid for cost nothing once', () => {
    const paid = paidState({ basePaid: true, seatsPaid: 2 });
    const totals = planTotals(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES, paid);
    expect(totals.oneTimeTotal).toBe(0);
    expect(totals.oneTimeLines).toEqual([]);
  });

  it('never mixes the two totals', () => {
    const totals = planTotals(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES, NOTHING_PAID);
    expect(totals.oneTimeTotal).toBe(199 + 89);
    expect(totals.monthlyTotal).toBe(98);
  });
});

describe('the branch rows', () => {
  it('lists every branch at the same monthly price, and nothing else', () => {
    // No switch, no unlock, no "drops to": the row is the branch and what it costs.
    expect(branchRows(sel({ branchSeats: 2 }), CATALOG, TWO_BRANCHES)).toEqual([
      { id: BRANCH_A, name: 'Food Thai Thai', monthly: 49 },
      { id: BRANCH_B, name: 'Riverside', monthly: 49 },
    ]);
  });

  it('bills a branch that switched delivery off like any other', () => {
    // get_billing_overview's branches carry deliveryOn. It is not a billing matter (§3).
    const fromOverview = [
      { id: BRANCH_A, name: 'Food Thai Thai', deliveryOn: true },
      { id: BRANCH_B, name: 'Riverside', deliveryOn: false },
    ];
    const rows = branchRows(sel({ branchSeats: 2 }), CATALOG, fromOverview);
    expect(rows.map((r) => r.monthly)).toEqual([49, 49]);
    expect(planTotals(sel({ branchSeats: 2 }), CATALOG, fromOverview, NOTHING_PAID).monthlyTotal).toBe(98);
  });

  it('never re-sells the setup to a paying restaurant when the overview could not be read', () => {
    const paying = ent({ branchSeats: 2, branchesUsed: 2, deliveryBranchIds: [BRANCH_A] });
    const { branches, paid } = fallbackOverview(paying, [
      { id: BRANCH_A, name: 'Food Thai Thai' },
      { id: BRANCH_B, name: 'Riverside' },
    ]);
    expect(paid).toEqual({ basePaid: true, seatsPaid: 2 });
    expect(branches).toEqual(TWO_BRANCHES);
    expect(planTotals(sel({ branchSeats: 2 }), CATALOG, branches, paid).oneTimeTotal).toBe(0);
  });

  it('prices a trial against nothing paid when the overview could not be read', () => {
    // A trial has bought nothing, so converting it costs the first-time setup — the same figure
    // private.billing_price_one_time will charge.
    const trialing = ent({ planCode: 'trial', status: 'trialing', deliveryBranchIds: [BRANCH_A] });
    const { branches, paid } = fallbackOverview(trialing, [{ id: BRANCH_A, name: 'Food Thai Thai' }]);
    expect(paid).toEqual(NOTHING_PAID);
    expect(branches).toEqual([TWO_BRANCHES[0]]);
    expect(planTotals(sel(), CATALOG, branches, paid).oneTimeTotal).toBe(199);
  });
});

describe('the selection', () => {
  it('never drops below the branches already open', () => {
    const minSeats = minimumSeats(ent({ branchesUsed: 2, branchSeats: 2 }), TWO_BRANCHES);
    expect(minSeats).toBe(2);
    expect(withSeats(sel({ branchSeats: 2 }), 1, minSeats).branchSeats).toBe(2);
    expect(withSeats(sel({ branchSeats: 2 }), 5, minSeats).branchSeats).toBe(5);
    expect(withSeats(sel(), 500, minSeats).branchSeats).toBe(MAX_SEATS);
    expect(normalizeSelection(sel({ branchSeats: 0 }), minSeats)).toEqual(sel({ branchSeats: 2 }));
  });

  it('keeps a restaurant with more branches than the stepper offers at its own branch count', () => {
    // The cap is a stepper limit, not a floor-breaker: a request below the branches in use is
    // refused by the server (plan_limit_exceeded), so the page must never produce one.
    expect(withSeats(sel(), MAX_SEATS + 20, MAX_SEATS + 5).branchSeats).toBe(MAX_SEATS + 5);
  });

  it('opens on the plan and the branches the restaurant pays for, and nothing else', () => {
    const opening = openingSelection({
      entitlements: ent({ branchSeats: 2, branchesUsed: 2, deliveryBranchIds: [BRANCH_A, BRANCH_B] }),
      minSeats: 2,
    });
    expect(opening).toEqual({ planCode: 'base', branchSeats: 2 });
  });

  it('opens a trial on the plan it would buy', () => {
    const opening = openingSelection({
      entitlements: ent({ planCode: 'trial', status: 'trialing', branchSeats: 1 }),
      minSeats: 1,
    });
    expect(opening).toEqual({ planCode: 'base', branchSeats: 1 });
  });

  it('treats a trialing restaurant as a change, so it can be confirmed', () => {
    const trialing = ent({ planCode: 'trial', status: 'trialing', deliveryBranchIds: [BRANCH_A] });
    expect(isDirty(sel(), trialing)).toBe(true);
  });

  // The delivering branches used to be part of the selection, compared against the server's
  // list: whenever the two disagreed, "Confirm package" stayed lit with nothing to confirm.
  it('treats an unchanged package as clean, whichever branches deliver', () => {
    for (const delivering of [[], [BRANCH_A], [BRANCH_A, BRANCH_B]]) {
      const current = ent({ branchSeats: 2, branchesUsed: 2, deliveryBranchIds: delivering });
      expect(isDirty(sel({ branchSeats: 2 }), current), delivering.join()).toBe(false);
    }
  });

  it('sees a change in the branch count', () => {
    expect(isDirty(sel({ branchSeats: 3 }), ent({ branchSeats: 2, branchesUsed: 2 }))).toBe(true);
  });

  it('compares two selections by the plan and the branch count', () => {
    expect(sameSelection(sel({ branchSeats: 2 }), sel({ branchSeats: 2 }))).toBe(true);
    expect(sameSelection(sel({ branchSeats: 2 }), sel({ branchSeats: 3 }))).toBe(false);
    expect(selectionKey(sel({ branchSeats: 2 }))).not.toBe(selectionKey(sel({ branchSeats: 3 })));
  });

  it('reads a queued request back as a selection, ignoring a legacy delivery list', () => {
    // A row filed before 2026-10-24 still names the branches it wanted delivery at.
    const legacy = { plan_code: 'base', branch_seats: 2, delivery_branch_ids: [BRANCH_A] };
    expect(selectionFromRequest(legacy)).toEqual({ planCode: 'base', branchSeats: 2 });
    expect(sameSelection(selectionFromRequest(legacy), sel({ branchSeats: 2 }))).toBe(true);
  });
});

describe('the discount code', () => {
  const selection = sel({ branchSeats: 2 });
  const applied = {
    code: 'LAUNCH50',
    label: 'Launch offer',
    amountOff: 50,
    netTotal: 238,
    key: selectionKey(selection),
  };

  it('shows the server’s number, not one of its own', () => {
    expect(netOneTime(selection, 288, applied)).toBe(238);
    expect(submittableCode(selection, applied)).toBe('LAUNCH50');
  });

  it('re-prices at list price when the package changes under it', () => {
    const changed = withSeats(selection, 3, 1);
    expect(netOneTime(changed, 377, applied)).toBe(377);
    expect(submittableCode(changed, applied)).toBeNull();
  });

  it('re-prices at list price when the code is cleared', () => {
    expect(netOneTime(selection, 288, null)).toBe(288);
    expect(submittableCode(selection, null)).toBeNull();
  });
});

describe('one calendar month later, as Postgres adds interval \'1 month\' in UTC', () => {
  it('keeps the day and the time of day', () => {
    expect(new Date(addCalendarMonth(Date.parse('2026-12-12T13:27:12.610Z'))).toISOString()).toBe(
      '2027-01-12T13:27:12.610Z',
    );
  });

  it('clamps to the last day of a shorter month, never spilling into the next', () => {
    expect(new Date(addCalendarMonth(Date.parse('2027-01-31T08:00:00Z'))).toISOString()).toBe('2027-02-28T08:00:00.000Z');
    expect(new Date(addCalendarMonth(Date.parse('2028-01-30T08:00:00Z'))).toISOString()).toBe('2028-02-29T08:00:00.000Z');
    expect(new Date(addCalendarMonth(Date.parse('2026-08-31T00:00:00Z'))).toISOString()).toBe('2026-09-30T00:00:00.000Z');
  });
});

describe('a running discount covers the month a request would start', () => {
  const NOW_ = Date.parse('2026-12-12T12:00:00Z');
  it('always, when it never ends', () => {
    expect(discountCoversMonth(null, NOW_)).toBe(true);
  });
  it('only when it ends at or after a month from now', () => {
    expect(discountCoversMonth('2027-01-12T12:00:00Z', NOW_)).toBe(true);
    expect(discountCoversMonth('2027-03-12T00:00:00Z', NOW_)).toBe(true);
    // Its last month: the next one is not covered, so it is not carried.
    expect(discountCoversMonth('2027-01-12T11:59:59Z', NOW_)).toBe(false);
    expect(discountCoversMonth('2026-12-20T00:00:00Z', NOW_)).toBe(false);
  });
  it('not when its end cannot be read', () => {
    expect(discountCoversMonth('soon', NOW_)).toBe(false);
  });
});

describe('the monthly bill after its discount (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md)', () => {
  const one = sel({ branchSeats: 1 });
  const two = sel({ branchSeats: 2 });
  // A code that takes the whole first month's bill and the setup off, for 3 months.
  const free3 = {
    code: 'FREE3',
    label: null,
    amountOff: 199,
    netTotal: 0,
    key: selectionKey(one),
    monthly: { list: 49, off: 49, net: 0, months: 3, from: 'code' as const },
  };
  // A restaurant on one branch with half its bill off every month, from an earlier code.
  const halfOff = ent({
    monthlyTotal: 24.5,
    monthlyListTotal: 49,
    monthlyDiscount: 24.5,
    monthlyDiscountCode: 'HALF',
    monthlyDiscountMonths: null,
    monthlyDiscountEndsAt: null,
  });

  it('reads the server\'s monthly quote off a validate answer, and nothing from an older server', () => {
    expect(
      appliedMonthly({ monthlyTotal: 49, monthlyOff: 49, monthlyNet: 0, monthlyMonths: 3, monthlyFrom: 'code' }),
    ).toEqual({ list: 49, off: 49, net: 0, months: 3, from: 'code' });
    expect(
      appliedMonthly({ monthlyTotal: null, monthlyOff: 0, monthlyNet: null, monthlyMonths: null, monthlyFrom: null }),
    ).toBeNull();
  });

  it('shows the code\'s own monthly part, in the server\'s figures', () => {
    const m = monthlyQuote({ sel: one, listTotal: 49, applied: free3, entitlements: ent(), filed: null, nowMs: NOW });
    expect(m).toMatchObject({ list: 49, off: 49, net: 0, months: 3, code: 'FREE3', from: 'code' });
    expect(carriesMonthlyDiscount(m)).toBe(true);
  });

  it('drops the quote when the selection moves away from it', () => {
    const m = monthlyQuote({ sel: two, listTotal: 98, applied: free3, entitlements: ent(), filed: null, nowMs: NOW });
    expect(m).toEqual({ list: 98, off: 0, net: 98, months: null, endsAt: null, code: null, from: null });
    expect(carriesMonthlyDiscount(m)).toBe(false);
  });

  it('keeps the list price when no discount runs and no code takes anything off it', () => {
    const setupOnly = { ...free3, monthly: { list: 49, off: 0, net: 49, months: null, from: null } };
    expect(monthlyQuote({ sel: one, listTotal: 49, applied: setupOnly, entitlements: ent(), filed: null, nowMs: NOW })).toMatchObject({
      off: 0,
      net: 49,
      from: null,
    });
    // An older server: no monthly quote at all.
    expect(
      monthlyQuote({ sel: one, listTotal: 49, applied: { ...free3, monthly: null }, entitlements: ent(), filed: null, nowMs: NOW }),
    ).toMatchObject({ off: 0, net: 49, from: null });
  });

  it('carries the running discount on the package the restaurant already has', () => {
    const m = monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: halfOff, filed: null, nowMs: NOW });
    expect(m).toMatchObject({ list: 49, off: 24.5, net: 24.5, months: null, code: 'HALF', from: 'running' });
  });

  it('does not carry a discount in its last month: the next month is priced at the list price', () => {
    // 3 months from 2026-09-20: it ends 2026-12-20, before 2027-01-12 (a month from NOW). The
    // server carries it only when it covers that whole month, so a renewal now is $49 and waits
    // for the team — not "$0, Activate now".
    const lastMonth = ent({ ...halfOff, monthlyDiscountMonths: 3, monthlyDiscountEndsAt: '2026-12-20T00:00:00Z' });
    const m = monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: lastMonth, filed: null, nowMs: NOW });
    expect(m).toEqual({ list: 49, off: 0, net: 49, months: null, endsAt: null, code: null, from: null });
    expect(carriesMonthlyDiscount(m)).toBe(false);
    // Covering the whole next month, it is carried as before.
    const covering = ent({ ...halfOff, monthlyDiscountMonths: 6, monthlyDiscountEndsAt: '2027-03-20T00:00:00Z' });
    expect(
      monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: covering, filed: null, nowMs: NOW }),
    ).toMatchObject({ off: 24.5, net: 24.5, from: 'running', endsAt: '2027-03-20T00:00:00Z' });
  });

  it('works the net out from the live discount, not a stored net that may be stale', () => {
    const stale = ent({ ...halfOff, monthlyTotal: 49 });
    expect(
      monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: stale, filed: null, nowMs: NOW }),
    ).toMatchObject({ off: 24.5, net: 24.5 });
  });

  it('does not guess the running discount on a package it was not priced on', () => {
    // Half of $98 or a fixed $24.50 off? The page cannot know: the request carries the figure.
    const m = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW });
    expect(m).toMatchObject({ list: 98, off: null, net: null, from: 'running', code: 'HALF' });
    expect(carriesMonthlyDiscount(m)).toBe(true);
  });

  // A package the restaurant does not have yet, priced by the server with NO code
  // (quoteWithoutDiscountCode): the exact net, instead of "comes off this too".
  describe('the server\'s no-code price for another package', () => {
    const noCodeQuote = (over: Partial<{ valid: boolean; monthlyTotal: number | null; monthlyOff: number; monthlyNet: number | null; monthlyMonths: number | null; monthlyFrom: 'code' | 'running' | null }> = {}) => ({
      valid: true,
      monthlyTotal: 98,
      monthlyOff: 49,
      monthlyNet: 49,
      monthlyMonths: null,
      monthlyFrom: 'running' as const,
      ...over,
    });

    it('asks only when the running discount comes off a package the page cannot price', () => {
      const unpriced = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW });
      expect(needsCarriedQuote(unpriced)).toBe(true);
      // The package it has: priced from the entitlements, nothing to ask.
      expect(
        needsCarriedQuote(monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: halfOff, filed: null, nowMs: NOW })),
      ).toBe(false);
      // No discount running, a code's own quote, or the discount's last month: nothing to ask.
      expect(needsCarriedQuote(monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: ent(), filed: null, nowMs: NOW }))).toBe(false);
      const lastMonth = ent({ ...halfOff, monthlyDiscountMonths: 3, monthlyDiscountEndsAt: '2026-12-20T00:00:00Z' });
      expect(
        needsCarriedQuote(monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: lastMonth, filed: null, nowMs: NOW })),
      ).toBe(false);
    });

    it('shows the exact net the server carries onto the new package', () => {
      const carried = carriedQuote(carriedQuoteKey(two, halfOff), noCodeQuote());
      const m = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW, carried });
      expect(m).toEqual({ list: 98, off: 49, net: 49, months: null, endsAt: null, code: 'HALF', from: 'running' });
      expect(needsCarriedQuote(m)).toBe(false);
      expect(carriesMonthlyDiscount(m)).toBe(true);
    });

    it('keeps the discount\'s end date and months beside the server\'s figures', () => {
      const ending = ent({ ...halfOff, monthlyDiscountMonths: 6, monthlyDiscountEndsAt: '2027-06-12T00:00:00Z' });
      const carried = carriedQuote(carriedQuoteKey(two, ending), noCodeQuote({ monthlyMonths: 6 }));
      expect(
        monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: ending, filed: null, nowMs: NOW, carried }),
      ).toMatchObject({ off: 49, net: 49, months: 6, endsAt: '2027-06-12T00:00:00Z', code: 'HALF', from: 'running' });
    });

    it('lets a package that comes to $0 a month activate at once', () => {
      // A fixed $98 off every month (NOMSFREE-style) on a restaurant moving from three seats to two:
      // nothing is owed once (the seats are paid), and the carried discount takes the whole bill.
      const free = ent({
        monthlyTotal: 49,
        monthlyListTotal: 147,
        monthlyDiscount: 98,
        monthlyDiscountCode: 'NOMSFREE',
        monthlyDiscountMonths: null,
        monthlyDiscountEndsAt: null,
      });
      const before = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: free, filed: null, nowMs: NOW });
      expect(activatesFree({ quotable: true, onStripeRail: false, dueNow: 0, monthly: before, activeDiscount: null })).toBe(false);
      const carried = carriedQuote(carriedQuoteKey(two, free), noCodeQuote({ monthlyOff: 98, monthlyNet: 0 }));
      const after = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: free, filed: null, nowMs: NOW, carried });
      expect(after).toMatchObject({ off: 98, net: 0, from: 'running', code: 'NOMSFREE' });
      expect(activatesFree({ quotable: true, onStripeRail: false, dueNow: 0, monthly: after, activeDiscount: null })).toBe(true);
    });

    it('prices at the list price when the server carries nothing onto it', () => {
      const carried = carriedQuote(carriedQuoteKey(two, halfOff), noCodeQuote({ monthlyOff: 0, monthlyNet: 98, monthlyFrom: null }));
      const m = monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW, carried });
      expect(m).toEqual({ list: 98, off: 0, net: 98, months: null, endsAt: null, code: null, from: null });
      expect(carriesMonthlyDiscount(m)).toBe(false);
    });

    it('ignores an answer for another package, another discount, or another list price', () => {
      const unknown = { off: null, net: null, from: 'running' };
      // Priced for three seats, shown on two.
      const three = carriedQuote(carriedQuoteKey(sel({ branchSeats: 3 }), halfOff), noCodeQuote({ monthlyTotal: 147 }));
      expect(
        monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW, carried: three }),
      ).toMatchObject(unknown);
      // Priced before a refresh brought another running discount.
      const before = carriedQuote(carriedQuoteKey(two, halfOff), noCodeQuote());
      const replaced = ent({ ...halfOff, monthlyDiscount: 10, monthlyDiscountCode: 'TEN' });
      expect(
        monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: replaced, filed: null, nowMs: NOW, carried: before }),
      ).toMatchObject(unknown);
      // The server priced another list than the page's catalog: lines and total would disagree.
      const moved = carriedQuote(carriedQuoteKey(two, halfOff), noCodeQuote({ monthlyTotal: 110 }));
      expect(
        monthlyQuote({ sel: two, listTotal: 98, applied: null, entitlements: halfOff, filed: null, nowMs: NOW, carried: moved }),
      ).toMatchObject(unknown);
    });

    it('keeps no answer that is refused, unreadable or silent about the monthly bill', () => {
      const key = carriedQuoteKey(two, halfOff);
      expect(carriedQuote(key, noCodeQuote({ valid: false }))).toBeNull();
      expect(carriedQuote(key, noCodeQuote({ monthlyTotal: null, monthlyNet: null }))).toBeNull();
      expect(carriedQuote(key, noCodeQuote())).toEqual({
        key,
        monthly: { list: 98, off: 49, net: 49, months: null, from: 'running' },
      });
    });

    it('never lets the no-code answer outrank a code applied to this package', () => {
      const save10 = {
        code: 'SAVE10',
        label: null,
        amountOff: 8.9,
        netTotal: 80.1,
        key: selectionKey(two),
        monthly: { list: 98, off: 49, net: 49, months: null, from: 'running' as const },
      };
      const carried = carriedQuote(carriedQuoteKey(two, halfOff), noCodeQuote({ monthlyOff: 40, monthlyNet: 58 }));
      expect(
        monthlyQuote({ sel: two, listTotal: 98, applied: save10, entitlements: halfOff, filed: null, nowMs: NOW, carried }),
      ).toMatchObject({ off: 49, net: 49 });
    });
  });

  it('names the running discount with its end date when a code without a monthly part is applied', () => {
    const ending = ent({ ...halfOff, monthlyDiscountMonths: 6, monthlyDiscountEndsAt: '2027-06-12T00:00:00Z' });
    const save10 = {
      code: 'SAVE10',
      label: null,
      amountOff: 8.9,
      netTotal: 80.1,
      key: selectionKey(two),
      monthly: { list: 98, off: 49, net: 49, months: 6, from: 'running' as const },
    };
    expect(monthlyQuote({ sel: two, listTotal: 98, applied: save10, entitlements: ending, filed: null, nowMs: NOW })).toMatchObject({
      off: 49,
      net: 49,
      code: 'HALF',
      endsAt: '2027-06-12T00:00:00Z',
      from: 'running',
    });
  });

  it('repeats the filed request\'s own figures, naming no code it cannot be sure of', () => {
    const m = monthlyQuote({
      sel: one,
      listTotal: 49,
      applied: null,
      entitlements: halfOff,
      filed: { monthlyTotal: 0, monthlyDiscount: 49, monthlyDiscountMonths: 3 },
      nowMs: NOW,
    });
    expect(m).toEqual({ list: 49, off: 49, net: 0, months: 3, endsAt: null, code: null, from: 'filed' });
    expect(
      monthlyQuote({ sel: one, listTotal: 49, applied: null, entitlements: ent(), filed: { monthlyTotal: 49, monthlyDiscount: 0, monthlyDiscountMonths: null }, nowMs: NOW }),
    ).toMatchObject({ off: 0, net: 49, from: null });
  });

  it('activates at once only at $0 today and $0 a month, made so by a discount, off the card rail', () => {
    const monthly = { off: 49, net: 0 };
    const base = { quotable: true, onStripeRail: false, dueNow: 0, monthly, activeDiscount: { amountOff: 199 } };
    expect(activatesFree(base)).toBe(true);
    // 100% off the setup alone still leaves the monthly bill for the team to collect.
    expect(activatesFree({ ...base, monthly: { off: 0, net: 49 } })).toBe(false);
    expect(activatesFree({ ...base, dueNow: 0.01 })).toBe(false);
    expect(activatesFree({ ...base, onStripeRail: true })).toBe(false);
    expect(activatesFree({ ...base, quotable: false })).toBe(false);
    // Unknown monthly figure: never promised as free.
    expect(activatesFree({ ...base, monthly: { off: null, net: null } })).toBe(false);
    // Nothing one-time owed and the running discount covers the month: still a discount.
    expect(activatesFree({ ...base, activeDiscount: null })).toBe(true);
    // A catalog that prices it all at 0 is not a discount: the server leaves it for the team.
    expect(activatesFree({ ...base, monthly: { off: 0, net: 0 }, activeDiscount: null })).toBe(false);
  });
});

describe('the plain-language summary', () => {
  it('is the branches and the monthly total — "2 branches — $98 every month"', () => {
    expect(summaryFacts(sel({ branchSeats: 2 }), CATALOG, NOTHING_PAID)).toEqual({
      branches: 2,
      monthlyTotal: 98,
      oneTimeTotal: 288,
    });
  });

  it('counts the branches paid for, not only the ones open', () => {
    const facts = summaryFacts(sel({ branchSeats: 3 }), CATALOG, paidState({ basePaid: true, seatsPaid: 2 }));
    expect(facts).toEqual({ branches: 3, monthlyTotal: 147, oneTimeTotal: 89 });
  });
});

describe('the catalog is the only price list', () => {
  it('reads both prices of a product', () => {
    expect(priceOf(CATALOG, 'base')).toEqual({ monthly: 49, once: 199 });
    expect(priceOf(CATALOG, 'extra_branch')).toEqual({ monthly: 49, once: 89 });
  });

  it('prices nothing at all when the catalog could not be read', () => {
    const totals = planTotals(sel({ branchSeats: 2 }), [], TWO_BRANCHES, NOTHING_PAID);
    expect(totals.monthlyTotal).toBe(0);
    expect(totals.oneTimeTotal).toBe(0);
    expect(priceOf([], 'extra_branch')).toEqual({ monthly: 0, once: 0 });
  });

  // Those zeros are what a failed read produces (listBillingProducts answers an error with
  // []), and the page used to print them as a quote — "$0/mo", "$0 every month", "Nothing.
  // Everything … is already paid for." — with Confirm enabled. Two branches are $98 a month;
  // they must never read as free.
  it('refuses to quote from a catalog that could not be read', () => {
    expect(canQuote([], 'base')).toBe(false);
    expect(canQuote(CATALOG, 'base')).toBe(true);
  });

  it('refuses to quote when the plan is missing, or the additional branch when a seat is needed', () => {
    const without = (code: string) => CATALOG.filter((p) => p.code !== code);
    expect(canQuote(without('base'), 'base')).toBe(false);
    expect(canQuote(without('extra_branch'), 'base', 2)).toBe(false);
    // An add-on that happens to share the plan's code is not the plan.
    expect(canQuote([...without('base'), product({ code: 'base' })], 'base')).toBe(false);
  });

  // The page reads active products only, and the delivery product is inactive since
  // 2026-10-24. Requiring it put every merchant on "Prices unavailable" — a suspended one too,
  // for whom this page is the only way back.
// The platform switched the additional branch off on 2026-11-27 (merchants read active products
  // only). A one-branch package never prices a seat, so it is still quoted; a bigger one is not.
  it('quotes a one-branch package when the additional branch is not for sale', () => {
    const noSeat = CATALOG.filter((p) => p.code !== 'extra_branch');
    expect(seatsOnSale(noSeat)).toBe(false);
    expect(seatsOnSale(CATALOG)).toBe(true);
    expect(canQuote(noSeat, 'base')).toBe(true);
    expect(canQuote(noSeat, 'base', 1)).toBe(true);
    expect(canQuote(noSeat, 'base', 3)).toBe(false);
    expect(canQuote(CATALOG, 'base', 3)).toBe(true);
  });

  it('quotes without the withdrawn delivery product', () => {
    expect(CATALOG.some((p) => p.code === 'delivery')).toBe(false);
    expect(canQuote(CATALOG, 'base')).toBe(true);
  });
});

// --- every string the page renders exists in every language ------------------

type Tree = { [key: string]: string | Tree };
const LOCALES = ['en', 'es', 'th', 'vi'] as const;

const catalogue = (locale: string): Tree =>
  JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../../../../../messages', locale, 'settings.json'),
      'utf8',
    ),
  ) as Tree;

/** Every key plan-view.tsx asks for, with the arguments it passes. */
const USED: Array<[string, Record<string, string | number>?]> = [
  ['metaTitle'],
  ['title'],
  ['subtitle'],
  ['perMonth'],
  ['notYours.inactiveTitle'],
  ['notYours.lockedTitle'],
  ['notYours.inactiveBody', { branch: 'Food Thai Thai' }],
  ['notYours.lockedBody', { branch: 'Food Thai Thai' }],
  ['replaceDialog.title'],
  ['replaceDialog.body', { summary: '2 branches' }],
  ['replaceDialog.codeReleased', { code: 'WELCOME50' }],
  ['replaceDialog.confirm'],
  ['errors.sendFailed'],
  ['errors.generic'],
  ['errors.signedOut'],
  ['errors.forbidden'],
  ['errors.planUnavailable'],
  ['action.pending'],
  ['action.replace'],
  ['action.requestActivation'],
  ['action.reactivate'],
  ['action.confirm'],
  ['action.activateNow'],
  ['action.renew'],
  ['action.current'],
  ['action.pricesUnavailable'],
  ['now.title'],
  ['now.plan'],
  ['now.trialPlan'],
  ['now.noPlan'],
  ['now.branches'],
  ['now.branchesValue', { used: 1, seats: 2 }],
  ['now.nextPayment'],
  ['now.trialEnds'],
  ['now.monthlyDiscount'],
  ['now.discountEvery', { amount: '$24.50' }],
  ['now.discountFor', { amount: '$49', count: 3 }],
  ['now.discountUntil', { amount: '$49', date: 'Mar 12, 2027' }],
  ['now.noNextPayment'],
  ['now.includedTitle'],
  ['base.name'],
  // The owner's six included items (plan-view.tsx INCLUDED).
  ['base.included.allFeatures'],
  ['base.included.website'],
  ['base.included.operations'],
  ['base.included.drivers'],
  ['base.included.growth'],
  ['base.included.noCommissions'],
  ['branches.title'],
  ['branches.subtitle', { price: '$49' }],
  ['branches.subtitleNoPrice'],
  ['branches.empty'],
  ['branches.eachMonth', { price: '$49' }],
  ['branches.trialNote'],
  ['seats.title'],
  ['seats.body', { once: '$89', monthly: '$49' }],
  ['seats.usage', { used: 1, seats: 2 }],
  ['seats.remove'],
  ['seats.add'],
  ['seats.floor', { count: 2, min: 2 }],
  ['seats.newSeats', { count: 1 }],
  ['seats.newSeatsReady', { count: 1 }],
  ['pay.title'],
  ['pay.onceTitle'],
  ['pay.onceNothing'],
  ['pay.onceOnRequest'],
  ['pay.onceCode', { code: 'WELCOME50' }],
  ['pay.onceAwaiting'],
  ['pay.monthlyTitle'],
  ['pay.unusedSeats', { count: 1 }],
  ['pay.setup.first'],
  ['pay.setup.extraBranch'],
  ['pay.total'],
  ['pay.summary.branches', { count: 2 }],
  ['pay.summary.line', { branches: '2 branches', price: '$98' }],
  ['pay.summary.plusOnce', { price: '$288' }],
  ['pay.trialNote'],
  ['pay.footnote'],
  ['pay.footnoteFree'],
  ['pay.monthlyDiscount'],
  ['pay.monthlyTerm.every'],
  ['pay.monthlyTerm.months', { count: 3 }],
  ['pay.monthlyTerm.until', { date: 'Mar 12, 2027' }],
  ['pay.monthlyTerm.later'],
  ['discount.title'],
  ['discount.placeholder'],
  ['discount.apply'],
  ['discount.remove'],
  ['discount.applied', { label: 'Launch offer', amount: '$50' }],
  ['discount.appliedPlain', { amount: '$50' }],
  ['discount.repriced'],
  ['discount.notApplied'],
  ['discount.covers'],
  ['discount.monthlyEvery', { amount: '$49' }],
  ['discount.monthlyFor', { amount: '$49', count: 3 }],
  ['trial.active'],
  ['trial.endsToday'],
  ['trial.daysLeft', { days: 3 }],
  ['trial.body'],
  ['suspended.title'],
  ['suspended.body'],
  ['noTrial.title'],
  ['noTrial.body'],
  ['renew.title'],
  ['renew.paidThrough', { date: 'Oct 1, 2026' }],
  ['renew.body'],
  ['pricesUnavailable.title'],
  ['pricesUnavailable.body'],
  ['pricesUnavailable.pay'],
  ['decision.approvedOn', { date: 'Oct 1, 2026' }],
  ['decision.declinedOn', { date: 'Oct 1, 2026' }],
  ['decision.noteLabel'],
  ['decision.noReason'],
  ['decision.approved'],
  ['decision.declined'],
  ['decision.autoApprovedOn', { date: 'Oct 1, 2026' }],
  ['decision.autoApproved'],
  ['activated.title'],
  ['activated.body', { summary: '1 branch — $0 every month.' }],
  ['pending.title'],
  ['pending.titleSent', { date: 'Oct 1, 2026' }],
  ['pending.body'],
  ['pending.badge'],
  ['pending.monthlyEvery', { amount: '$49' }],
  ['pending.monthlyFor', { amount: '$49', count: 3 }],
  // Card billing (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md §5).
  ['stripe.action.payNow', { amount: '$199' }],
  ['stripe.action.addCard', { date: '10/26/2026' }],
  ['stripe.action.confirmChange'],
  ['stripe.action.continue'],
  ['stripe.action.processing'],
  ['stripe.footnote.firstLater', { date: '10/26/2026', monthly: '$98' }],
  ['stripe.footnote.firstNow', { monthly: '$98' }],
  ['stripe.footnote.change', { monthly: '$98' }],
  ['stripe.footnote.renews', { monthly: '$98' }],
  ['stripe.prorationNote'],
  ['stripe.trialNote.later', { date: '10/26/2026' }],
  ['stripe.trialNote.now'],
  ['stripe.trialBody'],
  ['stripe.onceAwaiting'],
  ['stripe.newSeats', { count: 1 }],
  ['stripe.renewBody'],
  ['stripe.noTrialBody'],
  ['stripe.replaceBody', { summary: '2 branches' }],
  ['stripe.chargeDialog.title'],
  ['stripe.chargeDialog.amount', { amount: '$89', card: 'Visa •••• 4242' }],
  ['stripe.chargeDialog.proration', { monthly: '$147' }],
  ['stripe.chargeDialog.nothing'],
  ['stripe.chargeDialog.cardOnFile'],
  ['stripe.chargeDialog.confirm'],
  ['stripe.now.nextCharge'],
  ['stripe.now.endsOn'],
  ['stripe.now.chargeValue', { amount: '$98', date: '10/26/2026' }],
  ['stripe.pending.title'],
  ['stripe.pending.titleSent', { date: '9/26/2026' }],
  ['stripe.pending.body'],
  ['stripe.pending.badge'],
  ['stripe.pending.orPayByCard'],
  ['stripe.result.confirmingTitle'],
  ['stripe.result.confirmingBody'],
  ['stripe.result.activeTitle'],
  ['stripe.result.activeBody'],
  ['stripe.result.processingTitle'],
  ['stripe.result.processingBody'],
  ['stripe.result.checkAgain'],
  ['stripe.result.appliedTitle'],
  ['stripe.result.appliedBody'],
  ['stripe.result.cancelledTitle'],
  ['stripe.result.cancelledBody'],
  ['stripe.pastDue.title'],
  ['stripe.pastDue.body', { date: '11/2/2026' }],
  ['stripe.pastDue.bodyNoDate'],
  ['stripe.pastDue.cta'],
  ['stripe.cancelling.title', { date: '10/26/2026' }],
  ['stripe.cancelling.titleNoDate'],
  ['stripe.cancelling.body'],
  ['stripe.billing.title'],
  ['stripe.billing.subtitle'],
  ['stripe.billing.nextCharge'],
  ['stripe.billing.noNextCharge'],
  ['stripe.billing.cancelsOn', { date: '10/26/2026' }],
  ['stripe.billing.card'],
  ['stripe.billing.cardValue', { brand: 'Visa', last4: '4242' }],
  ['stripe.billing.cardExpires', { date: '08/27' }],
  ['stripe.billing.noCard'],
  ['stripe.billing.cardExpiring'],
  ['stripe.billing.lastInvoice'],
  ['stripe.billing.invoiceValue', { amount: '$288', status: 'Paid' }],
  ['stripe.billing.viewInvoice'],
  ['stripe.billing.noInvoice'],
  ['stripe.billing.manage'],
  ['stripe.billing.manageHint'],
  ['stripe.invoiceStatus.paid'],
  ['stripe.invoiceStatus.open'],
  ['stripe.invoiceStatus.void'],
  ['stripe.invoiceStatus.other'],
  ['stripe.decision.paidOn', { date: '9/26/2026' }],
  ['stripe.decision.paid'],
  ['stripe.errors.requestGone'],
  ['stripe.errors.startFailed'],
  ['stripe.errors.portalFailed'],
  ['stripe.errors.portalOff'],
  ['stripe.errors.noCustomer'],
  ['stripe.errors.chargedNotApplied'],
  ['stripe.errors.needsTeam'],
  // Review fixes (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md §9.9).
  ['stripe.action.finishPayment'],
  ['stripe.action.finishFirst'],
  ['stripe.action.checking'],
  ['stripe.action.sendToTeam'],
  ['stripe.pending.invoiceTitle'],
  ['stripe.pending.invoiceBody'],
  ['stripe.pending.unconfirmedTitle'],
  ['stripe.pending.unconfirmedBody'],
  ['stripe.pending.unconfirmedBadge'],
  ['stripe.pending.pausedTitle'],
  ['stripe.pending.pausedBody'],
  ['stripe.onceSettling'],
  ['stripe.onceUnconfirmed'],
  ['stripe.replaceBodyUnconfirmed', { summary: '2 branches' }],
  ['stripe.result.refundedStaleTitle'],
  ['stripe.result.refundedStaleBody'],
  ['stripe.result.refundedFailedTitle'],
  ['stripe.result.refundedFailedBody'],
  ['stripe.errors.chargedRefunded'],
  ['stripe.errors.resultUnknown'],
  ['stripe.errors.paymentInProgress'],
  ['stripe.errors.planLimit'],
  ['stripe.errors.cardPaused'],
  ['stripe.errors.changeConflict'],
  ['stripe.errors.paymentExpired'],
  ['stripe.errors.changeNotApplied'],
  ['stripe.errors.busy'],
  ['stripe.result.notAppliedTitle'],
  ['stripe.result.notAppliedBody'],
];

describe('the plan page speaks every language', () => {
  for (const locale of LOCALES) {
    it(`renders every key in ${locale}`, () => {
      const tree = catalogue(locale);
      const t = createTranslator({
        locale,
        messages: { settings: tree },
        namespace: 'settings.plan',
        // Throw instead of printing the key, so a missing translation fails here rather
        // than showing "settings.plan…" to a merchant.
        onError: (error) => {
          throw error;
        },
      }) as unknown as (key: string, values?: Record<string, string | number>) => string;
      for (const [key, values] of USED) {
        expect(t(key, values), `${locale}: ${key}`).toBeTruthy();
      }
    });

    it(`has no leftover AI Suite or AI menu import copy in ${locale}`, () => {
      const plan = JSON.stringify((catalogue(locale) as { plan: Tree }).plan);
      expect(plan).not.toContain('AI Suite');
      expect(plan).not.toContain('aiSuite');
      expect(plan).not.toContain('aiMenuImport');
    });

    it(`sells no delivery switch, unlock or add-on in ${locale}`, () => {
      // Delivery is in the plan at every branch (docs/PACKAGING-2026-10-24.md §5): the keys
      // that priced it, switched it or warned about losing it are gone, and so is the summary
      // sentence that named the delivering branches.
      const plan = (catalogue(locale) as { plan: Tree }).plan as Record<string, Tree>;
      for (const key of ['delivery', 'deliveryNone', 'deliveryTrial']) {
        expect(plan.now![key], `${locale}: now.${key}`).toBeUndefined();
      }
      for (const key of ['delivery', 'switchLabel', 'costOnceAndMonthly', 'costMonthly', 'alreadyUnlocked', 'offWarning', 'dropsTo']) {
        expect(plan.branches![key], `${locale}: branches.${key}`).toBeUndefined();
      }
      expect(plan.pay!.withDelivery).toBeUndefined();
      expect(plan.pay!.forBranch).toBeUndefined();
      expect((plan.pay!.summary as Tree).delivery).toBeUndefined();
      expect(JSON.stringify(plan)).not.toContain('{delivery}');
    });

    it(`no longer says a code never touches the monthly bill in ${locale}`, () => {
      // docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md: a code may come off it now.
      const plan = (catalogue(locale) as { plan: Tree }).plan as Record<string, Tree>;
      expect(plan.discount!.onlyOnce, `${locale}: discount.onlyOnce`).toBeUndefined();
    });

    it(`reads the activation banner as one sentence after the summary in ${locale}`, () => {
      // The view fills {summary} with pay.summary.line, which ends a sentence of its own in
      // en/es/vi; a body that adds its own full stop read "…$0 every month.. Your discount…".
      const t = createTranslator({
        locale,
        messages: { settings: catalogue(locale) },
        namespace: 'settings.plan',
        onError: (error) => {
          throw error;
        },
      }) as unknown as (key: string, values?: Record<string, string | number>) => string;
      const summary = t('pay.summary.line', { branches: t('pay.summary.branches', { count: 1 }), price: '$0' });
      const body = t('activated.body', { summary });
      expect(body, `${locale}: activated.body`).not.toMatch(/\.\s*\./);
      expect(body.startsWith(summary), `${locale}: activated.body`).toBe(true);
    });

    it(`hardcodes no price in ${locale}`, () => {
      // Every figure comes from billing_products through a {price}-style placeholder.
      const settings = JSON.stringify(catalogue(locale));
      expect(settings).not.toMatch(/\$\s?\d/);
    });
  }
});
