// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/pos-core.test.ts
// No permissions, no network. The Square objects are written from its public reference (2026-12-25), to be
// replaced by sandbox captures.
import {
  catalogChanges,
  type CatalogChanges,
  fulfillmentToOrderStatus,
  linkFromKey,
  NO_END,
  type OrderStatus,
  orderToSquare,
  type PosExtraction,
  type PosItem,
  type PosLink,
  type PushLine,
  type PushOrder,
  retryDelayMin,
  soldOutChanges,
  type SquareOrder,
  squarePayment,
  squareScopes,
  squareToExtraction,
} from './pos-core.ts';

function same(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

type Json = Record<string, unknown>;
const HERE = 'LOC1';
const NOW = Date.parse('2026-12-28T18:00:00Z');
const usd = (amount: number) => ({ amount, currency: 'USD' });

// ---------------------------------------------------------------------------------------------
// A small Square catalog

const variation = (id: string, name: string, cents: number | null, extra: Json = {}, data: Json = {}): Json => ({
  type: 'ITEM_VARIATION',
  id,
  present_at_all_locations: true,
  ...extra,
  item_variation_data: {
    name,
    ...(cents === null ? { pricing_type: 'VARIABLE_PRICING' } : { pricing_type: 'FIXED_PRICING', price_money: usd(cents) }),
    ...data,
  },
});
const item = (id: string, name: string, variations: Json[], data: Json = {}, extra: Json = {}): Json => ({
  type: 'ITEM', id, present_at_all_locations: true, ...extra, item_data: { name, variations, ...data },
});
const modifier = (id: string, name: string, cents: number, data: Json = {}): Json => ({
  type: 'MODIFIER', id, present_at_all_locations: true, modifier_data: { name, price_money: usd(cents), ...data },
});
const list = (id: string, name: string, modifiers: Json[], data: Json = {}, extra: Json = {}): Json => ({
  type: 'MODIFIER_LIST', id, present_at_all_locations: true, ...extra, modifier_list_data: { name, modifiers, ...data },
});
const category = (id: string, name: string, data: Json = {}, extra: Json = {}): Json => ({
  type: 'CATEGORY', id, ...extra, category_data: { name, ...data },
});

const ADDONS = list('L_ADD', 'Add-ons', [
  modifier('M_EGG', 'Fried egg', 200, { ordinal: 2 }),
  modifier('M_RICE', 'Extra rice', 150, { ordinal: 1, on_by_default: true }),
], { min_selected_modifiers: -1, max_selected_modifiers: 2 });
const SPICE = list('L_SPICE', 'Spice level', [modifier('M_MILD', 'Mild', 0), modifier('M_HOT', 'Hot', 0)], {
  min_selected_modifiers: 1,
  max_selected_modifiers: 1,
});

const PAD_THAI = item('I_PAD', '  Pad Thai ', [variation('V_PAD', 'Regular', 1595)], {
  description: '<b>old</b>',
  description_plaintext: 'Rice noodles',
  categories: [{ id: 'C_NOODLE', ordinal: 5 }],
  modifier_list_info: [
    { modifier_list_id: 'L_SPICE', ordinal: 2 },
    { modifier_list_id: 'L_ADD', ordinal: 1, enabled: true },
    { modifier_list_id: 'L_OFF', enabled: false },
  ],
});
const CURRY = item('I_CURRY', 'Green Curry', [
  variation('V_L', 'Large', 1850, {}, { ordinal: 3 }),
  variation('V_S', 'Small', 1200, {}, { ordinal: 1 }),
  variation('V_M', 'Medium', 1499, {}, { ordinal: 2 }),
], { categories: [{ id: 'C_NOODLE', ordinal: 1 }], modifier_list_info: [{ modifier_list_id: 'L_SPICE' }] });
const COFFEE = item('I_COFFEE', 'Coffee', [variation('V_COFFEE', 'Regular', 350)]);

const CATALOG = [category('C_NOODLE', 'Noodles'), category('C_EMPTY', 'Empty'), PAD_THAI, CURRY, COFFEE, ADDONS, SPICE];

const dishesOf = (x: PosExtraction): PosItem[] => x.categories.flatMap((c) => c.items);
const only = (objects: Json[]): PosItem | undefined => dishesOf(squareToExtraction(objects, HERE))[0];

Deno.test('squareToExtraction: categories, one price, sizes, lists', () => {
  const x = squareToExtraction(CATALOG, HERE);
  same(x.currency, 'USD', 'currency');
  same(x.categories.map((c) => [c.key, c.name, c.items.map((i) => i.key)]), [
    ['sq:cat:C_NOODLE', 'Noodles', ['sq:item:I_CURRY', 'sq:item:I_PAD']],
    ['sq:none', 'Square', ['sq:item:I_COFFEE']],
  ], 'categories in order, the dishes by their place in them, the rest under Square');
  const [curry, pad] = dishesOf(x);
  const spice = {
    key: 'sq:list:L_SPICE', name: 'Spice level', kind: 'options', required: true, min: 1, max: 1,
    options: [
      { key: 'sq:mod:M_MILD', name: 'Mild', price_delta: 0, max_quantity: 1, is_default: false },
      { key: 'sq:mod:M_HOT', name: 'Hot', price_delta: 0, max_quantity: 1, is_default: false },
    ],
  };
  same(pad, {
    key: 'sq:item:I_PAD', name: 'Pad Thai', description: 'Rice noodles', price: 15.95,
    groups: [
      {
        key: 'sq:list:L_ADD', name: 'Add-ons', kind: 'options', required: false, min: 0, max: 2,
        options: [
          { key: 'sq:mod:M_RICE', name: 'Extra rice', price_delta: 1.5, max_quantity: 1, is_default: true },
          { key: 'sq:mod:M_EGG', name: 'Fried egg', price_delta: 2, max_quantity: 1, is_default: false },
        ],
      },
      spice,
    ],
  }, 'one variation');
  same(curry, {
    key: 'sq:item:I_CURRY', name: 'Green Curry', description: null, price: 12,
    groups: [
      {
        key: 'sq:size:I_CURRY', name: 'Size', kind: 'size', required: true, min: 1, max: 1,
        options: [
          { key: 'sq:var:V_S', name: 'Small', price_delta: 0, max_quantity: 1, is_default: false },
          { key: 'sq:var:V_M', name: 'Medium', price_delta: 2.99, max_quantity: 1, is_default: false },
          { key: 'sq:var:V_L', name: 'Large', price_delta: 6.5, max_quantity: 1, is_default: false },
        ],
      },
      spice,
    ],
  }, 'three sizes above the lowest');
});

Deno.test('squareToExtraction: what is not sold here is left out', () => {
  const v = [variation('V', 'Regular', 500)];
  const rows: [string, Json, boolean][] = [
    ['plain', item('I', 'A', v), true],
    ['deleted', item('I', 'A', v, {}, { is_deleted: true }), false],
    ['absent here', item('I', 'A', v, {}, { absent_at_location_ids: [HERE] }), false],
    ['absent elsewhere', item('I', 'A', v, {}, { absent_at_location_ids: ['LOC2'] }), true],
    ['only elsewhere', item('I', 'A', v, {}, { present_at_all_locations: false, present_at_location_ids: ['LOC2'] }), false],
    ['only here', item('I', 'A', v, {}, { present_at_all_locations: false, present_at_location_ids: [HERE] }), true],
    ['archived', item('I', 'A', v, { is_archived: true }), false],
    ['food', item('I', 'A', v, { product_type: 'FOOD_AND_BEV' }), true],
    ['gift card', item('I', 'A', v, { product_type: 'GIFT_CARD' }), false],
    ['no variation here', item('I', 'A', [variation('V', 'R', 500, { is_deleted: true })]), false],
    ['stock-only variation', item('I', 'A', [variation('V', 'R', 500, {}, { sellable: false })]), false],
    ['no name', item('I', ' ', v), false],
  ];
  for (const [what, o, kept] of rows) same(!!only([o]), kept, what);
  same(squareToExtraction([null, 7, {}, { type: 'ITEM' }], HERE).categories, [], 'junk');
});

Deno.test('squareToExtraction: prices by location, and prices asked at the till', () => {
  const here = (o: Json) => ({ location_overrides: [{ location_id: 'LOC2', price_money: usd(1) }, { location_id: HERE, ...o }] });
  same(only([item('I', 'A', [variation('V', 'R', 500, {}, here({ price_money: usd(650) }))])])?.price, 6.5, 'the location price');
  same(only([item('I', 'A', [variation('V', 'R', 500, {}, here({ pricing_type: 'VARIABLE_PRICING' }))])])?.price, null, 'asked here only');
  const asked = only([item('I', 'A', [variation('V1', 'S', null), variation('V2', 'L', null)])]);
  same([asked?.price, asked?.groups], [null, []], 'no size has a price: the review asks for one');
  const mixed = only([item('I', 'A', [variation('V1', 'S', 500), variation('V2', 'Custom', null)])]);
  same([mixed?.price, mixed?.groups], [5, []], 'the one size with a price is the dish');
});

Deno.test('squareToExtraction: a category that cannot hold the dish is skipped', () => {
  const dish = (data: Json) => item('I', 'A', [variation('V', 'R', 500)], data);
  const cats = [
    category('C_KDS', 'Grill screen', { category_type: 'KITCHEN_CATEGORY' }),
    category('C_GONE', 'Old', {}, { is_deleted: true }),
    category('C_MAIN', 'Mains'),
  ];
  const at = (data: Json) => squareToExtraction([...cats, dish(data)], HERE).categories.map((c) => c.key);
  same(at({ categories: [{ id: 'C_KDS' }, { id: 'C_GONE' }, { id: 'C_MAIN' }] }), ['sq:cat:C_MAIN'], 'the first usable one');
  same(at({ reporting_category: { id: 'C_MAIN' } }), ['sq:cat:C_MAIN'], 'the reporting category');
  same(at({ category_id: 'C_MAIN' }), ['sq:cat:C_MAIN'], 'the old field');
  same(at({ categories: [{ id: 'C_GONE' }] }), ['sq:none'], 'none');
});

Deno.test('squareToExtraction: how many may be picked', () => {
  const two = [modifier('M1', 'A', 0), modifier('M2', 'B', 0)];
  const group = (data: Json, info: Json = {}) =>
    only([item('I', 'A', [variation('V', 'R', 500)], { modifier_list_info: [{ modifier_list_id: 'L', ...info }] }), list('L', 'L', two, data)])
      ?.groups[0];
  // [list, the dish's own, required, min, max, units of one option, key]
  const rows: [Json, Json, boolean, number, number | null, number, string][] = [
    [{}, {}, false, 0, null, 1, 'sq:list:L'],
    [{ selection_type: 'SINGLE' }, {}, false, 0, 1, 1, 'sq:list:L'],
    [{ selection_type: 'SINGLE', max_selected_modifiers: 0 }, {}, false, 0, null, 1, 'sq:list:L'],
    [{ min_selected_modifiers: 1, max_selected_modifiers: 1 }, {}, true, 1, 1, 1, 'sq:list:L'],
    [{ min_selected_modifiers: 1, max_selected_modifiers: 1 }, { min_selected_modifiers: -1, max_selected_modifiers: -1 }, true, 1, 1, 1, 'sq:list:L'],
    [{ min_selected_modifiers: 1, max_selected_modifiers: 1 }, { min_selected_modifiers: 1, max_selected_modifiers: 1 }, true, 1, 1, 1, 'sq:list:L'],
    [{ min_selected_modifiers: 1, max_selected_modifiers: 1 }, { min_selected_modifiers: 0, max_selected_modifiers: 2 }, false, 0, 2, 1, 'sq:list:L~0.2.1'],
    [{}, { min_selected_modifiers: 2, max_selected_modifiers: -1 }, true, 2, null, 1, 'sq:list:L~2.0.1'],
    [{ min_selected_modifiers: 5 }, {}, true, 2, null, 1, 'sq:list:L'],
    [{ min_selected_modifiers: 5, allow_quantities: true }, {}, true, 5, null, 20, 'sq:list:L'],
    [{ allow_quantities: true, max_selected_modifiers: 3 }, {}, false, 0, 3, 3, 'sq:list:L'],
    [{ allow_quantities: true, max_selected_modifiers: 1 }, {}, false, 0, 1, 1, 'sq:list:L'],
    [{ allow_quantities: true }, { allow_quantities: 'NO' }, false, 0, null, 1, 'sq:list:L~0.0.1'],
    [{}, { allow_quantities: 'YES' }, false, 0, null, 20, 'sq:list:L~0.0.20'],
  ];
  for (const [data, info, required, min, max, units, key] of rows) {
    const g = group(data, info)!;
    same([g.required, g.min, g.max, g.options[0]!.max_quantity, g.key], [required, min, max, units, key], JSON.stringify([data, info]));
    same(g.options[0]!.key, key.replace('sq:list:L', 'sq:mod:M1'), 'the options carry the same mark');
  }
  const none = (l: Json) => only([item('I', 'A', [variation('V', 'R', 500)], { modifier_list_info: [{ modifier_list_id: 'L' }] }), l])?.groups;
  same(none(list('L', 'Note', [], { modifier_type: 'TEXT' })), [], 'a text list');
  same(none(list('L', 'L', two, {}, { is_deleted: true })), [], 'a deleted list');
  same(none(list('L', 'L', [modifier('M1', 'A', 0, { hidden_online: true })])), [], 'nothing shown online');
});

Deno.test('squareToExtraction: texts and keys fit the import', () => {
  const long = item('I', '🌶'.repeat(200), [variation('V', 'R', 500)], { description: 'x'.repeat(3000) });
  const got = only([long])!;
  same([Array.from(got.name).length, got.description!.length], [120, 1000], 'cut by character');
  const id = 'W62UWFY35CWMYGVWK6TWJDNI';
  const g = only([
    item('I', 'A', [variation('V', 'R', 500)], { modifier_list_info: [{ modifier_list_id: id, max_selected_modifiers: 12, allow_quantities: 'YES' }] }),
    list(id, 'L', [modifier(id, 'A', 0)]),
  ])!.groups[0]!;
  same([g.key, g.key.length <= 64], [`sq:list:${id}~0.12.12`, true], 'import_menu_batch takes 64');
});

Deno.test('squareToExtraction: the name buyers see, and at most 40 options', () => {
  same(only([item('I', 'PAD-LG', [variation('V', 'R', 500)], { buyer_facing_name: 'Pad Thai' })])?.name, 'Pad Thai', 'buyer_facing_name');
  const many = (kind: string) => Array.from({ length: 45 }, (_, i) => `${kind}${i}`);
  const big = [
    item('I', 'A', many('V').map((id, i) => variation(id, id, 900 - i)), { modifier_list_info: [{ modifier_list_id: 'L' }] }),
    list('L', 'L', many('M').map((id) => modifier(id, id, 0))),
  ];
  const dish = only(big)!;
  same(dish.groups.map((g) => g.options.length), [40, 40], 'import_menu_batch takes 40 in a group');
  same([dish.price, Math.min(...dish.groups[0]!.options.map((o) => o.price_delta))], [8.61, 0], 'the cheapest of those it sends');
  const c = catalogChanges(big, imported(squareToExtraction(big, HERE)), HERE);
  same([c.newOptions.length, c.newOptions.slice(-6)[0]!.link.external_id, c.items[0]?.price], [10, 'V44', 8.56], 'the pull after it adds the rest');
});

Deno.test('squareToExtraction: a later import does not take the links of an earlier one', () => {
  const soup = item('I_SOUP', 'Tom Yum', [variation('V_SOUP', 'R', 900)], {
    modifier_list_info: [{ modifier_list_id: 'L_ADD' }, { modifier_list_id: 'L_SPICE', min_selected_modifiers: 0, max_selected_modifiers: 2 }],
  });
  const objects = [soup, ADDONS, SPICE];
  const second = squareToExtraction(objects, HERE, LINKS);
  same(dishesOf(second)[0]!.groups.map((g) => [g.key, g.options[0]!.key]), [
    ['sq:list:L_ADD~0.2.1.2', 'sq:mod:M_RICE~0.2.1.2'],
    ['sq:list:L_SPICE~0.2.1', 'sq:mod:M_MILD~0.2.1'],
  ], 'only a key that is taken gets a number');
  const links = [...LINKS, ...imported(second).filter((l) => l.external_type !== 'category')];
  same(dishesOf(squareToExtraction(objects, HERE, links))[0]!.groups.map((g) => g.key), ['sq:list:L_ADD~0.2.1.3', 'sq:list:L_SPICE~0.2.1.2'], 'the third');
  const eggs = [uuid('sq:mod:M_EGG'), uuid('sq:mod:M_EGG~0.2.1.2')];
  const now = [list('L_ADD', 'Add-ons', [modifier('M_EGG', 'Fried egg', 250, out()), modifier('M_RICE', 'Extra rice', 150), modifier('M_T', 'Tofu', 100)], { allow_quantities: true })];
  const c = catalogChanges(now, links, HERE);
  same(c.options, eggs.map((id) => ({ id, price_delta: 2.5 })), 'both groups follow the list');
  same(c.newOptions.map((o) => [o.link.external_id, o.max_quantity]), [['M_T', 20], ['M_T~0.2.1.2', 1]], 'the new one with its own limits');
  same(soldOutChanges(now, links, HERE, NOW).options, eggs.map((optionId) => ({ optionId, active: false })), 'sold out in both');
});

Deno.test('linkFromKey', () => {
  const rows: [string, unknown][] = [
    ['sq:item:I1', { external_type: 'item', external_id: 'I1' }],
    ['sq:var:V1', { external_type: 'variation', external_id: 'V1' }],
    ['sq:list:L1~0.2.1', { external_type: 'modifier_list', external_id: 'L1~0.2.1' }],
    ['sq:list:L1~0.2.1.2', { external_type: 'modifier_list', external_id: 'L1~0.2.1.2' }],
    ['sq:mod:M1', { external_type: 'modifier', external_id: 'M1' }],
    ['sq:cat:C1', { external_type: 'category', external_id: 'C1' }],
    ['sq:size:I1', null],
    ['sq:none', null],
    ['sq:item:', null],
    ['c1', null],
  ];
  for (const [key, link] of rows) same(linkFromKey(key), link, key);
});

// ---------------------------------------------------------------------------------------------
// The menu after an import: every key of the extraction linked to a row with the same values.

const uuid = (key: string) => `row:${key}`;
function imported(x: PosExtraction): PosLink[] {
  const out: PosLink[] = [];
  const add = (key: string, local_table: PosLink['local_table'], local: PosLink['local']) => {
    const link = linkFromKey(key);
    if (link && !out.some((l) => l.local_id === uuid(key))) out.push({ ...link, local_table, local_id: uuid(key), local });
  };
  for (const c of x.categories) {
    add(c.key, 'menu_categories', { name: c.name });
    for (const i of c.items) {
      add(i.key, 'menu_items', { name: i.name, price: i.price ?? 0, is_active: true, sold_out_until: null });
      for (const g of i.groups) {
        add(g.key, 'modifier_groups', { name: g.name, is_required: g.required });
        for (const o of g.options) {
          add(o.key, 'modifier_options', {
            name: o.name, price_delta: o.price_delta, is_active: true, group_id: uuid(g.key),
            ...(g.kind === 'size' && { menu_item_id: uuid(i.key) }),
          });
        }
      }
    }
  }
  return out;
}
const VARIATION_LINKS: PosLink[] = [['V_PAD', 'I_PAD'], ['V_COFFEE', 'I_COFFEE']].map(([v, i]) => ({
  external_type: 'variation', external_id: v!, local_table: 'menu_items', local_id: uuid(`sq:item:${i}`), local: { name: 'x', is_active: true },
}));
const LINKS = [...imported(squareToExtraction(CATALOG, HERE)), ...VARIATION_LINKS];
const withLocal = (key: string, local: Partial<PosLink['local']>, links = LINKS): PosLink[] =>
  links.map((l) => (l.local_id === uuid(key) && l.external_type !== 'variation' || l.local_id === uuid(key) && key.startsWith('sq:var:')
    ? { ...l, local: { ...l.local, ...local } }
    : l));

const NOTHING: CatalogChanges = {
  items: [], options: [], groups: [], categories: [], newOptions: [], newLinks: [], goneLinks: [], unlinked: 0,
};
const changes = (objects: unknown[], links: PosLink[], expected: Partial<CatalogChanges>, what: string) =>
  same(catalogChanges(objects, links, HERE), { ...NOTHING, ...expected }, what);

Deno.test('catalogChanges: after an import only the variation links are missing', () => {
  const links = imported(squareToExtraction(CATALOG, HERE));
  changes(CATALOG, links, {
    newLinks: VARIATION_LINKS.map(({ local: _, ...l }) => l) as CatalogChanges['newLinks'],
  }, 'first pull');
  changes(CATALOG, LINKS, {}, 'second pull');
  changes([], LINKS, {}, 'an empty answer removes nothing');
  changes(CATALOG, [], { unlinked: 3 }, 'nothing linked');
});

Deno.test('catalogChanges: a dish', () => {
  const pad = uuid('sq:item:I_PAD');
  const now = (v: Json[], data: Json = {}, extra: Json = {}, name = 'Pad Thai') => item('I_PAD', name, v, data, extra);
  const v = [variation('V_PAD', 'Regular', 1595)];
  changes([now([variation('V_PAD', 'Regular', 1650)], {}, {}, 'Pad Thai Sen')], LINKS, { items: [{ id: pad, name: 'Pad Thai Sen', price: 16.5 }] }, 'name and price');
  changes([now([variation('V_PAD', 'Regular', null)])], LINKS, {}, 'no price in Square: ours stays');
  changes([now(v, {}, { is_deleted: true })], LINKS, { items: [{ id: pad, is_active: false }] }, 'deleted');
  changes([now(v, {}, { absent_at_location_ids: [HERE] })], LINKS, { items: [{ id: pad, is_active: false }] }, 'not sold here any more');
  changes([now(v, {}, { is_deleted: true })], withLocal('sq:item:I_PAD', { is_active: false }), {}, 'already off');
  changes([now(v)], withLocal('sq:item:I_PAD', { is_active: false }), {}, 'hidden by the store: stays hidden');
  changes([now([variation('V_NEW', 'Regular', 1595)])], LINKS, {
    newLinks: [{ external_type: 'variation', external_id: 'V_NEW', local_table: 'menu_items', local_id: pad }],
    goneLinks: [{ external_type: 'variation', external_id: 'V_PAD' }],
  }, 'its variation was replaced');
  changes([now([variation('V_PAD', 'Regular', 1700), variation('V_BIG', 'Big', 2000)])], LINKS, { items: [{ id: pad, price: 17 }] }, 'a second size: still the price of its own');
  changes([item('I_NEW', 'New', v), item('I_GONE', 'Gone', v, {}, { is_deleted: true })], LINKS, { unlinked: 1 }, 'only what is on sale counts as new');
});

Deno.test('catalogChanges: sizes', () => {
  const curry = uuid('sq:item:I_CURRY');
  const opt = (v: string) => uuid(`sq:var:${v}`);
  const now = (...v: Json[]) => [item('I_CURRY', 'Green Curry', v)];
  const [s, m, l] = [variation('V_S', 'Small', 1200), variation('V_M', 'Medium', 1499), variation('V_L', 'Large', 1850)];
  changes(now(s, m, l), LINKS, {}, 'no change');
  changes(now(s, m, variation('V_L', 'X-Large', 1900)), LINKS, { options: [{ id: opt('V_L'), name: 'X-Large', price_delta: 7 }] }, 'one size');
  changes(now(variation('V_S', 'Small', 1300), m, l), LINKS, {
    items: [{ id: curry, price: 13 }],
    options: [{ id: opt('V_M'), price_delta: 1.99 }, { id: opt('V_L'), price_delta: 5.5 }],
  }, 'the lowest moved: every size keeps its full price');
  changes(now(m, l), LINKS, {
    items: [{ id: curry, price: 14.99 }],
    options: [{ id: opt('V_M'), price_delta: 0 }, { id: opt('V_L'), price_delta: 3.51 }, { id: opt('V_S'), is_active: false }],
  }, 'the lowest was removed');
  changes(now(s, m, l, variation('V_XS', 'Mini', 900)), LINKS, {
    items: [{ id: curry, price: 9 }],
    options: [{ id: opt('V_S'), price_delta: 3 }, { id: opt('V_M'), price_delta: 5.99 }, { id: opt('V_L'), price_delta: 9.5 }],
    newOptions: [{ group_id: uuid('sq:size:I_CURRY'), name: 'Mini', price_delta: 0, max_quantity: 1, link: { external_type: 'variation', external_id: 'V_XS' } }],
  }, 'a new size below them all');
  changes(now(s, variation('V_M', 'Medium', null), l), LINKS, {}, 'a size without a price keeps ours');
  changes(now(variation('V_S', 'Small', 1000), variation('V_M', 'Medium', null), l), LINKS, {
    items: [{ id: curry, price: 10 }],
    options: [{ id: opt('V_M'), price_delta: 4.99 }, { id: opt('V_L'), price_delta: 8.5 }],
  }, 'and its full price when the lowest moves');
  changes(now(s, m, l, variation('V_X', 'Ask', null)), LINKS, {}, 'a new size without a price is not added');
});

Deno.test('catalogChanges: options and categories', () => {
  const group = uuid('sq:list:L_ADD');
  const [egg, rice] = [uuid('sq:mod:M_EGG'), uuid('sq:mod:M_RICE')];
  const [mEgg, mRice] = [modifier('M_EGG', 'Fried egg', 200), modifier('M_RICE', 'Extra rice', 150)];
  changes([list('L_ADD', 'Extras', [modifier('M_EGG', 'Egg', 250), mRice])], LINKS, {
    options: [{ id: egg, name: 'Egg', price_delta: 2.5 }],
    groups: [{ id: group, name: 'Extras' }],
  }, 'names and a price');
  changes([list('L_ADD', 'Add-ons', [mEgg, mRice, modifier('M_TOFU', 'Tofu', 300)], { allow_quantities: true })], LINKS, {
    newOptions: [{ group_id: group, name: 'Tofu', price_delta: 3, max_quantity: 20, link: { external_type: 'modifier', external_id: 'M_TOFU' } }],
  }, 'added');
  changes([list('L_ADD', 'Add-ons', [mRice])], LINKS, { options: [{ id: egg, is_active: false }] }, 'removed');
  changes([list('L_ADD', 'Add-ons', [mEgg, mRice], {}, { is_deleted: true })], LINKS, {
    options: [{ id: rice, is_active: false }, { id: egg, is_active: false }],
  }, 'the list was deleted');
  changes([list('L_SPICE', 'Spice level', [], {}, { is_deleted: true })], LINKS, {
    options: [{ id: uuid('sq:mod:M_MILD'), is_active: false }, { id: uuid('sq:mod:M_HOT'), is_active: false }],
    groups: [{ id: uuid('sq:list:L_SPICE'), is_required: false, min_select: 0 }],
  }, 'a required one no longer blocks its dishes');
  changes([list('L_NEW', 'New', [mEgg])], LINKS, {}, 'a list nobody linked');

  changes([category('C_NOODLE', 'Noodles & Rice')], LINKS, { categories: [{ id: uuid('sq:cat:C_NOODLE'), name: 'Noodles & Rice' }] }, 'renamed');
  changes([category('C_NOODLE', 'NOODLES')], LINKS, {}, 'only the capitals differ');
  changes([category('C_NOODLE', 'Noodles', {}, { is_deleted: true })], LINKS, {}, 'a deleted category hides nothing');
});

Deno.test('catalogChanges: a list with one dish’s own limits follows the same Square list', () => {
  const dish = (id: string, info: Json) => item(id, id, [variation(`V_${id}`, 'R', 500)], { modifier_list_info: [{ modifier_list_id: 'L_ADD', ...info }] });
  const objects = [dish('A', {}), dish('B', { min_selected_modifiers: 1, max_selected_modifiers: 4, allow_quantities: 'YES' }), ADDONS];
  const links = imported(squareToExtraction(objects, HERE));
  same(links.filter((l) => l.external_type === 'modifier_list').map((l) => l.external_id), ['L_ADD', 'L_ADD~1.4.4'], 'two groups');
  const dearer = list('L_ADD', 'Add-ons', [modifier('M_EGG', 'Fried egg', 300), modifier('M_RICE', 'Extra rice', 150), modifier('M_T', 'Tofu', 100)]);
  changes([dearer], links, {
    options: [{ id: uuid('sq:mod:M_EGG'), price_delta: 3 }, { id: uuid('sq:mod:M_EGG~1.4.4'), price_delta: 3 }],
    newOptions: ([['', 1], ['~1.4.4', 4]] as const).map(([s, max_quantity]) => ({
      group_id: uuid(`sq:list:L_ADD${s}`), name: 'Tofu', price_delta: 1, max_quantity, link: { external_type: 'modifier' as const, external_id: `M_T${s}` },
    })),
  }, 'both change');
});

// ---------------------------------------------------------------------------------------------
// Sold out

const out = (extra: Json = {}): Json => ({ location_overrides: [{ location_id: HERE, sold_out: true, ...extra }] });
const count = (id: string, quantity: string, extra: Json = {}): Json => ({
  catalog_object_id: id, catalog_object_type: 'ITEM_VARIATION', state: 'IN_STOCK', location_id: HERE, quantity, ...extra,
});
const soldOut = (objects: unknown[], links: PosLink[], items: unknown[], options: unknown[], what: string) =>
  same(soldOutChanges(objects, links, HERE, NOW), { items, options }, what);
const dishOut = (key: string, until: string | null) => ({ menuItemId: uuid(key), soldOut: until !== null, until });

Deno.test('soldOutChanges: a dish without sizes', () => {
  const pad = (data: Json) => [item('I_PAD', 'Pad Thai', [variation('V_PAD', 'R', 1595, {}, data)])];
  const key = 'sq:item:I_PAD';
  soldOut(pad({}), LINKS, [], [], 'on sale, as here');
  soldOut(pad(out()), LINKS, [dishOut(key, NO_END)], [], 'sold out');
  soldOut(pad(out()), withLocal(key, { sold_out_until: '2099-12-31T00:00:00+00:00' }), [], [], 'already');
  soldOut(pad({ location_overrides: [{ location_id: 'LOC2', sold_out: true }] }), LINKS, [], [], 'sold out elsewhere');
  soldOut(pad(out({ sold_out_valid_until: '2026-12-29T05:00:00Z' })), LINKS, [dishOut(key, '2026-12-29T05:00:00.000Z')], [], 'until a time');
  soldOut(pad(out({ sold_out_valid_until: '2026-12-28T17:59:59Z' })), LINKS, [], [], 'that time is past');
  const byHand = withLocal(key, { sold_out_until: '2026-12-29T05:00:00Z' });
  soldOut(pad({}), byHand, [dishOut(key, null)], [], 'marked by hand: Square wins');
  soldOut(pad(out()), byHand, [dishOut(key, NO_END)], [], 'longer than by hand');
  soldOut(pad({}), withLocal(key, { sold_out_until: '2026-12-28T17:00:00Z' }), [], [], 'an old mark is over already');
  const fresh = imported(squareToExtraction(CATALOG, HERE));
  soldOut(pad(out()), fresh, [dishOut(key, NO_END)], [], 'right after the import, before its variation is linked');
});

Deno.test('soldOutChanges: sizes', () => {
  const curry = (s: Json, m: Json, l: Json) => [
    item('I_CURRY', 'Green Curry', [variation('V_S', 'S', 1200, {}, s), variation('V_M', 'M', 1499, {}, m), variation('V_L', 'L', 1850, {}, l)]),
  ];
  const [s, m, l] = ['V_S', 'V_M', 'V_L'].map((v) => uuid(`sq:var:${v}`));
  const key = 'sq:item:I_CURRY';
  soldOut(curry({}, out(), {}), LINKS, [], [{ optionId: m, active: false }], 'one of three');
  const all = [{ optionId: s, active: false }, { optionId: m, active: false }, { optionId: l, active: false }];
  soldOut(curry(out(), out(), out()), LINKS, [dishOut(key, NO_END)], all, 'all of them');
  soldOut(curry(out(), out({ sold_out_valid_until: '2026-12-28T22:00:00Z' }), out()), LINKS, [dishOut(key, NO_END)], all, 'an end on one size: its option waits for a pull, so the dish does');
  const without = [item('I_CURRY', 'Green Curry', [variation('V_M', 'M', 1499, {}, out()), variation('V_L', 'L', 1850, {}, out())])];
  soldOut(without, LINKS, [dishOut(key, NO_END)], [{ optionId: m, active: false }, { optionId: l, active: false }], 'a size just removed is not one still on sale');

  const twoOut = withLocal('sq:var:V_M', { is_active: false }, withLocal('sq:var:V_S', { is_active: false }));
  soldOut([count('V_L', '0')], twoOut, [dishOut(key, NO_END)], [{ optionId: l, active: false }], 'the count of the last size');
  soldOut([count('V_L', '0')], LINKS, [], [{ optionId: l, active: false }], 'the others are still on sale');
  const allOut = withLocal('sq:var:V_L', { is_active: false }, withLocal(key, { sold_out_until: NO_END }, twoOut));
  soldOut([count('V_M', '4')], allOut, [dishOut(key, null)], [{ optionId: m, active: true }], 'one is back');
});

Deno.test('soldOutChanges: counts and modifiers', () => {
  const key = 'sq:item:I_PAD';
  for (const q of ['0', '-3', '0.0']) soldOut([count('V_PAD', q)], LINKS, [dishOut(key, NO_END)], [], q);
  soldOut([count('V_PAD', '12')], LINKS, [], [], 'in stock');
  soldOut([count('V_PAD', '0', { location_id: 'LOC2' })], LINKS, [], [], 'another location');
  soldOut([count('V_PAD', '0', { state: 'WASTE' })], LINKS, [], [], 'another state');
  soldOut([count('V_OTHER', '0')], LINKS, [], [], 'not linked');
  soldOut([count('I_CURRY', '0', { catalog_object_type: 'ITEM' })], LINKS, [dishOut('sq:item:I_CURRY', NO_END)], [], 'the whole dish, as Square for Restaurants counts');
  const marked = item('I_PAD', 'Pad Thai', [variation('V_PAD', 'R', 1595, {}, out())]);
  soldOut([marked, count('V_PAD', '5')], LINKS, [dishOut(key, NO_END)], [], 'out by hand with stock left');
  const counted = (data: Json) => [item('I_PAD', 'Pad Thai', [variation('V_PAD', 'R', 1595, {}, data)]), count('V_PAD', '0')];
  soldOut(counted({ track_inventory: true }), LINKS, [dishOut(key, NO_END)], [], 'a tracked count');
  soldOut(counted({}), LINKS, [], [], 'an old count of a dish Square does not track');
  soldOut(counted({ track_inventory: true, location_overrides: [{ location_id: HERE, track_inventory: false }] }), LINKS, [], [], 'not tracked here');
  const egg = uuid('sq:mod:M_EGG');
  const add = (data: Json) => [list('L_ADD', 'Add-ons', [modifier('M_EGG', 'Fried egg', 200, data)])];
  soldOut(add(out()), LINKS, [], [{ optionId: egg, active: false }], 'a modifier');
  soldOut(add({}), withLocal('sq:mod:M_EGG', { is_active: false }), [], [{ optionId: egg, active: true }], 'back');
  soldOut([list('L_ADD', 'Add-ons', [])], withLocal('sq:mod:M_EGG', { is_active: false }), [], [], 'a removed one stays off');
});

// ---------------------------------------------------------------------------------------------
// Orders

Deno.test('fulfillmentToOrderStatus: the table, never backwards', () => {
  const all: OrderStatus[] = ['pending', 'confirmed', 'preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled', 'refunded'];
  const rank = (s: OrderStatus) => all.indexOf(s);
  const moves: Record<string, Partial<Record<OrderStatus, string>>> = {
    PROPOSED: {},
    RESERVED: { confirmed: 'preparing' },
    PREPARED: { confirmed: 'ready', preparing: 'ready' },
    COMPLETED: { confirmed: 'completed', preparing: 'completed', ready: 'completed' },
    CANCELED: { pending: 'notice', confirmed: 'notice', preparing: 'notice', ready: 'notice', out_for_delivery: 'notice' },
    NEW_ONE: {},
  };
  moves.FAILED = moves.CANCELED!;
  for (const [state, table] of Object.entries(moves)) {
    for (const current of all) {
      for (const channel of ['pickup', 'dine_in', 'qr_ordering', 'delivery'] as const) {
        const expected = channel === 'delivery' && state === 'COMPLETED' ? null : table[current] ?? null;
        const got = fulfillmentToOrderStatus(state, current, channel);
        same(got, expected, `${state} on ${current} (${channel})`);
        if (got && got !== 'notice' && rank(got) <= rank(current)) throw new Error(`${current} went back to ${got}`);
      }
    }
  }
});

const ORDER: PushOrder = {
  id: '7d2f6f0a-1111-4222-8333-444455556666', order_number: 'A-2612-0042', channel: 'pickup',
  customer_name: 'Ann Lee', customer_phone: '+1 (917) 555-0100', customer_notes: null, delivery_address: null,
  scheduled_for: null, prep_minutes: 20,
  subtotal: 0, discount_amount: 0, service_charge: 0, service_fee: 0, delivery_fee: 0, tax_amount: 0, tax_rate: 0.08875,
};
const line = (o: Partial<PushLine>): PushLine => ({
  menu_item_id: uuid('sq:item:I_PAD'), item_name: 'Pad Thai', quantity: 1, subtotal: 0, modifiers: [], notes: null, recipient_name: null, ...o,
});
const order = (o: Partial<PushOrder>, lines: PushLine[]): PushOrder => {
  const cents = lines.reduce((sum, l) => sum + Math.round(l.subtotal * 100), 0);
  return { ...ORDER, subtotal: cents / 100, ...o };
};
const push = (o: Partial<PushOrder>, lines: PushLine[]) => orderToSquare(order(o, lines), lines, LINKS, HERE);

type Money = { amount: number };
interface Sent {
  line_items: { quantity: string; base_price_money: Money; modifiers?: { quantity: string; base_price_money: Money }[] }[];
  discounts?: { amount_money: Money }[];
  taxes?: { percentage: string }[];
  service_charges?: { amount_money: Money }[];
}
/** What Square makes of an order: lines, less the discount, plus the tax to the even cent, plus the charges. */
function squareTotal(sent: SquareOrder): number {
  const o = sent.body.order as unknown as Sent;
  const lines = o.line_items.reduce((sum, l) =>
    sum + Number(l.quantity) *
      (l.base_price_money.amount + (l.modifiers ?? []).reduce((m, x) => m + Number(x.quantity) * x.base_price_money.amount, 0)), 0);
  const base = lines - (o.discounts?.[0]?.amount_money.amount ?? 0);
  // In whole millionths of a percent, so a half cent is exactly a half.
  const scaled = base * Math.round(Number(o.taxes?.[0]?.percentage ?? 0) * 1e6);
  const [whole, rest] = [Math.floor(scaled / 1e8), scaled % 1e8];
  const tax = rest * 2 === 1e8 ? whole + (whole % 2) : whole + (rest * 2 > 1e8 ? 1 : 0);
  return base + tax + (o.service_charges ?? []).reduce((sum, c) => sum + c.amount_money.amount, 0);
}

Deno.test('orderToSquare: a linked dish with linked and unlinked options', () => {
  const picks = [
    { option_id: uuid('sq:mod:M_EGG'), option_name: 'Fried egg', name: 'Fried egg ×3', price_delta: 4, unit_price_delta: 2, quantity: 3, free_quantity: 1 },
    { option_id: 'ours', option_name: 'No peanuts', name: 'No peanuts', price_delta: 0, unit_price_delta: 0, quantity: 1, free_quantity: 0 },
    { name: 'Old style', price_delta: 0.5 },
  ];
  const sent = push({ tax_amount: 3.63 }, [line({ quantity: 2, subtotal: 40.9, modifiers: picks, notes: 'less oil', recipient_name: 'Bea' })]);
  same(sent.body, {
    idempotency_key: ORDER.id,
    order: {
      location_id: HERE,
      reference_id: ORDER.id,
      ticket_name: 'A-2612-0042',
      source: { name: 'FavorNoms' },
      line_items: [{
        quantity: '2',
        base_price_money: usd(1595),
        catalog_object_id: 'V_PAD',
        modifiers: [
          { quantity: '2', base_price_money: usd(200), catalog_object_id: 'M_EGG' },
          { quantity: '1', base_price_money: usd(0), catalog_object_id: 'M_EGG' },
          { quantity: '1', base_price_money: usd(0), name: 'No peanuts' },
          { quantity: '1', base_price_money: usd(50), name: 'Old style' },
        ],
        note: 'Bea: less oil',
      }],
      taxes: [{ uid: 'tax', name: 'Sales tax', type: 'ADDITIVE', scope: 'ORDER', percentage: '8.875' }],
      fulfillments: [{
        type: 'PICKUP',
        state: 'PROPOSED',
        pickup_details: {
          recipient: { display_name: 'Ann Lee', phone_number: '+19175550100' },
          schedule_type: 'ASAP',
          prep_time_duration: 'PT20M',
        },
      }],
    },
  }, 'the body');
  same([sent.expectedCents, squareTotal(sent)], [4453, 4453], 'the totals');
});

Deno.test('orderToSquare: a size is the Square variation; what is not linked goes by name', () => {
  const size = { option_id: uuid('sq:var:V_L'), name: 'Large', price_delta: 6.5, unit_price_delta: 6.5, quantity: 1, free_quantity: 0 };
  const items = (l: Partial<PushLine>) => (push({}, [line(l)]).body.order as unknown as Sent).line_items;
  same(items({ menu_item_id: uuid('sq:item:I_CURRY'), item_name: 'Green Curry', subtotal: 18.5, modifiers: [size] }),
    [{ quantity: '1', base_price_money: usd(1850), catalog_object_id: 'V_L' }], 'the size');
  same(items({ menu_item_id: null, item_name: 'Family set', subtotal: 45, quantity: 1 }),
    [{ quantity: '1', base_price_money: usd(4500), name: 'Family set' }], 'a combo');
  same(items({ menu_item_id: 'not-linked', item_name: 'Soup', subtotal: 13, quantity: 2 }),
    [{ quantity: '2', base_price_money: usd(650), name: 'Soup' }], 'a dish of ours');
});

Deno.test('orderToSquare: lines add up to the cent', () => {
  const prices = (l: Partial<PushLine>) =>
    (push({}, [line(l)]).body.order as unknown as Sent).line_items.map((x) =>
      [x.quantity, x.base_price_money.amount, (x.modifiers ?? []).map((m) => m.base_price_money.amount)]);
  same(prices({ quantity: 7, subtotal: 55.97 }), [['3', 799, []], ['4', 800, []]], 'seven at $7.995');
  same(prices({ quantity: 3, subtotal: 0.01 }), [['2', 0, []], ['1', 1, []]], 'a cent over three');
  same(prices({ quantity: 2, subtotal: 27, modifiers: [{ name: 'No meat', price_delta: -1 }, { name: 'Egg', price_delta: 2 }] }),
    [['2', 1150, [0, 200]]], 'money off sits in the dish');
  same(prices({ quantity: 1, subtotal: 4, modifiers: [{ name: 'A', price_delta: 5 }, { name: 'B', price_delta: -1 }] }),
    [['1', 400, [0, 0]]], 'options worth more than the line');
  for (let cents = 0; cents < 400; cents++) {
    for (const quantity of [1, 2, 3, 7, 11]) {
      const sent = push({}, [line({ quantity, subtotal: cents / 100, modifiers: [{ name: 'x', price_delta: 0.25 }] })]);
      same([squareTotal(sent), sent.expectedCents], [cents, cents], `${cents} over ${quantity}`);
    }
  }
});

Deno.test('orderToSquare: discount, tax and fees', () => {
  const full = push(
    { discount_amount: 10, delivery_fee: 4.99, service_fee: 1.2, service_charge: 7.5, tax_amount: 7.99 },
    [line({ quantity: 1, subtotal: 100 })],
  );
  const o = full.body.order as Json;
  same(o.discounts, [{ uid: 'discount', name: 'Discount', type: 'FIXED_AMOUNT', scope: 'ORDER', amount_money: usd(1000) }], 'discount');
  same((o.service_charges as Json[]).map((c) => [c.name, (c.amount_money as Money).amount, c.calculation_phase, c.taxable]), [
    ['Delivery', 499, 'TOTAL_PHASE', false], ['Service charge', 750, 'TOTAL_PHASE', false], ['Service fee', 120, 'TOTAL_PHASE', false],
  ], 'fees after the tax');
  same([full.expectedCents, squareTotal(full)], [11168, 11168], 'the total');

  // A $12 reward with a $5 code on $12 of food: discount_amount is 17.
  const free = push({ discount_amount: 17, delivery_fee: 4.99 }, [line({ subtotal: 12 })]);
  same([free.expectedCents, squareTotal(free)], [499, 499], 'more off than the food costs: the food is free');
  same((free.body.order as unknown as Sent).discounts?.[0]?.amount_money, usd(1200), 'never more than the food');

  const rate = (o: Partial<PushOrder>, subtotal: number) =>
    ((push(o, [line({ subtotal })]).body.order as unknown as Sent).taxes ?? [])[0]?.percentage;
  same(rate({ tax_amount: 0 }, 100), undefined, 'exempt');
  same(rate({ tax_amount: 0, discount_amount: 100 }, 100), undefined, 'nothing left to tax');
  same(rate({ tax_amount: 8.88 }, 100), '8.875', 'the branch rate');
  same(rate({ tax_amount: 7 }, 100), '7', 'the rate changed since the order');
  const catering = push({ service_charge: 180, tax_amount: 104.73, tax_rate: 0.08875 }, [line({ subtotal: 1000 })]);
  same(squareTotal(catering), catering.expectedCents, 'a taxed service charge: the same tax, on the food');
});

Deno.test('orderToSquare and squarePayment: the cent Square rounds the other way', () => {
  // 7.25% of $2.00 is 14.5 cents: 15 here, 14 at Square.
  const sent = push({ tax_amount: 0.15, tax_rate: 0.0725 }, [line({ subtotal: 2 })]);
  const total = squareTotal(sent);
  same([sent.expectedCents, total], [215, 214], 'a cent less');
  same(squarePayment(sent, 'SQ_ORDER', total), {
    diffCents: -1,
    body: {
      idempotency_key: `pay-${ORDER.id}`, source_id: 'EXTERNAL', amount_money: usd(214), order_id: 'SQ_ORDER', location_id: HERE,
      external_details: { type: 'EXTERNAL', source: 'FavorNoms', source_id: 'A-2612-0042' },
    },
  }, 'the payment is Square’s total');
  same(`pay-${ORDER.id}`.length <= 45, true, 'Square’s limit for the key');
  const free = push({ discount_amount: 2 }, [line({ subtotal: 2 })]);
  same(squarePayment(free, 'SQ', squareTotal(free)), { diffCents: 0, body: null }, 'nothing to pay');

  // Every order of a normal rate is within a cent.
  for (const tax_rate of [0.0725, 0.08875, 0.06, 0.1025]) {
    for (let cents = 1; cents < 3000; cents += 7) {
      const tax_amount = Math.round(cents * tax_rate) / 100;
      const x = push({ tax_amount, tax_rate }, [line({ subtotal: cents / 100 })]);
      const diff = squarePayment(x, 'SQ', squareTotal(x)).diffCents;
      if (Math.abs(diff) > 1) throw new Error(`${cents} at ${tax_rate}: ${diff}`);
    }
  }
});

Deno.test('orderToSquare: who gets it, when and where', () => {
  const at = (o: Partial<PushOrder>) => ((push(o, [line({ subtotal: 5 })]).body.order as Json).fulfillments as Json[])[0];
  same(at({ scheduled_for: '2026-12-29T18:30:00+00:00', customer_name: ' ', customer_phone: null, customer_notes: 'Ring twice' }), {
    type: 'PICKUP', state: 'PROPOSED',
    pickup_details: {
      recipient: { display_name: 'A-2612-0042' },
      schedule_type: 'SCHEDULED', pickup_at: '2026-12-29T18:30:00+00:00', prep_time_duration: 'PT20M', note: 'Ring twice',
    },
  }, 'a booked pickup without a name');
  const phone = (customer_phone: string) => (((at({ customer_phone }) as Json).pickup_details as Json).recipient as Json).phone_number;
  same([phone('+66 81 234 5678'), phone('917-555-0100 / 917-555-0101')], ['+66812345678', undefined], 'a phone Square would refuse is left out');
  same(((at({ channel: 'qr_ordering' }) as Json).pickup_details as Json).note, 'Dine in', 'at a table');
  same(at({
    channel: 'delivery', scheduled_for: '2026-12-29T18:30:00+00:00', customer_notes: 'No cutlery',
    delivery_address: { line1: '1 Main St', city: 'New York', state: 'NY', postal_code: '10001', notes: 'Side door', lat: 40.7, lng: -74 },
  }), {
    type: 'DELIVERY', state: 'PROPOSED',
    delivery_details: {
      recipient: {
        display_name: 'Ann Lee', phone_number: '+19175550100',
        address: { address_line_1: '1 Main St', locality: 'New York', administrative_district_level_1: 'NY', postal_code: '10001', country: 'US' },
      },
      schedule_type: 'SCHEDULED', deliver_at: '2026-12-29T18:30:00+00:00', prep_time_duration: 'PT20M', note: 'No cutlery', dropoff_notes: 'Side door',
    },
  }, 'a delivery');
});

Deno.test('retryDelayMin and squareScopes', () => {
  same([1, 2, 3, 4, 5, 6].map(retryDelayMin), [1, 5, 15, 60, null, null], 'four more tries, then give up');
  same(squareScopes(false), ['MERCHANT_PROFILE_READ', 'ITEMS_READ', 'INVENTORY_READ'], 'reading only');
  same(squareScopes(true).slice(3), ['ORDERS_READ', 'ORDERS_WRITE', 'PAYMENTS_WRITE'], 'with order push');
});
