// The storefront's catering rules, kept apart from React (docs/phase2/wave4-catering-meal-plans.md §9.2): the
// dishes a customer picks for an event, the live estimate, what a quote page may offer, and what the RPCs
// answer. The `catering` function prices and judges everything again.

import { optionServes } from '@favornoms/database/queries';
import {
  cateringInstallments,
  cateringRefundSuggestion,
  dishGroups,
  flattenSelections,
  lineSignature,
  quoteTotals,
  refundPercentFor,
  selectionProblem,
  suggestQuantity,
  type MenuItem,
  type ModifierTree,
  type PlannedInstallment,
  type QuoteLine,
  type QuoteTotals,
  type SelectedModifier,
} from '@favornoms/shared';
import { cartLineTotal } from '@/store/cart';

/** `request`'s limit for one line. */
export const MAX_QUANTITY = 999;

/** private.catering_settings, as the RPCs return it. */
export interface CateringRules {
  min_lead_hours: number;
  max_days_ahead: number;
  deposit_percent: number;
  balance_days: number;
  refund_tiers: { min_days: number; percent: number }[];
  deduction_percent: number;
  service_charge_percent: number;
  service_charge_taxed: boolean;
}

/** public.catering_request_context. */
export interface CateringContext {
  enabled: boolean;
  settings: CateringRules;
  tax_rate: number | string | null;
  timezone: string;
  addresses: { id: string; label: string | null; address: unknown }[];
}

export type BoardStatus =
  | 'inquiry' | 'quoted' | 'accepted' | 'payment_due' | 'deposit_paid' | 'balance_due' | 'paid' | 'billed' | 'confirmed' | 'completed' | 'cancelled' | 'closed';

/** The status chip's colour; the words always carry it too. */
export const STATUS_BADGE: Record<BoardStatus, 'info' | 'warning' | 'success' | 'muted'> = {
  inquiry: 'info',
  quoted: 'warning',
  accepted: 'warning',
  payment_due: 'warning',
  deposit_paid: 'success',
  balance_due: 'warning',
  paid: 'success',
  billed: 'success',
  confirmed: 'success',
  completed: 'muted',
  cancelled: 'muted',
  closed: 'muted',
};

export type QuoteStatus = 'requested' | 'sent' | 'accepted' | 'declined' | 'expired' | 'cancelled';

export interface Installment {
  seq: number;
  kind: 'deposit' | 'balance' | 'charge';
  amount: number | string;
  due_at: string;
  status: 'scheduled' | 'processing' | 'retry' | 'link_sent' | 'paid' | 'failed' | 'cancelled' | 'waived';
  collect: 'link' | 'auto_card';
}

/** public.get_my_catering_quote, as far as the storefront reads it. */
export interface CateringQuote {
  id: string;
  branch_id: string;
  status: QuoteStatus;
  board_status: BoardStatus;
  event_name: string;
  event_at: string;
  ready_at: string;
  guests: number;
  channel: 'pickup' | 'delivery';
  saved_address_id: string | null;
  event_address: unknown;
  onsite_contact_name: string | null;
  onsite_contact_phone: string | null;
  customer_notes: string | null;
  equipment: string[] | null;
  current_version: number | null;
  accepted_version: number | null;
  expires_at: string | null;
  tip_amount: number | string | null;
  cancel_reason: string | null;
  refund_suggestion: {
    percent: number;
    deduction_percent: number;
    deposit_paid_cents: number;
    other_paid_cents: number;
    done_at?: string | null;
  } | null;
  /** The suggestion is still to be settled. These two are missing until 20261223160000 is applied. */
  refund_open?: boolean;
  /** What went back to the cards that paid, or is on its way there. */
  refunded_cents?: number;
  /** Null while the restaurant has not sent a quote yet. */
  version: { version: number; lines: QuoteLine[]; totals: QuoteTotals; message: string | null; sent_at: string } | null;
  /** Sent ones only, oldest first. */
  versions: { version: number; sent_at: string; total: number }[];
  order: { id: string; order_number: string; status: string } | null;
  installments: Installment[];
  policy: { refund_tiers: { min_days: number; percent: number }[]; processing_deduction_percent: number } | null;
  /** While the quote is still open. */
  settings: CateringRules | null;
  card_ready: boolean;
  saved_cards: boolean;
  cash_allowed: boolean;
  timezone: string;
}

/** One row of public.list_my_catering_quotes. */
export interface CateringListRow {
  id: string;
  event_name: string;
  event_at: string;
  guests: number;
  status: QuoteStatus;
  board_status: BoardStatus;
  total: number | string | null;
}

// ---------- The event being planned ----------

/** One dish of the request, with its options. */
export interface RequestLine {
  /** Dish, options and note: the same pick again adds to its line, as the function folds them. */
  key: string;
  item: MenuItem;
  modifiers: SelectedModifier[];
  notes: string;
  quantity: number;
  /** What the chosen size feeds; null = the dish's own number. */
  sizeServes: number | null;
}

const minQtyOf = (item: MenuItem) => item.minQty ?? 1;

/** A typed quantity within the dish's minimum and the function's limit; an emptied field is the minimum. */
export function clampQuantity(item: MenuItem, quantity: number): number {
  return Math.min(MAX_QUANTITY, Math.max(minQtyOf(item), Math.trunc(quantity) || 0));
}

export function sizeServesOf(item: MenuItem, modifiers: readonly SelectedModifier[], tree: ModifierTree | null): number | null {
  const picked = new Set(modifiers.map((m) => m.option_id));
  const size = dishGroups(tree, item.id)
    .find((g) => g.kind === 'size')
    ?.options.find((o) => picked.has(o.id));
  return size ? optionServes(size) : null;
}

/** How many feed the guests, never under the minimum; null when nothing says how many one feeds. */
export function suggestedQuantity(item: MenuItem, sizeServes: number | null, guests: number): number | null {
  const dish = { sell_unit: item.sellUnit ?? ('item' as const), serves: item.serves ?? null, min_qty: minQtyOf(item) };
  const n = suggestQuantity(dish, guests, sizeServes);
  return n === null ? null : clampQuantity(item, n);
}

export function requestLine(
  item: MenuItem,
  quantity: number,
  notes: string,
  modifiers: SelectedModifier[],
  tree: ModifierTree | null,
): RequestLine {
  return {
    key: lineSignature(item.id, modifiers, notes),
    item,
    modifiers,
    notes: notes.trim(),
    quantity: clampQuantity(item, quantity),
    sizeServes: sizeServesOf(item, modifiers, tree),
  };
}

export function addLine(lines: readonly RequestLine[], line: RequestLine): RequestLine[] {
  if (!lines.some((l) => l.key === line.key)) return [...lines, line];
  return lines.map((l) => (l.key === line.key ? { ...l, quantity: clampQuantity(l.item, l.quantity + line.quantity) } : l));
}

export const lineAmount = (l: RequestLine): number =>
  cartLineTotal({ unitPrice: l.item.price, quantity: l.quantity, modifiers: l.modifiers });

/** Without delivery, which the quote confirms. */
export function estimateOf(lines: readonly RequestLine[], ctx: Pick<CateringContext, 'settings' | 'tax_rate'>): QuoteTotals {
  return quoteTotals(
    lines.map((l) => ({ line_total: lineAmount(l), quantity: l.quantity, serves: l.sizeServes ?? l.item.serves ?? null })),
    {
      taxRate: Number(ctx.tax_rate ?? 0),
      discount: 0,
      deliveryFee: 0,
      serviceChargePercent: ctx.settings.service_charge_percent,
      serviceChargeTaxed: ctx.settings.service_charge_taxed,
    },
  );
}

export function requestLinesBody(lines: readonly RequestLine[]) {
  return lines.map((l) => ({
    item_id: l.item.id,
    quantity: l.quantity,
    modifier_selections: l.modifiers.map((m) => ({ option_id: m.option_id, quantity: m.quantity ?? 1 })),
    ...(l.notes ? { notes: l.notes } : {}),
  }));
}

type PickedLine = Pick<QuoteLine, 'menu_item_id' | 'quantity' | 'notes' | 'modifier_selections'>;

/** "Ask again", or a draft: earlier dishes at today's menu. `dropped` = one of them, or an option on it, is no longer offered. */
export function linesFromQuote(
  quote: readonly PickedLine[],
  items: readonly MenuItem[],
  tree: ModifierTree | null,
): { lines: RequestLine[]; dropped: boolean } {
  let lines: RequestLine[] = [];
  let dropped = false;
  for (const old of quote) {
    const item = items.find((i) => i.id === old.menu_item_id);
    const groups = item ? dishGroups(tree, item.id) : [];
    const picks: Record<string, string[]> = {};
    let gone = false;
    for (const { option_id, quantity } of old.modifier_selections ?? []) {
      const group = groups.find((g) => g.options.some((o) => o.id === option_id));
      if (group) (picks[group.id] ??= []).push(...Array<string>(quantity).fill(option_id));
      else gone = true;
    }
    if (!item || gone || selectionProblem(groups, picks)) {
      dropped = true;
      continue;
    }
    lines = addLine(lines, requestLine(item, old.quantity, old.notes ?? '', flattenSelections(groups, picks), tree));
  }
  return { lines, dropped };
}

// The form as the customer left it to add an address or to sign in, kept in this tab until they are back. `id`:
// the quote being asked again, else the branch.
const draftKey = (id: string) => `favornoms-catering-draft:${id}`;

export function stashDraft(id: string, event: Record<string, string>, lines: readonly RequestLine[]): void {
  const picked = requestLinesBody(lines).map(({ item_id, ...l }) => ({ ...l, menu_item_id: item_id }));
  try {
    sessionStorage.setItem(draftKey(id), JSON.stringify({ event, lines: picked }));
  } catch {
    // Storage off: the form starts empty again.
  }
}

export function takeDraft(id: string): { event: Record<string, string>; lines: PickedLine[] } | null {
  try {
    const raw = sessionStorage.getItem(draftKey(id));
    sessionStorage.removeItem(draftKey(id));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// ---------- A quote ----------

const cents = (dollars: number | string) => Math.round(Number(dollars) * 100);

/** How accepting now would be paid, as the function plans it; [] = at the event. */
export function paymentPlan(q: CateringQuote, tip: number, nowMs: number): PlannedInstallment[] {
  if (!q.settings || !q.version) return [];
  return cateringInstallments({
    totalCents: cents(q.version.totals.total) + cents(tip),
    depositPercent: q.settings.deposit_percent,
    balanceDays: q.settings.balance_days,
    eventAtMs: Date.parse(q.event_at),
    nowMs,
    cardReady: q.card_ready,
    autoCard: q.saved_cards,
  });
}

/** What the customer can pay now: the first part still owed, unless its card is being charged this moment. A balance is owed after the event too. */
export function payableNow(q: Pick<CateringQuote, 'status' | 'order' | 'installments'>): Installment | null {
  if (q.status !== 'accepted' || !q.order || ['cancelled', 'refunded'].includes(q.order.status)) return null;
  const next = q.installments.find((i) => !['paid', 'waived', 'cancelled'].includes(i.status));
  return next && next.status !== 'processing' ? next : null;
}

/** What cancelling now would give back, in cents; null when nothing has been paid online. */
export function cancelRefundCents(q: Pick<CateringQuote, 'installments' | 'policy' | 'event_at'>, nowMs: number): number | null {
  const paid = q.installments.filter((i) => i.status === 'paid');
  if (paid.length === 0 || !q.policy) return null;
  const sum = (balance: boolean) => paid.filter((i) => (i.kind === 'balance') === balance).reduce((n, i) => n + cents(i.amount), 0);
  return cateringRefundSuggestion({
    percent: refundPercentFor(
      q.policy.refund_tiers.map((t) => ({ minDays: t.min_days, percent: t.percent })),
      Date.parse(q.event_at),
      nowMs,
    ),
    deductionPercent: q.policy.processing_deduction_percent,
    depositPaidCents: sum(false),
    otherPaidCents: sum(true),
  });
}
