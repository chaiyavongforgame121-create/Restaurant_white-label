/**
 * Picking options on a menu item.
 *
 * The storefront's item sheet has always done this; the counter did not do it at all --
 * tapping a tile added the item at its base price and `place-order` was sent
 * `{ menu_item_id, quantity }` with no modifiers and no note. A cashier taking "no pickles,
 * extra cheese" over the counter had nowhere to put it, and the kitchen ticket came out
 * plain. These are the rules both surfaces now share, so a burger rung up at the till and
 * the same burger ordered from a phone cannot disagree about what is allowed or what it
 * costs.
 */

import { DEFAULT_UI_LOCALE, isUiLocale, type UiLocale } from '../i18n';
import { unitPrice4 } from './money';

/**
 * While its option is picked (in a visible group): `show` makes the target group visible, `limit`
 * caps the target's min/max (modifier_option_rules). The target may be a library group the dish
 * shows through its own copy (source_group_id).
 */
export interface OptionRule {
  target_group_id: string;
  effect: 'show' | 'limit';
  min_select: number | null;
  max_select: number | null;
}

export interface ModifierOption {
  id: string;
  name: string;
  /** Added to the item's base price. Negative is allowed (a discount for leaving something out). */
  price_delta: number;
  is_default: boolean;
  is_active: boolean;
  /** Units one line may take of this option (stepper). Absent = 1; always 1 in a single or size group. */
  max_quantity?: number;
  rules?: OptionRule[];
}

export interface ModifierGroup {
  id: string;
  name: string;
  min_select: number;
  max_select: number;
  is_required: boolean;
  selection_type: 'single' | 'multiple';
  display_order: number;
  options: ModifierOption[];
  /** A size group is shown first and is one required pick. Absent = 'options'. */
  kind?: 'options' | 'size';
  /** Units of the group's priced options that cost nothing, cheapest first. Absent = 0. */
  free_quantity?: number;
  /** The library group this one is a dish copy of, so rules aimed at the library group reach it. */
  source_group_id?: string | null;
}

/** A branch's option groups, normalized so a library group shown on 30 dishes is sent once. */
export interface ModifierTree {
  /** Linked groups of the branch by id; active options only, position order; rules only when present. */
  groups: Record<string, ModifierGroup>;
  /** Menu item id -> its group ids in link order. */
  links: Record<string, string[]>;
}

/**
 * What the caller chose, per group. Accepts a Set or an array so either store shape fits. In an
 * array a repeated id is one more unit (['egg', 'egg'] = 2 eggs); a Set holds one unit each.
 */
export type ModifierSelections = Record<string, ReadonlySet<string> | readonly string[]>;

/** One chosen option, flattened for the cart and for `place-order`. */
export interface SelectedModifier {
  group_id: string;
  group_name: string;
  option_id: string;
  option_name: string;
  /** The UNIT delta of one of this option; entryDelta() is what it adds to one dish. */
  price_delta: number;
  /** Units picked. Absent (lines saved before steppers) = 1. */
  quantity?: number;
  /** How many of those units the group's free picks cover. Absent = 0. */
  free_quantity?: number;
}

export type SelectionReason = 'below_min' | 'above_max' | 'over_max_quantity' | 'hidden_group';

/** The first rule a selection breaks: place-order's checkSelection refusal, by group. */
export interface SelectionProblem {
  group_id: string;
  option_id?: string;
  reason: SelectionReason;
}

const idsOf = (picked: ReadonlySet<string> | readonly string[] | undefined): string[] =>
  picked ? (Array.isArray(picked) ? [...picked] : [...(picked as ReadonlySet<string>)]) : [];

// ---------- The rule engine ----------
//
// Mirror of the modifier engine in supabase/functions/_shared/order-pricing.ts (activeGroups,
// checkSelection, priceSelection), which place-order judges and prices with; a Deno function
// cannot import this package, so the two are edited together. The shared case table
// (order-pricing.cases.ts) runs through both. Spec: docs/phase2/wave1-modifiers-v2.md section 3.

const isSize = (g: ModifierGroup) => g.kind === 'size';

/** A single or size group takes one unit of an option, whatever the option says. */
function maxQuantityOf(g: ModifierGroup, o: ModifierOption): number {
  return g.selection_type === 'single' || isSize(g) ? 1 : Math.max(1, o.max_quantity ?? 1);
}

/** Units per option of the group, from its selection. Ids the group does not offer are ignored. */
function unitsIn(g: ModifierGroup, selections: ModifierSelections): Map<string, number> {
  const offered = new Set(g.options.map((o) => o.id));
  const units = new Map<string, number>();
  for (const id of idsOf(selections[g.id])) {
    if (offered.has(id)) units.set(id, (units.get(id) ?? 0) + 1);
  }
  return units;
}

interface ActiveGroup {
  group: ModifierGroup;
  min: number;
  max: number;
  units: Map<string, number>;
}

/** Section 3.1-3.3: the visible groups (size first, then link order) with their effective limits. */
function resolveActive(groups: readonly ModifierGroup[], selections: ModifierSelections): ActiveGroup[] {
  const units = new Map(groups.map((g) => [g.id, unitsIn(g, selections)]));
  // Every rule on this dish, once per dish group its target resolves to; a target the dish does
  // not show is ignored, and so is a size group (a rule's target can be turned into one later).
  const rules: Array<{ from: ModifierGroup; optionId: string; rule: OptionRule; target: ModifierGroup }> = [];
  for (const from of groups) {
    for (const o of from.options) {
      for (const rule of o.rules ?? []) {
        for (const target of groups) {
          if (isSize(target)) continue;
          if (target.id === rule.target_group_id || target.source_group_id === rule.target_group_id) {
            rules.push({ from, optionId: o.id, rule, target });
          }
        }
      }
    }
  }
  const hidden = new Set(rules.filter((r) => r.rule.effect === 'show').map((r) => r.target.id));
  const picked = (r: (typeof rules)[number]) =>
    !hidden.has(r.from.id) && (units.get(r.from.id)?.get(r.optionId) ?? 0) >= 1;
  // Each pass can only reveal, so this ends; groups in a loop nothing outside reveals stay hidden.
  for (let changed = true; changed; ) {
    changed = false;
    for (const r of rules) {
      if (r.rule.effect === 'show' && hidden.has(r.target.id) && picked(r)) {
        hidden.delete(r.target.id);
        changed = true;
      }
    }
  }
  const visible = groups.filter((g) => !hidden.has(g.id));
  return [...visible.filter(isSize), ...visible.filter((g) => !isSize(g))].map((group) => {
    let min = group.min_select ?? 0;
    let max = group.max_select ?? 1;
    const limits = rules.filter((r) => r.rule.effect === 'limit' && r.target === group && picked(r));
    if (limits.length > 0) {
      for (const { rule } of limits) {
        max = Math.min(max, rule.max_select ?? max);
        min = Math.max(min, rule.min_select ?? 0);
      }
      min = Math.min(min, max);
    }
    return { group, min, max, units: units.get(group.id) ?? new Map<string, number>() };
  });
}

/** Section 3.4 over the visible groups. Hidden picks are ignored: clients never send them. */
function problemIn(active: readonly ActiveGroup[]): { problem: SelectionProblem; at: ActiveGroup } | null {
  for (const at of active) {
    const g = at.group;
    for (const o of g.options) {
      if ((at.units.get(o.id) ?? 0) > maxQuantityOf(g, o)) {
        return { problem: { group_id: g.id, option_id: o.id, reason: 'over_max_quantity' }, at };
      }
    }
    if ((g.selection_type === 'single' || isSize(g)) && at.units.size > 1) {
      return { problem: { group_id: g.id, reason: 'above_max' }, at };
    }
    let total = 0;
    for (const n of at.units.values()) total += n;
    if (g.is_required && total < at.min) return { problem: { group_id: g.id, reason: 'below_min' }, at };
    if (total > at.max) return { problem: { group_id: g.id, reason: 'above_max' }, at };
  }
  return null;
}

/**
 * Section 3.5: one entry per picked option, groups in active order, options in position order.
 * A group's free picks go to its cheapest priced units first (ties by position); a $0 or negative
 * option neither uses nor gets the allowance.
 */
function entriesOf(active: readonly ActiveGroup[]): Array<SelectedModifier & { quantity: number; free_quantity: number }> {
  const out: Array<SelectedModifier & { quantity: number; free_quantity: number }> = [];
  for (const { group: g, units } of active) {
    const picks = g.options
      .map((o, position) => ({ o, position, quantity: units.get(o.id) ?? 0, free: 0 }))
      .filter((p) => p.quantity > 0);
    let left = Math.max(0, g.free_quantity ?? 0);
    const paid = picks
      .filter((p) => p.o.price_delta > 0)
      .sort((a, b) => a.o.price_delta - b.o.price_delta || a.position - b.position);
    for (const p of paid) {
      p.free = Math.min(p.quantity, left);
      left -= p.free;
    }
    for (const p of picks) {
      out.push({
        group_id: g.id,
        group_name: g.name,
        option_id: p.o.id,
        option_name: p.o.name,
        price_delta: p.o.price_delta,
        quantity: p.quantity,
        free_quantity: p.free,
      });
    }
  }
  return out;
}

/**
 * The groups a dish shows for these picks, as the sheets render them: hidden groups left out, the
 * size group first, `min_select`/`max_select` replaced by the limits in force (choosing Large turns
 * "Pick 1" into "Pick 2"). Picks in hidden groups stay in the caller's state but count for nothing.
 */
export function activeGroups(groups: readonly ModifierGroup[], selections: ModifierSelections): ModifierGroup[] {
  return resolveActive(groups, selections).map(({ group, min, max }) =>
    group.min_select === min && group.max_select === max ? group : { ...group, min_select: min, max_select: max },
  );
}

/** The first rule the picks break (place-order's checkSelection), or null when they are good to order. */
export function selectionProblem(
  groups: readonly ModifierGroup[],
  selections: ModifierSelections,
): SelectionProblem | null {
  return problemIn(resolveActive(groups, selections))?.problem ?? null;
}

/** A dish's groups from the branch tree, in link order. No tree (its read failed) = no groups. */
export function dishGroups(tree: ModifierTree | null | undefined, itemId: string): ModifierGroup[] {
  if (!tree) return [];
  return (tree.links[itemId] ?? []).map((id) => tree.groups[id]).filter((g): g is ModifierGroup => !!g);
}

/** What one entry adds to one dish: its unit delta times the units that are not free. */
export function entryDelta(m: Pick<SelectedModifier, 'price_delta' | 'quantity' | 'free_quantity'>): number {
  return unitPrice4((Number(m.price_delta) || 0) * ((m.quantity ?? 1) - (m.free_quantity ?? 0)));
}

/** An entry as a cart, a till or a ticket shows it: "Ranch", or "Ranch ×3" for more than one. */
export function entryLabel(m: Pick<SelectedModifier, 'option_name' | 'quantity'>): string {
  const q = m.quantity ?? 1;
  return q > 1 ? `${m.option_name} ×${q}` : m.option_name;
}

/**
 * The options a group starts with.
 *
 * Capped at max_select because a group misconfigured with three defaults and max_select 1
 * would otherwise open already invalid, with the diner unable to tell what to un-pick.
 */
export function defaultSelections(groups: readonly ModifierGroup[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const g of groups) {
    out[g.id] = g.options
      .filter((o) => o.is_default && o.is_active)
      .slice(0, Math.max(0, g.max_select))
      .map((o) => o.id);
  }
  return out;
}

/** What the chosen options add to the unit price: units in visible groups, less the free ones. */
export function modifierDelta(
  groups: readonly ModifierGroup[],
  selections: ModifierSelections,
): number {
  let sum = 0;
  for (const e of entriesOf(resolveActive(groups, selections))) sum += entryDelta(e);
  // No float dust: three -0.33 deltas must not leave a fraction of a penny behind.
  return unitPrice4(sum);
}

interface SelectionCopy {
  atLeast: (count: number, group: string) => string;
  atMost: (count: number, group: string) => string;
}

// The group name is the merchant's own words and goes in untranslated.
const SELECTION_COPY: Record<UiLocale, SelectionCopy> = {
  en: {
    atLeast: (n, group) => `Pick at least ${n} option${n === 1 ? '' : 's'} for ${group}`,
    atMost: (n, group) => `Pick at most ${n} option${n === 1 ? '' : 's'} for ${group}`,
  },
  es: {
    atLeast: (n, group) => `Elige al menos ${n} ${n === 1 ? 'opción' : 'opciones'} para ${group}`,
    atMost: (n, group) => `Elige como máximo ${n} ${n === 1 ? 'opción' : 'opciones'} para ${group}`,
  },
  vi: {
    atLeast: (n, group) => `Chọn ít nhất ${n} tùy chọn cho ${group}`,
    atMost: (n, group) => `Chọn tối đa ${n} tùy chọn cho ${group}`,
  },
  th: {
    atLeast: (n, group) => `เลือกอย่างน้อย ${n} ตัวเลือกสำหรับ ${group}`,
    atMost: (n, group) => `เลือกได้ไม่เกิน ${n} ตัวเลือกสำหรับ ${group}`,
  },
};

/**
 * The first rule the selection breaks (selectionProblem, counting units against the limits in
 * force), phrased for whoever is looking at the screen in `locale` (English when omitted), or null
 * when it is good to add.
 */
export function validateSelections(
  groups: readonly ModifierGroup[],
  selections: ModifierSelections,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): string | null {
  const copy = SELECTION_COPY[isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE];
  const found = problemIn(resolveActive(groups, selections));
  if (!found) return null;
  const { problem, at } = found;
  if (problem.reason === 'below_min') return copy.atLeast(at.min, at.group.name);
  if (problem.reason === 'over_max_quantity') {
    const opt = at.group.options.find((o) => o.id === problem.option_id);
    if (opt) return copy.atMost(maxQuantityOf(at.group, opt), opt.name);
  }
  return copy.atMost(at.max, at.group.name);
}

/**
 * The chosen options of the visible groups, one entry per option with its units and free units,
 * ready for the cart or for `place-order`. Groups in active order, options in position order.
 */
export function flattenSelections(
  groups: readonly ModifierGroup[],
  selections: ModifierSelections,
): SelectedModifier[] {
  return entriesOf(resolveActive(groups, selections));
}

/**
 * Tap one option and get that group's new selection back.
 *
 * A single-select group swaps; a multi-select group stops accepting at max_select rather
 * than silently dropping the oldest pick, because on a till the cashier needs to see that
 * the tap did nothing and why. Un-picking an option removes all of its units. Pass the active
 * group (activeGroups), so the limit is the one in force.
 */
export function toggleOption(
  group: ModifierGroup,
  selections: ModifierSelections,
  optionId: string,
): string[] {
  const current = idsOf(selections[group.id]);
  // Un-picking drops that option only: a limit rule can leave two picks under a max of 1 (Large ->
  // Small), and the diner un-picks one to fix it.
  if (current.includes(optionId)) return current.filter((id) => id !== optionId);
  if (group.selection_type === 'single' || group.max_select === 1) return [optionId];
  if (current.length >= group.max_select) return current;
  return [...current, optionId];
}

/**
 * One more (`1`) or one fewer (`-1`) unit of an option, as a stepper taps it. Stops at the
 * option's max_quantity and at the group's max (pass the active group), handing the selection
 * back unchanged like toggleOption at its limit.
 */
export function stepOption(
  group: ModifierGroup,
  selections: ModifierSelections,
  optionId: string,
  step: 1 | -1,
): string[] {
  const current = idsOf(selections[group.id]);
  if (step < 0) {
    const at = current.lastIndexOf(optionId);
    return at < 0 ? current : [...current.slice(0, at), ...current.slice(at + 1)];
  }
  const opt = group.options.find((o) => o.id === optionId);
  if (!opt) return current;
  const units = current.filter((id) => id === optionId).length;
  if (units >= maxQuantityOf(group, opt) || current.length >= group.max_select) return current;
  return [...current, optionId];
}

/**
 * A line's kitchen note as lines are compared, and as place-order stores it: trimmed, and absent
 * when nothing is left. No note, '' and '   ' are the same note, so they are the same line.
 */
export function normalizeLineNotes(notes: unknown): string | undefined {
  if (typeof notes !== 'string') return undefined;
  const trimmed = notes.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * The chosen option ids with repeats dropped, in the order they were first chosen. An option is
 * either on the dish or not -- every sheet picks from a set -- so a repeat can only come from a
 * client bug, and counting it twice would bill one fried egg as two.
 */
export function distinctOptionIds(ids: readonly string[] | null | undefined): string[] {
  return [...new Set(ids ?? [])];
}

/**
 * lineSignature from the option ids alone, which is all place-order is sent. Option order does
 * not matter and neither does a repeated option.
 */
export function optionLineSignature(
  menuItemId: string,
  optionIds: readonly string[] | null | undefined,
  notes?: unknown,
): string {
  const opts = distinctOptionIds(optionIds).sort().join(',');
  return `${menuItemId}|${opts}|${normalizeLineNotes(notes) ?? ''}`;
}

/**
 * A stable key for "the same item configured the same way".
 *
 * The till merged cart lines on menu item id alone. Once options exist that is wrong: two
 * burgers ordered with different modifiers are two different things, and merging them
 * silently rewrites one customer's order into another's. One unit of an option keys as its id,
 * so keys stored before steppers stay valid; more units key as `id*q` ("Egg ×2" is other food).
 * A repeated option counts once (its first entry). place-order's consolidateLines keys the same.
 */
export function lineSignature(
  menuItemId: string,
  modifiers: readonly (Pick<SelectedModifier, 'option_id'> & { quantity?: number })[],
  notes?: string | null,
): string {
  const quantities = new Map<string, number>();
  for (const m of modifiers) if (!quantities.has(m.option_id)) quantities.set(m.option_id, m.quantity ?? 1);
  const tokens = [...quantities].map(([id, q]) => (q === 1 ? id : `${id}*${q}`));
  return `${menuItemId}|${tokens.sort().join(',')}|${normalizeLineNotes(notes) ?? ''}`;
}

/**
 * The most of one selection an order can hold. place-order refuses a line above it (400
 * invalid_quantity), both as sent and once identical lines are folded into one, and every
 * quantity stepper stops here. Carts that merge an add into the line already there hold their
 * lines to it too: a merge past it used to build a line the order was then refused for, when the
 * same units on two lines had been accepted.
 */
export const MAX_LINE_QUANTITY = 99;

/** The same key for a combo line, which has no options: the combo and its note. */
export function comboLineSignature(comboId: string, notes?: unknown): string {
  return `combo:${comboId}|${normalizeLineNotes(notes) ?? ''}`;
}

/**
 * Lines that share a key folded into one, its quantity the sum of theirs. The first line of each
 * key keeps its place and everything else about it; the later ones only add to its count.
 *
 * Returns the input array itself when nothing was folded, so a store can tell "no change".
 */
export function mergeIdenticalLines<T extends { quantity: number }>(
  lines: readonly T[],
  keyOf: (line: T) => string,
): T[] {
  const out: T[] = [];
  const indexOf = new Map<string, number>();
  let folded = false;
  for (const line of lines) {
    const key = keyOf(line);
    const at = indexOf.get(key);
    const first = at === undefined ? undefined : out[at];
    if (at === undefined || first === undefined) {
      indexOf.set(key, out.length);
      out.push(line);
      continue;
    }
    out[at] = { ...first, quantity: first.quantity + line.quantity };
    folded = true;
  }
  return folded ? out : (lines as T[]);
}

/** One option with its units, as place-order v12 is sent it. */
export interface ModifierSelectionInput {
  option_id: string;
  quantity: number;
}

/** A dish line as place-order is sent it. */
export interface OrderItemLineInput {
  menu_item_id: string;
  quantity: number;
  notes?: string | null;
  /** Legacy: each id is one unit. Ignored when modifier_selections is present. */
  modifier_option_ids?: readonly string[] | null;
  modifier_selections?: readonly ModifierSelectionInput[] | null;
}

/** A dish line once consolidated: distinct ids always, units when the line was sent them. */
export interface ConsolidatedItemLine {
  menu_item_id: string;
  quantity: number;
  notes?: string;
  modifier_option_ids: string[];
  modifier_selections?: ModifierSelectionInput[];
}

/** A combo line as place-order is sent it. */
export interface OrderComboLineInput {
  combo_id: string;
  quantity: number;
  notes?: string | null;
}

/**
 * The lines place-order bills: each selection once, however many times it was added.
 *
 * The same dish with the same options and the same note is one line on the bill, with the
 * quantities added up: SET A tapped from the Happy Hour strip and again from the menu is "8 x SET
 * A", not two SET A lines. Different options stay different lines, because they are different
 * food at a different price. Each note comes back trimmed (absent when blank) and each dish line's
 * options without repeats; the first line of a selection keeps its place.
 *
 * Mirrored by hand as consolidateLines() in supabase/functions/_shared/order-pricing.ts, which
 * cannot import this package; edit the two together. Quantities are not checked here: place-order
 * holds each incoming line, and then each consolidated one, to 1..99.
 *
 * A line sent with modifier_selections (option units) keys on them and comes back with them and
 * the distinct ids, so a server of either version reads it; a line sent with ids alone keys the
 * same as one unit each, so lines from old and new clients still fold together.
 */
export function consolidateOrderLines(
  items: readonly OrderItemLineInput[],
  combos: readonly OrderComboLineInput[] = [],
): {
  items: ConsolidatedItemLine[];
  combos: Array<{ combo_id: string; quantity: number; notes?: string }>;
} {
  return {
    items: mergeIdenticalLines(
      items.map((l): ConsolidatedItemLine => {
        const base = { menu_item_id: l.menu_item_id, quantity: l.quantity, notes: normalizeLineNotes(l.notes) };
        if (!l.modifier_selections) {
          return { ...base, modifier_option_ids: distinctOptionIds(l.modifier_option_ids) };
        }
        // A repeated option keeps its first entry, as the ids keep their first.
        const modifier_selections: ModifierSelectionInput[] = [];
        for (const s of l.modifier_selections) {
          if (!modifier_selections.some((m) => m.option_id === s.option_id)) {
            modifier_selections.push({ option_id: s.option_id, quantity: s.quantity });
          }
        }
        return { ...base, modifier_option_ids: modifier_selections.map((s) => s.option_id), modifier_selections };
      }),
      (l) =>
        lineSignature(
          l.menu_item_id,
          l.modifier_selections ?? l.modifier_option_ids.map((option_id) => ({ option_id })),
          l.notes,
        ),
    ),
    combos: mergeIdenticalLines(
      combos.map((c) => ({ combo_id: c.combo_id, quantity: c.quantity, notes: normalizeLineNotes(c.notes) })),
      (c) => comboLineSignature(c.combo_id, c.notes),
    ),
  };
}
