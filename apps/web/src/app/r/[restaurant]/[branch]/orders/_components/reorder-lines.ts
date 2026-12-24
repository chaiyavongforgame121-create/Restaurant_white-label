import {
  dishGroups,
  flattenSelections,
  selectionProblem,
  type ModifierGroup,
  type ModifierOption,
  type ModifierTree,
} from '@favornoms/shared';
import type { CartLineModifier, ComboPick } from '@/store/cart';

/**
 * "Order again": a past order's lines as the restaurant sells them today, for the orders list to
 * put in the cart. No I/O, so it can be unit-tested; orders-list.tsx does the reads and the adds.
 *
 * Live rows only: current prices, current availability. A dish, combo or option that no longer
 * exists (or is 86'd) is left out and counted, never silently, and the diner is told to review the
 * cart. An option goes back only on a dish that shows its group now (place-order refuses any other,
 * modifier_inactive / not_on_item), with one carry-over: a dish given its own copy of a library
 * group since the order still offers the same choices, under new ids. Options keep their units,
 * priced by the dish's option rules as they are now (free units, current unit deltas).
 */

/** A row PostgREST embeds through a foreign key: the row, a one-row array, or nothing. */
type Embedded<T> = T | readonly T[] | null | undefined;

const isList = <T>(value: T | readonly T[]): value is readonly T[] => Array.isArray(value);

function one<T>(value: Embedded<T>): T | null {
  if (value == null) return null;
  return isList(value) ? (value[0] ?? null) : value;
}

/**
 * An option chosen on a past line, as place-order stored it (order_items.modifiers). Rows before
 * v12 have only the first four keys: one unit, `name` the option's name.
 */
export interface PastOption {
  group_id: string;
  option_id: string;
  /** What was printed: the option's name, with " ×n" for more than one unit (v12). */
  name: string;
  price_delta: number;
  /** The option's own name when the order was placed (v12). */
  option_name?: string;
  quantity?: number;
  unit_price_delta?: number;
}

/** A past order's line (order_items): a dish with its options, or a combo. */
export interface PastLine {
  menu_item_id: string | null;
  combo_id?: string | null;
  quantity: number;
  notes?: string | null;
  modifiers?: readonly PastOption[] | null;
}

export interface LiveDish {
  id: string;
  branch_id: string;
  category_id: string | null;
  name: string;
  price: number | string;
  image_url: string | null;
  is_active: boolean;
  /** 'catering': sold for events only, which place-order refuses in a cart. */
  menu_categories?: Embedded<{ menu_scope: string }>;
}

export interface LiveCombo {
  id: string;
  branch_id: string;
  name: string;
  image_url: string | null;
  total_price: number | string;
  is_active: boolean;
  combo_items?: ReadonlyArray<{ quantity: number; menu_items: Embedded<{ name: string }> }> | null;
}

/** What Order again reads for a past order: the dishes and combos it names (options come in the branch's tree). */
export function reorderIds(lines: readonly PastLine[]) {
  return {
    menuIds: [...new Set(lines.flatMap((l) => (l.menu_item_id ? [l.menu_item_id] : [])))],
    comboIds: [...new Set(lines.filter((l) => !l.menu_item_id && l.combo_id).map((l) => l.combo_id as string))],
  };
}

/** A dish to put back, in the fields the cart's add reads (orders-list hands it over as a MenuItem). */
export interface ReorderDish {
  id: string;
  branchId: string;
  categoryId: string;
  name: string;
  price: number;
  imageUrl: string | null;
}

export type ReorderAdd =
  | { kind: 'item'; dish: ReorderDish; quantity: number; notes?: string; modifiers?: CartLineModifier[] }
  | { kind: 'combo'; combo: ComboPick; quantity: number };

export interface ReorderPlan {
  /** What goes in the cart, in the order's own line order. */
  adds: ReorderAdd[];
  /** Lines and options left out. Above 0, the diner is told to review the cart. */
  dropped: number;
}

/** Choices a dish needs made in a group: min_select, and at least one when it is required. */
const neededIn = (g: ModifierGroup) => Math.max(Number(g.min_select) || 0, g.is_required ? 1 : 0);

const named = (g: ModifierGroup, name: string | undefined): ModifierOption | undefined =>
  name === undefined ? undefined : g.options.find((o) => o.name === name);

/** Units stored on a past option: 1 for rows before v12, and for anything that is not a count. */
const unitsOf = (sel: PastOption) =>
  typeof sel.quantity === 'number' && Number.isInteger(sel.quantity) && sel.quantity > 0 ? sel.quantity : 1;

/**
 * The lines of a past order that can go back in the cart, priced and named as they are now, and
 * how many lines and options were left out.
 *
 * `live` is what was read for reorderIds(lines): every read must have succeeded. A failed read is
 * not "gone", and the caller stops before calling this. `tree` is the branch's option groups now
 * (listBranchModifierTree): active options only, each dish's groups in link order.
 */
export function planReorder(
  lines: readonly PastLine[],
  live: {
    dishes: readonly LiveDish[];
    combos: readonly LiveCombo[];
    tree: ModifierTree;
  },
): ReorderPlan {
  const dishById = new Map(live.dishes.map((d) => [d.id, d]));
  const comboById = new Map(live.combos.map((c) => [c.id, c]));
  // Every option on offer now (active, in a group some dish shows), with its group.
  const groupOf = new Map<string, ModifierGroup>();
  for (const g of Object.values(live.tree.groups)) for (const o of g.options) groupOf.set(o.id, g);

  let dropped = 0;
  const adds: ReorderAdd[] = [];

  for (const line of lines) {
    if (line.menu_item_id) {
      const dish = dishById.get(line.menu_item_id);
      if (!dish || !dish.is_active || one(dish.menu_categories)?.menu_scope === 'catering') { dropped += 1; continue; }
      // The groups the dish shows now. A dish offers an option only through a group linked to it: a
      // dish given its own copy of a library group since this order no longer offers the library's
      // options, though other dishes still do, and place-order would refuse them.
      const groups = dishGroups(live.tree, dish.id);
      // The picks as a sheet holds them: per group, an option id once per unit.
      const selections: Record<string, string[]> = {};
      const pick = (g: ModifierGroup, optionId: string, units: number) => {
        const picked = (selections[g.id] ??= []);
        if (!picked.includes(optionId)) picked.push(...Array.from({ length: units }, () => optionId));
      };
      // The dish's copies this line lost a choice in.
      const lostIn: ModifierGroup[] = [];
      for (const sel of line.modifiers ?? []) {
        const group = groupOf.get(sel.option_id);
        if (group && groups.some((g) => g.id === group.id)) {
          pick(group, sel.option_id, unitsOf(sel));
          continue;
        }
        // The dish carries its own copy of the option's library group now (the first change made
        // to a library group in a dish's editor makes one: same names, a new id for every option):
        // the same choice is the copy's option of that name. Looked up by the order's own group and
        // name as well, so a library option deleted after the copy was made is still found in it.
        const sourceId = group?.id ?? sel.group_id;
        const copy = groups.find((g) => g.source_group_id === sourceId);
        const now = group?.options.find((o) => o.id === sel.option_id);
        const twin = copy && (named(copy, sel.option_name ?? sel.name) ?? named(copy, now?.name));
        if (copy && twin) {
          pick(copy, twin.id, unitsOf(sel));
          continue;
        }
        if (copy) lostIn.push(copy);
        dropped += 1;
      }
      // A copy that needs a choice this line can no longer carry into it. Left out (its option is
      // already counted); the item sheet asks for the choice when the diner adds the dish again.
      if (lostIn.some((copy) => new Set(selections[copy.id] ?? []).size < neededIn(copy))) continue;
      // The dish's option rules as they are now (a group made required, a lower max, a size): what
      // place-order would refuse (modifier_selection_invalid) does not go back either.
      if (selectionProblem(groups, selections)) { dropped += 1; continue; }
      const modifiers: CartLineModifier[] = flattenSelections(groups, selections);
      // A pick in a group the dish hides now (what revealed it is gone) is left out and counted.
      dropped += new Set(Object.values(selections).flat()).size - modifiers.length;
      adds.push({
        kind: 'item',
        dish: {
          id: dish.id,
          branchId: dish.branch_id,
          categoryId: dish.category_id ?? '',
          name: dish.name,
          price: Number(dish.price),
          imageUrl: dish.image_url ?? null,
        },
        quantity: line.quantity,
        notes: line.notes ?? undefined,
        modifiers: modifiers.length > 0 ? modifiers : undefined,
      });
    } else if (line.combo_id) {
      const combo = comboById.get(line.combo_id);
      if (!combo || !combo.is_active) { dropped += 1; continue; }
      adds.push({
        kind: 'combo',
        combo: {
          comboId: combo.id,
          name: combo.name,
          imageUrl: combo.image_url ?? null,
          totalPrice: Number(combo.total_price),
          branchId: combo.branch_id,
          contents: (combo.combo_items ?? []).map((ci) => ({
            item_name: one(ci.menu_items)?.name ?? '',
            quantity: ci.quantity,
          })),
        },
        quantity: line.quantity,
      });
    } else {
      // A deleted dish, or a line staff wrote on a catering quote: nothing on the menu to add.
      dropped += 1;
    }
  }

  return { adds, dropped };
}
