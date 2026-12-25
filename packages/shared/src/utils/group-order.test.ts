import { describe, expect, it } from 'vitest';
import {
  budgetState,
  cartLinesFromGroupLines,
  cutoffChoices,
  itemsSummary,
  nextOfficeLunch,
  rosterCsv,
  submitErrorKey,
  type GroupLineSnapshot,
} from './group-order';
import { entryDelta, consolidateOrderLines } from './modifiers';
import { lineTotal } from './money';

const MIN = 60_000;

describe('cutoffChoices', () => {
  const service = '2026-12-21T18:00:00.000Z';
  const setup = { cutoff_default_min: 60, floor_min: 30 };

  it('is never later than service − floor nor before now + 5 min, and preselects the default', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const choices = cutoffChoices(service, setup, now);
    expect(choices.length).toBeGreaterThan(3);
    for (const c of choices) {
      expect(new Date(c.at).getTime()).toBeLessThanOrEqual(Date.parse(service) - 30 * MIN);
      expect(new Date(c.at).getTime()).toBeGreaterThanOrEqual(now.getTime() + 5 * MIN);
      expect(c.minutes).toBeGreaterThanOrEqual(30);
    }
    expect(choices.filter((c) => c.isDefault)).toEqual([{ minutes: 60, at: '2026-12-21T17:00:00.000Z', isDefault: true }]);
  });

  it('offers a floor that is not one of the usual steps', () => {
    const choices = cutoffChoices(service, { cutoff_default_min: 20, floor_min: 40 }, new Date('2026-12-21T12:00:00.000Z'));
    expect(choices[0]).toMatchObject({ minutes: 40, isDefault: true });
  });

  it('preselects the latest-closing choice that fits when the default is already past', () => {
    const now = new Date(Date.parse(service) - 50 * MIN);
    const choices = cutoffChoices(service, setup, now);
    expect(choices.map((c) => c.minutes)).toEqual([30, 45]);
    expect(choices.find((c) => c.isDefault)?.minutes).toBe(30);
  });

  it('is empty when nothing fits', () => {
    expect(cutoffChoices(service, setup, new Date(Date.parse(service) - 30 * MIN))).toEqual([]);
    expect(cutoffChoices('not a time', setup, new Date())).toEqual([]);
  });
});

describe('nextOfficeLunch', () => {
  // Chicago is UTC−6 in December: 12:00 there is 18:00Z.
  const days = [
    {
      date: '2026-12-21',
      slots: [{ iso: '2026-12-21T17:30:00.000Z' }, { iso: '2026-12-21T18:00:00.000Z' }, { iso: '2026-12-21T18:30:00.000Z' }],
    },
    { date: '2026-12-22', slots: [] },
    { date: '2026-12-23', slots: [{ iso: '2026-12-23T18:00:00.000Z' }] },
  ];

  it("takes today's 12:00 while it is still bookable", () => {
    expect(nextOfficeLunch(days, new Date('2026-12-21T15:00:00.000Z'), 'America/Chicago')).toBe('2026-12-21T18:00:00.000Z');
  });

  it('else the next day offering 12:00, skipping closed days', () => {
    expect(nextOfficeLunch(days, new Date('2026-12-21T18:10:00.000Z'), 'America/Chicago')).toBe('2026-12-23T18:00:00.000Z');
  });

  it("reads 12:00 in the branch's zone, not the device's", () => {
    const bangkok = [{ date: '2026-12-21', slots: [{ iso: '2026-12-21T05:00:00.000Z' }, { iso: '2026-12-21T12:00:00.000Z' }] }];
    expect(nextOfficeLunch(bangkok, new Date('2026-12-21T01:00:00.000Z'), 'Asia/Bangkok')).toBe('2026-12-21T05:00:00.000Z');
  });

  it('is null when no day offers 12:00', () => {
    expect(nextOfficeLunch([{ date: '2026-12-21', slots: [{ iso: '2026-12-21T17:30:00.000Z' }] }], new Date('2026-12-21T00:00:00.000Z'), 'America/Chicago')).toBeNull();
  });
});

describe('budgetState', () => {
  it('compares in cents', () => {
    expect(budgetState(12, null)).toBe('none');
    expect(budgetState(12, 0)).toBe('none');
    expect(budgetState(9.99, 10)).toBe('under');
    expect(budgetState(0.1 + 0.2, '0.30')).toBe('at');
    expect(budgetState('10.01', 10)).toBe('over');
  });
});

describe('submitErrorKey', () => {
  it.each([
    ['branch_closed_at_scheduled_time', 'closed_at_service_time'],
    ['outside_scheduling_window', 'closed_at_service_time'],
    ['payment_method_not_accepted', 'pay_at_pickup_off'],
    ['feature_not_entitled', 'group_ordering_off'],
    ['item_unavailable', 'item_unavailable'],
    ['item_inactive:7f1c', 'item_unavailable'],
    ['out_of_stock', 'item_unavailable'],
    ['combo_unavailable', 'item_unavailable'],
    ['modifier_selection_invalid:7f1c', 'modifier_selection_invalid'],
    ['below_min_qty:7f1c', 'below_min_qty'],
    ['needs_lead_time:7f1c', 'needs_lead_time'],
    ['below_minimum', 'below_minimum'],
    ['empty', 'empty'],
    ['payment', 'generic'],
    ['something_new', 'generic'],
    [null, 'generic'],
  ])('%s → %s', (code, key) => {
    expect(submitErrorKey(code)).toBe(key);
  });
});

describe('itemsSummary', () => {
  it('adds quantities per dish name in first-picked order', () => {
    expect(
      itemsSummary([
        { item_name: 'Pad Thai', quantity: 1 },
        { item_name: 'Iced tea', quantity: 1 },
        { item_name: 'Pad Thai', quantity: 1 },
      ]),
    ).toBe('2× Pad Thai, Iced tea');
  });
});

describe('rosterCsv', () => {
  const words = { name: 'Name', dropPoint: 'Drop point', round: 'Round', items: 'Items', total: 'Food total', paid: 'Paid' };
  const roster = {
    rounds: [{ id: 'r1', position: 1, name: null }],
    participants: [
      { id: 'p1', display_name: 'Ann "A", Jr', drop_point: 'Floor 3', status: 'joined', paid_at: '2026-12-21T10:00:00Z' },
      { id: 'p2', display_name: 'สมชาย', drop_point: null, status: 'joined', paid_at: null },
      { id: 'p3', display_name: 'Gone', drop_point: null, status: 'removed', paid_at: null },
      { id: 'p4', display_name: '=HYPERLINK("x")', drop_point: null, status: 'joined', paid_at: null },
    ],
    lines: [
      { round_id: 'r1', participant_id: 'p1', item_name: 'Pad Thai', quantity: 2, line_total: '0.10' },
      { round_id: 'r1', participant_id: 'p1', item_name: 'Iced tea', quantity: 1, line_total: 0.2 },
      { round_id: 'r1', participant_id: 'p2', item_name: 'ต้มยำ', quantity: 1, line_total: '12.50' },
    ],
  };

  it('starts with a BOM, escapes quotes and commas, keeps Thai, totals each person', () => {
    const csv = rosterCsv(roster, words);
    expect(csv.startsWith('﻿')).toBe(true);
    const rows = csv.slice(1).trimEnd().split('\r\n');
    expect(rows).toEqual([
      'Name,Drop point,Round,Items,Food total,Paid',
      '"Ann ""A"", Jr",Floor 3,1,"2× Pad Thai, Iced tea",0.30,Paid',
      'สมชาย,,1,ต้มยำ,12.50,',
      `"'=HYPERLINK(""x"")",,1,,0.00,`,
    ]);
  });

  it('writes a row per person per round, by position', () => {
    const csv = rosterCsv(
      {
        rounds: [
          { id: 'r2', position: 2, name: 'Dinner' },
          { id: 'r1', position: 1, name: 'Lunch' },
        ],
        participants: roster.participants.slice(1, 2),
        lines: [],
      },
      words,
    );
    expect(csv.trimEnd().split('\r\n').slice(1).map((r) => r.split(',')[2])).toEqual(['Lunch', 'Dinner']);
  });
});

describe('cartLinesFromGroupLines', () => {
  const saved: GroupLineSnapshot[] = [
    {
      id: 'l1',
      menu_item_id: 'dish-1',
      combo_id: null,
      item_name: 'Wings',
      quantity: 2,
      notes: 'extra crispy',
      unit_price: '7.995',
      modifiers: [
        { group_id: 'g1', option_id: 'ranch', option_name: 'Ranch', unit_price_delta: '0.50', quantity: 3, free_quantity: 2 },
        { group_id: 'g2', option_id: 'large', option_name: 'Large', unit_price_delta: 2, quantity: 1, free_quantity: 0 },
      ],
    },
    { id: 'l2', menu_item_id: 'dish-2', combo_id: null, item_name: 'Iced tea', quantity: 1, notes: null, unit_price: 3, modifiers: [] },
    { id: 'l3', menu_item_id: null, combo_id: 'combo-1', item_name: 'Lunch set', quantity: 1, notes: null, unit_price: '12.00', modifiers: [] },
  ];

  it('round-trips through the lines orderLinesFromCart sends', () => {
    const cart = cartLinesFromGroupLines(saved, 'branch-1');
    expect(cart.every((l) => l.branchId === 'branch-1')).toBe(true);
    // orderLinesFromCart (apps/web checkout/_components/cart-order-lines.ts), mapped the same way.
    const sent = consolidateOrderLines(
      cart
        .filter((l) => !l.comboId)
        .map((l) => ({
          menu_item_id: l.menuItemId,
          quantity: l.quantity,
          notes: l.notes,
          modifier_option_ids: l.modifiers?.map((m) => m.option_id),
          modifier_selections: l.modifiers?.map((m) => ({ option_id: m.option_id, quantity: m.quantity ?? 1 })),
        })),
      cart.filter((l) => l.comboId).map((l) => ({ combo_id: l.comboId!, quantity: l.quantity, notes: l.notes })),
    );
    expect(sent.items).toEqual([
      {
        menu_item_id: 'dish-1',
        quantity: 2,
        notes: 'extra crispy',
        modifier_option_ids: ['ranch', 'large'],
        modifier_selections: [
          { option_id: 'ranch', quantity: 3 },
          { option_id: 'large', quantity: 1 },
        ],
      },
      { menu_item_id: 'dish-2', quantity: 1, notes: undefined, modifier_option_ids: [] },
    ]);
    expect(sent.combos).toEqual([{ combo_id: 'combo-1', quantity: 1, notes: undefined }]);
  });

  it('prices the seeded line as the server did (free units included)', () => {
    const wings = cartLinesFromGroupLines(saved, 'branch-1')[0]!;
    // (7.995 + 0.50 x (3 − 2) + 2) x 2 = 20.99
    expect(lineTotal(wings.unitPrice, (wings.modifiers ?? []).map(entryDelta), wings.quantity)).toBe(20.99);
  });
});
