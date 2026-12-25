// place-order's pricing core: money arithmetic, one line per selection, the order's totals and the
// modifier engine (which option groups a dish shows for the picks, their limits, free units and
// what each pick costs). No I/O: index.ts does every read and write and calls these between them.
// Every later order feature (attribution, group order, split payments, ...) adds to this file
// rather than to index.ts.
//
// Imports nothing on purpose: index.ts (Deno) imports it as '../_shared/order-pricing.ts', and Node
// tests import it to pin the clients' copies to it (packages/shared/src/utils/money.ts and
// modifiers.ts, which a Deno function cannot import; edit them together). The case table is
// ./order-pricing.cases.ts, run here by ./order-pricing.test.ts. A Management API / MCP deploy of
// place-order must pass this file with index.ts.

// ---------------------------------------------------------------------------------------------
// Money. Mirror of packages/shared/src/utils/money.ts.
//
// A unit price is NOT money yet and is never rounded to the cent: half of SET A's $15.99 is
// $7.995, and rounding that to $8.00 before multiplying billed seven of them as $56.00 while the
// storefront's cart line said $55.97. A line is (unit + options) x quantity, rounded half-up to the
// cent once, worked in whole ten-thousandths so no float product decides the cent. The order
// subtotal is the exact sum of the lines.

/** Round to two decimals. */
export function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Postgres round(): half away from zero. `+ 0` turns a -0 into 0. */
export function roundHalfUp(n: number): number {
  return (n < 0 ? -Math.round(-n) : Math.round(n)) + 0;
}

/** A unit price to the four decimals order_items.unit_price (numeric(12,4)) keeps. */
export function unitPrice4(n: number): number {
  return roundHalfUp(Number(n) * 10000) / 10000;
}

/** (unit + options) x quantity, to the cent, rounded once. lineTotal() in money.ts. */
export function lineTotal(unit: number, modDelta: number, quantity: number): number {
  const u4 = roundHalfUp((Number(unit) + (Number(modDelta) || 0)) * 10000);
  return roundHalfUp((u4 * (Number(quantity) || 0)) / 100) / 100;
}

/** The exact sum of amounts that are already whole cents. sumMoney() in money.ts. */
export function sumMoney(amounts: readonly number[]): number {
  let cents = 0;
  for (const a of amounts) cents += roundHalfUp(Number(a) * 100);
  return cents / 100;
}

/**
 * cents x rate to a whole cent, half-up. The rate is read to 6 decimals, so cents x ppm is an exact
 * integer and the one division cannot misplace a half cent (7.25% of $2.00 is 15, where r2 gives
 * 14). For catering and meal plans; taxOf and the fees below keep r2, so no order total moves.
 */
export function rateOfCents(cents: number, rate: number): number {
  return roundHalfUp((cents * Math.round(rate * 1e6)) / 1e6);
}

// ---------------------------------------------------------------------------------------------
// Order lines. Mirror of consolidateOrderLines() in packages/shared/src/utils/modifiers.ts.

/** The most units of one option on one dish (modifier_options.max_quantity is 1..20). */
export const MAX_OPTION_QUANTITY = 20;

/** One option on a dish line, with its units (v12). */
export interface OptionSelection {
  option_id: string;
  quantity: number;
}

/** Whose line it is in a group order (v12.2): only place-order's internal group mode sends these. */
export interface GroupLineFields {
  group_participant_id?: string;
  recipient_name?: string;
}

/** A dish line as place-order is sent it. */
export interface OrderItemLine extends GroupLineFields {
  menu_item_id: string;
  quantity: number;
  notes?: string;
  /** Legacy: each id is one unit. Ignored when `modifier_selections` is present (even []). */
  modifier_option_ids?: string[];
  modifier_selections?: OptionSelection[];
}

/** A combo line as place-order is sent it. Combos carry no options. */
export interface OrderComboLine extends GroupLineFields {
  combo_id: string;
  quantity: number;
  notes?: string;
}

/** Option id -> units (>= 1). */
export type Picks = ReadonlyMap<string, number>;

/** A kitchen note as lines are compared and stored: trimmed, absent when blank. normalizeLineNotes() in modifiers.ts. */
export function lineNotes(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * A request line's options as picks: `modifier_selections` when present (even []), else the legacy
 * `modifier_option_ids` at one unit each, a repeated id counted once (it used to be charged twice).
 * 'invalid' (400 invalid_modifiers) when the field read is not an array, a selection is not an object, an
 * option id is not a non-empty string, a quantity is not an integer 1..20, or a selection names
 * an option twice.
 */
export function picksOf(line: { modifier_selections?: unknown; modifier_option_ids?: unknown }): Picks | 'invalid' {
  const picks = new Map<string, number>();
  const selections = line.modifier_selections;
  if (selections != null) {
    if (!Array.isArray(selections)) return 'invalid';
    for (const s of selections) {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) return 'invalid';
      const { option_id: id, quantity: q } = s as { option_id?: unknown; quantity?: unknown };
      if (typeof id !== 'string' || id === '' || picks.has(id)) return 'invalid';
      if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > MAX_OPTION_QUANTITY) return 'invalid';
      picks.set(id, q);
    }
    return picks;
  }
  const ids = line.modifier_option_ids;
  if (ids == null) return picks;
  if (!Array.isArray(ids)) return 'invalid';
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') return 'invalid';
    picks.set(id, 1);
  }
  return picks;
}

/**
 * The key of "the same dish, the same options, the same note". A token is the option id at one
 * unit and `id*units` above it, so a line of single units keys exactly as before v12 and a cart
 * built by an old client still folds into one built by a new one. lineSignature() in modifiers.ts.
 */
export function lineKey(menuItemId: string, picks: Picks, notes?: string): string {
  const tokens = [...picks].map(([id, q]) => (q === 1 ? id : `${id}*${q}`));
  return `${menuItemId}|${tokens.sort().join(',')}|${notes ?? ''}`;
}

/** The person part of a line's key; the same for every line of an ordinary order, so they fold as before. */
const personKey = (l: GroupLineFields) => `|${l.group_participant_id ?? ''}|${l.recipient_name ?? ''}`;

/**
 * One line per selection. The same dish with the same options (and units), in any order, and the
 * same note is ONE line on the bill, its quantities added: SET A added from the Happy Hour strip and
 * again from the menu is "8 x SET A", not two lines. Different options are different food at a
 * different price and stay apart; "Egg x2" and "Egg" too. A combo line is the combo and its note.
 * The first line of a selection keeps its place. Each merged dish line carries its options both
 * ways: `modifier_selections`, and the distinct ids in `modifier_option_ids` (read by
 * optionNotOnItem and the option lookup).
 *
 * In a group order (v12.2) the person is part of the selection: two people's equal lines stay
 * apart, one person's fold, and the merged line keeps group_participant_id and recipient_name. The
 * clients' copy never sees those fields, so it keys without them.
 *
 * Lines must have passed picksOf; one that did not throws rather than lose its options.
 */
export function consolidateLines(
  items: readonly OrderItemLine[],
  combos: readonly OrderComboLine[],
): { items: OrderItemLine[]; combos: OrderComboLine[] } {
  const outItems: OrderItemLine[] = [];
  const itemByKey = new Map<string, OrderItemLine>();
  for (const line of items) {
    const picks = picksOf(line);
    if (picks === 'invalid') throw new Error('consolidateLines: a line failed picksOf');
    const notes = lineNotes(line.notes);
    const key = lineKey(line.menu_item_id, picks, notes) + personKey(line);
    const first = itemByKey.get(key);
    if (first) {
      first.quantity += line.quantity;
      continue;
    }
    const merged: OrderItemLine = {
      menu_item_id: line.menu_item_id,
      quantity: line.quantity,
      notes,
      modifier_option_ids: [...picks.keys()],
      modifier_selections: [...picks].map(([option_id, quantity]) => ({ option_id, quantity })),
      group_participant_id: line.group_participant_id,
      recipient_name: line.recipient_name,
    };
    itemByKey.set(key, merged);
    outItems.push(merged);
  }
  const outCombos: OrderComboLine[] = [];
  const comboByKey = new Map<string, OrderComboLine>();
  for (const cline of combos) {
    const notes = lineNotes(cline.notes);
    const key = `combo:${cline.combo_id}|${notes ?? ''}` + personKey(cline);
    const first = comboByKey.get(key);
    if (first) {
      first.quantity += cline.quantity;
      continue;
    }
    const merged: OrderComboLine = {
      combo_id: cline.combo_id,
      quantity: cline.quantity,
      notes,
      group_participant_id: cline.group_participant_id,
      recipient_name: cline.recipient_name,
    };
    comboByKey.set(key, merged);
    outCombos.push(merged);
  }
  return { items: outItems, combos: outCombos };
}

// ---------------------------------------------------------------------------------------------
// Order arithmetic, in the order index.ts applies it. Each is the expression index.ts used inline
// before v12, unchanged (float order included), so every total comes out to the same cent.

/** The till's discount: min(subtotal, r2(subtotal x pct / 100)); 0 when pct <= 0. quoteCounterCart() quotes the same. */
export function staffDiscountOf(subtotal: number, percent: number): number {
  return percent > 0 ? Math.min(subtotal, r2(subtotal * (percent / 100))) : 0;
}

/** Card service fee: r2(max(0, subtotal - staffDiscount) x pct / 100); 0 when not card. computeServiceFee() in pricing.ts. */
export function cardServiceFeeOf(subtotal: number, staffDiscount: number, percent: number, isCard: boolean): number {
  return isCard ? r2(Math.max(0, subtotal - staffDiscount) * (percent / 100)) : 0;
}

/**
 * Sales tax on the food after every discount, before tip and delivery:
 * taxableBase = max(0, subtotal - loyaltyOff - promoOff - staffDiscount); tax = r2(base x rate);
 * discountAmount = r2(loyaltyOff + promoOff + staffDiscount).
 */
export function taxOf(i: { subtotal: number; loyaltyOff: number; promoOff: number; staffDiscount: number; taxRate: number }): {
  taxableBase: number;
  tax: number;
  discountAmount: number;
} {
  const taxableBase = Math.max(0, i.subtotal - i.loyaltyOff - i.promoOff - i.staffDiscount);
  return {
    taxableBase,
    tax: r2(taxableBase * i.taxRate),
    discountAmount: r2(i.loyaltyOff + i.promoOff + i.staffDiscount),
  };
}

/** What a gift card covers: r2(min(balance, taxableBase)). */
export function giftCardCreditOf(balance: number, taxableBase: number): number {
  return r2(Math.min(balance, taxableBase));
}

/**
 * Meal credit that can go on an order (v12.4): the food left after the gift card, the tax and the
 * delivery, never the tip or the card fee. Sums and a min of whole cents (no rate), so r2 is exact.
 */
export function mealCreditOf(
  available: number,
  taxableBase: number,
  giftCardCredit: number,
  tax: number,
  deliveryFee: number,
): number {
  return r2(Math.min(available, Math.max(0, taxableBase - giftCardCredit + tax + deliveryFee)));
}

/** r2(max(0, taxableBase + deliveryFee + serviceFee + tip + tax - giftCardCredit - mealCredit)). */
export function orderTotalOf(i: {
  taxableBase: number;
  deliveryFee: number;
  serviceFee: number;
  tip: number;
  tax: number;
  giftCardCredit: number;
  /** v12.4; absent = 0. */
  mealCredit?: number;
}): number {
  return r2(Math.max(0, i.taxableBase + i.deliveryFee + i.serviceFee + i.tip + i.tax - i.giftCardCredit - (i.mealCredit ?? 0)));
}

// ---------------------------------------------------------------------------------------------
// Modifier engine (docs/phase2/wave1-modifiers-v2.md section 3). Mirrored by hand in
// packages/shared/src/utils/modifiers.ts (activeGroups, selectionProblem, flattenSelections,
// modifierDelta); order-pricing.cases.ts runs through both.

export interface RuleRow {
  target_group_id: string;
  effect: 'show' | 'limit';
  min_select: number | null;
  max_select: number | null;
}

export interface CoreOption {
  id: string;
  name: string;
  price_delta: number;
  max_quantity: number;
  rules: readonly RuleRow[];
}

export interface CoreGroup {
  id: string;
  name: string;
  /** Set on a dish's own copy of a library group: rules aimed at the library group reach the copy. */
  source_group_id: string | null;
  kind: 'options' | 'size';
  selection_type: 'single' | 'multiple';
  is_required: boolean;
  min_select: number;
  /** null reads as 1, as listBranchModifierTree (packages/database/src/queries/menu.ts) reads it. */
  max_select: number | null;
  free_quantity: number;
  /** Active options only, in position order. */
  options: readonly CoreOption[];
}

/** A visible group with its effective limits. */
export interface ActiveGroup {
  group: CoreGroup;
  min: number;
  max: number;
}

export type SelectionReason = 'below_min' | 'above_max' | 'over_max_quantity' | 'hidden_group';

export interface SelectionRefusal {
  group_id: string;
  option_id?: string;
  reason: SelectionReason;
}

/** One pick as order_items.modifiers stores it. `name` and `price_delta` keep their pre-v12 meaning. */
export interface PricedPick {
  group_id: string;
  option_id: string;
  option_name: string;
  /** What to print: the option name, with ` ×n` above one unit. */
  name: string;
  unit_price_delta: number;
  quantity: number;
  free_quantity: number;
  /** What the pick adds to ONE dish: unitPrice4(unit_price_delta x (quantity - free_quantity)). */
  price_delta: number;
}

const isSingle = (g: CoreGroup) => g.selection_type === 'single' || g.kind === 'size';

/** max_quantity, read as 1 in a single or size group (and for a value outside 1..20). */
function maxQuantityOf(g: CoreGroup, o: CoreOption): number {
  if (isSingle(g)) return 1;
  return Number.isInteger(o.max_quantity) && o.max_quantity >= 1 ? Math.min(o.max_quantity, MAX_OPTION_QUANTITY) : 1;
}

const unitsOf = (picks: Picks, optionId: string) => picks.get(optionId) ?? 0;

/** Size groups first, the rest in link order. */
const checkOrder = (groups: readonly CoreGroup[]) => [
  ...groups.filter((g) => g.kind === 'size'),
  ...groups.filter((g) => g.kind !== 'size'),
];

/**
 * Rule target id -> the dish groups it means here: the group itself, or the dish's copy of it. A size
 * group is never a target, so show and limit rules aimed at one are ignored: the trigger refuses new
 * ones, but a merchant can turn a rule's target into a size group after the rule exists.
 */
function targetsOnDish(groups: readonly CoreGroup[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (key: string, id: string) => out.set(key, [...(out.get(key) ?? []), id]);
  for (const g of groups) {
    if (g.kind === 'size') continue;
    add(g.id, g.id);
    if (g.source_group_id) add(g.source_group_id, g.id);
  }
  return out;
}

/**
 * Section 3.2. A group that some show rule on this dish targets starts hidden; it becomes visible
 * once an option with such a rule is picked in a visible group. Each pass only adds groups, so the
 * loop ends; groups that only reveal each other stay hidden.
 */
function visibleGroupIds(groups: readonly CoreGroup[], picks: Picks, targets: Map<string, string[]>): Set<string> {
  const revealers = new Map<string, Array<{ optionId: string; fromGroup: string }>>();
  for (const g of groups) {
    for (const o of g.options) {
      for (const r of o.rules) {
        if (r.effect !== 'show') continue;
        for (const t of targets.get(r.target_group_id) ?? []) {
          revealers.set(t, [...(revealers.get(t) ?? []), { optionId: o.id, fromGroup: g.id }]);
        }
      }
    }
  }
  const visible = new Set(groups.filter((g) => !revealers.has(g.id)).map((g) => g.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, by] of revealers) {
      if (visible.has(id)) continue;
      if (by.some((r) => unitsOf(picks, r.optionId) >= 1 && visible.has(r.fromGroup))) {
        visible.add(id);
        changed = true;
      }
    }
  }
  return visible;
}

/**
 * Sections 3.2 + 3.3: the visible groups (size first, then link order) with effective limits.
 * max = max_select (null = 1); each limit rule of a picked option in a visible group lowers max to
 * its max and raises min to its min, and min is then clamped to max. Without such a rule the
 * group's own limits stand, even when min > max (that group is unsatisfiable: pre-flight P1).
 * Rules aimed at a size group are ignored (targetsOnDish).
 */
export function activeGroups(groups: readonly CoreGroup[], picks: Picks): ActiveGroup[] {
  const targets = targetsOnDish(groups);
  const visible = visibleGroupIds(groups, picks, targets);
  const limits = new Map<string, RuleRow[]>();
  for (const g of groups) {
    if (!visible.has(g.id)) continue;
    for (const o of g.options) {
      if (unitsOf(picks, o.id) < 1) continue;
      for (const r of o.rules) {
        if (r.effect !== 'limit') continue;
        for (const t of targets.get(r.target_group_id) ?? []) limits.set(t, [...(limits.get(t) ?? []), r]);
      }
    }
  }
  const out: ActiveGroup[] = [];
  for (const g of checkOrder(groups)) {
    if (!visible.has(g.id)) continue;
    let min = g.min_select;
    let max = g.max_select ?? 1;
    const rules = limits.get(g.id) ?? [];
    if (rules.length > 0) {
      for (const r of rules) {
        if (r.max_select != null) max = Math.min(max, r.max_select);
        min = Math.max(min, r.min_select ?? 0);
      }
      min = Math.min(min, max);
    }
    out.push({ group: g, min, max });
  }
  return out;
}

/**
 * Section 3.4, first failure wins. Per visible group: a pick above its max_quantity
 * (over_max_quantity), two options in a single group (above_max), fewer units than min in a
 * required group (below_min), more units than max (above_max). Then a pick in a hidden group
 * (hidden_group). Picks on no group of the dish are the caller's to refuse (optionNotOnItem).
 * Null when the picks are good to order.
 */
export function checkSelection(groups: readonly CoreGroup[], picks: Picks): SelectionRefusal | null {
  const active = activeGroups(groups, picks);
  for (const { group: g, min, max } of active) {
    let units = 0;
    let distinct = 0;
    for (const o of g.options) {
      const q = unitsOf(picks, o.id);
      if (q < 1) continue;
      if (q > maxQuantityOf(g, o)) return { group_id: g.id, option_id: o.id, reason: 'over_max_quantity' };
      units += q;
      distinct += 1;
    }
    if (isSingle(g) && distinct > 1) return { group_id: g.id, reason: 'above_max' };
    if (g.is_required && units < min) return { group_id: g.id, reason: 'below_min' };
    if (units > max) return { group_id: g.id, reason: 'above_max' };
  }
  const visible = new Set(active.map((a) => a.group.id));
  for (const g of checkOrder(groups)) {
    if (visible.has(g.id)) continue;
    for (const o of g.options) {
      if (unitsOf(picks, o.id) >= 1) return { group_id: g.id, option_id: o.id, reason: 'hidden_group' };
    }
  }
  return null;
}

/**
 * Section 3.5: one entry per pick in a visible group, groups in check order, options in position
 * order. In a group with free_quantity F, the F cheapest units priced above zero are free (ties by
 * position); units at or below zero neither use nor get the allowance. Picks in hidden groups are
 * left out. Call after checkSelection passed.
 */
export function priceSelection(groups: readonly CoreGroup[], picks: Picks): PricedPick[] {
  const out: PricedPick[] = [];
  for (const { group: g } of activeGroups(groups, picks)) {
    const picked = g.options
      .map((o, position) => ({ o, position, q: unitsOf(picks, o.id) }))
      .filter((p) => p.q >= 1);
    const free = new Map<string, number>();
    let allowance = Math.max(0, g.free_quantity);
    const paid = picked.filter((p) => p.o.price_delta > 0)
      .sort((a, b) => a.o.price_delta - b.o.price_delta || a.position - b.position);
    for (const p of paid) {
      if (allowance <= 0) break;
      const f = Math.min(p.q, allowance);
      free.set(p.o.id, f);
      allowance -= f;
    }
    for (const { o, q } of picked) {
      const f = free.get(o.id) ?? 0;
      out.push({
        group_id: g.id,
        option_id: o.id,
        option_name: o.name,
        name: q === 1 ? o.name : `${o.name} ×${q}`,
        unit_price_delta: o.price_delta,
        quantity: q,
        free_quantity: f,
        price_delta: unitPrice4(o.price_delta * (q - f)),
      });
    }
  }
  return out;
}

/** What the entries add to one dish, summed in whole ten-thousandths so the order of picks never moves a cent. */
export function selectionDelta(entries: readonly { price_delta: number }[]): number {
  let t = 0;
  for (const e of entries) t += roundHalfUp(e.price_delta * 10000);
  return t / 10000;
}

// ---------------------------------------------------------------------------------------------
// The dish groups read (index.ts) as engine input.

/** One menu_item_modifiers row with its group, options and rules embedded, as PostgREST returns it. */
export interface DishGroupRow {
  menu_item_id: string;
  modifier_group_id: string;
  display_order: number | null;
  modifier_groups: GroupRow | GroupRow[] | null;
}

interface GroupRow {
  id: string;
  branch_id: string;
  name: string;
  source_group_id: string | null;
  kind: string | null;
  selection_type: string | null;
  is_required: boolean | null;
  min_select: number | null;
  max_select: number | null;
  free_quantity: number | null;
  display_order: number | null;
  created_at: string | null;
  modifier_options: OptionRow[] | null;
}

interface OptionRow {
  id: string;
  name: string;
  price_delta: number | string | null;
  is_active: boolean | null;
  max_quantity: number | null;
  display_order: number | null;
  created_at: string | null;
  modifier_option_rules: Array<{ target_group_id: string; effect: string; min_select: number | null; max_select: number | null }> | null;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Position, then creation time, then id: compareByPosition() in packages/database/src/queries/menu.ts. */
function compareByPosition(
  a: { display_order: number | null; created_at: string | null; id: string },
  b: { display_order: number | null; created_at: string | null; id: string },
): number {
  return (a.display_order ?? 0) - (b.display_order ?? 0) ||
    compareText(a.created_at ?? '', b.created_at ?? '') ||
    compareText(a.id, b.id);
}

/**
 * Each dish's groups, as the storefront and the till list them: link position first, then the
 * group's own position. Groups of another branch are skipped and inactive options dropped.
 * place-order and group-orders both build the engine's input with it (dishGroupsOf until v12.2).
 */
export function coreGroupsOf(rows: readonly DishGroupRow[], branchId: string): Map<string, CoreGroup[]> {
  const byDish = new Map<string, Array<{ link: number; row: GroupRow; group: CoreGroup }>>();
  for (const r of rows) {
    const g = Array.isArray(r.modifier_groups) ? r.modifier_groups[0] : r.modifier_groups;
    if (!g || g.branch_id !== branchId) continue;
    const group: CoreGroup = {
      id: g.id,
      name: g.name,
      source_group_id: g.source_group_id ?? null,
      kind: g.kind === 'size' ? 'size' : 'options',
      selection_type: g.selection_type === 'multiple' ? 'multiple' : 'single',
      is_required: !!g.is_required,
      min_select: Number(g.min_select ?? 0),
      max_select: g.max_select == null ? null : Number(g.max_select),
      free_quantity: Number(g.free_quantity ?? 0) || 0,
      options: (g.modifier_options ?? [])
        .filter((o) => o.is_active)
        .sort(compareByPosition)
        .map((o) => ({
          id: o.id,
          name: o.name,
          price_delta: Number(o.price_delta ?? 0),
          max_quantity: Number(o.max_quantity ?? 1) || 1,
          rules: (o.modifier_option_rules ?? [])
            .filter((x) => x.effect === 'show' || x.effect === 'limit')
            .map((x) => ({
              target_group_id: x.target_group_id,
              effect: x.effect as 'show' | 'limit',
              min_select: x.min_select ?? null,
              max_select: x.max_select ?? null,
            })),
        })),
    };
    byDish.set(r.menu_item_id, [...(byDish.get(r.menu_item_id) ?? []), { link: r.display_order ?? 0, row: g, group }]);
  }
  const out = new Map<string, CoreGroup[]>();
  for (const [dish, list] of byDish) {
    out.set(dish, list.sort((a, b) => a.link - b.link || compareByPosition(a.row, b.row)).map((x) => x.group));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Order attribution (not money). Tracked links, docs/phase2/wave1-favorites-links-units.md 3.4:
// the order is credited to the link of the diner's last click when that click was confirmed by the
// storefront's JS, is on the order's branch and is at most 30 days old. No pricing function reads
// it; index.ts reads the click and puts the answer on the orders row. Pinned from
// apps/web/src/lib/link-attribution-edge.test.ts.

/** How long a confirmed click credits orders (last click wins). */
export const ATTRIBUTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** clicked_at is the database's clock; this function's may be a little behind it. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** A link_clicks row with its link's branch, as index.ts reads it. */
export interface MarketingClick {
  link_id: string;
  branch_id: string;
  clicked_at: string;
  confirmed_at: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

/** The link an order is credited to, or null. A bad, foreign, unconfirmed or stale click is null. */
export function attributedLinkId(click: MarketingClick | null, branchId: string, nowMs: number): string | null {
  if (!click || !click.confirmed_at || click.branch_id !== branchId) return null;
  const at = Date.parse(click.clicked_at);
  if (!Number.isFinite(at) || at > nowMs + CLOCK_SKEW_MS || nowMs - at > ATTRIBUTION_WINDOW_MS) return null;
  return click.link_id;
}

// ---------------------------------------------------------------------------------------------
// Group split payments (place-order v12.3, docs/phase2/wave2-money-core.md 19.4). A card group's
// order is paid by its people's card holds, which group-orders settles after the 201 from the
// answer's cents. Internal group mode only; no pricing rule above changes. Pinned by
// SPLIT_PLAN_CASES and GROUP_FOOD_CASES in ./order-pricing.cases.ts.

/** The highest group tip percent (group_orders.tip_percent is 0..30). */
export const GROUP_TIP_MAX_PERCENT = 30;

/**
 * A body's split plan. `plan: null` when it sends neither payment_plan nor group_tip_percent: every
 * v11, v12.0, v12.1 and v12.2 payload, which takes the old path. Otherwise split needs internal
 * group mode, payment_plan 'split', payment_method 'card', a whole tip percent 0..30 (absent = 0)
 * and every line naming its person; `refused` is the field a 400 bad_request names.
 */
export function splitPlanOf(
  body: {
    payment_plan?: unknown;
    group_tip_percent?: unknown;
    payment_method?: unknown;
    items?: readonly GroupLineFields[];
    combos?: readonly GroupLineFields[];
  },
  internal: boolean,
): { plan: { tipPercent: number } | null } | { refused: string } {
  if (body.payment_plan == null && body.group_tip_percent == null) return { plan: null };
  if (!internal || body.payment_plan !== 'split') return { refused: 'payment_plan' };
  if (body.payment_method !== 'card') return { refused: 'payment_method' };
  const tip = body.group_tip_percent ?? 0;
  if (typeof tip !== 'number' || !Number.isInteger(tip) || tip < 0 || tip > GROUP_TIP_MAX_PERCENT) {
    return { refused: 'group_tip_percent' };
  }
  // Food with no person could not be split: the people's shares would miss it.
  if ([...(body.items ?? []), ...(body.combos ?? [])].some((l) => l?.group_participant_id == null)) {
    return { refused: 'group_participant_id' };
  }
  return { plan: { tipPercent: tip } };
}

/**
 * Each person's food in cents: their lines' totals (lineTotal, whole cents already) summed by
 * group_participant_id, in first-line order. The sum is the order subtotal in cents. A line with
 * no person throws (splitPlanOf refuses such a body first).
 */
export function foodCentsByParticipant(
  lines: readonly { group_participant_id?: string | null; lineTotal: number }[],
): Record<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) {
    if (!l.group_participant_id) throw new RangeError('participant_missing');
    out.set(l.group_participant_id, (out.get(l.group_participant_id) ?? 0) + roundHalfUp(Number(l.lineTotal) * 100));
  }
  return Object.fromEntries(out);
}

/** The split answer's `money`: the amounts written on the order row, in integer cents. */
export function orderMoneyCents(i: {
  total: number;
  tax: number;
  deliveryFee: number;
  serviceFee: number;
  tip: number;
  discount: number;
}): {
  total_cents: number;
  tax_cents: number;
  delivery_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  discount_cents: number;
} {
  const cents = (v: number) => roundHalfUp(Number(v) * 100);
  return {
    total_cents: cents(i.total),
    tax_cents: cents(i.tax),
    delivery_cents: cents(i.deliveryFee),
    service_fee_cents: cents(i.serviceFee),
    tip_cents: cents(i.tip),
    discount_cents: cents(i.discount),
  };
}

// ---------------------------------------------------------------------------------------------
// Orders billed to a company (place-order v12.5, docs/phase2/wave5-corporate.md section 8). The
// split itself is companyShare() in ./corporate-math.ts. Pinned by CORPORATE_PLAN_CASES.

/** What a company order never carries: the till's fields, a table's, other credits, a group's card holds. */
const CORPORATE_REFUSED_FIELDS = [
  'reward_id',
  'gift_card_code',
  'use_meal_credit',
  'table_id',
  'table_number',
  'session_id',
  'payment_plan',
] as const;

export interface CorporatePlan {
  kind: 'order' | 'group';
  accountId: string;
  /** null: the member's own department. */
  departmentId: string | null;
  /** Where a delivery goes; null on a pickup, which goes nowhere. */
  officeId: string | null;
}

/**
 * The company a body bills. `plan: null` when it names none: every payload before v12.5, which takes
 * the old path. A group order is billed as `kind: 'group'`, and only internal group mode may say so.
 * `refused` is the field a 400 corporate_field_refused names.
 */
export function corporatePlanOf(
  body: { corporate?: unknown; source?: unknown; channel?: unknown } & { [K in (typeof CORPORATE_REFUSED_FIELDS)[number]]?: unknown },
  internal: boolean,
): { plan: CorporatePlan | null } | { refused: string } {
  if (body.corporate == null) return { plan: null };
  if (typeof body.corporate !== 'object') return { refused: 'corporate' };
  const { account_id, department_id = null, office_id = null, kind = null } = body.corporate as Record<string, unknown>;
  if (!isUuid(account_id)) return { refused: 'account_id' };
  if (department_id !== null && !isUuid(department_id)) return { refused: 'department_id' };
  if (office_id !== null && !isUuid(office_id)) return { refused: 'office_id' };
  if (kind !== (internal ? 'group' : null)) return { refused: 'kind' };
  if (body.source === 'counter' || body.source === 'pos') return { refused: 'source' };
  if (body.channel !== 'pickup' && body.channel !== 'delivery') return { refused: 'channel' };
  const refused = CORPORATE_REFUSED_FIELDS.find((k) => body[k] != null);
  if (refused) return { refused };
  return {
    plan: {
      kind: internal ? 'group' : 'order',
      accountId: account_id,
      departmentId: department_id,
      officeId: body.channel === 'delivery' ? office_id : null,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Catering rules on a dish (place-order v12.4, docs/phase2/wave4-catering-meal-plans.md 3.3).
// menu_items.min_qty and lead_hours apply wherever the dish is sold.

/**
 * A diner's consolidated line against the dish's minimum quantity, then its lead time (an ASAP
 * order, serviceAtMs null, is wanted now). null = fine. Staff orders skip it: the caller's to decide.
 */
export function cateringLineRefusal(
  line: { item_id: string; quantity: number },
  item: { min_qty?: number | null; lead_hours?: number | null },
  serviceAtMs: number | null,
  nowMs: number,
):
  | { error: 'below_min_qty'; item_id: string; min_qty: number }
  | { error: 'needs_lead_time'; item_id: string; lead_hours: number }
  | null {
  const minQty = item.min_qty ?? 1;
  if (line.quantity < minQty) return { error: 'below_min_qty', item_id: line.item_id, min_qty: minQty };
  const leadHours = item.lead_hours ?? 0;
  if (leadHours > 0 && (serviceAtMs ?? nowMs) < nowMs + leadHours * 3_600_000) {
    return { error: 'needs_lead_time', item_id: line.item_id, lead_hours: leadHours };
  }
  return null;
}
