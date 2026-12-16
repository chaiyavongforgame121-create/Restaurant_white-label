import { describe, expect, it } from 'vitest';
import {
  CONSOLIDATION_CASES,
  LINE_TOTAL_CASES,
  ORDER_PRICING_CASES,
  SUM_MONEY_CASES,
  TOTALS_CASES,
  UNIT_PRICE_CASES,
  type CaseGroup,
  type SelectionCase,
} from '../../../../supabase/functions/_shared/order-pricing.cases';
import * as edge from '../../../../supabase/functions/_shared/order-pricing';
import {
  activeGroups,
  consolidateOrderLines,
  entryDelta,
  entryLabel,
  flattenSelections,
  lineSignature,
  modifierDelta,
  selectionProblem,
  type ConsolidatedItemLine,
  type ModifierGroup,
  type ModifierSelections,
} from './modifiers';
import { lineTotal, sumMoney, unitPrice4 } from './money';
import { computeServiceFee } from './pricing';

// place-order judges and prices with supabase/functions/_shared/order-pricing.ts; the storefront and
// the till quote with modifiers.ts and money.ts, hand copies a Deno function cannot import. Every row
// of the shared case table goes through both here (the Deno test runs the server alone), so a cart
// can never show one price and the order store another.

type CasePicks = ReadonlyArray<readonly [string, number]>;

/** A case group as listBranchModifierTree hands it to the sheets: max_select null as 1, rules only when present. */
function clientGroup(g: CaseGroup, position: number): ModifierGroup {
  return {
    id: g.id,
    name: g.name,
    min_select: g.min_select,
    max_select: g.max_select ?? 1,
    is_required: g.is_required,
    selection_type: g.selection_type,
    display_order: position,
    kind: g.kind,
    free_quantity: g.free_quantity,
    source_group_id: g.source_group_id,
    options: g.options.map((o) => ({
      id: o.id,
      name: o.name,
      price_delta: o.price_delta,
      is_default: false,
      is_active: true,
      max_quantity: o.max_quantity,
      ...(o.rules.length > 0 ? { rules: [...o.rules] } : {}),
    })),
  };
}

/** The sheets' state for the picks: each option's id under its group, once per unit. */
function selectionsOf(groups: readonly CaseGroup[], picks: CasePicks): ModifierSelections {
  const out: Record<string, string[]> = {};
  for (const [id, units] of picks) {
    const g = groups.find((x) => x.options.some((o) => o.id === id));
    if (!g) throw new Error(`case pick ${id} is on no group`);
    for (let i = 0; i < units; i += 1) (out[g.id] ??= []).push(id);
  }
  return out;
}

/** The key a client line folds on: the line's units, or its ids at one unit each. */
const clientKey = (l: ConsolidatedItemLine) =>
  lineSignature(l.menu_item_id, l.modifier_selections ?? l.modifier_option_ids.map((option_id) => ({ option_id })), l.notes);

// Spec 3.3 rows the shared table lacks: a min (the group's own or a limit rule's) binds only a
// required group, and a limit rule without a max leaves the max alone.
const side = (min_select: number): CaseGroup => ({
  id: 'g-side',
  name: 'Side',
  source_group_id: null,
  kind: 'options',
  selection_type: 'multiple',
  is_required: false,
  min_select,
  max_select: 2,
  free_quantity: 0,
  options: [
    { id: 'o-fries', name: 'Fries', price_delta: 1, max_quantity: 1, rules: [] },
    { id: 'o-salad', name: 'Salad', price_delta: 1, max_quantity: 1, rules: [] },
  ],
});
const entry = (group_id: string, option_id: string, option_name: string, price: number) => ({
  group_id,
  option_id,
  option_name,
  name: option_name,
  unit_price_delta: price,
  quantity: 1,
  free_quantity: 0,
  price_delta: price,
});
const PARITY_ONLY_CASES: readonly SelectionCase[] = [
  {
    name: 'an optional group with min_select 1 and nothing picked is fine',
    groups: [side(1)],
    picks: [],
    active: [['g-side', 1, 2]],
    expect: { entries: [], delta: 0 },
  },
  {
    name: 'a limit rule with min 2 and no max on an optional group: max stays 2, the min is not enforced',
    groups: [
      {
        id: 'g-size',
        name: 'Size',
        source_group_id: null,
        kind: 'size',
        selection_type: 'single',
        is_required: true,
        min_select: 1,
        max_select: 1,
        free_quantity: 0,
        options: [
          {
            id: 'o-big',
            name: 'Big',
            price_delta: 2,
            max_quantity: 1,
            rules: [{ target_group_id: 'g-side', effect: 'limit', min_select: 2, max_select: null }],
          },
        ],
      },
      side(0),
    ],
    picks: [['o-fries', 1], ['o-big', 1]],
    active: [['g-size', 1, 1], ['g-side', 2, 2]],
    expect: { entries: [entry('g-size', 'o-big', 'Big', 2), entry('g-side', 'o-fries', 'Fries', 1)], delta: 3 },
  },
];

describe('the modifier engine: modifiers.ts answers as order-pricing.ts', () => {
  for (const c of [...ORDER_PRICING_CASES, ...PARITY_ONLY_CASES]) {
    it(c.name, () => {
      const groups = c.groups.map(clientGroup);
      const core = c.groups as readonly edge.CoreGroup[];
      // Neither side may depend on the order the picks were made in.
      for (const picks of [c.picks, [...c.picks].reverse()]) {
        const sel = selectionsOf(c.groups, picks);

        // The groups the sheet draws, with the limits in force.
        const shown = activeGroups(groups, sel).map((g) => [g.id, g.min_select, g.max_select]);
        expect(shown).toEqual(c.active);
        expect(edge.activeGroups(core, new Map(picks)).map((a) => [a.group.id, a.min, a.max])).toEqual(shown);

        // What the client sends, and the server's verdict on exactly that.
        const flat = flattenSelections(groups, sel);
        const sent: edge.Picks = new Map(flat.map((m) => [m.option_id, m.quantity ?? 1]));
        const problem = selectionProblem(groups, sel);
        expect(edge.checkSelection(core, sent)).toEqual(problem);

        if ('refusal' in c.expect) {
          const { refusal } = c.expect;
          if (refusal.reason === 'hidden_group') {
            // A hidden pick stays in the sheet's state but is never sent, so the client sees no problem.
            expect(problem).toBeNull();
            expect(flat.map((m) => m.option_id)).not.toContain(refusal.option_id);
          } else {
            expect(problem).toEqual(refusal);
          }
          continue;
        }

        expect(problem).toBeNull();
        const priced = edge.priceSelection(core, sent);
        expect(priced).toEqual(c.expect.entries);
        expect(
          flat.map((m) => ({
            group_id: m.group_id,
            option_id: m.option_id,
            option_name: m.option_name,
            name: entryLabel(m),
            unit_price_delta: m.price_delta,
            quantity: m.quantity ?? 1,
            free_quantity: m.free_quantity ?? 0,
            price_delta: entryDelta(m),
          })),
        ).toEqual(priced);

        const delta = modifierDelta(groups, sel);
        expect(delta).toBe(c.expect.delta);
        expect(edge.selectionDelta(priced)).toBe(delta);

        // The same cents for the line: the sheet's total (modifierDelta), the cart's (one delta per
        // entry) and place-order's.
        for (const unit of [0, 7.995, 15.99]) {
          for (const qty of [1, 3, 99]) {
            const cents = edge.lineTotal(unit, edge.selectionDelta(priced), qty);
            expect(lineTotal(unit, delta, qty)).toBe(cents);
            expect(lineTotal(unit, flat.map(entryDelta), qty)).toBe(cents);
          }
        }

        // The cart line's key is the one the server folds the line on.
        expect(lineSignature('d1', flat, ' no ice ')).toBe(edge.lineKey('d1', sent, edge.lineNotes(' no ice ')));
      }
    });
  }
});

describe('one line per selection: consolidateOrderLines folds as consolidateLines', () => {
  for (const c of CONSOLIDATION_CASES) {
    it(c.name, () => {
      const out = consolidateOrderLines(c.items, c.combos);
      const server = edge.consolidateLines(structuredClone(c.items) as edge.OrderItemLine[], structuredClone(c.combos));
      expect(out.items.map(clientKey)).toEqual(c.expect.keys);
      // What the server reads from each client line (picksOf) is what it folded itself.
      const read = (l: edge.OrderItemLine) => ({
        menu_item_id: l.menu_item_id,
        quantity: l.quantity,
        notes: l.notes,
        picks: [...(edge.picksOf(l) as edge.Picks)],
      });
      expect(out.items.map(read)).toEqual(server.items.map(read));
      expect(out.combos).toEqual(server.combos);
    });
  }
});

describe('money.ts and pricing.ts give the same cents as order-pricing.ts', () => {
  it('lineTotal', () => {
    for (const [unit, delta, qty, total] of LINE_TOTAL_CASES) {
      expect(lineTotal(unit, delta, qty), `lineTotal(${unit}, ${delta}, ${qty})`).toBe(total);
      expect(edge.lineTotal(unit, delta, qty), `edge lineTotal(${unit}, ${delta}, ${qty})`).toBe(total);
    }
  });

  it('unitPrice4', () => {
    for (const [n, u4] of UNIT_PRICE_CASES) {
      expect(unitPrice4(n), `unitPrice4(${n})`).toBe(u4);
      expect(edge.unitPrice4(n), `edge unitPrice4(${n})`).toBe(u4);
    }
  });

  it('sumMoney', () => {
    for (const [amounts, sum] of SUM_MONEY_CASES) {
      expect(sumMoney(amounts)).toBe(sum);
      expect(edge.sumMoney(amounts)).toBe(sum);
    }
  });

  it('the checkout card fee (computeServiceFee) is cardServiceFeeOf', () => {
    for (const { name, input, expect: want } of TOTALS_CASES) {
      const method = input.isCard ? 'card' : 'cash';
      const fee = computeServiceFee(input.subtotal - want.staffDiscount, input.serviceFeePercent, method);
      expect(fee, name).toBe(want.serviceFee);
      expect(edge.cardServiceFeeOf(input.subtotal, want.staffDiscount, input.serviceFeePercent, input.isCard), name).toBe(fee);
    }
  });
});
