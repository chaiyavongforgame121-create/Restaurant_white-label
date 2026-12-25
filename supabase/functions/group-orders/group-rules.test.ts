// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/group-orders/group-rules.test.ts
// No permissions, no network. The same rules run under Vitest, beside the storefront's own pricing,
// in packages/shared/src/utils/group-rules-edge.test.ts.
import { ORDER_PRICING_CASES } from '../_shared/order-pricing.cases.ts';
import { type CoreGroup, lineTotal } from '../_shared/order-pricing.ts';
import { participantHoldCents, type ParticipantPayState, planSettlement } from '../_shared/payment-policy.ts';
import {
  allowedOnRound,
  budgetRefusal,
  type ComboRow,
  estimateOwedCents,
  finishFailure,
  fitsRound,
  type GroupLineIn,
  groupMaxPeople,
  type GroupOrderMoney,
  guaranteeSizeCents,
  holdStep,
  type MenuItemRow,
  type MenuLookup,
  type PayPolicy,
  payPolicyOf,
  placeOrderBody,
  portionsOf,
  priceGroupLines,
  type RoundLimits,
  type RoundTimes,
  settlementHolds,
  settlementOwed,
  type SettlementRow,
  submitCode,
  type SubmitClaim,
} from './group-rules.ts';

function same(actual: unknown, expected: unknown, what = '') {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, norm(x)]),
      );
    }
    return v;
  };
  const a = JSON.stringify(norm(actual));
  const b = JSON.stringify(norm(expected));
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

const BRANCH = '00000000-0000-4000-8000-00000000000b';
const OTHER = '00000000-0000-4000-8000-0000000000ff';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-20T12:00:00Z');
/** Due 3 hours after the cutoff. */
const TIMES: RoundTimes = { cutoff_at: '2026-12-21T06:00:00Z', service_at: '2026-12-21T09:00:00+00:00' };
const OPEN: RoundLimits & RoundTimes = { allowed_item_ids: null, allowed_combo_ids: null, allowed_category_ids: null, ...TIMES };

const dish = (n: number, over: Partial<MenuItemRow> = {}): MenuItemRow => ({
  id: id(n),
  branch_id: BRANCH,
  name: `Dish ${n}`,
  price: 15.99,
  is_active: true,
  category_id: id(900),
  available_channels: [],
  out_of_stock: false,
  sold_out_until: null,
  min_qty: 1,
  lead_hours: 0,
  menu_categories: { menu_scope: 'regular' },
  ...over,
});
const combo = (n: number, over: Partial<ComboRow> = {}): ComboRow => ({
  id: id(n),
  branch_id: BRANCH,
  name: `Set ${n}`,
  total_price: '24.50',
  is_active: true,
  archived_at: null,
  ...over,
});
function menu(items: MenuItemRow[], combos: ComboRow[] = [], groups: Record<string, readonly CoreGroup[]> = {}): MenuLookup {
  return {
    branchId: BRANCH,
    items: new Map(items.map((r) => [r.id, r])),
    combos: new Map(combos.map((r) => [r.id, r])),
    groupsOf: (d) => groups[d] ?? [],
  };
}
const refusal = (r: ReturnType<typeof priceGroupLines>) => (r.ok ? null : r.refusal);

// ---------------------------------------------------------------------------------------------
// allowedOnRound

Deno.test('allowedOnRound: no limit, item id, category, combo, empty lists', () => {
  const d = { menu_item_id: 'd1', category_id: 'c1' };
  const c = { combo_id: 's1' };
  same([allowedOnRound(d, OPEN), allowedOnRound(c, OPEN)], [true, true], 'all null');
  const items = { allowed_item_ids: ['d1'], allowed_combo_ids: null, allowed_category_ids: null };
  same([allowedOnRound(d, items), allowedOnRound({ menu_item_id: 'd2' }, items), allowedOnRound(c, items)], [true, false, false], 'item');
  const cats = { allowed_item_ids: null, allowed_combo_ids: null, allowed_category_ids: ['c1'] };
  same([allowedOnRound(d, cats), allowedOnRound({ menu_item_id: 'd2', category_id: null }, cats)], [true, false], 'category');
  const party = { allowed_item_ids: [], allowed_combo_ids: ['s1'], allowed_category_ids: [] };
  same([allowedOnRound(c, party), allowedOnRound({ combo_id: 's2' }, party), allowedOnRound(d, party)], [true, false, false], 'combo');
  const nothing = { allowed_item_ids: [], allowed_combo_ids: [], allowed_category_ids: [] };
  same([allowedOnRound(d, nothing), allowedOnRound(c, nothing)], [false, false], 'empty lists');
});

// ---------------------------------------------------------------------------------------------
// fitsRound: what place-order would refuse at the cutoff is never offered

const FITS: Array<[string, Partial<MenuItemRow>, boolean]> = [
  ['an ordinary dish', {}, true],
  ['no category', { menu_categories: null }, true],
  ['in the menu and in Catering', { menu_categories: { menu_scope: 'both' } }, true],
  ['Catering only', { menu_categories: { menu_scope: 'catering' } }, false],
  ['a minimum of 2', { min_qty: 2 }, false],
  ['a lead time of exactly the 3 hours', { lead_hours: 3 }, true],
  ['a longer lead time', { lead_hours: 4 }, false],
];
for (const [name, over, fits] of FITS) {
  Deno.test(`fitsRound: ${name}`, () => {
    same(fitsRound(dish(1, over), TIMES), fits);
    // Both save paths go through priceGroupLines.
    same(refusal(priceGroupLines(one({ quantity: 2 }), menu([dish(1, over)]), 'pickup', OPEN, NOW)), fits ? null : { error: 'not_on_group_menu', item_id: id(1) });
  });
}

// ---------------------------------------------------------------------------------------------
// priceGroupLines: refusals

const one = (line: Partial<GroupLineIn>): GroupLineIn[] => [{ menu_item_id: id(1), quantity: 1, ...line } as GroupLineIn];
const REQUIRED: CoreGroup = {
  id: 'g-size',
  name: 'Size',
  source_group_id: null,
  kind: 'size',
  selection_type: 'single',
  is_required: true,
  min_select: 1,
  max_select: 1,
  free_quantity: 0,
  options: [{ id: 'o-l', name: 'Large', price_delta: 2, max_quantity: 1, rules: [] }],
};

const REFUSALS: Array<[string, MenuLookup, GroupLineIn[], string, Record<string, unknown>?]> = [
  ['inactive dish', menu([dish(1, { is_active: false })]), one({}), 'item_unavailable'],
  ['unknown dish', menu([]), one({}), 'item_unavailable'],
  ['another branch', menu([dish(1, { branch_id: OTHER })]), one({}), 'item_unavailable'],
  ['channel not offered', menu([dish(1, { available_channels: ['dine_in'] })]), one({}), 'item_unavailable'],
  ['out of stock', menu([dish(1, { out_of_stock: true })]), one({}), 'item_unavailable'],
  ['sold out until later', menu([dish(1, { sold_out_until: '2026-12-20T13:00:00Z' })]), one({}), 'item_unavailable'],
  ['combo archived', menu([], [combo(5, { archived_at: '2026-12-01T00:00:00Z' })]), [{ combo_id: id(5), quantity: 1 }], 'item_unavailable'],
  ['combo inactive', menu([], [combo(5, { is_active: false })]), [{ combo_id: id(5), quantity: 1 }], 'item_unavailable'],
  ['required option missing', menu([dish(1)], [], { [id(1)]: [REQUIRED] }), one({}), 'modifier_selection_invalid', { reason: 'below_min', group_id: 'g-size' }],
  ['option not on the dish', menu([dish(1)], [], { [id(1)]: [REQUIRED] }), one({ modifier_selections: [{ option_id: 'o-x', quantity: 1 }] }), 'modifier_selection_invalid', { reason: 'not_on_item', option_id: 'o-x' }],
  ['quantity 0', menu([dish(1)]), one({ quantity: 0 }), 'bad_request'],
  ['quantity 100', menu([dish(1)]), one({ quantity: 100 }), 'bad_request'],
  ['quantity 1.5', menu([dish(1)]), one({ quantity: 1.5 }), 'bad_request'],
  ['both ids', menu([dish(1)]), one({ combo_id: id(5) }), 'bad_request'],
  ['not a uuid', menu([dish(1)]), one({ menu_item_id: 'pad-thai' }), 'bad_request'],
  ['options on a combo', menu([], [combo(5)]), [{ combo_id: id(5), quantity: 1, modifier_selections: [{ option_id: 'o-l', quantity: 1 }] }], 'bad_request'],
  ['a bad selection', menu([dish(1)]), one({ modifier_selections: [{ option_id: 'o-l', quantity: 21 }] }), 'bad_request'],
  ['a long note', menu([dish(1)]), one({ notes: 'x'.repeat(201) }), 'bad_request'],
  ['31 lines', menu([dish(1)]), Array.from({ length: 31 }, () => one({})[0]!), 'too_many_lines'],
];
for (const [name, m, lines, error, extra] of REFUSALS) {
  Deno.test(`priceGroupLines refuses: ${name}`, () => {
    const r = refusal(priceGroupLines(lines, m, 'pickup', OPEN, NOW));
    if (!r || r.error !== error) throw new Error(`${name}: expected ${error}, got ${JSON.stringify(r)}`);
    for (const [k, v] of Object.entries(extra ?? {})) same(r[k], v, `${name}.${k}`);
  });
}

Deno.test('priceGroupLines: off the round menu', () => {
  const limits = { ...TIMES, allowed_item_ids: [], allowed_combo_ids: [id(5)], allowed_category_ids: [] };
  same(refusal(priceGroupLines(one({}), menu([dish(1)]), 'pickup', limits, NOW)), { error: 'not_on_group_menu', item_id: id(1) });
  same(priceGroupLines([{ combo_id: id(5), quantity: 2 }], menu([], [combo(5)]), 'pickup', limits, NOW).ok, true);
});

Deno.test('priceGroupLines: sold out until an earlier time, the listed channel, 30 lines and an empty save are fine', () => {
  const m = menu([dish(1, { sold_out_until: '2026-12-20T11:00:00Z', available_channels: ['pickup', 'delivery'] })]);
  same(priceGroupLines(one({}), m, 'delivery', OPEN, NOW).ok, true);
  same(priceGroupLines(Array.from({ length: 30 }, () => one({})[0]!), m, 'pickup', OPEN, NOW).ok, true);
  same(priceGroupLines([], m, 'pickup', OPEN, NOW), { ok: true, lines: [], total: 0 });
});

// ---------------------------------------------------------------------------------------------
// priceGroupLines: the same money as place-order

for (const c of ORDER_PRICING_CASES) {
  Deno.test(`priceGroupLines prices as place-order: ${c.name}`, () => {
    const m = menu([dish(1, { price: '7.99' })], [], { [id(1)]: c.groups as readonly CoreGroup[] });
    const sel = c.picks.map(([option_id, quantity]) => ({ option_id, quantity }));
    const r = priceGroupLines(one({ quantity: 7, modifier_selections: sel, notes: '  no ice ' }), m, 'pickup', OPEN, NOW);
    if ('refusal' in c.expect) {
      same(refusal(r), { error: 'modifier_selection_invalid', item_id: id(1), ...c.expect.refusal });
      return;
    }
    if (!r.ok) throw new Error(`refused ${JSON.stringify(r.refusal)}`);
    const line = r.lines[0]!;
    same(line.modifiers, c.expect.entries, 'entries');
    same(line.line_total, lineTotal(7.99, c.expect.delta, 7), 'line_total');
    same([line.unit_price, line.quantity, line.notes, line.item_name], [7.99, 7, 'no ice', 'Dish 1']);
    same(r.total, line.line_total, 'total');
  });
}

Deno.test('priceGroupLines: free option units and the line cent, two lines summed exactly', () => {
  const extras: CoreGroup = {
    ...REQUIRED,
    id: 'g-x',
    kind: 'options',
    selection_type: 'multiple',
    is_required: false,
    min_select: 0,
    max_select: 5,
    free_quantity: 1,
    options: [{ id: 'o-egg', name: 'Egg', price_delta: 1.25, max_quantity: 3, rules: [] }],
  };
  const m = menu([dish(1, { price: 7.995 })], [combo(5, { total_price: 10.1 })], { [id(1)]: [extras] });
  const r = priceGroupLines(
    [{ menu_item_id: id(1), quantity: 7, modifier_selections: [{ option_id: 'o-egg', quantity: 3 }] }, { combo_id: id(5), quantity: 3 }],
    m,
    'pickup',
    OPEN,
    NOW,
  );
  if (!r.ok) throw new Error('refused');
  // (7.995 + 2 eggs at 1.25) x 7 = 73.465 -> 73.47; 3 x 10.10 = 30.30
  same(r.lines.map((l) => l.line_total), [73.47, 30.3]);
  same(r.lines[0]!.modifiers[0]!.free_quantity, 1);
  same(r.lines[0]!.modifier_selections, [{ option_id: 'o-egg', quantity: 3 }]);
  same(r.total, 103.77);
});

// ---------------------------------------------------------------------------------------------
// budgetRefusal, portionsOf

Deno.test('budgetRefusal: no budget, under, at, over (in cents)', () => {
  same(budgetRefusal(99, null), null);
  same(budgetRefusal(14.99, 15), null);
  same(budgetRefusal(0.1 + 0.2, 0.3), null);
  same(budgetRefusal(15, 15), null);
  same(budgetRefusal(15.01, 15), { error: 'over_budget', limit: 15, total: 15.01 });
});

Deno.test('portionsOf counts every quantity', () => {
  same(portionsOf([]), 0);
  same(portionsOf([{ quantity: 2 }, { quantity: 9 }]), 11);
});

// ---------------------------------------------------------------------------------------------
// placeOrderBody

const claim = (over: Partial<SubmitClaim['group']> = {}): SubmitClaim => ({
  state: 'ready',
  payment_method: 'cash',
  min_order: 0,
  round: { id: id(70), service_at: '2026-12-21T17:00:00Z' },
  group: {
    id: id(60),
    branch_id: BRANCH,
    channel: 'pickup',
    saved_address_id: id(80),
    organizer_user_id: id(50),
    organizer_name: '  Ann Lee ',
    contact_phone: '+15551234567',
    notes: '  ',
    ...over,
  },
  lines: [
    { menu_item_id: id(1), combo_id: null, quantity: 2, modifier_selections: [{ option_id: 'o-l', quantity: 1 }], notes: ' mild ', participant_id: id(40), display_name: ' Bo ', line_total: 10 },
    { menu_item_id: null, combo_id: id(5), quantity: 1, modifier_selections: [], notes: null, participant_id: id(41), display_name: 'Cy', line_total: 24.5 },
    { menu_item_id: id(1), combo_id: null, quantity: 1, modifier_selections: [], notes: null, participant_id: id(41), display_name: 'Cy', line_total: 5 },
  ],
});

Deno.test('placeOrderBody: dishes and combos split, every line tagged, names trimmed, no credits', () => {
  same(placeOrderBody(claim()), {
    branch_id: BRANCH,
    channel: 'pickup',
    source: 'web',
    customer_name: 'Ann Lee',
    customer_phone: '+15551234567',
    payment_method: 'cash',
    scheduled_for: '2026-12-21T17:00:00Z',
    items: [
      { menu_item_id: id(1), quantity: 2, notes: 'mild', modifier_selections: [{ option_id: 'o-l', quantity: 1 }], group_participant_id: id(40), recipient_name: 'Bo' },
      { menu_item_id: id(1), quantity: 1, modifier_selections: [], group_participant_id: id(41), recipient_name: 'Cy' },
    ],
    combos: [{ combo_id: id(5), quantity: 1, group_participant_id: id(41), recipient_name: 'Cy' }],
    group_order_id: id(60),
    group_round_id: id(70),
    acting_user_id: id(50),
  });
});

Deno.test('placeOrderBody: delivery sends the saved address, notes and a capped name', () => {
  const c = claim({ channel: 'delivery', notes: ' Gate 4 ' });
  c.lines[0]!.display_name = 'น'.repeat(70);
  const body = placeOrderBody(c);
  same([body.channel, body.saved_address_id, body.customer_notes], ['delivery', id(80), 'Gate 4']);
  same([...((body.items as Array<{ recipient_name: string }>)[0]!.recipient_name)].length, 60);
  for (const k of ['promo_code', 'reward_id', 'gift_card_code', 'discount_percent', 'tip_amount', 'customer_locale']) {
    same(k in body, false, k);
  }
});

Deno.test('placeOrderBody: a card claim goes as the split plan with the group tip; cash never does', () => {
  const card = { ...claim(), payment_method: 'card' as const };
  const body = placeOrderBody(card, { tipPercent: 15 });
  same([body.payment_method, body.payment_plan, body.group_tip_percent], ['card', 'split', 15]);
  same('payment_plan' in placeOrderBody(claim(), { tipPercent: 15 }), false, 'cash');
  same('payment_plan' in placeOrderBody(card), false, 'no split context');
});

Deno.test('placeOrderBody: a company pays for the whole group; no company, no key', () => {
  same(placeOrderBody(claim({ corporate_account_id: id(90), corporate_department_id: id(91) })), {
    ...placeOrderBody(claim()),
    corporate: { account_id: id(90), department_id: id(91), kind: 'group' },
  });
  same(placeOrderBody(claim({ corporate_account_id: id(90) })).corporate, { account_id: id(90), department_id: null, kind: 'group' });
  same('corporate' in placeOrderBody(claim({ corporate_account_id: null, corporate_department_id: null })), false);
});

Deno.test('submitCode: the reason a round keeps, with the dish it is about, and which feature is off when it is not groups', () => {
  same(submitCode(409, { error: 'item_unavailable', item_id: id(1) }), `item_unavailable:${id(1)}`);
  same(submitCode(409, { error: 'combo_unavailable', combo_id: id(2) }), `combo_unavailable:${id(2)}`);
  same(submitCode(409, { error: 'corporate_department_budget' }), 'corporate_department_budget');
  same(submitCode(403, { error: 'feature_not_entitled', feature: 'group_ordering' }), 'feature_not_entitled');
  same(submitCode(403, { error: 'feature_not_entitled', feature: 'corporate' }), 'corporate_off');
  same(submitCode(409, {}), 'http_409');
});

Deno.test('finishFailure: an order that stands is sent, also when the finish was lost; any other answer is why not', () => {
  for (const state of [null, 'submitted', 'already_in_kitchen']) same(finishFailure(state), null, String(state));
  for (const state of ['reopened', 'cancelled', 'order_cancelled', 'payment_failed', 'unsettled', 'not_found']) same(finishFailure(state), state);
});

// ---------------------------------------------------------------------------------------------
// Card pay (money §19.3)

const H = id(100);
const A = id(101);
const B = id(102);
const policy = (mode: PayPolicy['mode'], over: Partial<PayPolicy> = {}): PayPolicy => ({ mode, tipPercent: 15, hostCoversShared: false, capCents: null, ...over });

Deno.test('payPolicyOf and groupMaxPeople read the columns and settings as the database does', () => {
  same(payPolicyOf({ pay_mode: 'host_covers_per_person', tip_percent: 15, host_covers_shared: null, budget_per_person: '12.50' }), {
    mode: 'host_covers_per_person',
    tipPercent: 15,
    hostCoversShared: false,
    capCents: 1250,
  });
  same(payPolicyOf({ pay_mode: 'each_pays', tip_percent: null, host_covers_shared: true, budget_per_person: null }).capCents, null);
  same([undefined, null, {}, { group_max_people: 1 }, { group_max_people: 150 }, { group_max_people: 7.5 }, { group_max_people: '20' }].map((s) => groupMaxPeople(s as Record<string, unknown>)), [
    100, 100, 100, 2, 100, 8, 100,
  ]);
});

Deno.test('estimateOwedCents per mode: food, tax and card fee by food (floor, rest to the Host), own tip', () => {
  // Round food 39.99: tax r2(39.99 x 0.0825) = 3.30, fee r2(39.99 x 3%) = 1.20. A: 1250 + 103 + 37 + 188 tip.
  const est = (p: PayPolicy, foodCents: Record<string, number> = { [A]: 1250, others: 2749 }) =>
    estimateOwedCents({ meId: A, hostId: 'others', foodCents, taxRate: 0.0825, serviceFeePercent: 3, policy: p });
  same(est(policy('each_pays')), 1578);
  same(est(policy('each_pays', { hostCoversShared: true })), 1353, 'host covers shared: food and tax only');
  same(est(policy('host_covers_per_person', { capCents: 1000 })), 578, 'the part above the cap');
  same(est(policy('host_covers_per_person', { capCents: 2000 })), 0, 'under the cap');
  same(est(policy('host_pays_all')), 0);
  same(est(policy('pay_at_pickup')), 0);
  same(est(policy('each_pays'), { others: 2749 }), 0, 'no picks yet');
});

Deno.test('guaranteeSizeCents: each_pays on the own estimate (floor 20.00), host modes on the budget', () => {
  const size = (p: PayPolicy, over: { food?: Record<string, number>; bpp?: string | null; total?: string | null; max?: number; tax?: number; fee?: number } = {}) =>
    guaranteeSizeCents({
      policy: p,
      hostId: H,
      foodCents: over.food ?? { [H]: 1000, others: 3000 },
      taxRate: over.tax ?? 0,
      serviceFeePercent: over.fee ?? 0,
      budgetPerPerson: over.bpp ?? null,
      budgetTotal: over.total ?? null,
      maxPeople: over.max ?? 100,
    });
  same(size(policy('each_pays', { tipPercent: 0 })), 2000, 'floor');
  same(size(policy('each_pays', { tipPercent: 0 }), { food: { [H]: 5000 } }), 5500, 'own estimate + 10%');
  same(size(policy('each_pays', { tipPercent: 0 }), { total: '500.00' }), 2000, 'each_pays ignores a budget');
  // A full-budget order the Host pays alone: 10000 + tax 825 + fee 300 + tip 1000 = 12125, + 10% = 13338.
  same(size(policy('host_pays_all', { tipPercent: 10 }), { total: '100.00', tax: 0.0825, fee: 3 }), 13338);
  same(size(policy('host_covers_per_person', { tipPercent: 0, capCents: 1500 }), { bpp: '15.00', max: 4 }), 6600, '15.00 x 4 people');
  same(size(policy('host_pays_all', { tipPercent: 0 }), { total: '200.00', bpp: '15.00', max: 4 }), 22000, 'budget_total first');
  same(size(policy('host_pays_all', { tipPercent: 0 })), 4400, 'no budget: the Host covers what is picked');
  let threw = '';
  try {
    size(policy('pay_at_pickup'));
  } catch (e) {
    threw = (e as Error).message;
  }
  same(threw, 'pay_mode_invalid');
});

Deno.test('holdStep: every state, owed under 50 cents and not', () => {
  const row = { amountCents: 1000, authorizedCents: 1100 };
  const rows: [ParticipantPayState, number, string][] = [
    ['none', 49, 'none'],
    ['none', 1000, 'create'],
    ['authorizing', 49, 'release'],
    ['authorizing', 1000, 'replace'],
    ['declined', 49, 'release'],
    ['declined', 1000, 'create'],
    ['held', 49, 'release'],
    ['held', 1000, 'keep'],
    ['held', 1050, 'update:1050'],
    ['held', 1100, 'update:1100'],
    ['held', 900, 'update:900'],
    ['held', 1101, 'replace'],
    ['releasing', 49, 'none'],
    ['releasing', 1000, 'create'],
    ['released', 49, 'none'],
    ['released', 1000, 'create'],
    ['rehold_needed', 49, 'none'],
    ['rehold_needed', 1000, 'create'],
    ['refunding', 49, 'none'],
    ['refunding', 1000, 'create'],
    ['refunded', 49, 'none'],
    ['refunded', 1000, 'create'],
    ['captured_early', 49, 'refund'],
    ['captured_early', 1000, 'keep'],
    ['captured', 49, 'keep'],
    ['captured', 1000, 'keep'],
  ];
  for (const [state, owed, want] of rows) {
    const s = holdStep(state, row, owed);
    same(s.kind === 'update' ? `update:${s.cents}` : s.kind, want, `${state} ${owed}`);
  }
  same(holdStep('held', { amountCents: 1000, authorizedCents: null }, 1000).kind, 'replace', 'held without an authorized amount');
});

// §4's worked example: food H 2000, A 1250, B 749; tax 355; delivery 499; fee 120; tip 15 % (600).
const MONEY: GroupOrderMoney = { total_cents: 5573, tax_cents: 355, delivery_cents: 499, service_fee_cents: 120, tip_cents: 600, discount_cents: 0 };
const FOOD = { [A]: 1250, [B]: 749, [H]: 2000 };
const owedOf = (p: PayPolicy, money = MONEY) => settlementOwed({ money, foodByParticipant: FOOD, hostId: H, policy: p });

Deno.test('settlementOwed: §4 worked example in every card mode', () => {
  same(owedOf(policy('each_pays')), [{ participantId: A, cents: 1740 }, { participantId: B, cents: 1042 }, { participantId: H, cents: 2791 }]);
  same(owedOf(policy('each_pays', { hostCoversShared: true })), [
    { participantId: A, cents: 1360 },
    { participantId: B, cents: 815 },
    { participantId: H, cents: 3398 },
  ]);
  same(owedOf(policy('host_pays_all')), [{ participantId: H, cents: 5573 }]);
  same(owedOf(policy('host_covers_per_person', { capCents: 1500 })), [{ participantId: A, cents: 240 }, { participantId: H, cents: 5333 }]);
  // The Host with no food of their own still settles.
  same(settlementOwed({ money: { ...MONEY, total_cents: 3094, tax_cents: 176, tip_cents: 300 }, foodByParticipant: { [A]: 1250, [B]: 749 }, hostId: H, policy: policy('each_pays') })
    .reduce((a, o) => a + o.cents, 0), 3094);
});

Deno.test('settlementOwed: an order that does not add up is never split', () => {
  for (const money of [{ ...MONEY, total_cents: 5574 }, { ...MONEY, tip_cents: 599 }]) {
    let threw = '';
    try {
      owedOf(policy('each_pays'), money);
    } catch (e) {
      threw = (e as Error).message;
    }
    same(threw, 'split_total_mismatch');
  }
});

const payRow = (over: Partial<SettlementRow> & { id: string; group_participant_id: string }): SettlementRow => ({
  status: 'pending',
  amount: 10,
  authorized_amount: null,
  release_requested_at: null,
  refund_due: null,
  is_guarantee: false,
  captured_early: null,
  amount_refunded: null,
  payment_refunds: [],
  ...over,
});

Deno.test('settlementHolds: open holds and unrefunded early captures, at what they still hold', () => {
  same(
    settlementHolds([
      payRow({ id: id(1), group_participant_id: A, amount: 17.4, authorized_amount: 19.14 }),
      payRow({ id: id(2), group_participant_id: B }),
      payRow({ id: id(3), group_participant_id: B, status: 'failed', authorized_amount: 5 }),
      payRow({ id: id(4), group_participant_id: B, authorized_amount: 11.47, release_requested_at: '2026-12-20T12:00:00Z' }),
      payRow({
        id: id(5),
        group_participant_id: A,
        status: 'completed',
        amount: 10.42,
        captured_early: true,
        amount_refunded: '3.00',
        payment_refunds: [{ amount: 2, status: 'succeeded' }, { amount: 1, status: 'failed' }],
      }),
      payRow({ id: id(6), group_participant_id: A, status: 'completed', captured_early: true, refund_due: 10 }),
      payRow({ id: id(7), group_participant_id: A, status: 'voided', authorized_amount: 19.14 }),
      payRow({ id: id(8), group_participant_id: A, status: 'completed' }),
      payRow({ id: id(9), group_participant_id: H, is_guarantee: true, amount: 40, authorized_amount: 40 }),
    ]),
    [
      { paymentId: id(1), participantId: A, guarantee: false, authorizedCents: 1914, capturedEarlyCents: null },
      { paymentId: id(2), participantId: B, guarantee: false, authorizedCents: null, capturedEarlyCents: null },
      { paymentId: id(3), participantId: B, guarantee: false, authorizedCents: null, capturedEarlyCents: null },
      { paymentId: id(5), participantId: A, guarantee: false, authorizedCents: null, capturedEarlyCents: 742 },
      { paymentId: id(9), participantId: H, guarantee: true, authorizedCents: 4000, capturedEarlyCents: null },
    ],
  );
});

Deno.test('settlementOwed feeds planSettlement: collected equals the order total', () => {
  const sum = (plan: ReturnType<typeof planSettlement>, holds: ReturnType<typeof settlementHolds>) =>
    plan.captures.reduce((a, c) => a + c.cents, 0) +
    plan.attach.reduce((a, pid) => a + holds.find((h) => h.paymentId === pid)!.capturedEarlyCents!, 0) -
    plan.refunds.reduce((a, r) => a + r.cents, 0) +
    plan.hostShortfallCents +
    plan.writeOffCents;
  const guarantee = payRow({ id: id(9), group_participant_id: H, is_guarantee: true, amount: 40, authorized_amount: 40 });
  // Everyone held at participantHoldCents(owed): each captured at what they owe, the Host from the guarantee.
  const holds = settlementHolds([
    payRow({ id: id(1), group_participant_id: A, amount: 17.4, authorized_amount: participantHoldCents(1740) / 100 }),
    payRow({ id: id(2), group_participant_id: B, amount: 10.42, authorized_amount: participantHoldCents(1042) / 100 }),
    guarantee,
  ]);
  const owed = owedOf(policy('each_pays'));
  const plan = planSettlement({ owed, holds, hostParticipantId: H });
  same(plan.captures, [{ paymentId: id(1), cents: 1740 }, { paymentId: id(2), cents: 1042 }, { paymentId: id(9), cents: 2791 }]);
  same(sum(plan, holds), MONEY.total_cents);
  // B never confirmed: B's share moves to the Host's guarantee, B's row is released.
  const noB = settlementHolds([payRow({ id: id(1), group_participant_id: A, amount: 17.4, authorized_amount: 19.14 }), payRow({ id: id(2), group_participant_id: B }), guarantee]);
  const plan2 = planSettlement({ owed, holds: noB, hostParticipantId: H });
  same([plan2.captures, plan2.releases, plan2.hostShortfallCents], [[{ paymentId: id(1), cents: 1740 }, { paymentId: id(9), cents: 3833 }], [id(2)], 0]);
  same(sum(plan2, noB), MONEY.total_cents);
  // host_pays_all with a small guarantee: the rest by the Host's link.
  const plan3 = planSettlement({ owed: owedOf(policy('host_pays_all')), holds: settlementHolds([guarantee]), hostParticipantId: H });
  same([plan3.captures, plan3.hostShortfallCents], [[{ paymentId: id(9), cents: 4000 }], 1573]);
  same(sum(plan3, settlementHolds([guarantee])), MONEY.total_cents);
});
