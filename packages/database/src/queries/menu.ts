import type {
  DietaryTag,
  LocalizedText,
  MenuCategory,
  MenuItem,
  ModifierGroup,
  ModifierOption,
  ModifierTree,
  OptionRule,
} from '@favornoms/shared';
import type { Database } from '../types';
import type { FavornomsClient } from '../client-type';

export type { ModifierTree } from '@favornoms/shared';

type RowCat = Database['public']['Tables']['menu_categories']['Row'];
type RowItem = Database['public']['Tables']['menu_items']['Row'];

const ITEM_COLUMNS = `
      id, branch_id, category_id, name, name_translations,
      description, description_translations, price, image_url,
      is_recommended, is_new, dietary_tags, allergens, rating, review_count,
      prep_time_minutes, calories, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g,
      sell_unit, serves, min_qty, lead_hours,
      display_order, out_of_stock, sold_out_until`;

/**
 * Fetch all active categories for a branch, ordered. Two categories saved with the same position
 * fall back to age, then id: the order bills and kitchen tickets count categories in
 * (private.order_line_menu_position), so the cart lists them the way the bill will. Every scope:
 * menuForScope in @favornoms/shared picks the regular or the catering menu out of it.
 */
export async function listCategories(
  supabase: FavornomsClient,
  branchId: string,
): Promise<MenuCategory[]> {
  const { data, error } = await supabase
    .from('menu_categories')
    .select('id, branch_id, name, name_translations, display_order, icon_emoji, is_active, menu_scope')
    .eq('branch_id', branchId)
    .eq('is_active', true)
    .order('display_order', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });

  if (error) throw error;
  return (data ?? []).map(mapCategory);
}

/** Fetch all active menu items for a branch. */
export async function listMenuItems(
  supabase: FavornomsClient,
  branchId: string,
  /**
   * Include dishes that are off sale. The storefront must never pass this; the back office
   * must, or a duplicated dish — which duplicate_menu_item deliberately creates switched off —
   * is written to the database and then never appears, which reads as "Copy does nothing".
   */
  options?: { includeInactive?: boolean },
): Promise<MenuItem[]> {
  let query = supabase
    .from('menu_items')
    .select(`${ITEM_COLUMNS}, is_active`)
    .eq('branch_id', branchId);
  if (!options?.includeInactive) query = query.eq('is_active', true);
  const { data, error } = await query.order('display_order', { ascending: true });

  if (error) throw error;
  return ((data ?? []) as unknown as Partial<RowItem>[]).map(mapItem);
}

/** Single item — for the detail sheet, if you want SSR-fetched data. */
export async function getMenuItem(
  supabase: FavornomsClient,
  itemId: string,
): Promise<MenuItem | null> {
  const { data, error } = await supabase
    .from('menu_items')
    .select(ITEM_COLUMNS)
    .eq('id', itemId)
    .eq('is_active', true)
    .maybeSingle();

  if (error) throw error;
  return data ? mapItem(data as unknown as Partial<RowItem>) : null;
}

// ---------- Mappers ----------

/** A postgres numeric arrives as a string over PostgREST; null stays absent. */
const numberOrUndefined = (v: number | string | null | undefined) => (v == null ? undefined : Number(v));

function mapCategory(row: Partial<RowCat>): MenuCategory {
  return {
    id: row.id!,
    branchId: row.branch_id!,
    name: row.name!,
    nameTranslations: (row.name_translations ?? {}) as LocalizedText,
    displayOrder: row.display_order ?? 0,
    iconEmoji: row.icon_emoji ?? undefined,
    menuScope: (row.menu_scope ?? 'regular') as MenuCategory['menuScope'],
  };
}

function mapItem(row: Partial<RowItem>): MenuItem {
  // A manual 86 only counts while it is in the future; an expired one is the same as none.
  const soldOutUntil =
    row.sold_out_until && new Date(row.sold_out_until).getTime() > Date.now() ? row.sold_out_until : null;
  return {
    id: row.id!,
    branchId: row.branch_id!,
    categoryId: row.category_id!,
    name: row.name!,
    nameTranslations: (row.name_translations ?? {}) as LocalizedText,
    description: row.description ?? undefined,
    descriptionTranslations: (row.description_translations ?? {}) as LocalizedText,
    price: Number(row.price ?? 0),
    imageUrl: row.image_url ?? null,
    isRecommended: row.is_recommended ?? false,
    isNew: row.is_new ?? false,
    dietaryTags: ((row.dietary_tags ?? []) as string[]) as DietaryTag[],
    allergens: (row.allergens ?? []) as string[],
    rating: row.rating != null ? Number(row.rating) : undefined,
    reviewCount: row.review_count ?? 0,
    prepTimeMinutes: row.prep_time_minutes ?? undefined,
    calories: row.calories ?? undefined,
    servingSize: row.serving_size ?? undefined,
    proteinG: numberOrUndefined(row.protein_g),
    carbsG: numberOrUndefined(row.carbs_g),
    fatG: numberOrUndefined(row.fat_g),
    sodiumMg: row.sodium_mg ?? undefined,
    sugarG: numberOrUndefined(row.sugar_g),
    sellUnit: (row.sell_unit ?? 'item') as MenuItem['sellUnit'],
    serves: row.serves ?? undefined,
    minQty: row.min_qty ?? 1,
    leadHours: row.lead_hours ?? 0,
    displayOrder: row.display_order ?? 0,
    // Sold out has two halves, and reading only the stock counter meant a manual 86 -- which
    // writes sold_out_until and touches nothing else -- reached no client at all: the cashier
    // and the diner both saw the item on sale and first heard of it when place-order refused
    // the line with 409 item_sold_out at payment. This is the same test the server runs, and
    // v_low_stock_items.is_sold_out. The stock half is the generated column out_of_stock, so
    // the storefront never has to read (or be granted) the raw count.
    outOfStock: row.out_of_stock === true || soldOutUntil !== null,
    stockOut: row.out_of_stock === true,
    soldOutUntil,
    // Absent from the storefront's select, where every row is active by definition.
    isActive: row.is_active ?? true,
  };
}

/** Where a row sits in a list the merchant arranges: a position, and the row's age and id for ties. */
export interface PositionedRow {
  display_order?: number | null;
  created_at?: string | null;
  id: string;
}

/** Plain code-unit order, which is Postgres's order for ISO timestamps in one zone and for uuids. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The order of option groups and options everywhere they are listed: position, then creation
 * time, then id -- the same keys, in the same order, as the database's reorder functions use.
 * Positions are unique after any move, but a row added while another was being added can share
 * one, and the storefront, the counter and the back office must still agree on which comes first.
 * Code-unit rather than locale comparison: collation may weigh the punctuation in a timestamp
 * differently from Postgres, and a uuid's order must not depend on the viewer's language.
 */
export function compareByPosition(a: PositionedRow, b: PositionedRow): number {
  return (
    (a.display_order ?? 0) - (b.display_order ?? 0) ||
    compareText(a.created_at ?? '', b.created_at ?? '') ||
    compareText(a.id, b.id)
  );
}

/** A modifier_groups row as listBranchModifierTree selects it (hand-typed until slice Z). */
interface RawTreeGroup {
  id: string;
  name: string;
  min_select: number | null;
  max_select: number | null;
  is_required: boolean | null;
  selection_type: string | null;
  display_order: number | null;
  created_at: string | null;
  kind: string | null;
  free_quantity: number | null;
  source_group_id: string | null;
  modifier_options: Array<{
    id: string;
    name: string;
    price_delta: number | string | null;
    is_default: boolean | null;
    is_active: boolean | null;
    display_order: number | null;
    created_at: string | null;
    max_quantity: number | null;
    serves: number | null;
    modifier_option_rules: OptionRule[] | null;
  }> | null;
  menu_item_modifiers: Array<{ menu_item_id: string; display_order: number | null }> | null;
}

/**
 * Every option group the branch's dishes show, read once for the whole menu, so a dish sheet opens
 * with no request of its own (dishGroups in @favornoms/shared picks one dish's groups out of it).
 *
 * Normalized rather than nested per dish: a library group shown on 30 dishes is sent once.
 * max_select null reads as 1; price_delta (a numeric, a string over PostgREST) becomes a number so
 * modifierDelta adds rather than concatenates; inactive options are dropped; options and ties are
 * in compareByPosition order, the back office's; a dish's groups are in link order
 * (menu_item_modifiers.display_order, then the group's own position). Groups no dish shows are
 * left out; `rules` only where an option has some. Throws on a failed read.
 */
export async function listBranchModifierTree(
  supabase: FavornomsClient,
  branchId: string,
): Promise<ModifierTree> {
  const { data, error } = await supabase
    .from('modifier_groups')
    .select(
      `id, name, min_select, max_select, is_required, selection_type, display_order, created_at,
       kind, free_quantity, source_group_id,
       modifier_options(id, name, price_delta, is_default, is_active, display_order, created_at, max_quantity, serves,
         modifier_option_rules(target_group_id, effect, min_select, max_select)),
       menu_item_modifiers(menu_item_id, display_order)`,
    )
    .eq('branch_id', branchId);

  if (error) throw error;

  const rows = (data ?? []) as unknown as RawTreeGroup[];
  const groups: Record<string, ModifierGroup> = {};
  const linked: Record<string, Array<{ link: number; own: RawTreeGroup }>> = {};
  for (const g of rows) {
    const links = g.menu_item_modifiers ?? [];
    if (links.length === 0) continue;
    groups[g.id] = {
      id: g.id,
      name: g.name,
      min_select: g.min_select ?? 0,
      max_select: g.max_select ?? 1,
      is_required: !!g.is_required,
      selection_type: g.selection_type === 'multiple' ? 'multiple' : 'single',
      display_order: g.display_order ?? 0,
      kind: g.kind === 'size' ? 'size' : 'options',
      free_quantity: g.free_quantity ?? 0,
      source_group_id: g.source_group_id,
      options: (g.modifier_options ?? [])
        .filter((o) => o.is_active)
        .sort(compareByPosition)
        .map((o) => ({
          id: o.id,
          name: o.name,
          price_delta: Number(o.price_delta ?? 0),
          is_default: !!o.is_default,
          is_active: true,
          max_quantity: o.max_quantity ?? 1,
          ...(o.modifier_option_rules?.length ? { rules: o.modifier_option_rules } : {}),
          ...(o.serves ? { serves: o.serves } : {}),
        })),
    };
    for (const l of links) (linked[l.menu_item_id] ??= []).push({ link: l.display_order ?? 0, own: g });
  }

  const links: Record<string, string[]> = {};
  for (const [itemId, entries] of Object.entries(linked)) {
    // Position on the dish first; the group's own order and age only break ties.
    links[itemId] = entries.sort((a, b) => a.link - b.link || compareByPosition(a.own, b.own)).map((e) => e.own.id);
  }
  return { groups, links };
}

/** How many people one of this size feeds (modifier_options.serves), as listBranchModifierTree read it; null when it does not say. */
export function optionServes(option: ModifierOption): number | null {
  return (option as ModifierOption & { serves?: number }).serves ?? null;
}

/** A combo as the till and the storefront both need it: the deal, and what is in it. */
export interface ComboSet {
  id: string;
  name: string;
  description: string | null;
  total_price: number;
  image_url: string | null;
  /**
   * False while any dish in it is switched off, 86'd or short of stock for one combo --
   * v_active_combos works it out with the same test place-order and the stock screen use.
   */
  is_available: boolean;
  /** The merchant's position for the deal in the list (combo_sets.display_order). */
  order: number;
  /** In the order the merchant arranged them (combo_items.position). */
  items: Array<{
    menu_item_id: string;
    item_name: string;
    item_image_url: string | null;
    quantity: number;
    list_price: number;
    /** Set on every dish listActiveCombos returns; optional so a caller may rebuild items. */
    is_available?: boolean;
  }>;
}

/**
 * The branch's live combos.
 *
 * v_active_combos is the same view the storefront reads, so a deal the diner can see is a
 * deal the cashier can ring up. The counter could not sell one at all until this existed --
 * place-order has always accepted `combos`, and the till simply never offered them, so a
 * customer who walked in asking for the deal on the poster got it keyed as separate dishes
 * at separate prices.
 *
 * In the merchant's order (display_order, then age), not by name, so the till lists the deals
 * the way the storefront does. Sold-out deals are kept, flagged by is_available.
 */
export async function listActiveCombos(
  supabase: FavornomsClient,
  branchId: string,
): Promise<ComboSet[]> {
  const { data, error } = await supabase
    .from('v_active_combos')
    .select('id, name, description, total_price, image_url, is_available, display_order, items')
    .eq('branch_id', branchId)
    .order('display_order')
    .order('created_at')
    .order('id');

  if (error) throw error;

  return (data ?? [])
    // The view's columns are all nullable in the generated types; a row with no id is not
    // a combo anything can be ordered against.
    .filter((row) => !!row.id && !!row.name)
    .map((row) => ({
      id: row.id as string,
      name: row.name as string,
      description: row.description,
      total_price: Number(row.total_price ?? 0),
      image_url: row.image_url,
      is_available: row.is_available === true,
      order: row.display_order ?? 0,
      items: Array.isArray(row.items)
        ? (row.items as Array<Record<string, unknown>>).map((it) => ({
            menu_item_id: String(it.menu_item_id ?? ''),
            item_name: String(it.item_name ?? ''),
            item_image_url: typeof it.item_image_url === 'string' && it.item_image_url ? it.item_image_url : null,
            quantity: Number(it.quantity ?? 1),
            list_price: Number(it.list_price ?? 0),
            is_available: it.is_available === true,
          }))
        : [],
    }));
}
