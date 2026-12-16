import { comboLineSignature, lineSignature } from '@favornoms/shared';
import type { CartLine } from '@/store/cart';
import type { SaveLine } from '@/lib/group-api';
import { orderLinesFromCart } from '../../../checkout/_components/cart-order-lines';

/** The picker's cart as save_lines takes it: orderLinesFromCart's lines, without the legacy id list. */
export function saveLinesFromCart(lines: readonly CartLine[]): SaveLine[] {
  const { items, combos } = orderLinesFromCart(lines);
  return [
    ...items.map((l) => ({
      menu_item_id: l.menu_item_id,
      quantity: l.quantity,
      ...(l.notes ? { notes: l.notes } : {}),
      ...(l.modifier_selections?.length ? { modifier_selections: l.modifier_selections } : {}),
    })),
    ...combos.map((c) => ({ combo_id: c.combo_id, quantity: c.quantity, ...(c.notes ? { notes: c.notes } : {}) })),
  ];
}

/** The same string for the same picks in any order: the cart differs from the saved picks when the keys do. */
export function picksKey(lines: readonly CartLine[]): string {
  return saveLinesFromCart(lines)
    .map((l) =>
      'combo_id' in l
        ? `${comboLineSignature(l.combo_id, l.notes)}x${l.quantity}`
        : `${lineSignature(l.menu_item_id, l.modifier_selections ?? [], l.notes)}x${l.quantity}`,
    )
    .sort()
    .join('\n');
}

/**
 * Whether the picker's cart takes the saved picks (all as picksKey): on the first read only an
 * empty cart does; later, a cart still equal to the previous saved picks follows a change to them.
 */
export function followsSaved(previous: string | null, local: string, saved: string): boolean {
  return saved !== local && (previous === null ? local === '' : local === previous);
}

/** Where this device keeps its Participant token for a group (wave2-group-ordering.md §9.1). */
export const participantTokenKey = (shareToken: string) => `favornoms-group:${shareToken}`;

const TOKEN = /^[0-9a-f]{64}$/;
export const isGroupToken = (value: unknown): value is string => typeof value === 'string' && TOKEN.test(value);

/** A personal link's `#p=<token>`, or null. */
export function tokenFromHash(hash: string): string | null {
  const p = new URLSearchParams(hash.replace(/^#/, '')).get('p');
  return isGroupToken(p) ? p : null;
}
