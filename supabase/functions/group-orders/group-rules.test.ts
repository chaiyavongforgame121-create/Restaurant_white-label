// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/group-orders/group-rules.test.ts
// No permissions, no network. The same rules run under Vitest, beside the storefront's own pricing,
// in packages/shared/src/utils/group-rules-edge.test.ts.
import { ORDER_PRICING_CASES } from '../_shared/order-pricing.cases.ts';
import { type CoreGroup, lineTotal } from '../_shared/order-pricing.ts';
import {
  allowedOnRound,
  budgetRefusal,
  type ComboRow,
  type GroupLineIn,
  type MenuItemRow,
  type MenuLookup,
  placeOrderBody,
  portionsOf,
  priceGroupLines,
  type RoundLimits,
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
const OPEN: RoundLimits = { allowed_item_ids: null, allowed_combo_ids: null, allowed_category_ids: null };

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
  const limits = { allowed_item_ids: [], allowed_combo_ids: [id(5)], allowed_category_ids: [] };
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
