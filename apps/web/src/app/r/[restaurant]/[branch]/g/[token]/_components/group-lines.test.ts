import { describe, expect, it } from 'vitest';
import { cartLinesFromGroupLines, type GroupLineSnapshot } from '@favornoms/shared';
import { followsSaved, isGroupToken, picksKey, saveLinesFromCart, tokenFromHash } from './group-lines';

const saved: GroupLineSnapshot[] = [
  {
    id: 'l1',
    menu_item_id: 'dish-1',
    combo_id: null,
    item_name: 'Wings',
    quantity: 2,
    notes: 'extra crispy',
    unit_price: '7.99',
    modifiers: [
      { group_id: 'g1', option_id: 'ranch', option_name: 'Ranch', unit_price_delta: '0.50', quantity: 3, free_quantity: 2 },
      { group_id: 'g2', option_id: 'large', option_name: 'Large', unit_price_delta: 2, quantity: 1, free_quantity: 0 },
    ],
  },
  { id: 'l2', menu_item_id: 'dish-2', combo_id: null, item_name: 'Iced tea', quantity: 1, notes: null, unit_price: 3, modifiers: [] },
  { id: 'l3', menu_item_id: null, combo_id: 'combo-1', item_name: 'Lunch set', quantity: 1, notes: null, unit_price: '12.00', modifiers: [] },
];

describe('saveLinesFromCart', () => {
  it('sends back exactly the saved picks (cartLinesFromGroupLines → orderLinesFromCart)', () => {
    expect(saveLinesFromCart(cartLinesFromGroupLines(saved, 'b1'))).toEqual([
      {
        menu_item_id: 'dish-1',
        quantity: 2,
        notes: 'extra crispy',
        modifier_selections: [
          { option_id: 'ranch', quantity: 3 },
          { option_id: 'large', quantity: 1 },
        ],
      },
      { menu_item_id: 'dish-2', quantity: 1 },
      { combo_id: 'combo-1', quantity: 1 },
    ]);
  });
});

describe('picksKey', () => {
  const cart = cartLinesFromGroupLines(saved, 'b1');

  it('ignores line and option order', () => {
    const shuffled = [...cart].reverse().map((l) => ({ ...l, modifiers: l.modifiers && [...l.modifiers].reverse() }));
    expect(picksKey(shuffled)).toBe(picksKey(cart));
  });

  it('differs when a quantity, an option or a note does', () => {
    expect(picksKey(cart.map((l, i) => (i === 1 ? { ...l, quantity: 2 } : l)))).not.toBe(picksKey(cart));
    expect(picksKey(cart.map((l, i) => (i === 0 ? { ...l, modifiers: l.modifiers?.slice(1) } : l)))).not.toBe(picksKey(cart));
    expect(picksKey(cart.map((l, i) => (i === 1 ? { ...l, notes: 'no ice' } : l)))).not.toBe(picksKey(cart));
  });
});

describe('followsSaved', () => {
  it('seeds only an empty cart on the first read', () => {
    expect(followsSaved(null, '', 'A')).toBe(true);
    expect(followsSaved(null, 'B', 'A')).toBe(false);
    expect(followsSaved(null, '', '')).toBe(false);
  });

  it("follows the Organizer's change while the cart has no edits of its own", () => {
    expect(followsSaved('A', 'A', 'C')).toBe(true);
    expect(followsSaved('A', '', 'C')).toBe(false);
    expect(followsSaved('A', 'B', 'C')).toBe(false);
    expect(followsSaved('A', 'B', 'B')).toBe(false);
  });
});

describe('participant tokens', () => {
  const token = 'a'.repeat(64);

  it('reads only a well-formed #p= token', () => {
    expect(tokenFromHash(`#p=${token}`)).toBe(token);
    expect(tokenFromHash('#p=short')).toBeNull();
    expect(tokenFromHash('')).toBeNull();
    expect(isGroupToken(token.toUpperCase())).toBe(false);
  });
});
