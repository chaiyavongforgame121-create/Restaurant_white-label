// The catering quote editor's rules, kept apart from React: get_catering_quote's answer, a quote line as it
// is edited, the live estimate, and what the `catering` function is sent (docs/phase2/wave4-catering-meal-plans.md
// §10.2). The function prices everything again; the estimate only has to agree with it.

import {
  defaultSelections,
  entryLabel,
  flattenSelections,
  lineTotal,
  localInputToUtcIso,
  modifierDelta,
  selectionProblem,
  splitRefund,
  suggestQuantity,
  utcToLocalInput,
  type ModifierGroup,
  type QuoteLine,
  type QuoteTotals,
  type SelectedModifier,
  type SellUnit,
} from '@favornoms/shared';
import { keepIdempotencyKey } from '../../orders/_components/card-refund';
import type { CardRefundResponse } from '../../orders/_components/card-refund-client';
import { addDays } from '../../reports/_components/report-range';

export type Channel = 'pickup' | 'delivery';

export interface QuoteEvent {
  event_name: string;
  event_at: string;
  ready_at: string;
  guests: number;
  channel: Channel;
  event_address: Record<string, unknown> | null;
}

export interface QuoteVersion {
  version: number;
  lines: QuoteLine[];
  totals: QuoteTotals;
  message: string | null;
  /** The staff member who saved it; null for what the customer asked for. */
  created_by: string | null;
  created_at: string;
  sent_at: string | null;
  /** The event as it was sent; null on a draft. */
  event: QuoteEvent | null;
}

export type InstallmentStatus =
  | 'scheduled' | 'processing' | 'retry' | 'link_sent' | 'paid' | 'failed' | 'cancelled' | 'waived';

export interface Installment {
  id: string;
  seq: number;
  kind: 'deposit' | 'balance' | 'charge';
  amount: number;
  due_at: string;
  status: InstallmentStatus;
  paid_at: string | null;
  last_error: string | null;
}

/**
 * The saved card was refused. The payments worker then waits to try again or sends the customer a pay link, and
 * leaves the reason on the row; `failed` is the later step where that link ran out (nextInstallmentStep).
 */
export const cardDeclined = (i: Pick<Installment, 'status' | 'last_error'>): boolean =>
  (i.status === 'retry' || i.status === 'link_sent') && !!i.last_error;

export interface RefundSuggestion {
  percent: number;
  deduction_percent: number;
  deposit_paid_cents: number;
  other_paid_cents: number;
}

export type BoardStatus =
  | 'inquiry' | 'quoted' | 'accepted' | 'payment_due' | 'deposit_paid' | 'balance_due' | 'paid' | 'billed' | 'confirmed' | 'completed' | 'cancelled' | 'closed';

/** In the order an event goes through them, as the board's tabs show them. */
export const BOARD_STATUSES: readonly BoardStatus[] = [
  'inquiry', 'quoted', 'accepted', 'payment_due', 'deposit_paid', 'balance_due', 'paid', 'billed', 'confirmed', 'completed', 'cancelled', 'closed',
];

/** get_catering_board reads at most this many days after the first. */
export const BOARD_DAYS = 91;

/** The board's dates after one was changed: the other one follows when the board cannot read the two together. */
export function boardDates(range: { from: string; to: string }, changed: 'from' | 'to'): { from: string; to: string } {
  const last = addDays(range.from, BOARD_DAYS);
  if (range.from <= range.to && range.to <= last) return range;
  return changed === 'from' ? { from: range.from, to: last } : { from: addDays(range.to, -BOARD_DAYS), to: range.to };
}

/** What get_catering_quote answers, as far as this screen reads it. */
export interface CateringQuote extends QuoteEvent {
  id: string;
  branch_id: string;
  status: 'requested' | 'sent' | 'accepted' | 'declined' | 'expired' | 'cancelled';
  board_status: BoardStatus;
  onsite_contact_name: string | null;
  onsite_contact_phone: string | null;
  customer_notes: string | null;
  staff_notes: string | null;
  equipment: string[];
  current_version: number | null;
  accepted_version: number | null;
  expires_at: string | null;
  cancel_reason: string | null;
  cancelled_at: string | null;
  refund_suggestion: RefundSuggestion | null;
  /** The refund is still to be settled (private.catering_refund_open); the board says the same. */
  refund_open: boolean;
  versions: QuoteVersion[];
  order: { id: string; order_number: string; total: number } | null;
  installments: Installment[];
  customer: { name: string | null; phone: string | null; email: string | null } | null;
  settings: { service_charge_percent: number; service_charge_taxed: boolean };
  /** The branch can charge cards for events (private.schedule_card_ready). */
  card_ready: boolean;
}

/** What a cancel stores by itself, and its words under catering.editor: the hourly job's code, and the English
 *  sentences of the order screens (cancel_order cancels the event with its order). Anything else was typed. */
export const STORED_CANCEL_REASONS: ReadonlyMap<string, string> = new Map([
  ['deposit_unpaid', 'depositUnpaid'],
  ['Admin canceled', 'reasons.restaurantCancelled'],
  ['Rejected by kitchen', 'reasons.kitchenRejected'],
  ['Cancelled by the customer before payment was confirmed.', 'reasons.customerCancelled'],
  ['Kitchen cannot make it', 'reasons.kitchenCannotMake'],
  ['Customer asked to cancel', 'reasons.customerAsked'],
  ['No rider available', 'reasons.noRider'],
  ['Duplicate order', 'reasons.duplicate'],
]);

/** The branch takes neither cards for events nor cash for orders booked ahead: accepting a quote is then refused
 *  (payment_unavailable), and only its settings can change that. */
export function noWayToPay(settings: Record<string, unknown> | null | undefined, cardReady: boolean): boolean {
  const methods = settings?.payment_methods as { scheduled?: { cash?: unknown } | null } | null | undefined;
  return !cardReady && methods?.scheduled?.cash === false;
}

/** The version the customer accepted, else the one they have, else the newest. */
export function versionInForce(q: Pick<CateringQuote, 'versions' | 'accepted_version' | 'current_version'>): QuoteVersion | undefined {
  const n = q.accepted_version ?? q.current_version;
  return q.versions.find((v) => v.version === n) ?? q.versions[q.versions.length - 1];
}

/** A dish of the catering menu with the option groups it shows. */
export interface Dish {
  id: string;
  name: string;
  price: number;
  sell_unit: SellUnit;
  serves: number | null;
  min_qty: number;
  groups: ModifierGroup[];
}

/** Option id -> the people that size feeds. */
export type OptionServes = Record<string, number>;

export interface DraftLine {
  key: string;
  kind: 'menu' | 'custom';
  itemId: string | null;
  name: string;
  quantity: string;
  /** Price of one before its options. */
  price: string;
  notes: string;
  /** Group id -> option ids, one per unit. */
  picks: Record<string, string[]>;
  /** An option of the saved line is not on the dish any more. */
  stale: boolean;
}

/** Dollars with at most two decimals, or null. */
export function parseMoney(text: string): number | null {
  const s = text.trim();
  return /^\d{1,5}(\.\d{1,2})?$/.test(s) ? Number(s) : null;
}

export function parseWhole(text: string, min: number, max: number): number | null {
  const s = text.trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}

export function draftOf(line: QuoteLine, dish: Dish | undefined, key: string): DraftLine {
  const picks: Record<string, string[]> = {};
  let stale = false;
  if (dish) {
    for (const { option_id, quantity } of line.modifier_selections ?? []) {
      const group = dish.groups.find((g) => g.options.some((o) => o.id === option_id));
      if (group) (picks[group.id] ??= []).push(...Array<string>(quantity).fill(option_id));
      else stale = true;
    }
  }
  return {
    key,
    kind: line.kind,
    itemId: line.menu_item_id ?? null,
    name: line.name,
    quantity: String(line.quantity),
    price: String(line.unit_price),
    notes: line.notes ?? '',
    picks,
    stale,
  };
}

export function newDishLine(dish: Dish, key: string): DraftLine {
  return {
    key,
    kind: 'menu',
    itemId: dish.id,
    name: dish.name,
    quantity: String(dish.min_qty),
    price: String(dish.price),
    notes: '',
    picks: defaultSelections(dish.groups),
    stale: false,
  };
}

export type LineProblem = 'gone' | 'stale' | 'options' | 'name' | 'quantity' | 'price';

/** The first thing that stops a line from being saved. */
export function lineProblem(l: DraftLine, dish: Dish | undefined): LineProblem | null {
  if (l.kind === 'menu') {
    if (!dish) return 'gone';
    if (l.stale) return 'stale';
    if (selectionProblem(dish.groups, l.picks)) return 'options';
  } else if (!l.name.trim()) {
    return 'name';
  }
  if (parseWhole(l.quantity, 1, 999) === null) return 'quantity';
  return parseMoney(l.price) === null ? 'price' : null;
}

/** What the picks add to one. */
export const optionsDelta = (l: DraftLine, dish: Dish | undefined): number => (dish ? modifierDelta(dish.groups, l.picks) : 0);

/** The people one feeds: the chosen size's number, else the dish's. */
function servesOf(l: DraftLine, dish: Dish | undefined, optionServes: OptionServes): number | null {
  if (!dish) return null;
  return sizeServes(l, dish, optionServes) ?? dish.serves;
}

function sizeServes(l: DraftLine, dish: Dish, optionServes: OptionServes): number | null {
  const size = dish.groups.find((g) => g.kind === 'size');
  const picked = size && l.picks[size.id]?.[0];
  return (picked && optionServes[picked]) || null;
}

/** A line as quoteTotals counts it; one that cannot be read yet counts nothing. */
export function pricedLine(l: DraftLine, dish: Dish | undefined, optionServes: OptionServes): Pick<QuoteLine, 'line_total' | 'quantity' | 'serves'> {
  const quantity = parseWhole(l.quantity, 1, 999) ?? 0;
  return {
    quantity,
    serves: servesOf(l, dish, optionServes),
    line_total: quantity ? lineTotal(parseMoney(l.price) ?? 0, optionsDelta(l, dish), quantity) : 0,
  };
}

/** The line for `save`. Its price always goes along: what staff see here is what the customer is asked for. */
export function saveLineOf(l: DraftLine, dish: Dish | undefined): Record<string, unknown> {
  const common = { quantity: Number(l.quantity), unit_price: Number(l.price), ...(l.notes.trim() ? { notes: l.notes.trim() } : {}) };
  if (l.kind === 'custom') return { kind: 'custom', name: l.name.trim(), ...common };
  return {
    kind: 'menu',
    item_id: l.itemId,
    ...common,
    modifier_selections: flattenSelections(dish?.groups ?? [], l.picks).map((m) => ({ option_id: m.option_id, quantity: m.quantity ?? 1 })),
  };
}

/** The quantity that feeds the guests, or null when nothing says how many one feeds. */
export function suggestedQuantity(l: DraftLine, dish: Dish | undefined, guests: number, optionServes: OptionServes): number | null {
  const n = dish ? suggestQuantity(dish, guests, sizeServes(l, dish, optionServes)) : null;
  return n === null ? null : Math.min(999, n);
}

/** A saved line's options for reading; the size is already in its name. */
export function savedOptions(line: Pick<QuoteLine, 'name' | 'modifiers'>): string[] {
  return (line.modifiers as SelectedModifier[]).filter((m) => !line.name.endsWith(`(${m.option_name})`)).map(entryLabel);
}

const ADDRESS_KEYS = ['line1', 'line2', 'city', 'state', 'postal_code'] as const;
export type AddressKey = (typeof ADDRESS_KEYS)[number];

/** The event as its form holds it: text fields, times on the branch's clock. */
export interface EventFields extends Record<AddressKey, string> {
  event_name: string;
  event_at: string;
  ready_at: string;
  guests: string;
  channel: Channel;
  onsite_contact_name: string;
  onsite_contact_phone: string;
}

export function eventFields(q: CateringQuote, timeZone: string): EventFields {
  const part = (key: AddressKey) => (typeof q.event_address?.[key] === 'string' ? (q.event_address[key] as string) : '');
  return {
    event_name: q.event_name,
    event_at: utcToLocalInput(q.event_at, timeZone),
    ready_at: utcToLocalInput(q.ready_at, timeZone),
    guests: String(q.guests),
    channel: q.channel,
    onsite_contact_name: q.onsite_contact_name ?? '',
    onsite_contact_phone: q.onsite_contact_phone ?? '',
    line1: part('line1'),
    line2: part('line2'),
    city: part('city'),
    state: part('state'),
    postal_code: part('postal_code'),
  };
}

/** A new event time takes the ready time along, as far before the event as it was. */
export function moveEvent(f: EventFields, eventAt: string, timeZone: string): EventFields {
  const [was, ready, next] = [f.event_at, f.ready_at, eventAt].map((v) => Date.parse(localInputToUtcIso(v, timeZone) ?? ''));
  const moved = next! - (was! - ready!);
  return {
    ...f,
    event_at: eventAt,
    ready_at: Number.isFinite(moved) ? utcToLocalInput(new Date(moved).toISOString(), timeZone) : f.ready_at,
  };
}

export type EventProblem = 'name' | 'guests' | 'time' | 'ready' | 'address';

export function eventProblem(f: EventFields, timeZone: string): EventProblem | null {
  if (!f.event_name.trim()) return 'name';
  if (parseWhole(f.guests, 1, 5000) === null) return 'guests';
  const event = localInputToUtcIso(f.event_at, timeZone);
  const ready = localInputToUtcIso(f.ready_at, timeZone);
  if (!event || !ready) return 'time';
  if (ready > event) return 'ready';
  return f.channel === 'delivery' && !f.line1.trim() ? 'address' : null;
}

/** Only what changed: a new event_address drops the old map point, so an untouched one must not be sent. */
export function eventPatch(was: EventFields, f: EventFields, address: Record<string, unknown> | null, timeZone: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of ['event_name', 'channel', 'onsite_contact_name', 'onsite_contact_phone'] as const) {
    if (f[key] !== was[key]) patch[key] = f[key].trim();
  }
  if (f.guests !== was.guests) patch.guests = Number(f.guests);
  if (f.event_at !== was.event_at || f.ready_at !== was.ready_at) {
    patch.event_at = localInputToUtcIso(f.event_at, timeZone);
    patch.ready_at = localInputToUtcIso(f.ready_at, timeZone);
  }
  if (f.line1.trim() && ADDRESS_KEYS.some((key) => f[key] !== was[key])) {
    // The delivery notes stay; the point the old address was at does not.
    const { lat: _lat, lng: _lng, ...rest } = address ?? {};
    patch.event_address = { ...rest, ...Object.fromEntries(ADDRESS_KEYS.map((key) => [key, f[key].trim() || null])) };
  }
  return patch;
}

/** A payment of a cancelled event as the refund panel offers it, in cents. */
export interface RefundPayment {
  id: string;
  createdAt: string;
  refundableCents: number;
  /** Every refund on record for it, whatever became of it. */
  refundCents: number[];
}

/**
 * The payments the policy's amount was worked out from (private.cancel_catering): one per installment, paid before
 * the event was cancelled. A second payment of an installment, or one that came later, goes back in full on its own.
 */
export function policyPayments(
  payments: readonly { id: string; installment_id: string | null; paid_at: string | null }[],
  cancelledAt: string,
): Set<string> {
  const at = (p: { paid_at: string | null }) => Date.parse(p.paid_at ?? '') || 0;
  const first = new Map<string, string>();
  for (const p of [...payments].sort((a, b) => at(a) - at(b))) {
    const key = p.installment_id ?? p.id;
    if (at(p) < Date.parse(cancelledAt) && !first.has(key)) first.set(key, p.id);
  }
  return new Set(first.values());
}

/** What is still to give back of the policy's amount after the refunds made since the event was cancelled. */
export function refundLeft(suggestedCents: number, sentCents: number, refundableCents: number): number {
  return Math.max(0, Math.min(suggestedCents - sentCents, refundableCents));
}

/**
 * One refund of a press, with its own key. stripe-refund names a refund to Stripe by payment, key and amount, and
 * Stripe answers a name it knows with the refund it made. So until the answer is known the browser keeps the part,
 * over a reload too, and the next press asks for the very same one.
 */
export interface RefundPart {
  id: string;
  cents: number;
  key: string;
  /** When the key was made. */
  at: number;
  /** What the records said of the payment then: what could go back, and its refunds of this same amount. */
  refundableCents: number;
  alike: number;
}

/** Stripe forgets a key after 24 hours. */
const KEY_LIFE_MS = 24 * 60 * 60 * 1000;
const refundsAlike = (p: RefundPayment, cents: number) => p.refundCents.filter((c) => c === cents).length;

export function refundParts(payments: readonly RefundPayment[], cents: number, newKey: () => string, now: number): RefundPart[] {
  return splitRefund(payments, cents).map((part) => {
    const payment = payments.find((p) => p.id === part.id)!;
    return { ...part, key: newKey(), at: now, refundableCents: payment.refundableCents, alike: refundsAlike(payment, part.cents) };
  });
}

/** The kept parts still without an answer: one that is on record by now was made, and an old key protects nothing. */
export function openRefundParts(kept: string | null, payments: readonly RefundPayment[], now: number): RefundPart[] | null {
  let parts: unknown;
  try {
    parts = JSON.parse(kept ?? 'null');
  } catch {
    return null;
  }
  if (!Array.isArray(parts)) return null;
  const open = (parts as RefundPart[]).filter((part) => {
    const payment = payments.find((p) => p.id === part?.id);
    return !!payment && now - part.at < KEY_LIFE_MS && refundsAlike(payment, part.cents) <= part.alike;
  });
  return open.length > 0 ? open : null;
}

/** Turned away before Stripe was asked: this request moved nothing, whatever an earlier one did. */
export const refundTurnedAway = (res: CardRefundResponse): boolean =>
  !res.ok && (res.status === 401 || res.status === 403 || res.body?.error === 'stripe_not_configured');

/**
 * What an answer says of one part. 'unknown' keeps its key: the money may have gone back, so only the same refund
 * may be asked for again. `retried`: the part was asked for before and never answered.
 */
export function refundOutcome(part: RefundPart, retried: boolean, res: CardRefundResponse): 'sent' | 'unknown' | 'refused' {
  // Made but not written down: a reload would offer it again. Asked again, stripe-refund writes it down.
  if (res.ok) return res.data.recorded ? 'sent' : 'unknown';
  if (refundTurnedAway(res)) return retried ? 'unknown' : 'refused';
  const { error, stripe_code, refundable } = res.body ?? {};
  if (error === 'over_refund' || error === 'nothing_to_refund') {
    // The payment has this much less left than when it was first asked: that request went through.
    const gone = part.refundableCents - Math.round((refundable ?? 0) * 100);
    return retried && gone >= part.cents ? 'sent' : 'refused';
  }
  // Stripe knows the key from a request by another signed-in person, or is still working on it.
  if (error === 'stripe_refused') return stripe_code?.startsWith('idempotency') ? 'unknown' : 'refused';
  return !error || keepIdempotencyKey(res.status) ? 'unknown' : 'refused';
}
