// A store's POS with no I/O (docs/phase2/wave5-couriers-pos.md §4.4): Square's catalog as a menu to import,
// what a later pull changes on the linked rows, sold-out marks, and one of our orders as a Square order.
//
// Imports nothing on purpose: the three POS functions (Deno) import it, and Node tests can too. Square's
// objects are read as loose JSON, as its public documentation had them on 2026-12-25; "verify" marks what
// that does not say and only a sandbox run can answer. Square's money is whole cents, our columns dollars.
// Clocks are passed in as milliseconds.

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objs = (v: unknown): Json[] => arr(v).map(obj);

/** Trimmed and cut by code point, as import_menu_batch counts; '' for anything that is not text. */
const text = (v: unknown, max: number): string =>
  typeof v === 'string' ? Array.from(v.trim()).slice(0, max).join('').trim() : '';

/** order-pricing.ts's roundHalfUp on dollars: half away from zero, and never -0. */
function toCents(dollars: number | string | null | undefined): number {
  const n = Number(dollars ?? 0);
  return (n < 0 ? -Math.round(-n * 100) : Math.round(n * 100)) + 0;
}

// ---------------------------------------------------------------------------------------------
// The adapter. Square now; Clover and Toast after they approve FavorNoms (D6).

export type PosProvider = 'square' | 'clover' | 'toast';

export interface PosTokens {
  access: string;
  refresh: string;
  expiresAt: string;
  merchantId: string;
}

export interface PosLocation {
  id: string;
  name: string;
  /** The business the location belongs to, for "Connected to {merchant}". */
  merchantName: string | null;
}

export interface PosAdapter {
  provider: PosProvider;
  authorizeUrl(state: string, scopes: readonly string[]): string;
  exchangeCode(code: string): Promise<PosTokens>;
  refresh(refreshToken: string): Promise<PosTokens>;
  revoke(token: string): Promise<void>;
  listLocations(): Promise<PosLocation[]>;
  /**
   * Everything, or what changed after sinceIso. Always whole ITEM, MODIFIER_LIST and CATEGORY objects,
   * deleted ones included (include_deleted_objects): the functions below read a missing variation or
   * modifier as removed, and an item that is not in the answer as unchanged. Square does not say that a
   * changed variation or modifier brings its parent along, so ask for those types too with
   * include_related_objects and pass the parents (verify). latestTime is Square's own clock, the next sinceIso.
   */
  listCatalog(sinceIso?: string): Promise<{ objects: unknown[]; latestTime: string | null }>;
  /** Safe to repeat: the bodies carry the order's own idempotency keys. */
  pushOrder(push: PosOrderPush): Promise<{ externalId: string; diffCents: number }>;
  getOrder(id: string): Promise<{ fulfillmentState: string | null }>;
}

/** What to ask the merchant for: order access only while order push is on (D6). */
export function squareScopes(push: boolean): string[] {
  return [
    'MERCHANT_PROFILE_READ',
    'ITEMS_READ',
    'INVENTORY_READ',
    ...(push ? ['ORDERS_READ', 'ORDERS_WRITE', 'PAYMENTS_WRITE'] : []),
  ];
}

/** Minutes until the next try of a job that has failed `attempts` times; null: give up. */
export function retryDelayMin(attempts: number): number | null {
  return [1, 5, 15, 60][Math.max(1, attempts) - 1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Reading the catalog

interface Catalog {
  items: Map<string, Json>;
  lists: Map<string, Json>;
  categories: Map<string, Json>;
}

/** The objects by kind and id, deleted ones included. An object sent twice counts once. */
function catalogOf(objects: readonly unknown[]): Catalog {
  const out: Catalog = { items: new Map(), lists: new Map(), categories: new Map() };
  const byType: Record<string, Map<string, Json> | undefined> = {
    ITEM: out.items,
    MODIFIER_LIST: out.lists,
    CATEGORY: out.categories,
  };
  for (const o of objects.map(obj)) {
    if (typeof o.id === 'string') byType[String(o.type)]?.set(o.id, o);
  }
  return out;
}

const isHere = (o: Json, locationId: string): boolean =>
  o.is_deleted !== true &&
  (o.present_at_all_locations === false
    ? arr(o.present_at_location_ids).includes(locationId)
    : !arr(o.absent_at_location_ids).includes(locationId));

/** A variation or a modifier as one location sells it. */
interface Choice {
  id: string;
  name: string;
  /** null: no fixed price (a variation priced at the till, a free modifier). */
  cents: number | null;
  data: Json;
  /** Its location_overrides entry. */
  here: Json;
}

const ordinalOf = (data: Json): number => (typeof data.ordinal === 'number' ? data.ordinal : 0);

function choicesAt(children: unknown, dataKey: string, locationId: string): Choice[] {
  return objs(children)
    .filter((o) => isHere(o, locationId))
    .map((o) => {
      const data = obj(o[dataKey]);
      const here = objs(data.location_overrides).find((x) => x.location_id === locationId) ?? {};
      const amount = obj(here.price_money ?? data.price_money).amount;
      const fixed = (here.pricing_type ?? data.pricing_type) !== 'VARIABLE_PRICING';
      return {
        id: String(o.id),
        name: text(data.name, 120),
        cents: fixed && typeof amount === 'number' ? amount : null,
        data,
        here,
      };
    })
    .sort((a, b) => ordinalOf(a.data) - ordinalOf(b.data));
}

/** The variations of a dish on sale here; none when it is not: deleted, archived, elsewhere, or not food. */
function variationsAt(item: Json, locationId: string): Choice[] {
  const data = obj(item.item_data);
  if (!isHere(item, locationId) || data.is_archived === true) return [];
  if (!['REGULAR', 'FOOD_AND_BEV'].includes(String(data.product_type ?? 'REGULAR'))) return [];
  return choicesAt(data.variations, 'item_variation_data', locationId).filter((v) => v.data.sellable !== false);
}

/** The name buyers see, which a store may set apart from its own; every pull brings it back over an edit here. */
const dishName = (item: Json): string => {
  const data = obj(item.item_data);
  return text(data.buyer_facing_name, 120) || text(data.name, 120);
};

/** The sizes a diner can pick: the variations with a price, or all of them when none has one. */
function sizesOf(variations: Choice[]): Choice[] {
  const priced = variations.filter((v) => v.cents !== null);
  return priced.length ? priced : variations;
}

/** A list's modifiers a diner can pick here. A text list has none. */
function modifiersAt(list: Json, locationId: string): Choice[] {
  if (!isHere(list, locationId)) return [];
  return choicesAt(obj(list.modifier_list_data).modifiers, 'modifier_data', locationId)
    .filter((m) => m.name && m.data.hidden_online !== true);
}

interface Limits {
  min: number;
  /** null: no maximum. */
  max: number | null;
  maxQuantity: number;
}

/** How many may be picked of a list with `count` modifiers: the dish's own numbers, else the list's. */
function limitsOf(list: Json, info: Json, count: number): Limits {
  const n = (v: unknown) => (typeof v === 'number' ? v : -1);
  // -1 for both on the dish means "as the list says".
  const own = n(info.min_selected_modifiers) !== -1 || n(info.max_selected_modifiers) !== -1;
  const { min_selected_modifiers: min, max_selected_modifiers: max } = own ? info : list;
  // 0 is no maximum. Unset, a list from before these numbers still says SINGLE.
  const most = n(max) > 0 ? n(max) : n(max) !== 0 && list.selection_type === 'SINGLE' ? 1 : null;
  const quantities = info.allow_quantities === 'YES' ||
    (info.allow_quantities !== 'NO' && list.allow_quantities === true);
  const maxQuantity = quantities ? Math.min(20, most ?? 20) : 1;
  // More than there is to pick would leave the dish impossible to order.
  return { min: Math.max(0, Math.min(n(min), most ?? count * maxQuantity, count * maxQuantity)), max: most, maxQuantity };
}

// ---------------------------------------------------------------------------------------------
// The import

/** import_menu_batch refuses the whole menu for one group with more; the pull after the import adds the rest. */
const OPTIONS_MAX = 40;

/**
 * Keys are `sq:<kind>:<Square id>`, and linkFromKey turns the saved ones into pos_links. Two kinds link to
 * nothing: `sq:size:` (Square has no object for "the sizes of a dish") and `sq:none`.
 *
 * A dish may set its own limits on a shared modifier list, and one of our groups holds one set of limits. Such
 * a group and its options get a second key, `sq:list:<id>~<limits>`: a row of its own that follows the same
 * Square list. So one key always means one content; two groups with different keys must stay two groups, or a
 * price or a sold-out size of one dish would change the other's.
 *
 * A list linked by an earlier import gets one too, `~<limits>.<n>`: a link names one row, and moving it to the new
 * group would leave the earlier dishes with old prices and options that never sell out.
 */
export interface PosOption {
  key: string;
  name: string;
  /** Dollars. In a size group: above the dish's price, 0 for the cheapest size. Else the extra charge. */
  price_delta: number;
  max_quantity: number;
  is_default: boolean;
}
export interface PosGroup {
  key: string;
  name: string;
  kind: 'options' | 'size';
  required: boolean;
  min: number;
  /** 1 is a single choice; null is no maximum. */
  max: number | null;
  options: PosOption[];
}
export interface PosItem {
  key: string;
  name: string;
  description: string | null;
  /** Dollars, the cheapest size's; null when Square asks for the price at the till. */
  price: number | null;
  groups: PosGroup[];
}
export interface PosExtraction {
  /** ISO code of the prices, null when nothing has one. */
  currency: string | null;
  categories: { key: string; name: string; items: PosItem[] }[];
}

/** What a location sells, as the import review takes it. `links`: what earlier imports linked. */
export function squareToExtraction(
  objects: readonly unknown[],
  locationId: string,
  links: readonly PosLinkRef[] = [],
): PosExtraction {
  const { items, lists, categories } = catalogOf(objects);
  const taken = new Set(links.filter((l) => l.external_type === 'modifier_list').map((l) => l.external_id));
  let currency: string | null = null;
  const dishes = [...items.values()].flatMap((item) => {
    const data = obj(item.item_data);
    const name = dishName(item);
    const sizes = sizesOf(variationsAt(item, locationId)).slice(0, OPTIONS_MAX);
    if (!name || !sizes.length) return [];
    for (const s of sizes) {
      const money = obj(s.here.price_money ?? s.data.price_money);
      if (currency === null && typeof money.currency === 'string') currency = money.currency;
    }
    return [{ data, item: toPosItem(item, name, sizes, lists, taken, locationId) }];
  });

  const inCategory = new Map<string | null, { ordinal: number; item: PosItem }[]>();
  for (const { data, item } of dishes) {
    const refs = [...objs(data.categories), obj(data.reporting_category), { id: data.category_id }] as Json[];
    const ref = refs.find((r) => {
      const c = categories.get(String(r.id));
      // Kitchen categories only route tickets to Square's own screens.
      return c && c.is_deleted !== true && obj(c.category_data).category_type !== 'KITCHEN_CATEGORY';
    });
    const id = ref ? String(ref.id) : null;
    inCategory.set(id, [...(inCategory.get(id) ?? []), { ordinal: ordinalOf(ref ?? {}), item }]);
  }
  const itemsOf = (id: string | null) =>
    (inCategory.get(id) ?? []).sort((a, b) => a.ordinal - b.ordinal).map((x) => x.item);

  return {
    currency,
    categories: [
      ...[...categories].map(([id, c]) => ({
        key: `sq:cat:${id}`,
        name: text(obj(c.category_data).name, 120) || 'Square',
        items: itemsOf(id),
      })),
      { key: 'sq:none', name: 'Square', items: itemsOf(null) },
    ].filter((c) => c.items.length),
  };
}

function toPosItem(
  item: Json,
  name: string,
  sizes: Choice[],
  lists: Map<string, Json>,
  taken: ReadonlySet<string>,
  locationId: string,
): PosItem {
  const data = obj(item.item_data);
  const lowest = sizes[0]!.cents === null ? null : Math.min(...sizes.map((s) => s.cents!));
  const groups: PosGroup[] = [];
  if (sizes.length > 1 && lowest !== null) {
    groups.push({
      key: `sq:size:${item.id}`,
      name: 'Size',
      kind: 'size',
      required: true,
      min: 1,
      max: 1,
      options: sizes.map((s) => ({
        key: `sq:var:${s.id}`,
        name: s.name || name,
        price_delta: (s.cents! - lowest) / 100,
        max_quantity: 1,
        is_default: false,
      })),
    });
  }
  // shortcut: lists shown only after a pick (child_modifier_list_ids) are left out, map them to show rules
  // when a store on Square uses them. Nor is what one dish hides or preselects of a list (modifier_overrides)
  // followed, only the list's own; give such a dish a group of its own when a store asks.
  for (const info of objs(data.modifier_list_info).sort((a, b) => ordinalOf(a) - ordinalOf(b))) {
    const list = info.enabled === false ? undefined : lists.get(String(info.modifier_list_id));
    const modifiers = list ? modifiersAt(list, locationId) : [];
    if (!list || !modifiers.length) continue;
    const listData = obj(list.modifier_list_data);
    const { min, max, maxQuantity } = limitsOf(listData, info, modifiers.length);
    const shared = limitsOf(listData, {}, modifiers.length);
    const own = min !== shared.min || max !== shared.max || maxQuantity !== shared.maxQuantity;
    const limits = `~${min}.${max ?? 0}.${maxQuantity}`;
    let suffix = own ? limits : '';
    for (let n = 2; taken.has(`${list.id}${suffix}`); n++) suffix = `${limits}.${n}`;
    groups.push({
      key: `sq:list:${list.id}${suffix}`,
      name: text(listData.name, 120) || 'Options',
      kind: 'options',
      required: min > 0,
      min,
      max,
      options: modifiers.slice(0, OPTIONS_MAX).map((m) => ({
        key: `sq:mod:${m.id}${suffix}`,
        name: m.name,
        price_delta: (m.cents ?? 0) / 100,
        max_quantity: maxQuantity,
        is_default: m.data.on_by_default === true,
      })),
    });
  }
  return {
    key: `sq:item:${item.id}`,
    name,
    description: text(data.description_plaintext ?? data.description, 1000) || null,
    price: lowest === null ? null : lowest / 100,
    groups,
  };
}

// ---------------------------------------------------------------------------------------------
// Links

export type PosExternalType = 'item' | 'variation' | 'modifier_list' | 'modifier' | 'category' | 'order';

/** The columns of public.pos_links that say which Square object is which local row. */
export interface PosLinkRef {
  external_type: PosExternalType;
  /** The Square id, with `~<limits>` after it for a group that shares its list with another (PosOption). */
  external_id: string;
  local_table: 'menu_items' | 'modifier_groups' | 'modifier_options' | 'menu_categories' | 'orders';
  local_id: string;
}

/** A link with its local row as it is now. A link whose row is gone must be dropped before (§7, 31). */
export interface PosLink extends PosLinkRef {
  local: {
    name: string;
    /** menu_items. */
    price?: number;
    is_active?: boolean;
    sold_out_until?: string | null;
    /** modifier_groups. */
    is_required?: boolean;
    /** modifier_options (is_active too). */
    price_delta?: number;
    group_id?: string;
    /** An option that is a size: the dish its group is on (menu_item_modifiers). */
    menu_item_id?: string;
  };
}

const KEY_TYPES: Record<string, PosExternalType> = {
  item: 'item',
  var: 'variation',
  list: 'modifier_list',
  mod: 'modifier',
  cat: 'category',
};

/** The Square object a key of the import stands for; null for a key that links to nothing. */
export function linkFromKey(key: string): Pick<PosLinkRef, 'external_type' | 'external_id'> | null {
  const [, kind, id] = /^sq:(item|var|list|mod|cat):(\S+)$/.exec(key) ?? [];
  return kind && id ? { external_type: KEY_TYPES[kind]!, external_id: id } : null;
}

const squareId = (externalId: string): string => externalId.split('~')[0]!;

// ---------------------------------------------------------------------------------------------
// Menu changes

/** Column values to write, by row id. An absent column is left alone. */
export interface CatalogChanges {
  items: { id: string; name?: string; price?: number; is_active?: false }[];
  options: { id: string; name?: string; price_delta?: number; is_active?: false }[];
  groups: { id: string; name?: string; is_required?: false; min_select?: 0 }[];
  categories: { id: string; name: string }[];
  /** Sizes and modifiers added in Square to a linked group: the row and its link go in together. */
  newOptions: {
    group_id: string;
    name: string;
    price_delta: number;
    max_quantity: number;
    link: { external_type: 'variation' | 'modifier'; external_id: string };
  }[];
  /** The one variation of a dish without sizes, which no import key names. */
  newLinks: (PosLinkRef & { external_type: 'variation'; local_table: 'menu_items' })[];
  /** Variations a dish without sizes no longer has. */
  goneLinks: { external_type: 'variation'; external_id: string }[];
  /** Dishes on sale here that are not on our menu. A total only when `objects` is the whole catalog. */
  unlinked: number;
}

/**
 * What the linked rows must change to follow Square (D7): names, prices, options, and off the menu when Square
 * no longer sells it here. Nothing is ever put back on the menu, visibility is the store's; an option comes
 * back through soldOutChanges. The rest is the store's too, a group's limits included.
 *
 * shortcut: a dish without sizes keeps its one price when Square gives it a second variation, and a list added
 * to or taken off a dish does not follow; do both when a store asks (a new size group, menu_item_modifiers).
 */
export function catalogChanges(objects: readonly unknown[], links: readonly PosLink[], locationId: string): CatalogChanges {
  const out: CatalogChanges = {
    items: [], options: [], groups: [], categories: [], newOptions: [], newLinks: [], goneLinks: [], unlinked: 0,
  };
  const { items, lists, categories } = catalogOf(objects);
  const linked = (type: PosExternalType) => links.filter((l) => l.external_type === type);
  const variationLinks = linked('variation');
  const modifierLinks = linked('modifier');
  const dishLinks = new Map(linked('item').map((l) => [l.external_id, l]));

  const changeOption = (l: PosLink, name: string, cents: number) => {
    const patch = {
      ...(name && name !== l.local.name && { name }),
      ...(cents !== toCents(l.local.price_delta) && { price_delta: cents / 100 }),
    };
    if (Object.keys(patch).length) out.options.push({ id: l.local_id, ...patch });
  };
  /** The options of a group whose Square object is no longer there. */
  const dropMissing = (options: PosLink[], there: Choice[]) => {
    for (const l of options) {
      if (l.local.is_active !== false && !there.some((c) => c.id === squareId(l.external_id))) {
        out.options.push({ id: l.local_id, is_active: false });
      }
    }
  };

  for (const [id, item] of items) {
    const link = dishLinks.get(id);
    const variations = variationsAt(item, locationId);
    if (!link) {
      if (variations.length) out.unlinked++;
      continue;
    }
    const dish = link.local;
    if (!variations.length) {
      if (dish.is_active !== false) out.items.push({ id: link.local_id, is_active: false });
      continue;
    }
    const name = dishName(item);
    const sizes = variationLinks.filter((l) => l.local.menu_item_id === link.local_id);
    let cents: number | null;
    if (sizes.length) {
      // A size Square has no price for keeps the one it has here.
      const rows = variations.flatMap((v) => {
        const l = sizes.find((s) => s.external_id === v.id);
        const full = v.cents ?? (l ? toCents(dish.price) + toCents(l.local.price_delta) : null);
        return full === null ? [] : [{ v, l, full }];
      });
      const lowest = rows.length ? Math.min(...rows.map((r) => r.full)) : 0;
      for (const { v, l, full } of rows) {
        if (l) changeOption(l, v.name, full - lowest);
        else {
          out.newOptions.push({
            group_id: sizes[0]!.local.group_id!,
            name: v.name || name,
            price_delta: (full - lowest) / 100,
            max_quantity: 1,
            link: { external_type: 'variation', external_id: v.id },
          });
        }
      }
      dropMissing(sizes, variations);
      cents = rows.length ? lowest : null;
    } else {
      const own = variationLinks.filter((l) => l.local_table === 'menu_items' && l.local_id === link.local_id);
      const choices = sizesOf(variations);
      const one = choices.length === 1 ? choices[0] : variations.find((v) => own.some((l) => l.external_id === v.id));
      if (one && !own.some((l) => l.external_id === one.id)) {
        out.newLinks.push({ external_type: 'variation', external_id: one.id, local_table: 'menu_items', local_id: link.local_id });
      }
      if (one) {
        for (const l of own) {
          if (l.external_id !== one.id) out.goneLinks.push({ external_type: 'variation', external_id: l.external_id });
        }
      }
      cents = one?.cents ?? null;
    }
    const patch = {
      ...(name && name !== dish.name && { name }),
      ...(cents !== null && cents !== toCents(dish.price) && { price: cents / 100 }),
    };
    if (Object.keys(patch).length) out.items.push({ id: link.local_id, ...patch });
  }

  for (const l of linked('modifier_list')) {
    const list = lists.get(squareId(l.external_id));
    if (!list) continue;
    const suffix = l.external_id.slice(squareId(l.external_id).length);
    const data = obj(list.modifier_list_data);
    const modifiers = modifiersAt(list, locationId);
    const options = modifierLinks.filter((o) => o.local.group_id === l.local_id);
    const name = text(data.name, 120);
    const patch = {
      ...(name && name !== l.local.name && { name }),
      // With nothing left to pick, a required group would stop its dishes from being ordered.
      ...(!modifiers.length && l.local.is_required && { is_required: false as const, min_select: 0 as const }),
    };
    if (Object.keys(patch).length) out.groups.push({ id: l.local_id, ...patch });
    for (const m of modifiers) {
      const o = options.find((x) => squareId(x.external_id) === m.id);
      if (o) changeOption(o, m.name, m.cents ?? 0);
      else {
        out.newOptions.push({
          group_id: l.local_id,
          name: m.name,
          price_delta: (m.cents ?? 0) / 100,
          // `~<min>.<max>.<quantity>`: the group's own, when it has them.
          max_quantity: Number(suffix.split('.')[2] ?? limitsOf(data, {}, modifiers.length).maxQuantity),
          link: { external_type: 'modifier', external_id: m.id + suffix },
        });
      }
    }
    dropMissing(options, modifiers);
  }

  for (const l of linked('category')) {
    const c = categories.get(l.external_id);
    // A deleted category changes nothing: Square goes on selling its dishes, hiding ours would not.
    const name = c && c.is_deleted !== true ? text(obj(c.category_data).name, 120) : '';
    // The import matches the store's own category whatever its capitals; those stay.
    if (name && name.toLowerCase() !== l.local.name.trim().toLowerCase()) out.categories.push({ id: l.local_id, name });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sold out

/** menu_items.sold_out_until for a dish Square gives no end for: an 86 always has one here. */
export const NO_END = '2099-12-31T00:00:00.000Z';

export interface SoldOutChanges {
  /** `until` is the sold_out_until to write, null when the dish is back on sale. */
  items: { menuItemId: string; soldOut: boolean; until: string | null }[];
  options: { optionId: string; active: boolean }[];
}

/**
 * What Square's sold-out marks change here. `objects` are catalog objects, the inventory counts of a webhook or
 * of a reconcile, or both; out in either is out. A dish is sold out when all its sizes are; sizes these
 * objects do not mention count as they are here. Square wins over a dish staff marked by hand (D7).
 *
 * A count above zero alone puts a dish back on sale, though its variation may still be marked sold out by hand
 * in Square: for such a count pass the item from the catalog too. In a pull, call this once catalogChanges is
 * written, with the links read again: a size or an option which that pull adds has none before.
 *
 * shortcut: a size or an option that Square brings back by the clock (sold_out_valid_until) comes back with the
 * next pull, at the latest the nightly one; queue a pull for that time when a store asks.
 */
export function soldOutChanges(
  objects: readonly unknown[],
  links: readonly PosLink[],
  locationId: string,
  nowMs: number,
): SoldOutChanges {
  /** Square id -> when it is back on sale, null when it is on sale now. Absent: these objects do not say. */
  const back = new Map<string, string | null>();
  const note = (id: string, until: string | null) => {
    const known = back.get(id) ?? null;
    back.set(id, known && until ? (known > until ? known : until) : known ?? until);
  };
  const noteChoice = (c: Choice) => {
    const end = Date.parse(String(c.here.sold_out_valid_until));
    const over = end <= nowMs; // false for a mark with no end: NaN
    note(c.id, c.here.sold_out !== true || over ? null : Number.isNaN(end) ? NO_END : new Date(end).toISOString());
  };
  const { items, lists } = catalogOf(objects);
  /** Variations Square no longer counts: the last count it kept, often 0, says nothing. */
  const untracked = new Set<string>();
  for (const v of [...items.values()].flatMap((item) => variationsAt(item, locationId))) {
    noteChoice(v);
    if (!(v.here.track_inventory ?? v.data.track_inventory)) untracked.add(v.id);
  }
  for (const list of lists.values()) modifiersAt(list, locationId).forEach(noteChoice);
  for (const o of objects.map(obj)) {
    // catalog_object_id is a variation, or the item itself for a dish counted in Square for Restaurants.
    if (
      typeof o.catalog_object_id === 'string' && o.state === 'IN_STOCK' && o.location_id === locationId &&
      !untracked.has(o.catalog_object_id)
    ) {
      note(o.catalog_object_id, Number(o.quantity) <= 0 ? NO_END : null);
    }
  }
  const backOf = (l: PosLink) => back.get(squareId(l.external_id));

  const out: SoldOutChanges = { items: [], options: [] };
  for (const l of links) {
    const until = backOf(l);
    if (l.local_table === 'modifier_options' && until !== undefined && (until === null) !== l.local.is_active) {
      out.options.push({ optionId: l.local_id, active: until === null });
    }
  }
  for (const l of links) {
    if (l.external_type !== 'item') continue;
    const sizes = links.filter((v) =>
      v.external_type === 'variation' &&
      (v.local.menu_item_id === l.local_id || (v.local_id === l.local_id && backOf(v) !== undefined))
    );
    const whole = backOf(l);
    // Just imported: its variation has no link yet (newLinks), so the catalog's own.
    const unlinked = sizes.length ? [] : sizesOf(variationsAt(items.get(l.external_id) ?? {}, locationId));
    if (whole === undefined && !unlinked.length && !sizes.some((v) => backOf(v) !== undefined)) continue;
    const ends = [
      ...unlinked.map((v) => back.get(v.id) ?? null),
      ...sizes.map((v) => {
        const until = backOf(v);
        // Its item is here and it is not: Square removed it.
        const gone = items.has(l.external_id) || v.local.is_active === false;
        return until === undefined ? (gone ? NO_END : null) : until;
      }),
    ];
    const out86 = ends.length > 0 && ends.every((e) => e !== null);
    // A dish with sizes has no end of its own: at that time none of its sizes would be back to pick.
    const sized = sizes.some((v) => v.local.menu_item_id === l.local_id);
    const until = whole ?? (out86 ? (sized ? NO_END : ends.sort()[0]!) : null);
    const now = Date.parse(l.local.sold_out_until ?? '');
    if (until === null ? now > nowMs : Date.parse(until) !== now) {
      out.items.push({ menuItemId: l.local_id, soldOut: until !== null, until });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Orders

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'preparing'
  | 'ready'
  | 'out_for_delivery'
  | 'completed'
  | 'cancelled'
  | 'refunded';
export type OrderChannel = 'dine_in' | 'pickup' | 'delivery' | 'qr_ordering';

/**
 * The status an order takes from its Square fulfillment, 'notice' to tell the staff, null for nothing. Never
 * backwards. A delivery ends with our rider or the courier, not on the till. Square cancelling or refusing an
 * order (FAILED is what a refusal on its screens becomes) cancels nothing here: the refund is ours to make.
 */
export function fulfillmentToOrderStatus(
  state: string,
  current: OrderStatus,
  channel: OrderChannel,
): OrderStatus | 'notice' | null {
  switch (state) {
    case 'RESERVED':
      return current === 'confirmed' ? 'preparing' : null;
    case 'PREPARED':
      return current === 'confirmed' || current === 'preparing' ? 'ready' : null;
    case 'COMPLETED':
      return channel !== 'delivery' && ['confirmed', 'preparing', 'ready'].includes(current) ? 'completed' : null;
    case 'CANCELED':
    case 'FAILED':
      return ['completed', 'cancelled', 'refunded'].includes(current) ? null : 'notice';
    default:
      return null;
  }
}

/** The columns of public.orders a push reads, and two of its branch. */
export interface PushOrder {
  id: string;
  order_number: string;
  channel: OrderChannel;
  customer_name: string | null;
  customer_phone: string | null;
  customer_notes: string | null;
  delivery_address: unknown;
  scheduled_for: string | null;
  /** orders.prep_minutes, else the branch's kitchen lead. */
  prep_minutes: number;
  subtotal: number;
  discount_amount: number;
  service_charge: number;
  service_fee: number;
  delivery_fee: number;
  tax_amount: number;
  /** branches.sales_tax_rate: 0.08875 is 8.875%. */
  tax_rate: number;
}

/** One entry of order_items.modifiers. Before v12 it had only a name and a price_delta. */
export interface PushPick {
  option_id?: string;
  option_name?: string;
  name: string;
  /** What the pick adds to one dish. */
  price_delta: number;
  unit_price_delta?: number;
  quantity?: number;
  free_quantity?: number;
}

/** The columns of public.order_items a push reads. */
export interface PushLine {
  menu_item_id: string | null;
  item_name: string;
  quantity: number;
  subtotal: number;
  modifiers: readonly PushPick[];
  notes: string | null;
  recipient_name: string | null;
}

export interface PosOrderPush {
  order: PushOrder;
  lines: readonly PushLine[];
  links: readonly PosLinkRef[];
  locationId: string;
}

export interface SquareOrder {
  /** The body of POST /v2/orders. */
  body: { idempotency_key: string; order: Json };
  /** What Square should make of it: our total without the tip, before gift card and meal credit. */
  expectedCents: number;
}

const money = (cents: number) => ({ amount: cents, currency: 'USD' });

/** Square rounds a half cent to the even cent; we round it up. */
function halfEven(n: number): number {
  const floor = Math.floor(n);
  // The tolerance keeps 8.499999999 and 8.500000001, the same half to a float, together.
  if (Math.abs(n - floor - 0.5) < 1e-6) return floor % 2 ? floor + 1 : floor;
  return Math.round(n);
}

/**
 * The tax as one percentage of the food. The branch's rate when it gives this order's tax to a cent, else the
 * rate that does: the rate may have changed since, or a catering service charge was taxed too.
 */
function taxPercentage(baseCents: number, taxCents: number, rate: number): string | null {
  if (taxCents <= 0 || baseCents <= 0) return null;
  const used = Math.abs(halfEven(baseCents * rate) - taxCents) <= 1 ? rate : taxCents / baseCents;
  return String(Number((used * 100).toFixed(6)));
}

/**
 * One of our orders for Square. Every line, discount and fee is sent at our price, so only the tax, which Square
 * computes itself, can come out different (by a cent). Dishes and options linked to Square are sent as its own
 * items, so its reports and stock count them; the rest by name.
 *
 * The tip stays here: Square would add it to its own team's tips, and ours are already shared out.
 * Verify in the sandbox: a modifier's price counts once per its quantity, and a linked modifier is taken on an
 * item whose lists no longer have it. Square shows DELIVERY orders to the store only under a partner agreement.
 */
export function orderToSquare(
  order: PushOrder,
  lines: readonly PushLine[],
  links: readonly PosLinkRef[],
  locationId: string,
): SquareOrder {
  const idsOf = (type: PosExternalType) =>
    new Map(links.filter((l) => l.external_type === type).map((l) => [l.local_id, squareId(l.external_id)]));
  const variations = idsOf('variation');
  const modifiers = idsOf('modifier');

  // A reward and a promo code together can be worth more than the food: discount_amount is their sum, uncut.
  const discount = Math.min(toCents(order.subtotal), toCents(order.discount_amount));
  const tax = toCents(order.tax_amount);
  const foodCents = toCents(order.subtotal) - discount;
  const percentage = taxPercentage(foodCents, tax, order.tax_rate);
  const fees = [
    { uid: 'delivery', name: 'Delivery', cents: toCents(order.delivery_fee) },
    { uid: 'service_charge', name: 'Service charge', cents: toCents(order.service_charge) },
    { uid: 'service_fee', name: 'Service fee', cents: toCents(order.service_fee) },
  ].filter((f) => f.cents > 0);

  return {
    expectedCents: foodCents + tax + fees.reduce((sum, f) => sum + f.cents, 0),
    body: {
      idempotency_key: order.id,
      order: {
        location_id: locationId,
        reference_id: order.id,
        ticket_name: order.order_number,
        source: { name: 'FavorNoms' },
        line_items: lines.flatMap((l) => toLineItems(l, variations, modifiers)),
        ...(discount > 0 && {
          discounts: [{ uid: 'discount', name: 'Discount', type: 'FIXED_AMOUNT', scope: 'ORDER', amount_money: money(discount) }],
        }),
        ...(percentage && {
          taxes: [{ uid: 'tax', name: 'Sales tax', type: 'ADDITIVE', scope: 'ORDER', percentage }],
        }),
        ...(fees.length && {
          // After the tax, as here: our fees are not taxed, or their tax is already in the percentage.
          service_charges: fees.map((f) => ({
            uid: f.uid, name: f.name, amount_money: money(f.cents), calculation_phase: 'TOTAL_PHASE', taxable: false,
          })),
        }),
        fulfillments: [toFulfillment(order)],
      },
    },
  };
}

/**
 * A line in whole cents. Our unit price has four decimals ($7.995) and a line is rounded once, so 7 of them are
 * $55.97: sent as 3 at $7.99 and 4 at $8.00, never as 7 at one rounded price.
 */
function toLineItems(line: PushLine, variations: Map<string, string>, modifiers: Map<string, string>): Json[] {
  // A linked size is the Square variation itself, its price part of the dish's.
  const size = line.modifiers.find((p) => p.option_id && variations.has(p.option_id));
  const variation = variations.get(size?.option_id ?? line.menu_item_id ?? '');
  const total = toCents(line.subtotal);
  const picks = line.modifiers.filter((p) => p !== size).flatMap((p) => {
    const quantity = p.quantity ?? 1;
    const free = p.free_quantity ?? 0;
    const unit = toCents(p.quantity === undefined ? p.price_delta : p.unit_price_delta ?? p.price_delta);
    const id = p.option_id && modifiers.get(p.option_id);
    // A price below zero stays in the dish's own price: Square does not say that it takes one.
    return [{ quantity: quantity - free, cents: Math.max(0, unit) }, { quantity: free, cents: 0 }]
      .filter((x) => x.quantity > 0)
      .map((x) => ({ ...x, id, name: text(p.option_name ?? p.name, 255) || 'Option' }));
  });
  const picksCents = line.quantity * picks.reduce((sum, p) => sum + p.cents * p.quantity, 0);
  // Options worth more than the whole line (one of them takes money off): the line's price holds all of it.
  const inDish = picksCents > total;
  const dishCents = inDish ? total : total - picksCents;
  const each = Math.floor(dishCents / line.quantity);
  const dearer = dishCents - each * line.quantity;
  const note = text([line.recipient_name, line.notes].filter(Boolean).join(': '), 2000);

  return [{ quantity: line.quantity - dearer, cents: each }, { quantity: dearer, cents: each + 1 }]
    .filter((x) => x.quantity > 0)
    .map((x) => ({
      quantity: String(x.quantity),
      base_price_money: money(x.cents),
      ...(variation ? { catalog_object_id: variation } : { name: text(line.item_name, 512) || 'Item' }),
      ...(picks.length && {
        modifiers: picks.map((p) => ({
          quantity: String(p.quantity),
          base_price_money: money(inDish ? 0 : p.cents),
          ...(p.id ? { catalog_object_id: p.id } : { name: p.name }),
        })),
      }),
      ...(note && { note }),
    }));
}

function toFulfillment(order: PushOrder): Json {
  const phone = (order.customer_phone ?? '').replace(/[^\d+]/g, '');
  const recipient = {
    display_name: text(order.customer_name, 255) || order.order_number,
    // Square takes 18 characters and would refuse the order for more.
    ...(phone && phone.length <= 18 && { phone_number: phone }),
  };
  const when = (field: 'pickup_at' | 'deliver_at') => ({
    ...(order.scheduled_for ? { schedule_type: 'SCHEDULED', [field]: order.scheduled_for } : { schedule_type: 'ASAP' }),
    // Without it Square's kitchen would start a scheduled order at once.
    prep_time_duration: `PT${Math.max(1, Math.round(order.prep_minutes))}M`,
  });
  if (order.channel === 'delivery') {
    const a = obj(order.delivery_address);
    const note = text(order.customer_notes, 550);
    const dropoff = text(a.notes, 550);
    return {
      type: 'DELIVERY',
      state: 'PROPOSED',
      delivery_details: {
        recipient: {
          ...recipient,
          // An absent field is left out of the JSON.
          address: {
            address_line_1: text(a.line1, 500) || undefined,
            address_line_2: text(a.line2, 500) || undefined,
            locality: text(a.city, 300) || undefined,
            administrative_district_level_1: text(a.state, 200) || undefined,
            postal_code: text(a.postal_code, 12) || undefined,
            country: 'US',
          },
        },
        ...when('deliver_at'),
        ...(note && { note }),
        ...(dropoff && { dropoff_notes: dropoff }),
      },
    };
  }
  const note = text([order.channel !== 'pickup' && 'Dine in', order.customer_notes].filter(Boolean).join('. '), 500);
  return {
    type: 'PICKUP',
    state: 'PROPOSED',
    pickup_details: { recipient, ...when('pickup_at'), ...(note && { note }) },
  };
}

/**
 * Marks the order paid outside Square, which is what makes it show on the POS. `totalCents` is the total_money
 * Square answered with: the payment must match that, and diffCents (Square's less ours) goes in
 * sync_jobs.result. body is for POST /v2/payments; null when there is nothing to pay (POST
 * /v2/orders/{id}/pay with no payments).
 */
export function squarePayment(
  sent: SquareOrder,
  squareOrderId: string,
  totalCents: number,
): { body: Json | null; diffCents: number } {
  const { idempotency_key: key, order } = sent.body;
  return {
    diffCents: totalCents - sent.expectedCents,
    body: totalCents > 0
      ? {
        idempotency_key: `pay-${key}`,
        source_id: 'EXTERNAL',
        amount_money: money(totalCents),
        order_id: squareOrderId,
        location_id: order.location_id,
        external_details: { type: 'EXTERNAL', source: 'FavorNoms', source_id: order.ticket_name },
      }
      : null,
  };
}
