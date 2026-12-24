import { describe, expect, it } from 'vitest';
import { menuForScope } from './catering';

const CATEGORIES = [
  { id: 'mains' },
  { id: 'trays', menuScope: 'catering' as const },
  { id: 'desserts', menuScope: 'both' as const },
  { id: 'drinks', menuScope: 'regular' as const },
];
const ITEMS = [
  { id: 'loose', categoryId: null },
  { id: 'pad-thai', categoryId: 'mains' },
  { id: 'pad-thai-tray', categoryId: 'trays' },
  { id: 'mango-rice', categoryId: 'desserts' },
  { id: 'orphan', categoryId: 'hidden-category' },
  { id: 'tea', categoryId: 'drinks' },
];
const ids = (m: { categories: { id: string }[]; items: { id: string }[] }) => [m.categories.map((c) => c.id), m.items.map((i) => i.id)];

describe('menuForScope', () => {
  it('the regular menu hides catering-only categories and their dishes, and keeps the rest', () => {
    expect(ids(menuForScope(CATEGORIES, ITEMS, 'regular'))).toEqual([
      ['mains', 'desserts', 'drinks'],
      ['loose', 'pad-thai', 'mango-rice', 'orphan', 'tea'],
    ]);
  });

  it('the catering menu keeps catering and both', () => {
    expect(ids(menuForScope(CATEGORIES, ITEMS, 'catering'))).toEqual([
      ['trays', 'desserts'],
      ['pad-thai-tray', 'mango-rice'],
    ]);
  });

  it('a menu without any scope is today\'s menu, and has no catering', () => {
    const categories = [{ id: 'mains' }, { id: 'drinks' }];
    const items = ITEMS.filter((i) => i.categoryId !== 'trays');
    expect(menuForScope(categories, items, 'regular')).toEqual({ categories, items });
    expect(menuForScope(categories, items, 'catering')).toEqual({ categories: [], items: [] });
  });
});
