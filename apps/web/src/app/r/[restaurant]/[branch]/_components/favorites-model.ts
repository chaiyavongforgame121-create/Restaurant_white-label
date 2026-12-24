import type { MenuItem } from '@favornoms/shared';

/** Hearts a guest may keep on one device per branch; add_my_favorites merges at most this many. */
export const GUEST_LIMIT = 50;

export const guestKey = (branchId: string) => `fn_fav:${branchId}`;

/** The part of `localStorage` these helpers use, so tests can pass a plain object. */
export type FavoritesStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The guest's hearts at this branch, newest first: uuids only, no repeats, at most GUEST_LIMIT. */
export function readGuest(storage: FavoritesStorage, branchId: string): string[] {
  let raw: unknown;
  try {
    // Storage itself throws when the browser blocks it (private modes, cookies off).
    raw = JSON.parse(storage.getItem(guestKey(branchId)) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v));
  return [...new Set(ids)].slice(0, GUEST_LIMIT);
}

/** Flips one heart on the device. A new heart goes first; past the limit the oldest drops off. */
export function toggleGuest(
  storage: FavoritesStorage,
  branchId: string,
  itemId: string,
): { ids: string[]; added: boolean } {
  const current = readGuest(storage, branchId);
  const added = !current.includes(itemId);
  const ids = added ? [itemId, ...current].slice(0, GUEST_LIMIT) : current.filter((id) => id !== itemId);
  try {
    storage.setItem(guestKey(branchId), JSON.stringify(ids));
  } catch {
    // Full or blocked storage: the heart still holds for this page.
  }
  return { ids, added };
}

export function clearGuest(storage: FavoritesStorage, branchId: string): void {
  try {
    storage.removeItem(guestKey(branchId));
  } catch {
    // Blocked storage held nothing to clear.
  }
}

/** The dishes of `ids` in that order; ids not on the menu (hidden or deleted dishes) drop out. */
export function itemsInOrder<T extends Pick<MenuItem, 'id'>>(ids: readonly string[], items: readonly T[]): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * What one tap on a favorite does: nothing while sold out, the item sheet when the dish has choices
 * to make (a required group or a default option, get_my_favorites.needs_choices) or a minimum quantity
 * to show and start from, else a plain add of one.
 */
export function favoriteAction(item: Pick<MenuItem, 'outOfStock' | 'minQty'>, needsChoices: boolean): 'sold_out' | 'sheet' | 'add' {
  if (item.outOfStock) return 'sold_out';
  return needsChoices || (item.minQty ?? 1) > 1 ? 'sheet' : 'add';
}
