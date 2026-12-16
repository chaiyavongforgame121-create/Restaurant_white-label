// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/order-pricing.test.ts
// No permissions, no network. The rows are ./order-pricing.cases.ts; the clients' copies run the
// same rows in packages/shared/src/utils/order-pricing-parity.test.ts.
//
// The v11 sweep at the bottom is the proof that place-order v12 prices every v11 payload (option
// ids, no selections) exactly as v11.14 did: v11.14's own line code is copied below verbatim and
// both run over generated orders. The v12.1 sweep does the same for line folding after v12.2 put the
// group person into the key.
import {
  CONSOLIDATION_CASES,
  GROUP_CONSOLIDATION_CASES,
  LINE_TOTAL_CASES,
  ORDER_PRICING_CASES,
  PICKS_OF_CASES,
  SUM_MONEY_CASES,
  TOTALS_CASES,
  UNIT_PRICE_CASES,
} from './order-pricing.cases.ts';
import {
  activeGroups,
  cardServiceFeeOf,
  checkSelection,
  consolidateLines,
  type CoreGroup,
  coreGroupsOf,
  type DishGroupRow,
  giftCardCreditOf,
  lineKey,
  lineTotal,
  type OrderItemLine,
  orderTotalOf,
  type Picks,
  picksOf,
  priceSelection,
  r2,
  selectionDelta,
  staffDiscountOf,
  sumMoney,
  taxOf,
  unitPrice4,
} from './order-pricing.ts';

// Object.is, so a -0 does not pass for 0.
function eq(actual: unknown, expected: unknown, what = '') {
  if (!Object.is(actual, expected)) throw new Error(`${what} expected ${String(expected)}, got ${String(actual)}`);
}

// Deep equality where an undefined key is an absent key (JSON's reading).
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

const picksFrom = (pairs: ReadonlyArray<readonly [string, number]>): Picks => new Map(pairs);

// ---------------------------------------------------------------------------------------------
// The engine.

for (const c of ORDER_PRICING_CASES) {
  Deno.test(`engine: ${c.name}`, () => {
    const groups = c.groups as readonly CoreGroup[];
    // The answer must not depend on the order the picks were sent in.
    for (const picks of [picksFrom(c.picks), picksFrom([...c.picks].reverse())]) {
      same(activeGroups(groups, picks).map((a) => [a.group.id, a.min, a.max]), c.active, 'activeGroups');
      const refusal = checkSelection(groups, picks);
      if ('refusal' in c.expect) {
        same(refusal, c.expect.refusal, 'refusal');
      } else {
        eq(refusal, null, 'refusal');
        const entries = priceSelection(groups, picks);
        same(entries, c.expect.entries, 'entries');
        eq(selectionDelta(entries), c.expect.delta, 'delta');
      }
    }
  });
}

Deno.test('engine: a pick in a hidden group is never priced', () => {
  const burrito = ORDER_PRICING_CASES.find((c) => c.name.startsWith('Bowl with a tortilla'))!;
  const entries = priceSelection(burrito.groups as readonly CoreGroup[], picksFrom(burrito.picks));
  same(entries.map((x) => x.option_id), ['o-bowl', 'o-white']);
});

Deno.test('engine: a three-group loop and a self-reveal end, all hidden', () => {
  const g = (id: string, target: string): CoreGroup => ({
    id,
    name: id,
    source_group_id: null,
    kind: 'options',
    selection_type: 'multiple',
    is_required: true,
    min_select: 1,
    max_select: 1,
    free_quantity: 0,
    options: [{ id: `o-${id}`, name: id, price_delta: 0, max_quantity: 1, rules: [{ target_group_id: target, effect: 'show', min_select: null, max_select: null }] }],
  });
  const groups = [g('a', 'b'), g('b', 'c'), g('c', 'a'), g('s', 's')];
  const all = picksFrom([['o-a', 1], ['o-b', 1], ['o-c', 1], ['o-s', 1]]);
  same(activeGroups(groups, all), []);
  same(checkSelection(groups, new Map()), null);
  same(checkSelection(groups, all), { group_id: 'a', option_id: 'o-a', reason: 'hidden_group' });
});

// ---------------------------------------------------------------------------------------------
// The wire and the lines.

for (const c of PICKS_OF_CASES) {
  Deno.test(`picksOf: ${c.name}`, () => {
    const got = picksOf(c.line);
    same(got === 'invalid' ? got : [...got], c.expect);
  });
}

for (const c of [...CONSOLIDATION_CASES, ...GROUP_CONSOLIDATION_CASES]) {
  Deno.test(`consolidateLines: ${c.name}`, () => {
    const input = structuredClone(c.items) as OrderItemLine[];
    const out = consolidateLines(input, structuredClone(c.combos));
    same(out.items, c.expect.items, 'items');
    same(out.combos, c.expect.combos, 'combos');
    same(out.items.map((l) => lineKey(l.menu_item_id, picksOf(l) as Picks, l.notes)), c.expect.keys, 'keys');
    same(input, c.items, 'input left as it was');
  });
}

Deno.test('consolidateLines: a line that failed picksOf throws rather than lose its options', () => {
  let threw = false;
  try {
    consolidateLines([{ menu_item_id: 'd1', quantity: 1, modifier_option_ids: 'o-egg' as unknown as string[] }], []);
  } catch {
    threw = true;
  }
  eq(threw, true);
});

// ---------------------------------------------------------------------------------------------
// Money.

for (const [unit, delta, qty, total] of LINE_TOTAL_CASES) {
  Deno.test(`lineTotal(${unit}, ${delta}, ${qty}) = ${total}`, () => eq(lineTotal(unit, delta, qty), total));
}
for (const [n, u4] of UNIT_PRICE_CASES) {
  Deno.test(`unitPrice4(${n}) = ${u4}`, () => eq(unitPrice4(n), u4));
}
for (const [amounts, sum] of SUM_MONEY_CASES) {
  Deno.test(`sumMoney(${JSON.stringify(amounts)}) = ${sum}`, () => eq(sumMoney(amounts), sum));
}

for (const c of TOTALS_CASES) {
  Deno.test(`totals: ${c.name}`, () => {
    const i = c.input;
    const staffDiscount = staffDiscountOf(i.subtotal, i.staffPercent);
    const serviceFee = cardServiceFeeOf(i.subtotal, staffDiscount, i.serviceFeePercent, i.isCard);
    const { taxableBase, tax, discountAmount } = taxOf({
      subtotal: i.subtotal,
      loyaltyOff: i.loyaltyOff,
      promoOff: i.promoOff,
      staffDiscount,
      taxRate: i.taxRate,
    });
    const giftCardCredit = i.giftBalance == null ? 0 : giftCardCreditOf(i.giftBalance, taxableBase);
    const total = orderTotalOf({ taxableBase, deliveryFee: i.deliveryFee, serviceFee, tip: i.tip, tax, giftCardCredit });
    same({ staffDiscount, serviceFee, taxableBase, tax, discountAmount, giftCardCredit, total }, c.expect);
  });
}

// ---------------------------------------------------------------------------------------------
// The dish groups read as engine input.

Deno.test('coreGroupsOf: link order, then the group’s position; other branches and inactive options left out', () => {
  const option = (id: string, display_order: number | null, more: Record<string, unknown> = {}) => ({
    id,
    name: id.toUpperCase(),
    price_delta: '1.50',
    is_active: true,
    max_quantity: null,
    display_order,
    created_at: '2026-01-01T00:00:00Z',
    modifier_option_rules: null,
    ...more,
  });
  const group = (id: string, display_order: number, more: Record<string, unknown> = {}) => ({
    id,
    branch_id: 'b1',
    name: id,
    source_group_id: null,
    kind: null,
    selection_type: 'multiple',
    is_required: null,
    min_select: null,
    max_select: null,
    free_quantity: null,
    display_order,
    created_at: '2026-01-01T00:00:00Z',
    modifier_options: [],
    ...more,
  });
  const rows = [
    { menu_item_id: 'd1', modifier_group_id: 'g-late', display_order: 2, modifier_groups: group('g-late', 0) },
    { menu_item_id: 'd1', modifier_group_id: 'g-tie-b', display_order: 1, modifier_groups: [group('g-tie-b', 5)] },
    {
      menu_item_id: 'd1',
      modifier_group_id: 'g-tie-a',
      display_order: 1,
      modifier_groups: group('g-tie-a', 3, {
        kind: 'size',
        selection_type: 'single',
        is_required: true,
        min_select: 1,
        max_select: 1,
        modifier_options: [
          option('o-3', 2),
          option('o-off', 0, { is_active: false }),
          option('o-2b', 1, { created_at: '2026-01-02T00:00:00Z' }),
          option('o-2a', 1, {
            max_quantity: 4,
            modifier_option_rules: [
              { target_group_id: 'g-late', effect: 'limit', min_select: null, max_select: 2 },
              { target_group_id: 'g-late', effect: 'bogus', min_select: null, max_select: null },
            ],
          }),
        ],
      }),
    },
    { menu_item_id: 'd1', modifier_group_id: 'g-other', display_order: 0, modifier_groups: group('g-other', 0, { branch_id: 'b2' }) },
    { menu_item_id: 'd2', modifier_group_id: 'g-late', display_order: null, modifier_groups: group('g-late', 0, { free_quantity: 2, source_group_id: 'g-lib' }) },
  ] as unknown as DishGroupRow[];
  const byDish = coreGroupsOf(rows, 'b1');
  same(byDish.get('d1')!.map((g) => g.id), ['g-tie-a', 'g-tie-b', 'g-late']);
  const size = byDish.get('d1')![0]!;
  same(
    { kind: size.kind, selection_type: size.selection_type, is_required: size.is_required, min: size.min_select, max: size.max_select },
    { kind: 'size', selection_type: 'single', is_required: true, min: 1, max: 1 },
  );
  same(size.options.map((o) => o.id), ['o-2a', 'o-2b', 'o-3']);
  same(size.options[0], {
    id: 'o-2a',
    name: 'O-2A',
    price_delta: 1.5,
    max_quantity: 4,
    rules: [{ target_group_id: 'g-late', effect: 'limit', min_select: null, max_select: 2 }],
  });
  eq(size.options[1]!.max_quantity, 1, 'max_quantity null reads as 1');
  const late = byDish.get('d1')![2]!;
  same(
    { kind: late.kind, required: late.is_required, min: late.min_select, max: late.max_select, free: late.free_quantity },
    { kind: 'options', required: false, min: 0, max: null, free: 0 },
  );
  same(byDish.get('d2')!.map((g) => [g.id, g.free_quantity, g.source_group_id]), [['g-late', 2, 'g-lib']]);
});

Deno.test('coreGroupsOf: every shared case dish, read back as PostgREST rows in any order, is its case groups', () => {
  ORDER_PRICING_CASES.forEach((c, dish) => {
    const rows = c.groups.map((g, link) => ({
      menu_item_id: `dish-${dish}`,
      modifier_group_id: g.id,
      display_order: link,
      modifier_groups: {
        ...g,
        branch_id: 'b1',
        display_order: 0,
        created_at: null,
        modifier_options: g.options.map(({ rules, price_delta, ...o }, position) => ({
          ...o,
          price_delta: String(price_delta),
          is_active: true,
          display_order: position,
          created_at: null,
          modifier_option_rules: rules,
        })).reverse(),
      },
    })).reverse() as unknown as DishGroupRow[];
    same(coreGroupsOf(rows, 'b1').get(`dish-${dish}`) ?? [], c.groups, c.name);
  });
});

// ---------------------------------------------------------------------------------------------
// v11 parity. place-order v11.14's own code, verbatim but for types: the line folding and the line
// pricing (option ids only; each option's price summed in the order sent), and the totals' inline
// expressions.

type V11Line = { menu_item_id: string; quantity: number; notes?: string; modifier_option_ids?: string[] };
const v11 = {
  r2(n: number) {
    return Math.round(n * 100) / 100;
  },
  roundHalfUp(n: number) {
    return (n < 0 ? -Math.round(-n) : Math.round(n)) + 0;
  },
  unitPrice4(n: number) {
    return v11.roundHalfUp(Number(n) * 10000) / 10000;
  },
  lineTotal(unit: number, modDelta: number, quantity: number) {
    const u4 = v11.roundHalfUp((Number(unit) + (Number(modDelta) || 0)) * 10000);
    return v11.roundHalfUp((u4 * (Number(quantity) || 0)) / 100) / 100;
  },
  sumMoney(amounts: number[]) {
    let cents = 0;
    for (const a of amounts) cents += v11.roundHalfUp(Number(a) * 100);
    return cents / 100;
  },
  lineNotes(v: unknown): string | undefined {
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  },
  consolidateLines(items: V11Line[]): V11Line[] {
    const outItems: V11Line[] = [];
    const itemByKey = new Map<string, V11Line>();
    for (const line of items) {
      const optionIds = [...new Set(line.modifier_option_ids ?? [])];
      const notes = v11.lineNotes(line.notes);
      const key = `${line.menu_item_id}|${[...optionIds].sort().join(',')}|${notes ?? ''}`;
      const first = itemByKey.get(key);
      if (first) {
        first.quantity += line.quantity;
        continue;
      }
      const merged: V11Line = { menu_item_id: line.menu_item_id, quantity: line.quantity, notes, modifier_option_ids: optionIds };
      itemByKey.set(key, merged);
      outItems.push(merged);
    }
    return outItems;
  },
};

// mulberry32: the same orders on every run.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// numeric(10,2) option prices that trip floats, and happy-hour units with four decimals.
const OPTION_PRICES = [0, 0.01, 0.05, 0.1, 0.2, 0.3, 0.7, 0.99, 1, 1.1, 1.15, 2.68, 3.3, 12.34, 99.99, -0.25, -0.33, -1.1];
const DISH_PRICES = [7.995, 15.99, 8, 12.5, 4.995, 3.3333, 19.99, 0.99, 0, 10.0049];
const NOTES = [undefined, '', '  ', 'no ice', ' no ice ', 'extra hot'];

Deno.test('v11 parity: 3000 generated v11 orders price, fold and store exactly as v11.14 did', () => {
  const rand = rng(20261216);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  for (let order = 0; order < 3000; order++) {
    // A menu of today's data: no rules, max each 1, nothing free.
    const dishes = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, d) => {
      const groups: CoreGroup[] = Array.from({ length: Math.floor(rand() * 4) }, (_, g) => {
        const single = rand() < 0.4;
        const n = 1 + Math.floor(rand() * 5);
        const required = rand() < 0.4;
        const maxSelect = single ? 1 : rand() < 0.2 ? null : 1 + Math.floor(rand() * n);
        return {
          id: `d${d}-g${g}`,
          name: `G${g}`,
          source_group_id: null,
          kind: 'options',
          selection_type: single ? 'single' : 'multiple',
          is_required: required,
          min_select: required ? Math.min(1 + Math.floor(rand() * 2), maxSelect ?? 1) : 0,
          max_select: maxSelect,
          free_quantity: 0,
          options: Array.from({ length: n }, (_, o) => ({
            id: `d${d}-g${g}-o${o}`,
            name: `Option ${o}`,
            price_delta: pick(OPTION_PRICES),
            max_quantity: 1,
            rules: [],
          })),
        };
      });
      return { id: `dish-${d}`, price: pick(DISH_PRICES), groups };
    });
    const optionById = new Map(dishes.flatMap((d) => d.groups.flatMap((g) => g.options.map((o) => [o.id, { ...o, group_id: g.id }] as const))));
    // Lines a v11 client sends: valid picks, ids in any order and sometimes repeated, notes padded.
    const lines: V11Line[] = [];
    for (let l = 0; l < 1 + Math.floor(rand() * 6); l++) {
      const dish = pick(dishes);
      const ids: string[] = [];
      for (const g of dish.groups) {
        const max = g.max_select ?? 1;
        const min = g.is_required ? g.min_select : 0;
        const count = Math.min(g.options.length, min + Math.floor(rand() * (max - min + 1)));
        const shuffled = [...g.options].sort(() => rand() - 0.5);
        ids.push(...shuffled.slice(0, count).map((o) => o.id));
      }
      if (ids.length > 0 && rand() < 0.2) ids.push(pick(ids));
      ids.sort(() => rand() - 0.5);
      const line: V11Line = { menu_item_id: dish.id, quantity: 1 + Math.floor(rand() * 5), notes: pick(NOTES) };
      if (ids.length > 0 || rand() < 0.5) line.modifier_option_ids = ids;
      lines.push(line);
      if (rand() < 0.3) lines.push(structuredClone(line));
    }

    const dishOf = (id: string) => dishes.find((d) => d.id === id)!;
    const before = v11.consolidateLines(structuredClone(lines)).map((line) => {
      const lineMods = (line.modifier_option_ids ?? []).map((id) => optionById.get(id)!);
      const modDelta = lineMods.reduce((s, m) => s + Number(m.price_delta), 0);
      const unitPrice = v11.unitPrice4(Number(dishOf(line.menu_item_id).price));
      return {
        line,
        lineSubtotal: v11.lineTotal(unitPrice, modDelta, line.quantity),
        modifier_total: v11.r2(modDelta * line.quantity),
        stored: lineMods.map((m) => ({ group_id: m.group_id, option_id: m.id, name: m.name, price_delta: m.price_delta })),
      };
    });

    const sent = structuredClone(lines) as OrderItemLine[];
    for (const line of sent) eq(picksOf(line) === 'invalid', false, 'picksOf');
    const after = consolidateLines(sent, []).items.map((line) => {
      const groups = dishOf(line.menu_item_id).groups;
      const picks = picksOf(line) as Picks;
      eq(checkSelection(groups, picks), null, `checkSelection ${JSON.stringify(line)}`);
      const entries = priceSelection(groups, picks);
      const modDelta = selectionDelta(entries);
      const unitPrice = unitPrice4(Number(dishOf(line.menu_item_id).price));
      return { line, lineSubtotal: lineTotal(unitPrice, modDelta, line.quantity), modifier_total: r2(modDelta * line.quantity), entries };
    });

    eq(after.length, before.length, 'lines');
    before.forEach((b, i) => {
      const a = after[i]!;
      same(
        { id: a.line.menu_item_id, q: a.line.quantity, notes: a.line.notes, ids: a.line.modifier_option_ids },
        { id: b.line.menu_item_id, q: b.line.quantity, notes: b.line.notes, ids: b.line.modifier_option_ids },
        'folded line',
      );
      eq(a.lineSubtotal, b.lineSubtotal, `line subtotal ${JSON.stringify(b.line)}`);
      eq(a.modifier_total, b.modifier_total, 'modifier_total');
      // The four keys every reader uses, the same entries (stored in group order now, not sent order).
      const key = (x: { option_id: string }) => x.option_id;
      same(
        [...a.entries].sort((x, y) => (key(x) < key(y) ? -1 : 1)).map(({ group_id, option_id, name, price_delta }) => ({ group_id, option_id, name, price_delta })),
        [...b.stored].sort((x, y) => (key(x) < key(y) ? -1 : 1)),
        'stored entries',
      );
      for (const entry of a.entries) {
        same(
          [entry.option_name, entry.unit_price_delta, entry.quantity, entry.free_quantity],
          [entry.name, entry.price_delta, 1, 0],
          'new keys at one unit',
        );
      }
    });
    eq(sumMoney(after.map((a) => a.lineSubtotal)), v11.sumMoney(before.map((b) => b.lineSubtotal)), 'subtotal');
  }
});

// v12.1's consolidateLines, verbatim but for names: v12.2 adds the person to the key, which no
// ordinary payload carries.
const v121 = {
  consolidateLines(items: readonly OrderItemLine[], combos: readonly { combo_id: string; quantity: number; notes?: string }[]) {
    const outItems: OrderItemLine[] = [];
    const itemByKey = new Map<string, OrderItemLine>();
    for (const line of items) {
      const picks = picksOf(line);
      if (picks === 'invalid') throw new Error('consolidateLines: a line failed picksOf');
      const notes = v11.lineNotes(line.notes);
      const key = lineKey(line.menu_item_id, picks, notes);
      const first = itemByKey.get(key);
      if (first) {
        first.quantity += line.quantity;
        continue;
      }
      const merged: OrderItemLine = {
        menu_item_id: line.menu_item_id,
        quantity: line.quantity,
        notes,
        modifier_option_ids: [...picks.keys()],
        modifier_selections: [...picks].map(([option_id, quantity]) => ({ option_id, quantity })),
      };
      itemByKey.set(key, merged);
      outItems.push(merged);
    }
    const outCombos: Array<{ combo_id: string; quantity: number; notes?: string }> = [];
    const comboByKey = new Map<string, { combo_id: string; quantity: number; notes?: string }>();
    for (const cline of combos) {
      const notes = v11.lineNotes(cline.notes);
      const key = `combo:${cline.combo_id}|${notes ?? ''}`;
      const first = comboByKey.get(key);
      if (first) {
        first.quantity += cline.quantity;
        continue;
      }
      const merged = { combo_id: cline.combo_id, quantity: cline.quantity, notes };
      comboByKey.set(key, merged);
      outCombos.push(merged);
    }
    return { items: outItems, combos: outCombos };
  },
};

Deno.test('v12.1 parity: 3000 generated v11, v12.0 and v12.1 carts fold exactly as v12.1 did', () => {
  const rand = rng(20261219);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const OPTIONS = ['o-a', 'o-b', 'o-c', 'o-d'];
  for (let order = 0; order < 3000; order++) {
    const items: OrderItemLine[] = [];
    for (let l = 0; l < 1 + Math.floor(rand() * 8); l++) {
      const ids = OPTIONS.filter(() => rand() < 0.3).sort(() => rand() - 0.5);
      const line: OrderItemLine = { menu_item_id: pick(['d1', 'd2', 'd3']), quantity: 1 + Math.floor(rand() * 5), notes: pick(NOTES) };
      // v11 sends ids, v12.0 clients ids and selections, a selection-only cart units alone.
      const style = rand();
      if (style < 0.7) line.modifier_option_ids = ids;
      if (style >= 0.35) line.modifier_selections = ids.map((option_id) => ({ option_id, quantity: 1 + Math.floor(rand() * 3) }));
      items.push(line);
      if (rand() < 0.3) items.push(structuredClone(line));
    }
    const combos = Array.from({ length: Math.floor(rand() * 4) }, () => ({ combo_id: pick(['c1', 'c2']), quantity: 1 + Math.floor(rand() * 3), notes: pick(NOTES) }));
    same(consolidateLines(structuredClone(items), structuredClone(combos)), v121.consolidateLines(structuredClone(items), structuredClone(combos)), `order #${order}`);
  }
});

Deno.test('v11 parity: 20000 generated totals match v11.14’s inline expressions', () => {
  const rand = rng(1217);
  const cents = (max: number) => Math.floor(rand() * max * 100) / 100;
  const RATES = [0, 0.07, 0.0725, 0.08875, 0.1, 0.06625, 0.0825, 0.095];
  for (let i = 0; i < 20000; i++) {
    const subtotal = cents(300);
    const staffPlaced = rand() < 0.5;
    const discountPercent = rand() < 0.5 ? 0 : Math.floor(rand() * 10001) / 100;
    const isCard = rand() < 0.6;
    const serviceFeePercent = Math.floor(rand() * 301) / 100;
    const loyalty = rand() < 0.7 ? 0 : cents(20);
    const promo = rand() < 0.7 ? 0 : cents(20);
    const taxRate = RATES[Math.floor(rand() * RATES.length)]!;
    const deliveryFee = rand() < 0.5 ? 0 : cents(12);
    const tipAmount = Math.max(0, v11.r2(cents(15)));
    const balance = rand() < 0.7 ? null : cents(60);

    // v11.14, inline as it was.
    const sd0 = staffPlaced && discountPercent > 0 ? Math.min(subtotal, v11.r2(subtotal * (discountPercent / 100))) : 0;
    const fee0 = isCard ? v11.r2(Math.max(0, subtotal - sd0) * (serviceFeePercent / 100)) : 0;
    const base0 = Math.max(0, subtotal - loyalty - promo - sd0);
    const tax0 = v11.r2(base0 * taxRate);
    const disc0 = v11.r2(loyalty + promo + sd0);
    const gift0 = balance == null ? 0 : v11.r2(Math.min(Number(balance ?? 0), base0));
    const total0 = v11.r2(Math.max(0, base0 + deliveryFee + fee0 + tipAmount + tax0 - gift0));

    // v12, as index.ts calls it.
    const sd = staffPlaced ? staffDiscountOf(subtotal, discountPercent) : 0;
    const fee = cardServiceFeeOf(subtotal, sd, serviceFeePercent, isCard);
    const t = taxOf({ subtotal, loyaltyOff: loyalty, promoOff: promo, staffDiscount: sd, taxRate });
    const gift = balance == null ? 0 : giftCardCreditOf(Number(balance ?? 0), t.taxableBase);
    const total = orderTotalOf({ taxableBase: t.taxableBase, deliveryFee, serviceFee: fee, tip: tipAmount, tax: t.tax, giftCardCredit: gift });

    same([sd, fee, t.taxableBase, t.tax, t.discountAmount, gift, total], [sd0, fee0, base0, tax0, disc0, gift0, total0], `totals #${i}`);
  }
});
