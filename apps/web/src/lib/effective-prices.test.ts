import { describe, expect, it } from 'vitest';
import type { MenuItem } from '@favornoms/shared';
import { applyEffectivePrices } from './effective-prices';

const dish = (id: string, price: number): MenuItem => ({
  id,
  branchId: 'b1',
  categoryId: 'c1',
  name: id,
  price,
  imageUrl: null,
});

describe('applyEffectivePrices', () => {
  it('lowers the price and keeps the list price and label when the effective price is lower', () => {
    const [a] = applyEffectivePrices(
      [dish('a', 10)],
      [{ menu_item_id: 'a', list_price: '10.00', effective_price: '7.995', discount_label: '20% off' }],
      'Sale',
    );
    expect(a).toMatchObject({ price: 7.995, listPrice: 10, saleLabel: '20% off' });
  });

  it('falls back to the given label when the row has none', () => {
    const [a] = applyEffectivePrices(
      [dish('a', 10)],
      [{ menu_item_id: 'a', list_price: 10, effective_price: 8, discount_label: null }],
      'Happy hour',
    );
    expect(a!.saleLabel).toBe('Happy hour');
  });

  it('leaves a dish alone when the effective price is equal, higher or not a number', () => {
    const items = [dish('eq', 10), dish('hi', 10), dish('nan', 10)];
    const out = applyEffectivePrices(
      items,
      [
        { menu_item_id: 'eq', list_price: 10, effective_price: 10, discount_label: 'x' },
        { menu_item_id: 'hi', list_price: 10, effective_price: 12, discount_label: 'x' },
        { menu_item_id: 'nan', list_price: 10, effective_price: 'abc', discount_label: 'x' },
      ],
      'Sale',
    );
    expect(out).toEqual(items);
    for (const item of out) expect(item.listPrice).toBeUndefined();
  });

  it('ignores rows for dishes not on the list, and reads no rows as no change', () => {
    const items = [dish('a', 10)];
    expect(
      applyEffectivePrices(items, [{ menu_item_id: 'zz', list_price: 10, effective_price: 1, discount_label: null }], 'Sale'),
    ).toEqual(items);
    expect(applyEffectivePrices(items, null, 'Sale')).toEqual(items);
  });

  it('does not change the dishes it was given', () => {
    const items = [dish('a', 10)];
    applyEffectivePrices(items, [{ menu_item_id: 'a', list_price: 10, effective_price: 5, discount_label: null }], 'Sale');
    expect(items[0]!.price).toBe(10);
  });
});
