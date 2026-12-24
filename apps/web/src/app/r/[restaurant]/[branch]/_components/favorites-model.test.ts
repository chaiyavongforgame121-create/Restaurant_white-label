import { describe, expect, it } from 'vitest';
import {
  clearGuest,
  favoriteAction,
  GUEST_LIMIT,
  guestKey,
  itemsInOrder,
  readGuest,
  toggleGuest,
  type FavoritesStorage,
} from './favorites-model';

const BRANCH = 'b1';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function memoryStorage(initial: Record<string, string> = {}): FavoritesStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k]! : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

const withList = (list: unknown) => memoryStorage({ [guestKey(BRANCH)]: JSON.stringify(list) });

describe('readGuest', () => {
  it('reads bad JSON, a non-array and a missing key as empty', () => {
    expect(readGuest(memoryStorage({ [guestKey(BRANCH)]: '{oops' }), BRANCH)).toEqual([]);
    expect(readGuest(withList({ a: 1 }), BRANCH)).toEqual([]);
    expect(readGuest(memoryStorage(), BRANCH)).toEqual([]);
  });

  it('keeps only uuid strings, first copy of each, in stored (newest-first) order', () => {
    expect(readGuest(withList([id(3), 'not-a-uuid', 7, null, id(1), id(3), id(2)]), BRANCH)).toEqual([
      id(3),
      id(1),
      id(2),
    ]);
  });

  it('caps the list at the guest limit, keeping the newest', () => {
    const many = Array.from({ length: GUEST_LIMIT + 5 }, (_, i) => id(i));
    const read = readGuest(withList(many), BRANCH);
    expect(read).toHaveLength(GUEST_LIMIT);
    expect(read[0]).toBe(id(0));
  });

  it('reads blocked storage as empty', () => {
    const blocked: FavoritesStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(readGuest(blocked, BRANCH)).toEqual([]);
  });

  it('keeps each branch apart', () => {
    const s = withList([id(1)]);
    expect(readGuest(s, 'other')).toEqual([]);
  });
});

describe('toggleGuest', () => {
  it('adds a heart first, then removes it', () => {
    const s = withList([id(1)]);
    expect(toggleGuest(s, BRANCH, id(2))).toEqual({ ids: [id(2), id(1)], added: true });
    expect(readGuest(s, BRANCH)).toEqual([id(2), id(1)]);
    expect(toggleGuest(s, BRANCH, id(2))).toEqual({ ids: [id(1)], added: false });
    expect(readGuest(s, BRANCH)).toEqual([id(1)]);
  });

  it('drops the oldest when a new heart passes the limit', () => {
    const s = withList(Array.from({ length: GUEST_LIMIT }, (_, i) => id(i)));
    const { ids } = toggleGuest(s, BRANCH, id(999));
    expect(ids).toHaveLength(GUEST_LIMIT);
    expect(ids[0]).toBe(id(999));
    expect(ids).not.toContain(id(GUEST_LIMIT - 1));
  });

  it('still answers when storage refuses the write', () => {
    const full: FavoritesStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    expect(toggleGuest(full, BRANCH, id(1))).toEqual({ ids: [id(1)], added: true });
  });
});

describe('clearGuest', () => {
  it('removes this branch only', () => {
    const s = memoryStorage({ [guestKey(BRANCH)]: JSON.stringify([id(1)]), [guestKey('other')]: JSON.stringify([id(2)]) });
    clearGuest(s, BRANCH);
    expect(readGuest(s, BRANCH)).toEqual([]);
    expect(readGuest(s, 'other')).toEqual([id(2)]);
  });
});

describe('itemsInOrder', () => {
  it('keeps the order of the ids and drops ids not on the menu', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(itemsInOrder(['c', 'gone', 'a'], items)).toEqual([{ id: 'c' }, { id: 'a' }]);
    expect(itemsInOrder([], items)).toEqual([]);
  });
});

describe('favoriteAction', () => {
  it('sold out wins over choices', () => {
    expect(favoriteAction({ outOfStock: true }, true)).toBe('sold_out');
    expect(favoriteAction({ outOfStock: true }, false)).toBe('sold_out');
  });

  it('opens the sheet for a dish with choices, else adds', () => {
    expect(favoriteAction({ outOfStock: false }, true)).toBe('sheet');
    expect(favoriteAction({ outOfStock: false }, false)).toBe('add');
    expect(favoriteAction({}, false)).toBe('add');
  });

  it('opens the sheet for a dish with a minimum: one tap would add a line place-order refuses', () => {
    expect(favoriteAction({ minQty: 5 }, false)).toBe('sheet');
    expect(favoriteAction({ minQty: 1 }, false)).toBe('add');
  });
});
