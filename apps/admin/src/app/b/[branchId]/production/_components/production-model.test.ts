import { describe, expect, it } from 'vitest';
import { DENIED_ENTITLEMENTS, type Entitlements } from '@favornoms/shared';
import { NO_STATION } from '@/lib/kitchen-stations';
import {
  eventsOf,
  labelsOf,
  optionLabels,
  packList,
  parseProduction,
  productionOpen,
  productionSummary,
  stockWarnings,
  type ProductionLine,
} from './production-model';

function line(over: Partial<ProductionLine> = {}): ProductionLine {
  return {
    source: 'order',
    final: true,
    due_at: '2026-12-17T17:00:00+00:00',
    order_id: 'o1',
    order_number: 'A1',
    held: true,
    group_order_id: null,
    round_id: null,
    event: null,
    round_name: null,
    menu_item_id: 'pad',
    combo_id: null,
    combo_contents: null,
    item_name: 'Pad Thai',
    quantity: 1,
    modifiers: [],
    notes: null,
    station: 'hot',
    recipient_name: null,
    drop_point: null,
    allergens: [],
    ...over,
  };
}

const pick = (over: Partial<ProductionLine> = {}) =>
  line({ source: 'group', final: false, order_id: null, order_number: null, held: false, round_id: 'r1', event: 'Sales lunch', ...over });

const spicy = [{ option_id: 'x', option_name: 'Spicy', name: 'Spicy', quantity: 1 }];

describe('parseProduction', () => {
  it('reads the answer and drops a pick whose round already has its order', () => {
    const data = parseProduction({
      lines: [
        { source: 'order', final: true, due_at: 'T', order_id: 'o9', round_id: 'r1', item_name: 'Pad Thai', quantity: 2, held: true, allergens: ['peanut', 3] },
        { source: 'group', final: true, due_at: 'T', round_id: 'r1', item_name: 'Pad Thai', quantity: 2 },
        { source: 'group', final: false, due_at: 'T', round_id: 'r2', item_name: 'Soup', quantity: 1 },
        { source: 'order', due_at: 'T', item_name: 'Bad', quantity: 0 },
        null,
      ],
      stock: [{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: 5 }, { name: 'no id' }],
    });
    expect(data.lines.map((l) => [l.source, l.round_id])).toEqual([['order', 'r1'], ['group', 'r2']]);
    expect(data.lines[0]!.allergens).toEqual(['peanut']);
    expect(data.stock).toEqual([{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: 5 }]);
    expect(parseProduction(null)).toEqual({ lines: [], stock: [] });
  });

  it('without group ordering keeps every booked order and drops the picks nothing will send', () => {
    const lines = [
      { source: 'order', due_at: 'T', order_id: 'catering', item_name: 'Tray', quantity: 1 },
      { source: 'group', due_at: 'T', round_id: 'r2', item_name: 'Soup', quantity: 1 },
    ];
    expect(parseProduction({ lines }, false).lines.map((l) => l.order_id)).toEqual(['catering']);
    expect(parseProduction({ lines }, true).lines).toHaveLength(2);
  });
});

it('the page opens for group ordering or catering, and for nothing else', () => {
  const having = (...keys: string[]): Entitlements =>
    ({ ...DENIED_ENTITLEMENTS, entitled: true, features: Object.fromEntries(keys.map((k) => [k, true])) as Entitlements['features'] });
  expect(productionOpen(having('group_ordering'))).toBe(true);
  expect(productionOpen(having('catering'))).toBe(true);
  expect(productionOpen(having('meal_plans'))).toBe(false);
  expect(productionOpen(DENIED_ENTITLEMENTS)).toBe(false);
});

describe('optionLabels', () => {
  it('names each pick, ×n above one, sorted; reads pre-v12 entries by name', () => {
    expect(optionLabels([{ option_name: 'Egg', quantity: 2 }, { option_name: 'Chili', quantity: 1 }, { name: 'Large' }])).toEqual([
      'Chili',
      'Egg ×2',
      'Large',
    ]);
    expect(optionLabels(null)).toEqual([]);
  });
});

describe('productionSummary', () => {
  it('adds up by station, then dish and options', () => {
    const s = productionSummary([
      line({ quantity: 2 }),
      line({ order_id: 'o2', quantity: 1, notes: 'no peanuts' }),
      line({ order_id: 'o3', quantity: 1, modifiers: spicy }),
      line({ menu_item_id: 'tea', item_name: 'Thai tea', station: 'bar' }),
      line({ menu_item_id: 'rice', item_name: 'Rice', station: null }),
    ], { order: ['bar', 'hot'] });
    expect(s.map((x) => x.station)).toEqual(['bar', 'hot', NO_STATION]);
    const hot = s[1]!;
    expect(hot.rows.map((r) => [r.name, r.options, r.final])).toEqual([
      ['Pad Thai', [], 3],
      ['Pad Thai', ['Spicy'], 1],
    ]);
    expect(hot.rows[0]!.notes).toEqual(['no peanuts']);
    expect(hot.final).toBe(4);
  });

  it('splits final from not final', () => {
    const [hot] = productionSummary([line({ quantity: 2 }), pick({ quantity: 3 }), pick({ round_id: 'r2', final: true })]);
    expect(hot!.rows[0]).toMatchObject({ final: 3, notFinal: 3 });
    expect(hot!).toMatchObject({ final: 3, notFinal: 3 });
  });

  it('explodes an order combo into its dishes, a group combo stays one row', () => {
    const contents = [
      { menu_item_id: 'pad', name: 'Pad Thai', quantity: 1, station: 'hot' },
      { menu_item_id: 'tea', name: 'Thai tea', quantity: 2, station: 'bar' },
    ];
    const s = productionSummary([
      line({ menu_item_id: null, combo_id: 'set', item_name: 'Lunch set', quantity: 3, combo_contents: contents, station: null }),
      line({ order_id: 'o2' }),
      pick({ menu_item_id: null, combo_id: 'set', item_name: 'Lunch set', quantity: 2, station: null }),
    ], { order: ['hot', 'bar'] });
    expect(s.map((x) => [x.station, x.rows.map((r) => [r.name, r.final + r.notFinal])])).toEqual([
      ['hot', [['Pad Thai', 4]]],
      ['bar', [['Thai tea', 6]]],
      [NO_STATION, [['Lunch set', 2]]],
    ]);
  });

  it('keeps one event and one station', () => {
    const lines = [line(), line({ order_id: 'o2', quantity: 5 }), line({ order_id: 'o2', menu_item_id: 'tea', item_name: 'Tea', station: 'bar' })];
    expect(productionSummary(lines, { event: 'o2', station: 'hot' })).toEqual([
      expect.objectContaining({ station: 'hot', final: 5 }),
    ]);
    expect(productionSummary(lines, { station: NO_STATION })).toEqual([]);
  });
});

describe('stockWarnings', () => {
  it('counts held order lines and group picks only, and warns above the stock', () => {
    const lines = [
      line({ quantity: 2 }),
      line({ order_id: 'o2', held: false, quantity: 10 }),
      pick({ quantity: 2 }),
      pick({ round_id: 'r2', final: true, quantity: 1 }),
    ];
    expect(stockWarnings(lines, [{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: 4 }])).toEqual([
      { menu_item_id: 'pad', name: 'Pad Thai', booked: 5, stock: 4 },
    ]);
    expect(stockWarnings(lines, [{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: 5 }])).toEqual([]);
    expect(stockWarnings(lines, [{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: null }])).toEqual([]);
  });

  it('counts the dishes inside a held order combo', () => {
    const combo = line({
      menu_item_id: null,
      combo_id: 'set',
      quantity: 2,
      combo_contents: [{ menu_item_id: 'pad', name: 'Pad Thai', quantity: 2, station: 'hot' }],
    });
    expect(stockWarnings([combo], [{ menu_item_id: 'pad', name: 'Pad Thai', stock_quantity: 3 }])[0]?.booked).toBe(4);
  });
});

describe('eventsOf', () => {
  it('lists orders and rounds with people, portions and whether final', () => {
    const ev = eventsOf([
      line(),
      pick({ recipient_name: 'Ann', quantity: 2 }),
      pick({ recipient_name: 'ann', quantity: 1 }),
      pick({ recipient_name: 'Bo', quantity: 1, final: false }),
    ]);
    expect(ev.map((e) => [e.key, e.title, e.people, e.portions, e.final])).toEqual([
      ['o1', null, 0, 1, true],
      ['r1', 'Sales lunch', 2, 4, false],
    ]);
  });
});

describe('packList', () => {
  it('groups by drop point then name, with no drop point and no name last', () => {
    const lines = [
      pick({ recipient_name: 'Zoe', drop_point: null }),
      pick({ recipient_name: 'Bo', drop_point: 'Floor 3' }),
      pick({ recipient_name: 'Ann', drop_point: 'floor 3', menu_item_id: 'tea', item_name: 'Tea' }),
      pick({ recipient_name: 'Ann', drop_point: 'Floor 3' }),
      pick({ recipient_name: null, drop_point: 'Floor 2' }),
      pick({ recipient_name: 'Cy', drop_point: 'Floor 2' }),
      line({ recipient_name: 'Other event' }),
    ];
    const groups = packList(lines, 'r1');
    expect(groups.map((g) => [g.dropPoint, g.people.map((p) => [p.name, p.lines.length])])).toEqual([
      ['Floor 2', [['Cy', 1], [null, 1]]],
      ['Floor 3', [['Ann', 2], ['Bo', 1]]],
      [null, [['Zoe', 1]]],
    ]);
  });
});

describe('labelsOf', () => {
  it('makes one label per portion, numbered n of total per line', () => {
    const labels = labelsOf([
      pick({ recipient_name: 'Ann', quantity: 2, modifiers: spicy, allergens: ['peanut'], drop_point: 'Floor 3' }),
      pick({ recipient_name: 'Bo', quantity: 1 }),
      line({ quantity: 3 }),
    ], 'r1');
    expect(labels.map((l) => [l.name, l.n, l.total])).toEqual([
      ['Ann', 1, 2],
      ['Ann', 2, 2],
      ['Bo', 1, 1],
    ]);
    expect(labels[0]).toMatchObject({ dish: 'Pad Thai', options: ['Spicy'], allergens: ['peanut'], dropPoint: 'Floor 3', event: 'Sales lunch' });
  });

  it('lists an order combo’s dishes on its label', () => {
    const [label] = labelsOf([
      line({ menu_item_id: null, combo_id: 'set', item_name: 'Lunch set', combo_contents: [
        { menu_item_id: 'pad', name: 'Pad Thai', quantity: 1 },
        { menu_item_id: 'tea', name: 'Tea', quantity: 2 },
      ] }),
    ], 'o1');
    expect(label?.options).toEqual(['Pad Thai', 'Tea ×2']);
  });
});
