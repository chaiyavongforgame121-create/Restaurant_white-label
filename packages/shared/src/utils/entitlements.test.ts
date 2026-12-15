import { describe, expect, it } from 'vitest';
import * as shared from './index';
import {
  ADDON_DELIVERY,
  DENIED_ENTITLEMENTS,
  DISCOUNT_REASONS,
  FEATURE_DELIVERY,
  FEATURE_KEYS,
  NOTHING_PAID,
  PLAN_BASE,
  PLAN_TRIAL,
  PRODUCT_EXTRA_BRANCH,
  branchFeatureOn,
  branchMonthly,
  branchSwitchOn,
  currentSelection,
  deliversHere,
  describeBillingError,
  discountReasonMessage,
  featureLabel,
  monthlyLines,
  oneTimeLines,
  packageMonthlyTotal,
  packageOneTimeTotal,
  parseEntitlements,
  selectionFeatures,
  type BillingPaidState,
  type BillingProduct,
  type FeatureKey,
  type PackageSelection,
} from './index';

/**
 * The owner's own arithmetic, from docs/PACKAGING-2026-10-24.md:
 *
 *   1 branch      $199 once, then  $49 / month
 *   2 branches    $288 once, then  $98 / month
 *   3 branches    $377 once, then $147 / month
 *
 *   $49 a month per branch; $199 once for the first branch, $89 once for each branch
 *   after it — each paid once, ever. Every feature is included: delivery is no add-on.
 *
 * These mirror private.billing_apply_selection and private.billing_price_one_time.
 * A change to either side that is not made to the other should fail here.
 */

const BRANCH_A = '11111111-1111-1111-1111-111111111111';
const BRANCH_B = '22222222-2222-2222-2222-222222222222';

function product(over: Partial<BillingProduct> & { code: string }): BillingProduct {
  return {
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
  };
}

// The catalog of docs/PACKAGING-2026-10-24.md §4.1. The withdrawn delivery row is kept
// (history refers to it) but inactive; listBillingProducts would leave it out, and the
// pricing must not need it to be left out.
const CATALOG: BillingProduct[] = [
  product({
    code: PLAN_TRIAL,
    name: 'Free trial',
    kind: 'plan',
    monthly_price: 0,
    one_time_price: 0,
    included_seats: 1,
    trial_days: 14,
    features: { card_payment: true, delivery: true },
  }),
  product({
    code: PLAN_BASE,
    name: 'FavorNoms Plan',
    kind: 'plan',
    monthly_price: 49,
    one_time_price: 199,
    included_seats: 1,
    features: { card_payment: true, delivery: true },
  }),
  product({
    code: PRODUCT_EXTRA_BRANCH,
    name: 'Additional branch',
    monthly_price: 49,
    one_time_price: 89,
    seats_per_unit: 1,
    is_quantity: true,
  }),
  product({
    code: FEATURE_DELIVERY,
    name: 'Delivery (withdrawn)',
    is_active: false,
  }),
];

// The same catalog with the old delivery add-on still active and priced ($30 a month, $59
// once, delivery in its features): what a catalog read before the migration, or a row
// switched back on by mistake, would hand the pricing. It must change nothing.
const CATALOG_WITH_OLD_DELIVERY: BillingProduct[] = CATALOG.map((p) =>
  p.code === FEATURE_DELIVERY
    ? { ...p, is_active: true, monthly_price: 30, one_time_price: 59, is_quantity: true, features: { delivery: true } }
    : p,
);

function sel(over: Partial<PackageSelection> = {}): PackageSelection {
  return { planCode: PLAN_BASE, branchSeats: 1, ...over };
}

function paid(over: Partial<BillingPaidState> = {}): BillingPaidState {
  return { ...NOTHING_PAID, ...over };
}

const price = (code: string) => CATALOG.find((p) => p.code === code)!;

describe('monthly — $49 for every branch', () => {
  it('is $49 × branches: 49, 98, 147, …', () => {
    for (let n = 1; n <= 10; n++) {
      expect(packageMonthlyTotal(sel({ branchSeats: n }), CATALOG), `${n} branches`).toBe(49 * n);
    }
  });

  it('expands into the line items the database stores: one plan line and one seat line', () => {
    expect(monthlyLines(sel({ branchSeats: 3 }), CATALOG).map((l) => [l.code, l.qty, l.unit, l.total])).toEqual([
      [PLAN_BASE, 1, 49, 49],
      [PRODUCT_EXTRA_BRANCH, 2, 49, 98],
    ]);
    expect(monthlyLines(sel(), CATALOG).map((l) => l.code)).toEqual([PLAN_BASE]);
  });

  it('never charges an extra branch twice — the seat line is the ONLY place a seat is priced', () => {
    const lines = monthlyLines(sel({ branchSeats: 2 }), CATALOG);
    expect(lines.filter((l) => l.code === PRODUCT_EXTRA_BRANCH)).toHaveLength(1);
    expect(packageMonthlyTotal(sel({ branchSeats: 2 }), CATALOG)).toBe(98);
  });

  it('prices the first branch and an additional one the same, so "per branch" holds', () => {
    expect(price(PLAN_BASE).monthly_price).toBe(price(PRODUCT_EXTRA_BRANCH).monthly_price);
  });

  it('a branch costs $49, and the per-branch figures add up to the total', () => {
    for (let n = 1; n <= 5; n++) {
      const s = sel({ branchSeats: n });
      expect(branchMonthly(s, CATALOG)).toBe(49);
      expect(branchMonthly(s, CATALOG) * n).toBe(packageMonthlyTotal(s, CATALOG));
    }
  });

  it('never raises a delivery line, even when the catalog still sells the old add-on', () => {
    for (const catalog of [CATALOG, CATALOG_WITH_OLD_DELIVERY]) {
      for (let n = 1; n <= 3; n++) {
        const lines = monthlyLines(sel({ branchSeats: n }), catalog);
        expect(lines.map((l) => l.code)).not.toContain(FEATURE_DELIVERY);
        expect(packageMonthlyTotal(sel({ branchSeats: n }), catalog)).toBe(49 * n);
        expect(branchMonthly(sel({ branchSeats: n }), catalog)).toBe(49);
      }
    }
  });

  it('the trial is $0', () => {
    const s = sel({ planCode: PLAN_TRIAL });
    expect(packageMonthlyTotal(s, CATALOG)).toBe(0);
    expect(branchMonthly(s, CATALOG)).toBe(0);
  });

  // The platform console can raise a trial's seats in one click (subscriptions-manager), and
  // the seat line used to be priced at the catalog's seat price whatever the plan — so a free
  // trial with two branches read as a monthly bill while branchMonthly() said each of its
  // branches cost 0. private.billing_apply_selection writes 0 too, and private.billing_compute
  // bills a trial $0 whatever its lines say.
  it('a trial granted a second branch is still $0, and its lines still add up', () => {
    const s = sel({ planCode: PLAN_TRIAL, branchSeats: 2 });
    expect(packageMonthlyTotal(s, CATALOG)).toBe(0);
    expect(monthlyLines(s, CATALOG).map((l) => [l.code, l.unit, l.total])).toEqual([
      [PLAN_TRIAL, 0, 0],
      [PRODUCT_EXTRA_BRANCH, 0, 0],
    ]);
    expect(branchMonthly(s, CATALOG) * 2).toBe(packageMonthlyTotal(s, CATALOG));
  });

  it('a selection naming something that is not a plan prices nothing', () => {
    // private.billing_apply_selection looks the plan up with kind = 'plan'.
    for (const planCode of [PRODUCT_EXTRA_BRANCH, FEATURE_DELIVERY, 'no_such_plan']) {
      expect(monthlyLines(sel({ planCode, branchSeats: 2 }), CATALOG_WITH_OLD_DELIVERY), planCode).toEqual([]);
      expect(branchMonthly(sel({ planCode }), CATALOG_WITH_OLD_DELIVERY), planCode).toBe(0);
      expect(oneTimeLines(sel({ planCode }), CATALOG_WITH_OLD_DELIVERY, paid()), planCode).toEqual([]);
    }
  });

  it('an empty catalog prices nothing rather than guessing', () => {
    expect(packageMonthlyTotal(sel({ branchSeats: 3 }), [])).toBe(0);
    expect(branchMonthly(sel(), [])).toBe(0);
  });
});

describe('one-time — $199 for the first branch, $89 for each branch after it', () => {
  it('a first branch is 199, not 199 + 89: the plan includes it', () => {
    expect(oneTimeLines(sel(), CATALOG, paid()).map((l) => [l.code, l.qty, l.total])).toEqual([
      [PLAN_BASE, 1, 199],
    ]);
    expect(packageOneTimeTotal(sel(), CATALOG, paid())).toBe(199);
  });

  it('is 199 + 89 × (branches − 1): 199, 288, 377, …', () => {
    for (let n = 1; n <= 10; n++) {
      expect(packageOneTimeTotal(sel({ branchSeats: n }), CATALOG, paid()), `${n} branches`).toBe(
        199 + 89 * (n - 1),
      );
    }
  });

  it('charges the additional branches as one line of quantity N', () => {
    expect(oneTimeLines(sel({ branchSeats: 3 }), CATALOG, paid()).map((l) => [l.code, l.qty, l.unit, l.total])).toEqual([
      [PLAN_BASE, 1, 199, 199],
      [PRODUCT_EXTRA_BRANCH, 2, 89, 178],
    ]);
  });

  it('nothing already paid is charged again', () => {
    const already = paid({ basePaid: true, seatsPaid: 2 });
    expect(packageOneTimeTotal(sel({ branchSeats: 2 }), CATALOG, already)).toBe(0);
    expect(oneTimeLines(sel({ branchSeats: 2 }), CATALOG, already)).toEqual([]);
    // A third branch is the only new money.
    expect(oneTimeLines(sel({ branchSeats: 3 }), CATALOG, already).map((l) => [l.code, l.qty, l.total])).toEqual([
      [PRODUCT_EXTRA_BRANCH, 1, 89],
    ]);
    // Dropping to fewer branches than were paid for refunds nothing and charges nothing.
    expect(packageOneTimeTotal(sel({ branchSeats: 1 }), CATALOG, already)).toBe(0);
  });

  it('once the plan is paid, the ledger decides what is covered', () => {
    expect(packageOneTimeTotal(sel({ branchSeats: 2 }), CATALOG, paid({ basePaid: true, seatsPaid: 1 }))).toBe(89);
  });

  it('a seat granted by the platform is not re-sold', () => {
    // billing_set_package raises no charge row; billing_paid_state reports the granted
    // seats as paid, so the plan page must not ask for them.
    const granted = paid({ basePaid: true, seatsPaid: 4 });
    expect(packageOneTimeTotal(sel({ branchSeats: 4 }), CATALOG, granted)).toBe(0);
  });

  it('the trial raises nothing one-time: it is granted, never sold', () => {
    expect(packageOneTimeTotal(sel({ planCode: PLAN_TRIAL, branchSeats: 2 }), CATALOG, paid())).toBe(0);
  });

  it('never raises a delivery line or a per-branch line, even when the catalog still sells the old add-on', () => {
    for (const catalog of [CATALOG, CATALOG_WITH_OLD_DELIVERY]) {
      const lines = oneTimeLines(sel({ branchSeats: 3 }), catalog, paid());
      expect(lines.map((l) => l.code)).toEqual([PLAN_BASE, PRODUCT_EXTRA_BRANCH]);
      expect(lines.every((l) => l.branchId === undefined)).toBe(true);
      expect(packageOneTimeTotal(sel({ branchSeats: 3 }), catalog, paid())).toBe(377);
    }
  });

  it('NOTHING_PAID is the plan and no seats, with no delivery state', () => {
    expect(NOTHING_PAID).toEqual({ basePaid: false, seatsPaid: 0 });
  });
});

describe('every feature included', () => {
  it('the plan grants exactly card payment and delivery, however many branches', () => {
    for (let n = 1; n <= 3; n++) {
      expect([...selectionFeatures(sel({ branchSeats: n }), CATALOG)].sort()).toEqual(['card_payment', 'delivery']);
    }
  });

  it('the same as the trial, so converting switches nothing off', () => {
    expect([...selectionFeatures(sel({ planCode: PLAN_TRIAL }), CATALOG)].sort()).toEqual([
      'card_payment',
      'delivery',
    ]);
  });

  it('the withdrawn delivery product adds nothing even if it is still in the catalog', () => {
    expect([...selectionFeatures(sel({ branchSeats: 2 }), CATALOG_WITH_OLD_DELIVERY)].sort()).toEqual([
      'card_payment',
      'delivery',
    ]);
  });

  it('keeps the old product code as a deprecated name for the delivery feature key', () => {
    expect(FEATURE_DELIVERY).toBe('delivery');
    expect(ADDON_DELIVERY).toBe(FEATURE_DELIVERY);
  });
});

describe('per-branch delivery', () => {
  const branchPayload = (delivery: boolean) =>
    parseEntitlements({
      restaurant_id: 'r1',
      branch_id: BRANCH_A,
      plan_code: 'base',
      status: 'active',
      entitled: true,
      entitled_through: new Date(Date.now() + 86_400_000).toISOString(),
      branch_seats: 2,
      branches_used: 2,
      monthly_total: 98,
      features: { card_payment: true, delivery },
      addons: [],
      delivery_branch_ids: delivery ? [BRANCH_A, BRANCH_B] : [BRANCH_B],
    });

  it('deliversHere reads the branch-resolved payload: a branch can switch delivery off', () => {
    expect(deliversHere(branchPayload(true))).toBe(true);
    expect(deliversHere(branchPayload(false))).toBe(false);
  });

  it('carries every delivering branch of the restaurant', () => {
    expect(branchPayload(true).deliveryBranchIds).toEqual([BRANCH_A, BRANCH_B]);
    expect(branchPayload(false).deliveryBranchIds).toEqual([BRANCH_B]);
  });

  it('fails closed on a payload that never mentions delivery', () => {
    const e = parseEntitlements({ restaurant_id: 'r1', entitled: false });
    expect(deliversHere(e)).toBe(false);
    expect(e.deliveryBranchIds).toEqual([]);
  });

  it('a lapsed deadline switches delivery off everywhere', () => {
    const lapsed = parseEntitlements({
      restaurant_id: 'r1',
      entitled: true,
      entitled_through: '2020-01-01T00:00:00Z',
      features: { delivery: true },
      delivery_branch_ids: [BRANCH_A],
    });
    expect(deliversHere(lapsed)).toBe(false);
    // ownsFeature's data is still there, so a rider can be told which branch it was.
    expect(lapsed.deliveryBranchIds).toEqual([BRANCH_A]);
  });
});

describe('pre-filling the plan page', () => {
  it('starts from the plan and the branches the restaurant pays for, nothing about delivery', () => {
    const e = parseEntitlements({
      restaurant_id: 'r1',
      plan_code: 'base',
      status: 'active',
      entitled: true,
      entitled_through: new Date(Date.now() + 86_400_000).toISOString(),
      branch_seats: 2,
      features: { card_payment: true, delivery: true },
      delivery_branch_ids: [BRANCH_A],
    });
    expect(currentSelection(e)).toEqual({ planCode: PLAN_BASE, branchSeats: 2 });
  });

  it('a trial pre-fills as the FavorNoms Plan, with the branches it has', () => {
    const trial = parseEntitlements({
      restaurant_id: 'r1',
      plan_code: 'trial',
      status: 'trialing',
      entitled: true,
      entitled_through: new Date(Date.now() + 86_400_000).toISOString(),
      branch_seats: 1,
      features: { card_payment: true, delivery: true },
      delivery_branch_ids: [BRANCH_A],
    });
    expect(currentSelection(trial)).toEqual({ planCode: PLAN_BASE, branchSeats: 1 });
  });

  it('no subscription at all pre-fills one branch of the plan', () => {
    expect(currentSelection(null)).toEqual({ planCode: PLAN_BASE, branchSeats: 1 });
    expect(currentSelection(DENIED_ENTITLEMENTS)).toEqual({ planCode: PLAN_BASE, branchSeats: 1 });
  });
});

describe('discount refusals read as words, not codes', () => {
  it('decodes the request-time refusal', () => {
    expect(describeBillingError(new Error('discount_invalid:code_expired'))).toEqual({
      kind: 'discount',
      reason: 'code_expired',
    });
  });

  it('decodes the guessing limit, which request_package_change answers in the same shape', () => {
    expect(describeBillingError(new Error('discount_invalid:rate_limited'))).toEqual({
      kind: 'discount',
      reason: 'rate_limited',
    });
  });

  it('says why in every interface language', () => {
    expect(discountReasonMessage('per_restaurant_limit_reached', 'en')).toBe(
      'You have already used that code.',
    );
    for (const locale of ['en', 'es', 'vi', 'th'] as const) {
      expect(discountReasonMessage('code_expired', locale).length).toBeGreaterThan(0);
    }
  });

  // Every reason the server can answer has its own sentence in all four languages -- none of
  // them falls through to the generic "could not be applied", which would tell a merchant who
  // hit the guessing limit nothing about waiting.
  it('has a sentence of its own for every reason, in every language', () => {
    for (const locale of ['en', 'es', 'vi', 'th'] as const) {
      const generic = discountReasonMessage('unknown', locale);
      const seen = new Set<string>();
      for (const reason of DISCOUNT_REASONS) {
        const text = discountReasonMessage(reason, locale);
        expect(text, `${locale}:${reason}`).not.toBe(generic);
        seen.add(text);
      }
      expect(seen.size, locale).toBe(DISCOUNT_REASONS.length);
    }
  });

  it('tells a merchant past the guessing limit to wait, in their language', () => {
    expect(discountReasonMessage('rate_limited', 'en')).toBe(
      'Too many codes tried. Wait 15 minutes, then try again.',
    );
    expect(discountReasonMessage('rate_limited', 'th')).toBe(
      'ลองรหัสหลายครั้งเกินไป โปรดรอ 15 นาทีแล้วลองอีกครั้ง',
    );
    expect(discountReasonMessage('rate_limited', 'es')).toContain('15');
    expect(discountReasonMessage('rate_limited', 'vi')).toContain('15');
  });

  // Unknown, switched-off and not-yet-started codes are one answer on the server, so the words
  // must not claim one of the three ("we do not recognise it" is false for a switched-off code).
  it('says one thing for a code that cannot be used, whatever the reason behind it', () => {
    expect(discountReasonMessage('invalid_code', 'en')).toBe(
      'That code is not valid. Check it and try again.',
    );
    expect(DISCOUNT_REASONS as readonly string[]).not.toContain('code_inactive');
    expect(DISCOUNT_REASONS as readonly string[]).not.toContain('code_not_started');
  });

  it('never leaks an unrecognised reason onto the page', () => {
    expect(discountReasonMessage('some_new_thing', 'en')).toBe('That code could not be applied.');
    expect(discountReasonMessage(null, 'en')).toBe('That code could not be applied.');
  });
});

describe('what is withdrawn', () => {
  it('no longer reads which branches had their delivery unlock bought: there is none to buy', () => {
    const e = parseEntitlements({
      restaurant_id: 'r1',
      entitled: true,
      entitled_through: new Date(Date.now() + 86_400_000).toISOString(),
      delivery_branch_ids: [BRANCH_A],
      // Still in the payload for old readers (docs §4.2).
      delivery_unlocked_branch_ids: [BRANCH_A, BRANCH_B],
    });
    expect(e.deliveryBranchIds).toEqual([BRANCH_A]);
    expect('deliveryUnlockedBranchIds' in e).toBe(false);
    expect('deliveryUnlockedBranchIds' in DENIED_ENTITLEMENTS).toBe(false);
  });

  it('no longer exports a product code for the withdrawn AI Suite, but still parses its key', () => {
    expect('ADDON_AI_SUITE' in shared).toBe(false);
    expect(FEATURE_KEYS).toContain('ai_suite');
  });
});

describe('how the restaurant pays the platform', () => {
  it('reads the card rail from billing_rail', () => {
    expect(parseEntitlements({ restaurant_id: 'r1', billing_rail: 'stripe' }).billingRail).toBe('stripe');
    expect(parseEntitlements({ restaurant_id: 'r1', billing_rail: 'manual' }).billingRail).toBe('manual');
  });

  it('reads anything else as the manual rail, the one whose deadline is warned about', () => {
    // An older payload has no key; a typo or another type must not silence the countdown.
    for (const raw of [undefined, null, '', 'STRIPE', 'card', true, 1, { rail: 'stripe' }]) {
      expect(parseEntitlements({ restaurant_id: 'r1', billing_rail: raw }).billingRail, String(raw)).toBe('manual');
    }
    expect(parseEntitlements(null).billingRail).toBe('manual');
    expect(DENIED_ENTITLEMENTS.billingRail).toBe('manual');
  });

  it('reads when a card subscription set to end ends, for every role (ui-rr-3)', () => {
    const at = '2026-10-26T12:00:00+00:00';
    expect(
      parseEntitlements({ restaurant_id: 'r1', billing_rail: 'stripe', billing_ends_at: at }).billingEndsAt,
    ).toBe(at);
  });

  it('reads no end date as a subscription that renews', () => {
    // An older payload has no key; a value that is not a readable date is no date to count down to.
    for (const raw of [undefined, null, '', 'soon', 42, true, { at: '2026-10-26' }]) {
      expect(parseEntitlements({ restaurant_id: 'r1', billing_ends_at: raw }).billingEndsAt, String(raw)).toBeNull();
    }
    expect(parseEntitlements(null).billingEndsAt).toBeNull();
    expect(DENIED_ENTITLEMENTS.billingEndsAt).toBeNull();
  });
});

describe('the monthly discount (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md)', () => {
  it('reads the running discount beside the net monthly total', () => {
    const e = parseEntitlements({
      restaurant_id: 'r1',
      monthly_total: 0,
      monthly_list_total: 98,
      monthly_discount: 98,
      monthly_discount_code: 'FREE3',
      monthly_discount_months: 3,
      monthly_discount_ends_at: '2027-03-12T00:00:00+00:00',
    });
    expect(e).toMatchObject({
      monthlyTotal: 0,
      monthlyListTotal: 98,
      monthlyDiscount: 98,
      monthlyDiscountCode: 'FREE3',
      monthlyDiscountMonths: 3,
      monthlyDiscountEndsAt: '2027-03-12T00:00:00+00:00',
    });
  });

  it('reads an older payload as no discount, with the list price equal to the net one', () => {
    // A server from before the migration sends monthly_total alone, and it is the list price.
    const e = parseEntitlements({ restaurant_id: 'r1', monthly_total: 98 });
    expect(e).toMatchObject({
      monthlyTotal: 98,
      monthlyListTotal: 98,
      monthlyDiscount: 0,
      monthlyDiscountCode: null,
      monthlyDiscountMonths: null,
      monthlyDiscountEndsAt: null,
    });
    expect(DENIED_ENTITLEMENTS).toMatchObject({ monthlyListTotal: 0, monthlyDiscount: 0, monthlyDiscountCode: null });
  });

  it('adds a discount back when the list total is missing, and ignores the details of none', () => {
    expect(parseEntitlements({ monthly_total: 24.5, monthly_discount: 24.5 }).monthlyListTotal).toBe(49);
    // "Every month" is what a null month count means; a junk one is not a count.
    expect(parseEntitlements({ monthly_total: 0, monthly_discount: 49, monthly_discount_months: 'x' }).monthlyDiscountMonths).toBeNull();
    expect(parseEntitlements({ monthly_total: 0, monthly_discount: 49, monthly_discount_months: 0 }).monthlyDiscountMonths).toBeNull();
    // No discount: a stray code or date is not shown as one.
    const none = parseEntitlements({
      monthly_total: 49,
      monthly_discount: 0,
      monthly_discount_code: 'OLD',
      monthly_discount_ends_at: '2027-01-01T00:00:00Z',
    });
    expect(none.monthlyDiscountCode).toBeNull();
    expect(none.monthlyDiscountEndsAt).toBeNull();
    expect(parseEntitlements({ monthly_total: 49, monthly_discount: -5 }).monthlyDiscount).toBe(0);
  });

  it('says why a monthly code is refused to a restaurant paying by card, in every language', () => {
    expect(DISCOUNT_REASONS as readonly string[]).toContain('monthly_needs_invoice');
    for (const locale of ['en', 'es', 'th', 'vi'] as const) {
      const text = discountReasonMessage('monthly_needs_invoice', locale);
      expect(text).not.toBe(discountReasonMessage('unknown', locale));
      expect(text).toContain('FavorNoms');
    }
  });
});

describe('the Phase 2 feature registry (docs/phase2/wave0-foundation.md §2)', () => {
  const NEW_KEYS = [
    'group_ordering',
    'catering',
    'meal_plans',
    'corporate',
    'saved_cards',
    'courier_delivery',
    'ai_analyst',
    'customer_map',
    'link_tracking',
    'pos_integration',
  ];

  it('has 16 unique keys, the new ones appended after the old six', () => {
    expect(FEATURE_KEYS).toHaveLength(16);
    expect(new Set(FEATURE_KEYS).size).toBe(16);
    expect(FEATURE_KEYS.slice(0, 6)).toEqual([
      'card_payment',
      'ai_menu_import',
      'delivery',
      'ai_suite',
      'digital_signage',
      'ai_voice',
    ]);
    expect(FEATURE_KEYS.slice(6)).toEqual(NEW_KEYS);
  });

  it('names every key in all four languages', () => {
    for (const locale of ['en', 'es', 'vi', 'th'] as const) {
      for (const key of FEATURE_KEYS) {
        const label = featureLabel(key, locale);
        expect(label, `${locale} ${key}`).not.toBe(key);
        expect(label.trim(), `${locale} ${key}`).not.toBe('');
      }
    }
    expect(featureLabel('link_tracking')).toBe('Link tracking');
  });

  it('uses the §2.1 labels for the new keys in each language', () => {
    // featureLabel falls back to English, so only this table catches a missing translation.
    const TABLE: Record<string, [string, string, string, string]> = {
      group_ordering: ['Group ordering', 'Pedidos en grupo', 'Đặt món theo nhóm', 'สั่งอาหารแบบกลุ่ม'],
      catering: ['Catering', 'Catering', 'Đặt tiệc (catering)', 'จัดเลี้ยง (Catering)'],
      meal_plans: ['Meal plans', 'Planes de comidas', 'Gói bữa ăn', 'แพ็กเกจมื้ออาหาร'],
      corporate: ['Corporate accounts', 'Cuentas corporativas', 'Tài khoản doanh nghiệp', 'บัญชีองค์กร'],
      saved_cards: ['Saved cards', 'Tarjetas guardadas', 'Thẻ đã lưu', 'บัตรที่บันทึกไว้'],
      courier_delivery: ['Courier delivery', 'Entrega por mensajería', 'Giao qua đơn vị vận chuyển', 'ส่งผ่านบริษัทขนส่ง'],
      ai_analyst: ['AI analyst', 'Analista IA', 'Trợ lý phân tích AI', 'ผู้ช่วยวิเคราะห์ AI'],
      customer_map: ['Customer map', 'Mapa de clientes', 'Bản đồ khách hàng', 'แผนที่ลูกค้า'],
      link_tracking: ['Link tracking', 'Seguimiento de enlaces', 'Theo dõi liên kết', 'ติดตามลิงก์'],
      pos_integration: ['POS integration', 'Integración con POS', 'Kết nối POS', 'เชื่อมต่อ POS'],
    };
    expect(Object.keys(TABLE)).toEqual(NEW_KEYS);
    for (const [key, labels] of Object.entries(TABLE)) {
      (['en', 'es', 'vi', 'th'] as const).forEach((locale, i) => {
        expect(featureLabel(key, locale), `${locale} ${key}`).toBe(labels[i]);
      });
    }
  });
});

describe('branchSwitchOn: the per-branch opt-in (§2.2)', () => {
  const OPT_IN: Array<[FeatureKey, string]> = [
    ['catering', 'catering_enabled'],
    ['meal_plans', 'meal_plans_enabled'],
    ['corporate', 'corporate_enabled'],
    ['pos_integration', 'pos_integration_enabled'],
    ['digital_signage', 'signage_enabled'],
  ];

  it('group ordering is on unless the branch says exactly false', () => {
    expect(branchSwitchOn({}, 'group_ordering')).toBe(true);
    expect(branchSwitchOn({ group_orders_enabled: true }, 'group_ordering')).toBe(true);
    expect(branchSwitchOn({ group_orders_enabled: false }, 'group_ordering')).toBe(false);
    // A wrong type is not "false" (the database CHECK refuses it anyway).
    expect(branchSwitchOn({ group_orders_enabled: 'false' }, 'group_ordering')).toBe(true);
    expect(branchSwitchOn({ group_orders_enabled: null }, 'group_ordering')).toBe(true);
  });

  for (const [key, setting] of OPT_IN) {
    it(`${key} is off until ${setting} is exactly true`, () => {
      expect(branchSwitchOn({}, key)).toBe(false);
      expect(branchSwitchOn({ [setting]: true }, key)).toBe(true);
      expect(branchSwitchOn({ [setting]: false }, key)).toBe(false);
      expect(branchSwitchOn({ [setting]: 'true' }, key)).toBe(false);
      expect(branchSwitchOn({ [setting]: 1 }, key)).toBe(false);
      // Another feature's switch does not open this one.
      expect(branchSwitchOn({ group_orders_enabled: true, courier_mode: 'manual' }, key)).toBe(false);
    });
  }

  it('courier delivery is on for any courier_mode but off', () => {
    expect(branchSwitchOn({}, 'courier_delivery')).toBe(false);
    expect(branchSwitchOn({ courier_mode: null }, 'courier_delivery')).toBe(false);
    expect(branchSwitchOn({ courier_mode: 'off' }, 'courier_delivery')).toBe(false);
    expect(branchSwitchOn({ courier_mode: true }, 'courier_delivery')).toBe(false);
    for (const mode of ['own_first', 'courier_only', 'manual']) {
      expect(branchSwitchOn({ courier_mode: mode }, 'courier_delivery'), mode).toBe(true);
    }
  });

  it('a key with no switch is always on', () => {
    for (const key of [
      'saved_cards',
      'ai_analyst',
      'customer_map',
      'link_tracking',
      'ai_menu_import',
      'card_payment',
      'delivery',
      'ai_suite',
      'ai_voice',
    ] as const) {
      expect(branchSwitchOn({}, key), key).toBe(true);
      expect(branchSwitchOn({ catering_enabled: false }, key), key).toBe(true);
    }
  });

  it('reads anything that is not an object as no settings at all', () => {
    for (const settings of [null, undefined, 'x', 42, true, []]) {
      expect(branchSwitchOn(settings, 'group_ordering'), String(settings)).toBe(true);
      expect(branchSwitchOn(settings, 'catering'), String(settings)).toBe(false);
      expect(branchSwitchOn(settings, 'courier_delivery'), String(settings)).toBe(false);
      expect(branchSwitchOn(settings, 'link_tracking'), String(settings)).toBe(true);
    }
  });
});

describe('branchFeatureOn: granted, paid up and switched on', () => {
  const ent = (features: Record<string, boolean>, through = new Date(Date.now() + 86_400_000).toISOString()) =>
    parseEntitlements({ restaurant_id: 'r1', entitled: true, entitled_through: through, features });

  it('is on only when all three hold', () => {
    expect(branchFeatureOn(ent({ catering: true }), { catering_enabled: true }, 'catering')).toBe(true);
    expect(branchFeatureOn(ent({ group_ordering: true }), {}, 'group_ordering')).toBe(true);
  });

  it('is off when the restaurant is not entitled', () => {
    expect(
      branchFeatureOn(ent({ catering: true }, '2020-01-01T00:00:00Z'), { catering_enabled: true }, 'catering'),
    ).toBe(false);
    expect(branchFeatureOn(null, { catering_enabled: true }, 'catering')).toBe(false);
    expect(branchFeatureOn(DENIED_ENTITLEMENTS, {}, 'link_tracking')).toBe(false);
  });

  it('is off when the key is not granted, whatever the branch switch says', () => {
    expect(branchFeatureOn(ent({ card_payment: true }), { catering_enabled: true }, 'catering')).toBe(false);
    expect(branchFeatureOn(ent({ card_payment: true }), {}, 'group_ordering')).toBe(false);
  });

  it('is off when the branch switch is off', () => {
    expect(branchFeatureOn(ent({ catering: true }), {}, 'catering')).toBe(false);
    expect(branchFeatureOn(ent({ group_ordering: true }), { group_orders_enabled: false }, 'group_ordering')).toBe(
      false,
    );
    expect(branchFeatureOn(ent({ courier_delivery: true }), { courier_mode: 'off' }, 'courier_delivery')).toBe(false);
  });
});
