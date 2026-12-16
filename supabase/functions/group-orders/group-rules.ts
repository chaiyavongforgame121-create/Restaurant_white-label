// group-orders' rules with no I/O (docs/phase2/wave2-group-ordering.md §7.3): which dishes a round
// offers, a person's picks checked and priced exactly as place-order prices them, the budget
// pre-check and the internal place-order body a locked round is sent as.
//
// Imports only ../_shared/order-pricing.ts, so a pick is priced by the same engine place-order bills
// with. Pinned by ./group-rules.test.ts (Deno) and packages/shared/src/utils/group-rules-edge.test.ts
// (Vitest). Through the Management API / MCP, deploy it with index.ts and ../_shared/order-pricing.ts.

import {
  checkSelection,
  type CoreGroup,
  isUuid,
  lineNotes,
  lineTotal,
  type OptionSelection,
  type PricedPick,
  picksOf,
  priceSelection,
  selectionDelta,
  sumMoney,
  unitPrice4,
  // @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
} from '../_shared/order-pricing.ts';

/** A round's menu limit. All three null: the whole menu. */
export interface RoundLimits {
  allowed_item_ids: string[] | null;
  allowed_combo_ids: string[] | null;
  allowed_category_ids: string[] | null;
}

/**
 * The one menu-limit rule (§3.2): no limit when all three lists are null; otherwise a dish is
 * allowed when its id or its category is listed, a combo when its id is. A null list then counts as
 * empty, so "Party Set only" is the combo's id alone.
 */
export function allowedOnRound(
  line: { menu_item_id?: string; combo_id?: string; category_id?: string | null },
  r: RoundLimits,
): boolean {
  if (r.allowed_item_ids == null && r.allowed_combo_ids == null && r.allowed_category_ids == null) return true;
  if (line.combo_id) return (r.allowed_combo_ids ?? []).includes(line.combo_id);
  if (!line.menu_item_id) return false;
  return (r.allowed_item_ids ?? []).includes(line.menu_item_id) ||
    (line.category_id != null && (r.allowed_category_ids ?? []).includes(line.category_id));
}

/** One pick as a browser sends it. */
export interface GroupLineIn {
  menu_item_id?: string;
  combo_id?: string;
  quantity: number;
  notes?: string;
  modifier_selections?: unknown;
}

export type GroupLineRefusal = {
  error: 'item_unavailable' | 'not_on_group_menu' | 'modifier_selection_invalid' | 'bad_request' | 'too_many_lines';
  item_id?: string;
  [k: string]: unknown;
};

/** A menu_items row as index.ts reads it. */
export interface MenuItemRow {
  id: string;
  branch_id: string;
  name: string;
  price: number | string;
  is_active: boolean;
  category_id: string | null;
  available_channels: string[] | null;
  out_of_stock: boolean | null;
  sold_out_until: string | null;
}

/** A combo_sets row as index.ts reads it. */
export interface ComboRow {
  id: string;
  branch_id: string;
  name: string;
  total_price: number | string;
  is_active: boolean;
  archived_at: string | null;
}

/** What a round's picks are checked against: the branch's rows the lines name. */
export interface MenuLookup {
  branchId: string;
  items: ReadonlyMap<string, MenuItemRow>;
  combos: ReadonlyMap<string, ComboRow>;
  /** The dish's option groups, from coreGroupsOf (the builder place-order uses). */
  groupsOf(menuItemId: string): readonly CoreGroup[];
}

/** A line as save_group_lines stores it (group_order_lines). */
export interface PricedGroupLine {
  menu_item_id: string | null;
  combo_id: string | null;
  item_name: string;
  quantity: number;
  /** The place-order v12 wire shape; [] for a combo. */
  modifier_selections: OptionSelection[];
  /** Priced picks, the order_items.modifiers shape. */
  modifiers: PricedPick[];
  notes: string | null;
  unit_price: number;
  line_total: number;
}

/** Most lines one person has in one round (save_group_lines says the same). */
export const MAX_GROUP_LINES = 30;
/** One line's quantity, as place-order allows. */
export const MAX_GROUP_LINE_QUANTITY = 99;
/** group_order_lines.notes. */
export const MAX_GROUP_LINE_NOTES = 200;

/**
 * The shape of a request's lines, before anything is read: an array of at most 30 objects, each
 * naming exactly one dish or combo by uuid, a whole quantity 1..99, a note of at most 200
 * characters, and valid option picks (a combo carries none). index.ts calls it before the menu
 * read, so a bad request costs no query; priceGroupLines calls it again.
 */
export function checkGroupLines(raw: unknown): { ok: true; lines: GroupLineIn[] } | { ok: false; refusal: GroupLineRefusal } {
  if (!Array.isArray(raw)) return { ok: false, refusal: { error: 'bad_request', field: 'lines' } };
  if (raw.length > MAX_GROUP_LINES) return { ok: false, refusal: { error: 'too_many_lines', limit: MAX_GROUP_LINES } };
  for (const l of raw) {
    if (typeof l !== 'object' || l === null || Array.isArray(l)) return { ok: false, refusal: { error: 'bad_request', field: 'lines' } };
    const line = l as Record<string, unknown>;
    const dish = line.menu_item_id != null;
    const combo = line.combo_id != null;
    const id = dish ? line.menu_item_id : line.combo_id;
    if (dish === combo || !isUuid(id)) return { ok: false, refusal: { error: 'bad_request', field: 'item' } };
    const q = line.quantity;
    if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > MAX_GROUP_LINE_QUANTITY) {
      return { ok: false, refusal: { error: 'bad_request', field: 'quantity', item_id: id } };
    }
    if (line.notes != null && (typeof line.notes !== 'string' || [...line.notes.trim()].length > MAX_GROUP_LINE_NOTES)) {
      return { ok: false, refusal: { error: 'bad_request', field: 'notes', item_id: id } };
    }
    const picks = picksOf({ modifier_selections: line.modifier_selections ?? [] });
    if (picks === 'invalid' || (combo && picks.size > 0)) {
      return { ok: false, refusal: { error: 'bad_request', field: 'modifier_selections', item_id: id } };
    }
  }
  return { ok: true, lines: raw as GroupLineIn[] };
}

/** On sale for this channel right now: place-order's dish rules plus the dish's channel list. */
function dishUnavailable(it: MenuItemRow | undefined, branchId: string, channel: string, now: Date): boolean {
  if (!it || it.branch_id !== branchId || !it.is_active || it.out_of_stock) return true;
  if (it.available_channels && it.available_channels.length > 0 && !it.available_channels.includes(channel)) return true;
  return !!it.sold_out_until && new Date(it.sold_out_until).getTime() > now.getTime();
}

/**
 * Validates and prices one person's lines with order-pricing.ts (picksOf, checkSelection,
 * priceSelection, unitPrice4, lineTotal): the same unit, the same free option units and the same
 * cent as place-order. First refusal wins, in line order. Prices are list prices: place-order
 * re-prices at submit (truth); budgets are checked on these snapshots.
 */
export function priceGroupLines(
  lines: GroupLineIn[],
  menu: MenuLookup,
  channel: 'pickup' | 'delivery',
  limits: RoundLimits,
  now: Date,
): { ok: true; lines: PricedGroupLine[]; total: number } | { ok: false; refusal: GroupLineRefusal } {
  const shape = checkGroupLines(lines);
  if (!shape.ok) return shape;
  const out: PricedGroupLine[] = [];
  for (const line of shape.lines) {
    const notes = lineNotes(line.notes) ?? null;
    if (line.combo_id != null) {
      const c = menu.combos.get(line.combo_id);
      if (!c || c.branch_id !== menu.branchId || !c.is_active || c.archived_at) {
        return { ok: false, refusal: { error: 'item_unavailable', item_id: line.combo_id } };
      }
      if (!allowedOnRound({ combo_id: c.id }, limits)) {
        return { ok: false, refusal: { error: 'not_on_group_menu', item_id: c.id } };
      }
      const unit = unitPrice4(Number(c.total_price));
      out.push({
        menu_item_id: null,
        combo_id: c.id,
        item_name: c.name,
        quantity: line.quantity,
        modifier_selections: [],
        modifiers: [],
        notes,
        unit_price: unit,
        line_total: lineTotal(unit, 0, line.quantity),
      });
      continue;
    }
    const id = line.menu_item_id!;
    const it = menu.items.get(id);
    if (dishUnavailable(it, menu.branchId, channel, now)) return { ok: false, refusal: { error: 'item_unavailable', item_id: id } };
    if (!allowedOnRound({ menu_item_id: id, category_id: it!.category_id }, limits)) {
      return { ok: false, refusal: { error: 'not_on_group_menu', item_id: id } };
    }
    const picks = picksOf({ modifier_selections: line.modifier_selections ?? [] }) as ReadonlyMap<string, number>;
    const groups = menu.groupsOf(id);
    // checkSelection leaves picks on no group of the dish to the caller (place-order's optionNotOnItem).
    const offered = new Set(groups.flatMap((g) => g.options.map((o) => o.id)));
    const stray = [...picks.keys()].find((optionId) => !offered.has(optionId));
    if (stray) {
      return { ok: false, refusal: { error: 'modifier_selection_invalid', item_id: id, option_id: stray, reason: 'not_on_item' } };
    }
    const refusal = checkSelection(groups, picks);
    if (refusal) return { ok: false, refusal: { error: 'modifier_selection_invalid', item_id: id, ...refusal } };
    const entries = priceSelection(groups, picks);
    const unit = unitPrice4(Number(it!.price));
    out.push({
      menu_item_id: id,
      combo_id: null,
      item_name: it!.name,
      quantity: line.quantity,
      modifier_selections: [...picks].map(([option_id, quantity]) => ({ option_id, quantity })),
      modifiers: entries,
      notes,
      unit_price: unit,
      line_total: lineTotal(unit, selectionDelta(entries), line.quantity),
    });
  }
  return { ok: true, lines: out, total: sumMoney(out.map((l) => l.line_total)) };
}

/** The per-person budget pre-check (save_group_lines checks again under the round's lock). Compared in cents. */
export function budgetRefusal(total: number, perPerson: number | null): { error: 'over_budget'; limit: number; total: number } | null {
  if (perPerson == null) return null;
  return Math.round(total * 100) > Math.round(Number(perPerson) * 100) ? { error: 'over_budget', limit: Number(perPerson), total } : null;
}

/** Portions, as place-order counts them for groupPrepMinutes: every line's quantity, combos included. */
export function portionsOf(lines: { quantity: number }[]): number {
  return lines.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
}

/** claim_group_round_submit's answer when it is ready (§4.5). */
export interface SubmitClaim {
  state: 'ready';
  payment_method: 'cash' | 'card' | 'transfer';
  min_order: number | string | null;
  round: { id: string; service_at: string };
  group: {
    id: string;
    branch_id: string;
    channel: 'pickup' | 'delivery';
    saved_address_id: string | null;
    organizer_user_id: string;
    organizer_name: string;
    contact_phone: string;
    notes: string | null;
  };
  lines: Array<{
    menu_item_id: string | null;
    combo_id: string | null;
    quantity: number;
    modifier_selections: unknown;
    notes: string | null;
    participant_id: string;
    display_name: string;
    line_total: number | string;
  }>;
}

/** A name as order_items.recipient_name keeps it: trimmed, at most 60 characters (code points). */
const recipientName = (name: string) => [...String(name ?? '').trim()].slice(0, 60).join('') || undefined;

/**
 * The internal place-order body (§7.3): the Organizer is the diner (their own customer record and
 * phone), the round's time is the order's, dishes and combos split, every line tagged with its
 * person. The pickup person is not sent as customer_name (place-order would write it onto the
 * Organizer's record); the ticket shows it from the group. No promo, reward, gift card or tip.
 */
export function placeOrderBody(claim: SubmitClaim): Record<string, unknown> {
  const g = claim.group;
  const dishes = claim.lines.filter((l) => l.menu_item_id != null);
  const combos = claim.lines.filter((l) => l.menu_item_id == null && l.combo_id != null);
  return {
    branch_id: g.branch_id,
    channel: g.channel,
    source: 'web',
    customer_name: String(g.organizer_name ?? '').trim(),
    customer_phone: g.contact_phone,
    ...(g.channel === 'delivery' && g.saved_address_id ? { saved_address_id: g.saved_address_id } : {}),
    ...(lineNotes(g.notes) ? { customer_notes: lineNotes(g.notes) } : {}),
    payment_method: claim.payment_method,
    scheduled_for: claim.round.service_at,
    items: dishes.map((l) => ({
      menu_item_id: l.menu_item_id,
      quantity: Number(l.quantity),
      notes: lineNotes(l.notes),
      modifier_selections: Array.isArray(l.modifier_selections) ? l.modifier_selections : [],
      group_participant_id: l.participant_id,
      recipient_name: recipientName(l.display_name),
    })),
    combos: combos.map((l) => ({
      combo_id: l.combo_id,
      quantity: Number(l.quantity),
      notes: lineNotes(l.notes),
      group_participant_id: l.participant_id,
      recipient_name: recipientName(l.display_name),
    })),
    group_order_id: g.id,
    group_round_id: claim.round.id,
    acting_user_id: g.organizer_user_id,
  };
}
