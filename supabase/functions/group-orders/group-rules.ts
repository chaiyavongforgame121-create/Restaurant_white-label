// group-orders' rules with no I/O (docs/phase2/wave2-group-ordering.md §7.3, wave2-money-core.md
// §19.3): which dishes a round offers, a person's picks checked and priced exactly as place-order
// prices them, the budget pre-check, the internal place-order body a locked round is sent as, and the
// card-pay rules (a person's estimated share, the hold step, the guarantee size, the split at submit).
//
// Imports ../_shared/order-pricing.ts (a pick is priced by the same engine place-order bills with),
// ../_shared/money-split.ts and ../_shared/payment-policy.ts. Pinned by ./group-rules.test.ts (Deno)
// and packages/shared/src/utils/group-rules-edge.test.ts (Vitest). Deploy list: see index.ts.

import {
  cardServiceFeeOf,
  checkSelection,
  type CoreGroup,
  isUuid,
  lineNotes,
  lineTotal,
  type OptionSelection,
  type PricedPick,
  picksOf,
  priceSelection,
  roundHalfUp,
  selectionDelta,
  sumMoney,
  taxOf,
  unitPrice4,
  // @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
} from '../_shared/order-pricing.ts';
import {
  type Owed,
  payerAmounts,
  type PayMode,
  splitOrderCharges,
  STRIPE_MIN_CHARGE_CENTS,
  // @ts-ignore TS5097: as above.
} from '../_shared/money-split.ts';
// @ts-ignore TS5097: as above.
import { guaranteeHoldCents, type Hold, type ParticipantPayState } from '../_shared/payment-policy.ts';

/** A round's menu limit. All three null: the whole menu. */
export interface RoundLimits {
  allowed_item_ids: string[] | null;
  allowed_combo_ids: string[] | null;
  allowed_category_ids: string[] | null;
}

/** When a round's picks close and its food is due, as the database writes them. */
export interface RoundTimes {
  cutoff_at: string;
  service_at: string;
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
  min_qty: number;
  lead_hours: number;
  menu_categories: { menu_scope: string } | null;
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
 * Whether a round can carry this dish at all. Its order goes out at the cutoff as a diner's, where
 * place-order holds each person's line to the dish and one refusal fails the whole round. So a dish
 * with a minimum is never offered, one with a lead time only when the food is due at least that long
 * after the cutoff, and a Catering-only one never. The storefront's group menu hides the same dishes
 * (apps/web/src/lib/group-api.ts roundMenu).
 */
export function fitsRound(it: Pick<MenuItemRow, 'min_qty' | 'lead_hours' | 'menu_categories'>, r: RoundTimes): boolean {
  if (it.menu_categories?.menu_scope === 'catering' || it.min_qty > 1) return false;
  return Date.parse(r.service_at) - Date.parse(r.cutoff_at) >= it.lead_hours * 3_600_000;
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
  round: RoundLimits & RoundTimes,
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
      if (!allowedOnRound({ combo_id: c.id }, round)) {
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
    if (!allowedOnRound({ menu_item_id: id, category_id: it!.category_id }, round) || !fitsRound(it!, round)) {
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
    /** The company that pays for the whole group; null or absent: its people do. */
    corporate_account_id?: string | null;
    corporate_department_id?: string | null;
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
 * A card claim (money §19.3) adds payment_plan 'split' and the group tip (place-order v12.3). A company's
 * group adds `corporate` (v12.5), which is billed the whole total.
 */
export function placeOrderBody(claim: SubmitClaim, split?: { tipPercent: number }): Record<string, unknown> {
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
    ...(split && claim.payment_method === 'card' ? { payment_plan: 'split', group_tip_percent: split.tipPercent } : {}),
    ...(g.corporate_account_id
      ? { corporate: { account_id: g.corporate_account_id, department_id: g.corporate_department_id ?? null, kind: 'group' } }
      : {}),
  };
}

/** place-order's refusal as the round keeps it (submit_error): `code`, or `code:<dish or combo id>`. */
export function submitCode(status: number, answer: Record<string, unknown>): string {
  if (typeof answer.error !== 'string') return `http_${status}`;
  // The company switch, turned off since the group was made: without its name it reads as group ordering being off.
  if (answer.error === 'feature_not_entitled' && answer.feature === 'corporate') return 'corporate_off';
  const target = answer.item_id ?? answer.combo_id;
  return typeof target === 'string' ? `${answer.error}:${target}` : answer.error;
}

/**
 * Why a placed order did not finish its round, from finish_group_round_submit's answer; null when the order
 * stands: sent, already being cooked, or the call was lost (the next claim finds the order).
 */
export function finishFailure(state: string | null): string | null {
  return state === null || state === 'submitted' || state === 'already_in_kitchen' ? null : state;
}

// ---------------------------------------------------------------------------------------------
// Card pay (money §19.3). Integer cents throughout.

/** A group's pay rules, from group_orders. capCents: host_covers_per_person's cap (budget_per_person). */
export interface PayPolicy {
  mode: 'pay_at_pickup' | PayMode;
  tipPercent: number;
  hostCoversShared: boolean;
  capCents: number | null;
}

/** group_orders' pay columns as the database gives them (numeric may come as text). */
export function payPolicyOf(g: {
  pay_mode: PayPolicy['mode'];
  tip_percent: number | string | null;
  host_covers_shared: boolean | null;
  budget_per_person: number | string | null;
}): PayPolicy {
  return {
    mode: g.pay_mode,
    tipPercent: Number(g.tip_percent ?? 0),
    hostCoversShared: g.host_covers_shared === true,
    capCents: g.budget_per_person == null ? null : roundHalfUp(Number(g.budget_per_person) * 100),
  };
}

/** private.group_settings' max_people: branches.settings.group_max_people, a number rounded into 2..100, else 100. */
export function groupMaxPeople(settings: Record<string, unknown> | null | undefined): number {
  const v = settings?.group_max_people;
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(2, roundHalfUp(v))) : 100;
}

/**
 * Pre-lock estimate of one person's owed cents: food, tax at branches.sales_tax_rate, card service fee %,
 * group tip. Delivery is left out of a Participant's estimate (shared and small; over_hold moves any
 * excess to the Host). Tax and fee are place-order's own formulas (taxOf, cardServiceFeeOf) on the
 * round's food. 0 for pay_at_pickup and for anyone the Host covers in full.
 */
export function estimateOwedCents(i: {
  meId: string;
  hostId: string;
  foodCents: Record<string, number>;
  taxRate: number;
  serviceFeePercent: number;
  policy: PayPolicy;
}): number {
  const mode = i.policy.mode;
  if (mode === 'pay_at_pickup') return 0;
  const ids = [...new Set([...Object.keys(i.foodCents), i.hostId, i.meId])];
  const people = ids.map((id) => ({ id, foodCents: i.foodCents[id] ?? 0 }));
  const food = people.reduce((a, p) => a + p.foodCents, 0) / 100;
  const split = splitOrderCharges({
    people,
    hostId: i.hostId,
    discountCents: 0,
    taxCents: roundHalfUp(taxOf({ subtotal: food, loyaltyOff: 0, promoOff: 0, staffDiscount: 0, taxRate: i.taxRate }).tax * 100),
    deliveryCents: 0,
    serviceFeeCents: roundHalfUp(cardServiceFeeOf(food, 0, i.serviceFeePercent, true) * 100),
    tipPercent: i.policy.tipPercent,
    hostCoversShared: i.policy.hostCoversShared,
  });
  const owed = payerAmounts({ shares: split.shares, hostId: i.hostId, mode, capCents: i.policy.capCents ?? 0 });
  return owed.find((o) => o.participantId === i.meId)?.cents ?? 0;
}

/**
 * The Host's guarantee (§19.3): host modes size it on the budget, budget_total or budget_per_person ×
 * max_people, with the estimate of a full-budget order the Host pays alone; each_pays (and a host mode
 * with no budget) on the Organizer's own estimate. guaranteeHoldCents has the floors.
 */
export function guaranteeSizeCents(i: {
  policy: PayPolicy;
  hostId: string;
  foodCents: Record<string, number>;
  taxRate: number;
  serviceFeePercent: number;
  budgetPerPerson: number | string | null;
  budgetTotal: number | string | null;
  maxPeople: number;
}): number {
  const mode = i.policy.mode;
  if (mode === 'pay_at_pickup') throw new RangeError('pay_mode_invalid');
  const budgetCents = mode === 'each_pays'
    ? null
    : i.budgetTotal != null
    ? roundHalfUp(Number(i.budgetTotal) * 100)
    : i.budgetPerPerson != null
    ? roundHalfUp(Number(i.budgetPerPerson) * 100) * i.maxPeople
    : null;
  const base = { meId: i.hostId, hostId: i.hostId, taxRate: i.taxRate, serviceFeePercent: i.serviceFeePercent };
  const hostEstimateCents = budgetCents == null
    ? estimateOwedCents({ ...base, foodCents: i.foodCents, policy: i.policy })
    : estimateOwedCents({ ...base, foodCents: { [i.hostId]: budgetCents }, policy: { ...i.policy, mode: 'host_pays_all' } });
  return guaranteeHoldCents({ mode, budgetCents, hostEstimateCents });
}

export type HoldStep = { kind: 'none' | 'create' | 'replace' | 'release' | 'refund' | 'keep' } | { kind: 'update'; cents: number };

/**
 * What a new owed amount does to a person's newest pre-lock row (§19.3 decision table). Owed under 50
 * cents: release a live row, refund an early capture, nothing otherwise. A guarantee passes its new
 * size as the owed amount (its row's amount is the whole hold).
 */
export function holdStep(
  state: ParticipantPayState,
  row: { amountCents: number; authorizedCents: number | null } | null,
  newOwedCents: number,
): HoldStep {
  const small = newOwedCents < STRIPE_MIN_CHARGE_CENTS;
  switch (state) {
    case 'captured_early':
      return { kind: small ? 'refund' : 'keep' };
    case 'captured':
      // Already settled on an order: lock owns it.
      return { kind: 'keep' };
    case 'held':
      if (small) return { kind: 'release' };
      if (!row || row.authorizedCents == null || newOwedCents > row.authorizedCents) return { kind: 'replace' };
      return newOwedCents === row.amountCents ? { kind: 'keep' } : { kind: 'update', cents: newOwedCents };
    case 'authorizing':
      return { kind: small ? 'release' : 'replace' };
    case 'declined':
      return { kind: small ? 'release' : 'create' };
    default:
      // none, released, rehold_needed, releasing, refunding, refunded: nothing live to change.
      return { kind: small ? 'none' : 'create' };
  }
}

/** place-order v12.3's `money`: the order row's amounts in integer cents. */
export interface GroupOrderMoney {
  total_cents: number;
  tax_cents: number;
  delivery_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  discount_cents: number;
}

/**
 * Who owes what on the placed order: splitOrderCharges + payerAmounts on the order's own figures
 * (place-order v12.3's answer); Host = Organizer. A split that does not add up to the row's total
 * and tip throws split_total_mismatch (the round is then cancelled, never charged wrong).
 */
export function settlementOwed(i: {
  money: GroupOrderMoney;
  foodByParticipant: Record<string, number>;
  hostId: string;
  policy: PayPolicy;
}): Owed[] {
  const mode = i.policy.mode;
  if (mode === 'pay_at_pickup') throw new RangeError('pay_mode_invalid');
  const ids = [...new Set([...Object.keys(i.foodByParticipant), i.hostId])];
  const split = splitOrderCharges({
    people: ids.map((id) => ({ id, foodCents: i.foodByParticipant[id] ?? 0 })),
    hostId: i.hostId,
    discountCents: i.money.discount_cents,
    taxCents: i.money.tax_cents,
    deliveryCents: i.money.delivery_cents,
    serviceFeeCents: i.money.service_fee_cents,
    tipPercent: i.policy.tipPercent,
    hostCoversShared: i.policy.hostCoversShared,
  });
  if (split.totalCents !== i.money.total_cents || split.tipCents !== i.money.tip_cents) throw new Error('split_total_mismatch');
  return payerAmounts({ shares: split.shares, hostId: i.hostId, mode, capCents: i.policy.capCents ?? 0 });
}

/** A group's pre-lock payments row as the submit reads it (money as the columns keep it, in dollars). */
export interface SettlementRow {
  id: string;
  group_participant_id: string;
  status: string;
  amount: number | string;
  authorized_amount: number | string | null;
  release_requested_at: string | null;
  refund_due: number | string | null;
  is_guarantee: boolean;
  captured_early: boolean | null;
  /** gateway_metadata.amount_refunded (dollars), when Stripe reported one. */
  amount_refunded: number | string | null;
  payment_refunds: { amount: number | string; status: string }[] | null;
}

const toCents = (dollars: number | string | null) => roundHalfUp(Number(dollars ?? 0) * 100);

/**
 * planSettlement's holds from the group's rows (oldest first, order_id null): open holds (pending or
 * failed, no release asked) and early captures not being refunded, at what they still hold (amount
 * less the larger of the refund rows and Stripe's amount_refunded, as payments_lock_split counts it).
 * Anything else is closing on its own and left out.
 */
export function settlementHolds(rows: readonly SettlementRow[]): Hold[] {
  return rows.flatMap((r) => {
    const early = r.status === 'completed' && r.captured_early === true && r.refund_due == null;
    const open = (r.status === 'pending' || r.status === 'failed') && r.release_requested_at == null;
    if (!early && !open) return [];
    const auth = r.status === 'pending' && r.authorized_amount != null ? toCents(r.authorized_amount) : 0;
    const refunded = Math.max(
      (r.payment_refunds ?? []).filter((f) => f.status === 'pending' || f.status === 'succeeded').reduce((a, f) => a + toCents(f.amount), 0),
      toCents(r.amount_refunded),
    );
    return [{
      paymentId: r.id,
      participantId: r.group_participant_id,
      guarantee: r.is_guarantee,
      authorizedCents: early || auth <= 0 ? null : auth,
      capturedEarlyCents: early ? Math.max(0, toCents(r.amount) - refunded) : null,
    }];
  });
}
