import type { MenuItem } from '@favornoms/shared';

/** One row of public.get_effective_prices. Numerics may arrive as strings. */
export interface EffectivePriceRow {
  menu_item_id: string;
  list_price: number | string;
  effective_price: number | string;
  discount_label: string | null;
}

/**
 * The dishes at their effective price (a live happy hour or discount), keeping the list price for
 * the strikethrough. The same rule as MenuPage's inline loop: only a lower price changes a dish, and
 * `saleLabel` is display only. Returns new objects; dishes with no lower price come back as they are.
 */
export function applyEffectivePrices<T extends MenuItem>(
  items: readonly T[],
  rows: readonly EffectivePriceRow[] | null | undefined,
  fallbackLabel: string,
): T[] {
  const byId = new Map((rows ?? []).map((row) => [row.menu_item_id, row]));
  return items.map((item) => {
    const row = byId.get(item.id);
    if (!row) return item;
    const list = Number(row.list_price);
    const effective = Number(row.effective_price);
    if (!(effective < list)) return item;
    return { ...item, listPrice: list, saleLabel: row.discount_label ?? fallbackLabel, price: effective };
  });
}
