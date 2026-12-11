// The billing queries against the single plan (docs/PACKAGING-2026-10-24.md §4.5): what each one
// sends to its RPC and how it reads the answer. A hand-rolled client stands in for supabase-js; the
// SQL itself is pinned by supabase/tests/single_plan.sql.
import { describe, expect, it } from 'vitest';
import type { FavornomsClient } from '../client-type';
import {
  createDiscountCode,
  getBillingOverview,
  getBranchDeliveryEnabled,
  getPendingBillingRequest,
  listDiscountCodes,
  listDiscountRedemptions,
  quoteWithoutDiscountCode,
  requestPackageChange,
  setBranchDelivery,
  setRestaurantPackage,
  updateDiscountCode,
  validateBillingDiscount,
} from './billing';

const BRANCH_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';

type Answer = { data: unknown; error: { message: string } | null };

/** Records every rpc call and answers each function from `answers`. */
function rpcClient(answers: Record<string, Answer>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return answers[fn] ?? { data: null, error: { message: 'unexpected rpc ' + fn } };
    },
  };
  return { client: client as unknown as FavornomsClient, calls };
}

/** A client whose branch_addons read answers `answer`, recording the filters it was given. */
function tableClient(answer: Answer) {
  const filters: Array<[string, unknown]> = [];
  let table = '';
  const query = {
    select: () => query,
    eq: (column: string, value: unknown) => {
      filters.push([column, value]);
      return query;
    },
    maybeSingle: async () => answer,
  };
  const client = {
    from: (name: string) => {
      table = name;
      return query;
    },
  };
  return { client: client as unknown as FavornomsClient, filters, table: () => table };
}

describe('getBillingOverview', () => {
  it('reads each branch as { id, name, deliveryOn } and the paid state without delivery', async () => {
    const { client } = rpcClient({
      get_billing_overview: {
        data: {
          entitlements: { plan_code: 'base', status: 'active', entitled: true },
          branches: [
            { id: BRANCH_A, name: 'Main', delivery_active: true, delivery_unlocked: true },
            { id: BRANCH_B, name: 'Riverside', delivery_active: false, delivery_unlocked: true },
          ],
          paid: { base_paid: true, seats_paid: 2, delivery_unlocked_branch_ids: [] },
          pending_request: null,
          charges: [],
          billing: { rail: 'manual' },
        },
        error: null,
      },
    });
    const overview = await getBillingOverview(client, 'restaurant-1');
    expect(overview.branches).toEqual([
      { id: BRANCH_A, name: 'Main', deliveryOn: true },
      { id: BRANCH_B, name: 'Riverside', deliveryOn: false },
    ]);
    expect(overview.paid).toEqual({ basePaid: true, seatsPaid: 2 });
  });

  it('fails closed: no branches and nothing paid', async () => {
    const { client } = rpcClient({ get_billing_overview: { data: null, error: { message: 'forbidden' } } });
    const overview = await getBillingOverview(client, 'restaurant-1');
    expect(overview.branches).toEqual([]);
    expect(overview.paid).toEqual({ basePaid: false, seatsPaid: 0 });
  });
});

describe('the pricing writers send no delivery branches', () => {
  it('requestPackageChange sends p_delivery_branch_ids: []', async () => {
    const { client, calls } = rpcClient({
      request_package_change: { data: { ok: true, id: 'req-1', plan_code: 'base', branch_seats: 3 }, error: null },
    });
    await requestPackageChange(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 3 },
      discountCode: ' save10 ',
    });
    expect(calls).toEqual([
      {
        fn: 'request_package_change',
        args: {
          p_restaurant_id: 'restaurant-1',
          p_plan_code: 'base',
          p_branch_seats: 3,
          p_delivery_branch_ids: [],
          p_discount_code: 'save10',
          p_note: null,
        },
      },
    ]);
  });

  it('requestPackageChange sends the confirmed totals, and throws the server\'s own on quote_changed', async () => {
    const { client, calls } = rpcClient({
      request_package_change: {
        data: {
          ok: false,
          reason: 'quote_changed',
          error: 'quote_changed',
          one_time_total: '179.10',
          monthly_total: 49,
          expected_one_time: 99.5,
          expected_monthly: 49,
        },
        error: null,
      },
    });
    await expect(
      requestPackageChange(client, {
        restaurantId: 'restaurant-1',
        selection: { planCode: 'base', branchSeats: 1 },
        discountCode: 'TEST50',
        expectedOneTime: 99.5,
        expectedMonthly: 49,
      }),
    ).rejects.toThrow(/^quote_changed:179\.1:49$/);
    expect(calls[0]?.args).toMatchObject({ p_expected_one_time: 99.5, p_expected_monthly: 49 });
  });

  it('requestPackageChange still answers a refused code as discount_invalid:<reason>', async () => {
    const { client } = rpcClient({
      request_package_change: {
        data: { ok: false, reason: 'code_expired', error: 'discount_invalid:code_expired' },
        error: null,
      },
    });
    await expect(
      requestPackageChange(client, {
        restaurantId: 'restaurant-1',
        selection: { planCode: 'base', branchSeats: 1 },
        discountCode: 'OLD',
      }),
    ).rejects.toThrow('discount_invalid:code_expired');
  });

  it('setRestaurantPackage sends p_delivery_branch_ids: []', async () => {
    const { client, calls } = rpcClient({ billing_set_package: { data: {}, error: null } });
    await setRestaurantPackage(client, 'restaurant-1', { planCode: 'base', branchSeats: 2 });
    expect(calls[0]?.args).toMatchObject({ p_plan_code: 'base', p_branch_seats: 2, p_delivery_branch_ids: [] });
  });

  it('validateBillingDiscount sends p_delivery_branch_ids: [] and never fewer than one seat', async () => {
    const { client, calls } = rpcClient({
      validate_billing_discount: {
        data: { valid: true, one_time_total: 199, amount_off: 19.9, net_total: 179.1 },
        error: null,
      },
    });
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: 'SAVE10',
      selection: { planCode: 'base', branchSeats: 0 },
    });
    expect(calls[0]?.args).toMatchObject({ p_branch_seats: 1, p_delivery_branch_ids: [] });
    expect(quote).toMatchObject({ valid: true, oneTimeTotal: 199, amountOff: 19.9, netTotal: 179.1 });
  });
});

describe('getBranchDeliveryEnabled', () => {
  it('reads the branch\'s delivery row', async () => {
    const t = tableClient({ data: null, error: null });
    await getBranchDeliveryEnabled(t.client, BRANCH_A);
    expect(t.table()).toBe('branch_addons');
    expect(t.filters).toEqual([
      ['branch_id', BRANCH_A],
      ['code', 'delivery'],
    ]);
  });

  it('no row is on: a branch delivers unless its merchant switched it off', async () => {
    expect(await getBranchDeliveryEnabled(tableClient({ data: null, error: null }).client, BRANCH_A)).toBe(true);
  });

  it('a row with active = false is off; active = true (an old row) is on', async () => {
    expect(await getBranchDeliveryEnabled(tableClient({ data: { active: false }, error: null }).client, BRANCH_A)).toBe(false);
    expect(await getBranchDeliveryEnabled(tableClient({ data: { active: true }, error: null }).client, BRANCH_A)).toBe(true);
  });

  it('throws on a failed read instead of guessing the switch', async () => {
    await expect(
      getBranchDeliveryEnabled(tableClient({ data: null, error: { message: 'timeout' } }).client, BRANCH_A),
    ).rejects.toThrow('branch_delivery_unreadable:timeout');
  });
});

describe('setBranchDelivery', () => {
  it('calls set_branch_delivery and returns the switch as it now stands', async () => {
    const off = rpcClient({ set_branch_delivery: { data: false, error: null } });
    expect(await setBranchDelivery(off.client, BRANCH_A, false)).toBe(false);
    expect(off.calls).toEqual([{ fn: 'set_branch_delivery', args: { p_branch_id: BRANCH_A, p_enabled: false } }]);

    const on = rpcClient({ set_branch_delivery: { data: true, error: null } });
    expect(await setBranchDelivery(on.client, BRANCH_A, true)).toBe(true);
  });

  it('throws the server\'s refusal', async () => {
    const { client } = rpcClient({ set_branch_delivery: { data: null, error: { message: 'forbidden' } } });
    await expect(setBranchDelivery(client, BRANCH_A, false)).rejects.toThrow('forbidden');
  });
});

// docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md: every new key is additive, so each
// reader must work against the server before the migration (no keys) and after it.
describe('monthly discounts and free activation', () => {
  const OLD_CODE_ROW = {
    id: 'c1',
    code: 'SETUP50',
    kind: 'percent',
    value: 50,
    product_codes: [],
    is_active: true,
  };

  it('quotes the monthly side of a code', async () => {
    const { client } = rpcClient({
      validate_billing_discount: {
        data: {
          valid: true,
          one_time_total: 199,
          amount_off: 199,
          net_total: 0,
          monthly_total: '49.00',
          monthly_off: '49.00',
          monthly_net: 0,
          monthly_months: 3,
          applies_to_monthly: true,
          monthly_from: 'code',
        },
        error: null,
      },
    });
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: 'FREE3',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(quote).toMatchObject({
      valid: true,
      netTotal: 0,
      monthlyTotal: 49,
      monthlyOff: 49,
      monthlyNet: 0,
      monthlyMonths: 3,
      appliesToMonthly: true,
      monthlyFrom: 'code',
    });
  });

  it('reads an older server\'s quote as saying nothing about the monthly bill', async () => {
    const { client } = rpcClient({
      validate_billing_discount: {
        data: { valid: true, one_time_total: 199, amount_off: 19.9, net_total: 179.1 },
        error: null,
      },
    });
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: 'SAVE10',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    // Null, not 0: "not said" must not read as "free every month".
    expect(quote).toMatchObject({
      monthlyTotal: null,
      monthlyNet: null,
      monthlyOff: 0,
      monthlyMonths: null,
      appliesToMonthly: false,
      monthlyFrom: null,
    });
  });

  it('carries a running discount onto a code without a monthly part, and ignores the details of none', async () => {
    const { client } = rpcClient({
      validate_billing_discount: {
        data: {
          valid: true,
          one_time_total: 99,
          amount_off: 9.9,
          net_total: 89.1,
          monthly_total: 98,
          monthly_off: 49,
          monthly_net: 49,
          monthly_months: null,
          applies_to_monthly: false,
          monthly_from: 'running',
        },
        error: null,
      },
    });
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: 'SAVE10',
      selection: { planCode: 'base', branchSeats: 2 },
    });
    expect(quote).toMatchObject({ monthlyOff: 49, monthlyNet: 49, monthlyMonths: null, monthlyFrom: 'running' });

    const none = rpcClient({
      validate_billing_discount: {
        data: { valid: true, monthly_total: 49, monthly_off: 0, monthly_net: 49, monthly_months: 3, monthly_from: 'code' },
        error: null,
      },
    });
    const plain = await validateBillingDiscount(none.client, {
      restaurantId: 'restaurant-1',
      code: 'X',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(plain).toMatchObject({ monthlyOff: 0, monthlyMonths: null, monthlyFrom: null });
  });

  it('refuses a monthly code to a restaurant paying by card with its own reason', async () => {
    const { client } = rpcClient({
      validate_billing_discount: { data: { valid: false, reason: 'monthly_needs_invoice' }, error: null },
      request_package_change: {
        data: { ok: false, reason: 'monthly_needs_invoice', error: 'discount_invalid:monthly_needs_invoice' },
        error: null,
      },
    });
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: 'FREE3',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(quote).toMatchObject({ valid: false, reason: 'monthly_needs_invoice' });
    await expect(
      requestPackageChange(client, {
        restaurantId: 'restaurant-1',
        selection: { planCode: 'base', branchSeats: 1 },
        discountCode: 'FREE3',
      }),
    ).rejects.toThrow('discount_invalid:monthly_needs_invoice');
  });

  it('returns an activated request with its entitlements, and sends the net monthly figure as is', async () => {
    const { client, calls } = rpcClient({
      request_package_change: {
        data: {
          ok: true,
          id: 'req-1',
          plan_code: 'base',
          branch_seats: 1,
          status: 'approved',
          one_time_total: 0,
          discount_code: 'FREE3',
          discount_amount: 199,
          monthly_total: 0,
          monthly_discount: 49,
          monthly_discount_months: 3,
          auto_approved: true,
          entitlements: {
            restaurant_id: 'restaurant-1',
            plan_code: 'base',
            status: 'active',
            entitled: true,
            entitled_through: '2099-01-01T00:00:00Z',
            monthly_total: 0,
            monthly_list_total: 49,
            monthly_discount: 49,
            monthly_discount_code: 'FREE3',
            monthly_discount_months: 3,
          },
        },
        error: null,
      },
    });
    const filed = await requestPackageChange(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 1 },
      discountCode: 'FREE3',
      expectedOneTime: 0,
      expectedMonthly: 0,
    });
    // 0 is a figure to compare, not a missing one.
    expect(calls[0]?.args).toMatchObject({ p_expected_one_time: 0, p_expected_monthly: 0 });
    expect(filed).toMatchObject({
      status: 'approved',
      auto_approved: true,
      monthly_total: 0,
      monthly_discount: 49,
      monthly_discount_months: 3,
    });
    expect(filed.entitlements).toMatchObject({
      planCode: 'base',
      entitled: true,
      monthlyTotal: 0,
      monthlyListTotal: 49,
      monthlyDiscount: 49,
      monthlyDiscountCode: 'FREE3',
      monthlyDiscountMonths: 3,
    });
  });

  it('reads a request from an older server as no monthly discount and not activated', async () => {
    const { client } = rpcClient({
      request_package_change: {
        data: { ok: true, id: 'req-1', plan_code: 'base', branch_seats: 1, monthly_total: 49, status: 'pending' },
        error: null,
      },
      get_pending_billing_request: {
        data: { id: 'req-1', plan_code: 'base', branch_seats: 1, monthly_total: 49, status: 'pending' },
        error: null,
      },
    });
    const filed = await requestPackageChange(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(filed).toMatchObject({ monthly_discount: 0, monthly_discount_months: null, auto_approved: false });
    expect(filed.entitlements).toBeUndefined();
    const pending = await getPendingBillingRequest(client, 'restaurant-1');
    expect(pending).toMatchObject({ monthly_total: 49, monthly_discount: 0, auto_approved: false });
  });

  it('takes no entitlements from an answer that did not activate', async () => {
    const { client } = rpcClient({
      request_package_change: {
        data: { ok: true, id: 'req-1', status: 'pending', auto_approved: false, entitlements: { plan_code: 'base' } },
        error: null,
      },
    });
    const filed = await requestPackageChange(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(filed.entitlements).toBeUndefined();
  });

  it('reads a code\'s monthly part, and an older code as one-time only', async () => {
    const { client } = rpcClient({
      platform_list_discount_codes: {
        data: [
          OLD_CODE_ROW,
          { ...OLD_CODE_ROW, id: 'c2', code: 'FREE3', applies_to_monthly: true, monthly_months: 3 },
          { ...OLD_CODE_ROW, id: 'c3', code: 'HALF', applies_to_monthly: true, monthly_months: null },
          // Months without the toggle cannot be stored; if they arrive they describe nothing.
          { ...OLD_CODE_ROW, id: 'c4', code: 'ODD', applies_to_monthly: false, monthly_months: 6 },
        ],
        error: null,
      },
    });
    const codes = await listDiscountCodes(client);
    expect(codes?.map((c) => [c.code, c.applies_to_monthly, c.monthly_months])).toEqual([
      ['SETUP50', false, null],
      ['FREE3', true, 3],
      ['HALF', true, null],
      ['ODD', false, null],
    ]);
  });

  it('sends the monthly fields to the create and update RPCs as given', async () => {
    const { client, calls } = rpcClient({
      platform_create_discount_code: {
        data: { ...OLD_CODE_ROW, applies_to_monthly: true, monthly_months: 3 },
        error: null,
      },
      platform_update_discount_code: { data: { ...OLD_CODE_ROW }, error: null },
    });
    const created = await createDiscountCode(client, {
      code: 'FREE3',
      kind: 'percent',
      value: 100,
      applies_to_monthly: true,
      monthly_months: 3,
    });
    expect(created).toMatchObject({ applies_to_monthly: true, monthly_months: 3 });
    await updateDiscountCode(client, 'c1', { applies_to_monthly: false, monthly_months: null });
    expect(calls[0]?.args.p).toMatchObject({ applies_to_monthly: true, monthly_months: 3 });
    expect(calls[1]?.args).toEqual({ p_id: 'c1', p: { applies_to_monthly: false, monthly_months: null } });
  });

  it('reads the monthly part of each use, and none on an older row', async () => {
    const { client } = rpcClient({
      platform_list_discount_redemptions: {
        data: [
          { id: 'r1', code_id: 'c2', amount_off: 199, monthly_amount_off: '49.00', monthly_months: 3, status: 'redeemed' },
          { id: 'r2', code_id: 'c1', amount_off: 99.5 },
        ],
        error: null,
      },
    });
    const uses = await listDiscountRedemptions(client, 'c2');
    expect(uses?.map((u) => [u.amount_off, u.monthly_amount_off, u.monthly_months, u.status])).toEqual([
      [199, 49, 3, 'redeemed'],
      [99.5, 0, null, 'redeemed'],
    ]);
  });
});

// The plan page's price for a package the restaurant does not have yet, while a discount runs:
// validate_billing_discount with a blank code (20261212100000) answers the no-code price with the
// running discount carried, and does not count it as a guess.
describe('quoteWithoutDiscountCode', () => {
  it('sends a blank code and reads the running discount carried onto the selection', async () => {
    const { client, calls } = rpcClient({
      validate_billing_discount: {
        data: {
          valid: true,
          reason: null,
          label: null,
          one_time_total: 89,
          amount_off: 0,
          net_total: 89,
          monthly_total: '98.00',
          monthly_off: '49.00',
          monthly_net: '49.00',
          monthly_months: null,
          applies_to_monthly: false,
          monthly_from: 'running',
        },
        error: null,
      },
    });
    const quote = await quoteWithoutDiscountCode(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 2 },
    });
    expect(calls).toEqual([
      {
        fn: 'validate_billing_discount',
        args: {
          p_restaurant_id: 'restaurant-1',
          p_code: '',
          p_plan_code: 'base',
          p_branch_seats: 2,
          p_delivery_branch_ids: [],
        },
      },
    ]);
    expect(quote).toMatchObject({
      valid: true,
      oneTimeTotal: 89,
      amountOff: 0,
      netTotal: 89,
      monthlyTotal: 98,
      monthlyOff: 49,
      monthlyNet: 49,
      monthlyMonths: null,
      appliesToMonthly: false,
      monthlyFrom: 'running',
    });
  });

  it('credits money off with no source named to the running discount, not to a code nobody typed', async () => {
    const { client } = rpcClient({
      validate_billing_discount: {
        data: { valid: true, monthly_total: 98, monthly_off: 49, monthly_net: 49, monthly_months: 6 },
        error: null,
      },
    });
    const quote = await quoteWithoutDiscountCode(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 2 },
    });
    expect(quote).toMatchObject({ monthlyOff: 49, monthlyMonths: 6, monthlyFrom: 'running' });
  });

  it('reads a discount that is not carried (its last month) as the list price', async () => {
    const { client } = rpcClient({
      validate_billing_discount: {
        data: { valid: true, monthly_total: 98, monthly_off: 0, monthly_net: 98, monthly_months: null, monthly_from: null },
        error: null,
      },
    });
    const quote = await quoteWithoutDiscountCode(client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 2 },
    });
    expect(quote).toMatchObject({ valid: true, monthlyTotal: 98, monthlyOff: 0, monthlyNet: 98, monthlyFrom: null });
  });

  it('answers a failed read with no figures, and asks nothing without a restaurant', async () => {
    const failed = rpcClient({ validate_billing_discount: { data: null, error: { message: 'timeout' } } });
    const quote = await quoteWithoutDiscountCode(failed.client, {
      restaurantId: 'restaurant-1',
      selection: { planCode: 'base', branchSeats: 2 },
    });
    expect(quote).toMatchObject({ valid: false, monthlyTotal: null, monthlyNet: null, monthlyOff: 0, monthlyFrom: null });
    expect(quote.reason).toBeUndefined();

    const none = rpcClient({});
    expect(
      await quoteWithoutDiscountCode(none.client, { restaurantId: '', selection: { planCode: 'base', branchSeats: 1 } }),
    ).toMatchObject({ valid: false, monthlyNet: null });
    expect(none.calls).toEqual([]);
  });

  it('leaves validateBillingDiscount refusing a blank code without asking', async () => {
    const { client, calls } = rpcClient({});
    const quote = await validateBillingDiscount(client, {
      restaurantId: 'restaurant-1',
      code: '   ',
      selection: { planCode: 'base', branchSeats: 1 },
    });
    expect(quote).toMatchObject({ valid: false, reason: 'invalid_code' });
    expect(calls).toEqual([]);
  });
});
