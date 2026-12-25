// The catering function's rules with no I/O (docs/phase2/wave4-catering-meal-plans.md §7.1): what a body may
// hold, how its lines are priced, how an accepted quote is paid, how long a pay link lives, and which HTTP
// status a refusal is. ./index.ts reads and writes; ./catering.test.ts pins this file.

import {
  cateringInstallments,
  type CateringRefusal,
  type PlannedInstallment,
  type QuoteLine,
  quoteTotals,
  type QuoteTotals,
  type SellUnit,
  tipLimit,
} from '../_shared/catering-math.ts';
import { featureNotEntitledBody } from '../_shared/entitlements.ts';
import {
  cateringLineRefusal,
  checkSelection,
  consolidateLines,
  type CoreGroup,
  isUuid,
  lineTotal,
  type OptionSelection,
  type Picks,
  picksOf,
  priceSelection,
  roundHalfUp,
  selectionDelta,
  unitPrice4,
} from '../_shared/order-pricing.ts';
import { INSTALLMENT_LINK_TTL_MS, SCHEDULE_CONSENT_VERSION } from '../_shared/payment-policy.ts';

export interface Refusal {
  error: string;
  [k: string]: unknown;
}
type Refused = { refusal: Refusal };
const bad = (field: string): Refused => ({ refusal: { error: 'bad_request', field } });

const HOUR = 3_600_000;
const MAX_LINES = 100;
const MAX_QUANTITY = 999;
const MAX_PRICE = 99_999.99;
const MAX_DELIVERY_FEE = 500;
/** Food is ready this long before the event when nobody says; private.catering_apply_event's default. */
const READY_BEFORE_MS = HOUR / 2;

// ---------------------------------------------------------------------------------------------
// Bodies

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isWhole = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
/** 0 to `max` dollars in whole cents. */
const isMoney = (v: unknown, max: number): v is number =>
  typeof v === 'number' && v >= 0 && v <= max && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;

/** Trimmed text; null when absent or blank, undefined when it is not text or is too long. */
function text(v: unknown, max: number): string | null | undefined {
  if (v == null) return null;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > max ? undefined : t || null;
}

/** An ISO time in ms. It must say its offset: without one the browser and the database read two different times. */
function timeMs(v: unknown): number | null {
  if (typeof v !== 'string' || !/T.*(Z|[+-]\d{2}:?\d{2})$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** A dish line, its shape checked. */
export interface MenuLineIn {
  menu_item_id: string;
  quantity: number;
  modifier_selections: OptionSelection[];
  notes?: string;
  /** Staff only: instead of the menu price of one. */
  unit_price?: number;
}
export interface CustomLineIn {
  name: string;
  quantity: number;
  unit_price: number;
  notes?: string;
}

function menuLineOf(raw: unknown): MenuLineIn | null {
  if (!isObject(raw) || !isUuid(raw.item_id) || !isWhole(raw.quantity, 1, MAX_QUANTITY)) return null;
  const picks = picksOf({ modifier_selections: raw.modifier_selections });
  const notes = text(raw.notes, 200);
  if (picks === 'invalid' || notes === undefined) return null;
  return {
    menu_item_id: raw.item_id,
    quantity: raw.quantity,
    modifier_selections: [...picks].map(([option_id, quantity]) => ({ option_id, quantity })),
    ...(notes ? { notes } : {}),
  };
}

export interface RequestIn {
  branchId: string;
  /** Delivery only, and then always. */
  addressId: string | null;
  readyAtMs: number;
  /** catering_create_request's p_event, without the address. */
  event: Record<string, unknown> & { channel: 'pickup' | 'delivery' };
  lines: MenuLineIn[];
}

/** `request`'s body. The same dish with the same options and note becomes one line, as place-order folds it, so a minimum counts them together. */
export function readRequest(body: Record<string, unknown>): { request: RequestIn } | Refused {
  if (!isUuid(body.branch_id)) return bad('branch_id');
  const e = body.event;
  if (!isObject(e)) return bad('event');
  const name = text(e.name, 80);
  if (!name) return bad('name');
  const eventAtMs = timeMs(e.event_at);
  if (eventAtMs === null) return bad('event_at');
  const readyAtMs = e.ready_at == null ? eventAtMs - READY_BEFORE_MS : timeMs(e.ready_at);
  if (readyAtMs === null || readyAtMs > eventAtMs) return bad('ready_at');
  if (!isWhole(e.guests, 1, 5000)) return bad('guests');
  const channel = e.channel;
  if (channel !== 'pickup' && channel !== 'delivery') return bad('channel');
  if (channel === 'delivery' && !isUuid(e.address_id)) return bad('address_id');
  const contactName = text(e.onsite_contact_name, 80);
  if (contactName === undefined) return bad('onsite_contact_name');
  const contactPhone = text(e.onsite_contact_phone, 30);
  if (contactPhone === undefined) return bad('onsite_contact_phone');
  const notes = text(e.notes, 1000);
  if (notes === undefined) return bad('notes');

  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > MAX_LINES) return bad('lines');
  const read: MenuLineIn[] = [];
  for (const raw of body.lines) {
    const line = menuLineOf(raw);
    if (!line) return bad('lines');
    read.push(line);
  }
  const lines = consolidateLines(read, []).items as MenuLineIn[];
  if (lines.some((l) => l.quantity > MAX_QUANTITY)) return bad('lines');

  return {
    request: {
      branchId: body.branch_id,
      addressId: channel === 'delivery' ? (e.address_id as string) : null,
      readyAtMs,
      event: {
        event_name: name,
        event_at: new Date(eventAtMs).toISOString(),
        ready_at: new Date(readyAtMs).toISOString(),
        guests: e.guests,
        channel,
        onsite_contact_name: contactName,
        onsite_contact_phone: contactPhone,
        customer_notes: notes,
      },
      lines,
    },
  };
}

/** What staff may change with a save. The database checks each value; money, lines and the customer are not here. */
const PATCH_KEYS = [
  'event_name', 'event_at', 'ready_at', 'guests', 'channel', 'event_address', 'dropoff_lat', 'dropoff_lng',
  'onsite_contact_name', 'onsite_contact_phone', 'staff_notes', 'equipment',
];

export interface SaveIn {
  quoteId: string;
  lines: ({ menu: MenuLineIn } | { custom: CustomLineIn })[];
  discount: number;
  /** null: ask quote_delivery. */
  deliveryFee: number | null;
  message: string | null;
  patch: Record<string, unknown>;
}

/** `save`'s body (staff): prices may be set, and lines need not be dishes. */
export function readSave(body: Record<string, unknown>): { save: SaveIn } | Refused {
  if (!isUuid(body.quote_id)) return bad('quote_id');
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > MAX_LINES) return bad('lines');
  const lines: SaveIn['lines'] = [];
  for (const raw of body.lines) {
    if (!isObject(raw)) return bad('lines');
    if (raw.unit_price != null && !isMoney(raw.unit_price, MAX_PRICE)) return bad('unit_price');
    if (raw.kind === 'menu') {
      const menu = menuLineOf(raw);
      if (!menu) return bad('lines');
      lines.push({ menu: raw.unit_price == null ? menu : { ...menu, unit_price: raw.unit_price as number } });
      continue;
    }
    const name = text(raw.name, 80);
    const notes = text(raw.notes, 200);
    if (raw.kind !== 'custom' || !name || notes === undefined || raw.unit_price == null || !isWhole(raw.quantity, 1, MAX_QUANTITY)) {
      return bad('lines');
    }
    lines.push({ custom: { name, quantity: raw.quantity, unit_price: raw.unit_price as number, ...(notes ? { notes } : {}) } });
  }
  const discount = body.discount ?? 0;
  if (!isMoney(discount, MAX_PRICE)) return bad('discount');
  if (body.delivery_fee != null && !isMoney(body.delivery_fee, MAX_DELIVERY_FEE)) return bad('delivery_fee');
  const message = text(body.message, 1000);
  if (message === undefined) return bad('message');

  if (body.patch != null && !isObject(body.patch)) return bad('patch');
  const patch = Object.fromEntries(Object.entries((body.patch ?? {}) as Record<string, unknown>).filter(([k]) => PATCH_KEYS.includes(k)));
  for (const k of ['event_at', 'ready_at']) if (patch[k] != null && timeMs(patch[k]) === null) return bad(k);
  for (const k of ['dropoff_lat', 'dropoff_lng']) if (patch[k] != null && typeof patch[k] !== 'number') return bad(k);
  if ('event_address' in patch) {
    if (patch.event_address !== null && !isObject(patch.event_address)) return bad('event_address');
    // The old map point and saved address are another place: they must not price or route this one.
    patch.dropoff_lat ??= null;
    patch.dropoff_lng ??= null;
    patch.saved_address_id = null;
  }
  return {
    save: { quoteId: body.quote_id, lines, discount, deliveryFee: (body.delivery_fee as number | null | undefined) ?? null, message, patch },
  };
}

/** `accept`'s `bill_to`: the company account that pays, or null when the customer pays. */
export interface BillTo {
  accountId: string;
  /** null: the member's own department. */
  departmentId: string | null;
}
export function readBillTo(raw: unknown): { billTo: BillTo | null } | Refused {
  if (raw == null) return { billTo: null };
  if (!isObject(raw) || !isUuid(raw.account_id) || (raw.department_id != null && !isUuid(raw.department_id))) return bad('bill_to');
  return { billTo: { accountId: raw.account_id, departmentId: raw.department_id ?? null } };
}

// ---------------------------------------------------------------------------------------------
// Lines and totals

/** A menu_items row as index.ts reads it. */
export interface DishRow {
  id: string;
  branch_id: string;
  name: string;
  price: number | string;
  is_active: boolean;
  sell_unit: SellUnit;
  serves: number | null;
  min_qty: number;
  lead_hours: number;
  menu_categories: { menu_scope: string } | { menu_scope: string }[] | null;
}

export interface CateringMenu {
  branchId: string;
  dishes: ReadonlyMap<string, DishRow>;
  groupsOf: (dishId: string) => readonly CoreGroup[];
  /** Option id -> the people that size feeds. */
  optionServes: ReadonlyMap<string, number>;
}

/** A dish line at the menu's base price (no happy hour, no promo) or at staff's own. */
export function priceMenuLine(l: MenuLineIn, menu: CateringMenu): { line: QuoteLine } | { refusal: CateringRefusal } {
  const item_id = l.menu_item_id;
  const dish = menu.dishes.get(item_id);
  if (!dish || dish.branch_id !== menu.branchId || !dish.is_active) return { refusal: { error: 'item_unavailable', item_id } };
  const category = Array.isArray(dish.menu_categories) ? dish.menu_categories[0] : dish.menu_categories;
  if (category?.menu_scope !== 'catering' && category?.menu_scope !== 'both') return { refusal: { error: 'not_on_catering_menu', item_id } };

  const groups = menu.groupsOf(item_id);
  const picks = picksOf(l) as Picks;
  const stray = [...picks.keys()].find((id) => !groups.some((g) => g.options.some((o) => o.id === id)));
  if (stray) return { refusal: { error: 'modifier_selection_invalid', item_id, option_id: stray, reason: 'not_on_item' } };
  const wrong = checkSelection(groups, picks);
  if (wrong) return { refusal: { error: 'modifier_selection_invalid', item_id, ...wrong } };

  const modifiers = priceSelection(groups, picks);
  const size = modifiers.find((m) => groups.some((g) => g.id === m.group_id && g.kind === 'size'));
  const unit = unitPrice4(l.unit_price ?? Number(dish.price));
  const delta = selectionDelta(modifiers);
  return {
    line: {
      kind: 'menu',
      menu_item_id: item_id,
      // By code point: half an emoji is not text the database takes.
      name: [...(size ? `${dish.name} (${size.option_name})` : dish.name)].slice(0, 80).join(''),
      quantity: l.quantity,
      unit_price: unit,
      modifier_total: delta,
      modifiers,
      modifier_selections: l.modifier_selections,
      sell_unit: dish.sell_unit,
      serves: (size ? menu.optionServes.get(size.option_id) : undefined) ?? dish.serves,
      ...(l.notes ? { notes: l.notes } : {}),
      line_total: lineTotal(unit, delta, l.quantity),
    },
  };
}

/** A customer's lines: dishes only, each at its minimum quantity and with its notice. The first refusal stops. */
export function priceRequestLines(
  lines: readonly MenuLineIn[],
  menu: CateringMenu,
  readyAtMs: number,
  nowMs: number,
): { lines: QuoteLine[] } | { refusal: CateringRefusal } {
  const out: QuoteLine[] = [];
  for (const l of lines) {
    const priced = priceMenuLine(l, menu);
    if ('refusal' in priced) return priced;
    const early = cateringLineRefusal({ item_id: l.menu_item_id, quantity: l.quantity }, menu.dishes.get(l.menu_item_id)!, readyAtMs, nowMs);
    if (early) return { refusal: early };
    out.push(priced.line);
  }
  return { lines: out };
}

/** Staff's lines: a dish under its minimum or its notice is theirs to promise. */
export function priceStaffLines(lines: SaveIn['lines'], menu: CateringMenu): { lines: QuoteLine[] } | { refusal: CateringRefusal } {
  const out: QuoteLine[] = [];
  for (const l of lines) {
    if ('custom' in l) {
      const { name, quantity, unit_price, notes } = l.custom;
      out.push({
        kind: 'custom',
        name,
        quantity,
        unit_price,
        modifier_total: 0,
        modifiers: [],
        ...(notes ? { notes } : {}),
        line_total: lineTotal(unit_price, 0, quantity),
      });
      continue;
    }
    const priced = priceMenuLine(l.menu, menu);
    if ('refusal' in priced) return priced;
    out.push(priced.line);
  }
  return { lines: out };
}

/** private.catering_settings as the context RPCs answer it: already clamped. */
export interface ContextSettings {
  require_quote: boolean;
  deposit_percent: number;
  balance_days: number;
  refund_tiers: { min_days: number; percent: number }[];
  deduction_percent: number;
  service_charge_percent: number;
  service_charge_taxed: boolean;
}

export function totalsFor(
  lines: readonly QuoteLine[],
  s: ContextSettings,
  o: { taxRate: number | string | null; discount: number; deliveryFee: number },
): QuoteTotals {
  return quoteTotals(lines, {
    taxRate: Number(o.taxRate ?? 0),
    discount: o.discount,
    deliveryFee: o.deliveryFee,
    serviceChargePercent: s.service_charge_percent,
    serviceChargeTaxed: s.service_charge_taxed,
  });
}

/** quote_delivery's answer: the fee, null when it cannot price the trip (no map point: it then has not looked at whether the branch delivers), or why it is refused. */
export function deliveryFeeOf(quote: unknown): { fee: number | null } | Refused {
  const q = (quote ?? {}) as { deliverable?: boolean; fee?: number | string; reason?: string; distance_km?: number; radius_km?: number };
  if (q.deliverable) return { fee: Number(q.fee) };
  if (q.reason === 'out_of_range') return { refusal: { error: 'out_of_range', distance_km: q.distance_km, radius_km: q.radius_km } };
  if (q.reason === 'delivery_not_entitled') return { refusal: featureNotEntitledBody('delivery') };
  return { fee: null };
}

/** The customer can accept at once, with no staff in between. A trip nobody could price waits for staff, or it would ride free. */
export function isInstant(s: Pick<ContextSettings, 'require_quote'>, channel: 'pickup' | 'delivery', fee: number | null): boolean {
  return !s.require_quote && (channel === 'pickup' || fee !== null);
}

// ---------------------------------------------------------------------------------------------
// Accepting and paying

/** catering_accept_context's answer, as far as the plan needs it. */
export interface AcceptContext {
  branch_id: string;
  payer_user_id: string;
  event_at: string;
  ready_at: string;
  version: number;
  totals: QuoteTotals;
  settings: ContextSettings;
  card_ready: boolean;
  saved_cards: boolean;
  cash_allowed: boolean;
}

/**
 * How an accepted quote is paid. No installments = at the event, where the branch must take cash for scheduled orders,
 * or by a company's invoice (`billed`), which needs neither cash nor a payment policy.
 */
export function acceptPlan(
  ctx: AcceptContext,
  tip: unknown,
  agree: unknown,
  nowMs: number,
  billed = false,
): { tip: number; installments: PlannedInstallment[]; schedule: { policy: Record<string, unknown> } } | Refused {
  if (!isMoney(tip, tipLimit(ctx.totals.subtotal))) return { refusal: { error: 'bad_tip' } };
  const s = ctx.settings;
  const installments = billed ? [] : cateringInstallments({
    totalCents: roundHalfUp(ctx.totals.total * 100) + roundHalfUp(tip * 100),
    depositPercent: s.deposit_percent,
    balanceDays: s.balance_days,
    eventAtMs: Date.parse(ctx.event_at),
    nowMs,
    cardReady: ctx.card_ready,
    autoCard: ctx.saved_cards,
  });
  if (!billed && installments.length === 0 && !ctx.cash_allowed) return { refusal: { error: 'payment_unavailable' } };
  if (installments.length > 0 && agree !== true) return { refusal: { error: 'policy_not_agreed' } };
  return {
    // 0.1 + 0.2 is in cents here, but not to catering_accept's exact numeric check.
    tip: roundHalfUp(tip * 100) / 100,
    installments,
    // catering_accept fills in the branch, the order and the payer.
    schedule: {
      policy: {
        refund_tiers: s.refund_tiers,
        processing_deduction_percent: s.deduction_percent,
        event_at: ctx.event_at,
        disclosed_at: new Date(nowMs).toISOString(),
        consent: SCHEDULE_CONSENT_VERSION,
      },
    },
  };
}

/**
 * How long an installment's pay link lives: 72 hours. A deposit or a full charge must be paid an hour before
 * the food is wanted (null: too late for one); a balance until then, and it is still owed after the event.
 */
export function linkTtlMs(kind: string, readyAtMs: number, nowMs: number): number | null {
  const left = readyAtMs - nowMs;
  if (kind === 'balance') return left > 0 ? Math.min(INSTALLMENT_LINK_TTL_MS, left) : INSTALLMENT_LINK_TTL_MS;
  return left > HOUR ? Math.min(INSTALLMENT_LINK_TTL_MS, left - HOUR) : null;
}

// ---------------------------------------------------------------------------------------------
// Refusals

/** HTTP status per refusal; one not listed (an event, a quote or a line as it stands) is a 409. */
const STATUS: Record<string, number> = {
  bad_request: 400,
  bad_tip: 400,
  not_signed_in: 401,
  forbidden: 403,
  feature_not_entitled: 403,
  not_found: 404,
  too_many_requests: 429,
  too_many_links: 429,
  server_error: 500,
};
export const statusOf = (r: Refusal): number => STATUS[r.error] ?? 409;

export interface DbError {
  code?: string;
  message?: string;
  details?: string | null;
}

/**
 * A database refusal as the browser gets it: `raise '<code>'` (P0001) with its JSON detail spread in. No
 * sign-in, or a token PostgREST would not take, is not_signed_in; anything else is ours (server_error).
 */
export function dbRefusal(err: DbError): Refusal {
  if (err.code === 'P0001' && err.message) {
    if (err.message === 'auth_required') return { error: 'not_signed_in' };
    if (err.message === 'feature_off') return featureNotEntitledBody('catering');
    // The order's billing trigger, when the branch stopped delivering after the quote.
    if (err.message === 'feature_not_entitled:delivery') return featureNotEntitledBody('delivery');
    let detail: unknown = null;
    try {
      detail = err.details ? JSON.parse(err.details) : null;
    } catch {
      // detail is not JSON: the code alone
    }
    return { ...(isObject(detail) ? detail : {}), error: err.message };
  }
  if (err.code === '42501' || err.code?.startsWith('PGRST30') || /jwt/i.test(err.message ?? '')) return { error: 'not_signed_in' };
  return { error: 'server_error' };
}
