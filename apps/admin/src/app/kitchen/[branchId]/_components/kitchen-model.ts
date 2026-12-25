/* Pure data and timing rules of the kitchen board, kept out of the 'use client' view so the
   server page can share the select and the rules can be unit-tested. */

import type { BranchRider } from '@favornoms/database/queries';
import {
  KITCHEN_MINUTES_MAX, LARGE_ORDER_PORTIONS, formatMoney, orderLeadMin, sortOrderLines,
} from '@favornoms/shared';
import {
  NO_STATION, findStation, isNoStation, isValidStationKey, sortStations, type KitchenStation,
} from '@/lib/kitchen-stations';
// What "low" and "none left" mean is the back office's rule (v_low_stock_items, the inventory
// table, the menu grid); the board reads the same one so the kitchen and the manager agree.
import { stockState } from '@/app/b/[branchId]/inventory/_components/stock-model';

/** Everything the board reads per ticket. page.tsx (first paint) and the view's reload() must
 *  select the same shape, or a refetch silently drops a field a card relies on. */
export const KITCHEN_ORDER_SELECT =
  'id, order_number, status, status_history, channel, created_at, customer_name, customer_notes, kitchen_notes, held, awaiting_payment, scheduled_for, table_id, group_order_id, prep_minutes, group:group_orders(title, kind, organizer_name, pickup_person_name), tables(table_number, display_name), order_items(id, menu_item_id, combo_id, combo_contents, item_name, quantity, notes, prep_status, station, modifiers, category_position, item_position, created_at, recipient_name), deliveries(id, status, driver_id, accepted_at, batch_id, batch_seq, offer_expires_at, dispatch_state, dispatch_round_started_at, dispatch_history, courier_job_id, courier_provider, courier_name, courier_pickup_eta, driver:drivers(id, full_name))';

export const ACTIVE_STATUSES = ['pending', 'confirmed', 'preparing', 'ready'];

export interface OrderItem {
  id: string;
  item_name: string;
  quantity: number;
  notes?: string | null;
  prep_status?: string | null;
  station?: string | null;
  modifiers?: unknown;
  menu_item_id?: string | null;
  combo_id?: string | null;
  /** The dishes inside a combo line, snapshotted by place-order. Shape is read defensively. */
  combo_contents?: unknown;
  /** Where the dish sits on the menu. A ticket lists its lines in that order (linesInMenuOrder). */
  category_position?: number | null;
  item_position?: number | null;
  created_at?: string | null;
  /** The person a Group Order's line is for (place-order's group mode); null on any other order. */
  recipient_name?: string | null;
}

/** The Group Order a ticket was sent for (the `group:group_orders` embed). */
export interface KitchenGroup {
  title: string | null;
  kind: string | null;
  organizer_name: string | null;
  pickup_person_name: string | null;
}

export interface Delivery {
  id: string;
  status: string;
  driver_id: string | null;
  accepted_at: string | null;
  batch_id?: string | null;
  batch_seq?: number | null;
  /** The open offer's deadline, while a rider is being asked. */
  offer_expires_at?: string | null;
  /** The server's dispatch state (docs/DISPATCH-FIXES-2026-10-05.md D7): searching | waiting | no_rider_found. */
  dispatch_state?: string | null;
  dispatch_round_started_at?: string | null;
  dispatch_history?: unknown;
  /** Set while an outside courier has this delivery; `driver_id` is then null. */
  courier_job_id?: string | null;
  courier_provider?: string | null;
  courier_name?: string | null;
  courier_pickup_eta?: string | null;
  driver?: { id: string; full_name: string | null } | null;
}

/** The delivery columns a card reads (Delivery above, minus the embed the payload never carries).
 *  A column the board starts showing must be added here too, or it waits for the next read. */
const BOARD_DELIVERY_FIELDS = [
  'id', 'status', 'driver_id', 'accepted_at', 'batch_id', 'batch_seq', 'offer_expires_at',
  'dispatch_state', 'dispatch_round_started_at', 'courier_job_id', 'courier_provider', 'courier_name', 'courier_pickup_eta',
] as const;

/** Does a deliveries realtime row change anything the board shows? A rider on a job rewrites the
 *  row with GPS every 3 s, and no card shows those columns. Only the keys the payload carries
 *  count; with no delivery held yet, any row is news. */
export function deliveryChangedForBoard(held: Delivery | null | undefined, payload: Partial<Delivery>): boolean {
  if (!held) return true;
  const h = held as unknown as Record<string, unknown>;
  const p = payload as Record<string, unknown>;
  if (BOARD_DELIVERY_FIELDS.some((key) => key in p && p[key] !== h[key])) return true;
  return 'dispatch_history' in p && JSON.stringify(p.dispatch_history) !== JSON.stringify(h.dispatch_history);
}

export type CourierLine =
  | { kind: 'searching' }
  /** Booked, and the company has not said when. */
  | { kind: 'booked' }
  | { kind: 'arriving'; minutes: number }
  | { kind: 'here' }
  | { kind: 'left' }
  | { kind: 'failed' };

/** Where an outside courier is, for the line a ticket shows in place of its rider. Null: no courier has it. */
export function courierLine(d: Delivery | null | undefined, nowMs: number): CourierLine | null {
  if (!d?.courier_job_id) return null;
  if (d.status === 'failed') return { kind: 'failed' };
  if (d.status === 'picked_up' || d.status === 'in_transit') return { kind: 'left' };
  if (d.status !== 'assigned') return { kind: 'searching' };
  const eta = parseTimestamp(d.courier_pickup_eta ?? null);
  if (Number.isNaN(eta)) return { kind: 'booked' };
  return eta <= nowMs ? { kind: 'here' } : { kind: 'arriving', minutes: Math.ceil((eta - nowMs) / 60_000) };
}

export interface Order {
  id: string;
  order_number: string;
  status: 'pending' | 'confirmed' | 'preparing' | 'ready' | string;
  /** [{ status, at }, …] appended by orders_status_history_trigger on every status change. */
  status_history?: unknown;
  channel: 'dine_in' | 'pickup' | 'delivery' | 'qr_ordering' | string;
  created_at: string;
  customer_name?: string | null;
  customer_notes?: string | null;
  kitchen_notes?: string | null;
  held?: boolean;
  /** A QR-transfer order whose money the merchant has not confirmed. Read from the ORDER
   *  row on purpose: payments is gated behind the 'payments.view' capability, which kitchen
   *  staff do not have, so an embedded payments check silently returns nothing and passes. */
  awaiting_payment?: boolean;
  scheduled_for?: string | null;
  table_id?: string | null;
  tables?: { table_number: string; display_name: string | null } | null;
  /** Set when the order is a Group Order's round; `group` is null when the group was purged. */
  group_order_id?: string | null;
  group?: KitchenGroup | null;
  /** This order's own prep time in minutes (orderLeadMin); null: the branch's lead. */
  prep_minutes?: number | null;
  order_items: OrderItem[];
  deliveries?: Delivery[];
}

/** A rider approved for this branch, from list_branch_riders. */
export interface DriverLite {
  id: string;
  full_name: string;
  phone: string | null;
  vehicle_type: string;
  /** Online at THIS branch (driver_branch_availability), not the global drivers flag. */
  is_online: boolean;
  /** Holds an assigned / picked-up / in-transit delivery right now. */
  busy: boolean;
  location_updated_at: string | null;
}

export function toDriverLite(r: BranchRider): DriverLite {
  return {
    id: r.driver_id,
    full_name: r.full_name,
    phone: r.phone,
    vehicle_type: r.vehicle_type,
    is_online: r.online,
    busy: r.active_delivery_id != null,
    location_updated_at: r.location_updated_at,
  };
}

/** A dish 86'd at this branch (menu_items.sold_out_until in the future). */
export interface SoldOutItem {
  id: string;
  name: string;
  sold_out_until: string;
}

/* ── branch settings the board reads ───────────────────────────────────── */

/** The branches.settings keys the board uses: pause and busy (OpsToggles writes them through
 *  patch_branch_settings), and the prep time, which with busy is the kitchen lead a scheduled
 *  ticket's clock starts from (kitchenLeadMin). The board used to read the whole settings object,
 *  the payment QR set-up included, to paint two buttons. */
export const OPS_SETTING_KEYS = ['orders_paused', 'busy_extra_prep_min', 'prep_time_min'] as const;

/** A PostgREST select of just those keys, each under its own name. `->` keeps the JSON type, so
 *  a boolean stays a boolean and a number a number. */
export const OPS_SETTINGS_SELECT = OPS_SETTING_KEYS.map((key) => `${key}:settings->${key}`).join(', ');

/** Those keys out of a row read with OPS_SETTINGS_SELECT, or out of the whole settings object that
 *  patch_branch_settings answers with; nothing else is kept. A key the branch never set comes back
 *  null and is left out, so the board falls back to its default for it. */
export function pickOpsSettings(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const row = raw as Record<string, unknown>;
  for (const key of OPS_SETTING_KEYS) if (row[key] != null) out[key] = row[key];
  return out;
}

/* ── menu availability ─────────────────────────────────────────────────── */

/** Everything the availability panel reads per dish. page.tsx (first paint) and the panel's re-read
 *  select the same shape, always with is_active = true: a dish taken off the menu is not the
 *  kitchen's to sell out or bring back (the sold-out strip follows the same rule). */
export const AVAILABILITY_SELECT =
  'id, name, display_order, track_stock, stock_quantity, low_stock_threshold, menu_categories(name, display_order)';

/** A dish on the menu at this branch, as the availability panel lists it. */
export interface AvailabilityItem {
  id: string;
  name: string;
  /** The menu category's name; null when the dish has none (or it could not be read). */
  category: string | null;
  categoryOrder: number;
  displayOrder: number;
  track_stock: boolean | null;
  stock_quantity: number | null;
  low_stock_threshold: number | null;
}

/** A dish with no category sorts after every category. */
const NO_CATEGORY_ORDER = Number.MAX_SAFE_INTEGER;

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nullableNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A row read with AVAILABILITY_SELECT, or null when it is not a dish. The category embed is read as
 *  an object or a one-element array, whichever PostgREST answers with. */
export function toAvailabilityItem(raw: unknown): AvailabilityItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  const embed = Array.isArray(row.menu_categories) ? row.menu_categories[0] : row.menu_categories;
  const cat = embed && typeof embed === 'object' ? (embed as Record<string, unknown>) : null;
  const category = cat && typeof cat.name === 'string' && cat.name.trim() !== '' ? cat.name : null;
  return {
    id: row.id,
    name: row.name,
    category,
    categoryOrder: category ? numberOr(cat?.display_order, 0) : NO_CATEGORY_ORDER,
    displayOrder: numberOr(row.display_order, 0),
    track_stock: typeof row.track_stock === 'boolean' ? row.track_stock : null,
    stock_quantity: nullableNumber(row.stock_quantity),
    low_stock_threshold: nullableNumber(row.low_stock_threshold),
  };
}

/** What the panel says about a dish's stock count. Read-only on the board: counting stock is
 *  inventory.manage (Inventory), which the kitchen role does not hold.
 *  - 'out': counted, and none left: nobody can order it until it is restocked;
 *  - 'low': counted, at or under its alert threshold;
 *  - null: not counted, or plenty left. */
export type StockBadge = { kind: 'out' } | { kind: 'low'; count: number } | null;

export function stockBadge(item: Pick<AvailabilityItem, 'track_stock' | 'stock_quantity' | 'low_stock_threshold'>): StockBadge {
  const state = stockState({ ...item, sold_out_until: null });
  if (state.count === null) return null;
  if (state.count <= 0) return { kind: 'out' };
  return state.isLow ? { kind: 'low', count: state.count } : null;
}

export type AvailabilityFilter = 'all' | 'soldOut' | 'low';
export const AVAILABILITY_FILTERS: readonly AvailabilityFilter[] = ['all', 'soldOut', 'low'];

/** Does a dish belong under a filter? 'soldOut' is what diners cannot order right now (86'd, or
 *  counted with none left); 'low' is every counted dish at or under its threshold, none left
 *  included (the back office's "low" too). */
export function matchesAvailabilityFilter(
  item: AvailabilityItem,
  filter: AvailabilityFilter,
  soldOutIds: ReadonlySet<string>,
): boolean {
  if (filter === 'all') return true;
  const badge = stockBadge(item);
  if (filter === 'low') return badge !== null;
  return soldOutIds.has(item.id) || badge?.kind === 'out';
}

export function availabilityCounts(
  items: readonly AvailabilityItem[],
  soldOutIds: ReadonlySet<string>,
): Record<AvailabilityFilter, number> {
  const counts: Record<AvailabilityFilter, number> = { all: 0, soldOut: 0, low: 0 };
  for (const item of items) {
    for (const f of AVAILABILITY_FILTERS) if (matchesAvailabilityFilter(item, f, soldOutIds)) counts[f] += 1;
  }
  return counts;
}

export interface AvailabilityGroup {
  category: string | null;
  items: AvailabilityItem[];
}

/** The panel's list: dishes whose name holds `query` (any case) under `filter`, grouped by menu
 *  category in menu order, and in menu order within a category. Dishes with no category last. */
export function availabilityGroups(
  items: readonly AvailabilityItem[],
  opts: { query: string; filter: AvailabilityFilter; soldOutIds: ReadonlySet<string> },
): AvailabilityGroup[] {
  const q = opts.query.trim().toLocaleLowerCase();
  const shown = items
    .filter((it) => (!q || it.name.toLocaleLowerCase().includes(q)) && matchesAvailabilityFilter(it, opts.filter, opts.soldOutIds))
    .sort(
      (a, b) =>
        a.categoryOrder - b.categoryOrder ||
        (a.category ?? '').localeCompare(b.category ?? '') ||
        a.displayOrder - b.displayOrder ||
        a.name.localeCompare(b.name),
    );
  const groups: AvailabilityGroup[] = [];
  for (const it of shown) {
    const last = groups[groups.length - 1];
    if (last && last.category === it.category) last.items.push(it);
    else groups.push({ category: it.category, items: [it] });
  }
  return groups;
}

/** Fold a menu_items row (a realtime UPDATE: every sale changes the stock count) into the panel's
 *  list. Returns the SAME array when nothing the panel shows changed. A dish taken off the menu
 *  leaves the list; a dish the list does not hold is left for the next read (its category name
 *  is not in the payload). */
export function mergeAvailability(
  list: AvailabilityItem[],
  row: {
    id?: string | null;
    name?: string | null;
    is_active?: boolean | null;
    display_order?: number | null;
    track_stock?: boolean | null;
    stock_quantity?: number | null;
    low_stock_threshold?: number | null;
  },
): AvailabilityItem[] {
  if (!row.id) return list;
  const idx = list.findIndex((it) => it.id === row.id);
  if (idx < 0) return list;
  if (row.is_active === false) return list.filter((it) => it.id !== row.id);
  const curr = list[idx]!;
  const next: AvailabilityItem = {
    ...curr,
    name: typeof row.name === 'string' && row.name !== '' ? row.name : curr.name,
    displayOrder: row.display_order != null ? numberOr(row.display_order, curr.displayOrder) : curr.displayOrder,
    track_stock: row.track_stock !== undefined ? row.track_stock : curr.track_stock,
    stock_quantity: row.stock_quantity !== undefined ? nullableNumber(row.stock_quantity) : curr.stock_quantity,
    low_stock_threshold:
      row.low_stock_threshold !== undefined ? nullableNumber(row.low_stock_threshold) : curr.low_stock_threshold,
  };
  const same =
    next.name === curr.name &&
    next.displayOrder === curr.displayOrder &&
    next.track_stock === curr.track_stock &&
    next.stock_quantity === curr.stock_quantity &&
    next.low_stock_threshold === curr.low_stock_threshold;
  if (same) return list;
  const out = list.slice();
  out[idx] = next;
  return out;
}

/* ── how a line and a ticket read ──────────────────────────────────────── */

/** A line's options as the cards list them: the board's, and the till's read-only kitchen view.
 *  The stored shape varies by writer, so it is read defensively. */
export function parseMods(m: unknown): { label: string; remove: boolean }[] {
  let arr: unknown[] = [];
  if (Array.isArray(m)) arr = m;
  else if (m && typeof m === 'object') arr = Object.values(m as Record<string, unknown>);
  const out: { label: string; remove: boolean }[] = [];
  for (const it of arr) {
    if (it == null) continue;
    if (typeof it === 'string') { out.push({ label: it, remove: /^(no|without|no-)\b/i.test(it) }); continue; }
    if (typeof it === 'object') {
      const o = it as Record<string, unknown>;
      const name = (o.name ?? o.label ?? o.option_name ?? o.title ?? o.value) as string | undefined;
      if (!name) continue;
      const price = Number(o.price ?? o.price_delta ?? o.extra_price ?? 0);
      const label = price > 0 ? `${name} (+${formatMoney(price)})` : String(name);
      out.push({ label, remove: /^(no|without|no-)\b/i.test(String(name)) });
    }
  }
  return out;
}

/** A note that is an allergy or diet warning, shown in red rather than as an ordinary note. */
export const ALLERGY_RE = /allerg|peanut|\bnut\b|gluten|shellfish|dairy|lactose|sesame|\bsoy\b|vegan|coeliac|celiac/i;

/** One dish inside a combo line. */
export interface ComboPart {
  menu_item_id: string | null;
  name: string;
  /** Per combo; the line's own quantity multiplies it. */
  quantity: number;
  station: string | null;
}

/* ── time ──────────────────────────────────────────────────────────────── */

/** Parse a timestamp as either JSON (ISO, "…Z") or Postgres text ("2026-09-18 00:45:33.573215+00")
 *  writes it — status_history holds both. Safari's Date.parse refuses the Postgres form. */
export function parseTimestamp(value: unknown): number {
  if (typeof value !== 'string' || value.trim() === '') return Number.NaN;
  const iso = value
    .trim()
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2})$/, '$1:00');
  return Date.parse(iso);
}

/** When the order last became 'ready', from its status history; null when it never did (or the
 *  history is unreadable). */
export function readyAtFromHistory(history: unknown): number | null {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i] as { status?: unknown; at?: unknown } | null;
    if (entry && typeof entry === 'object' && entry.status === 'ready') {
      const ms = parseTimestamp(entry.at);
      return Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}

/** Where a Ready ticket's clock starts. The history is the truth every tablet shares; a local
 *  stamp (this tab just pressed Ready and the UPDATE has not echoed back yet) wins only when it
 *  is newer. Never the page-load time: that restarted every Ready clock at 0:00 on reload. */
export function readyStartedMs(order: Pick<Order, 'status_history' | 'created_at'>, localReadyAt?: number): number {
  const fromHistory = readyAtFromHistory(order.status_history);
  const candidates = [fromHistory, localReadyAt].filter((v): v is number => v != null && Number.isFinite(v));
  if (candidates.length > 0) return Math.max(...candidates);
  return new Date(order.created_at).getTime();
}

/** Where a Ready ticket's aging clock starts (the timer, its colour, and the station's
 *  "drowning"): readyStartedMs, or for a booked order its booked time when that is later. A
 *  booking is due ready AT its time — the customer collects it then, or the rider does — so food
 *  finished early is not "late at the pass" while nobody is due to take it yet. Before customers
 *  could book a pickup (owner request 2026-12-12) a pickup was always ASAP and the ready time was
 *  the whole story; a 13:00 pickup finished at 12:40 then pulsed red from 12:45. The clock reads
 *  0:00 until the booked time, beside the ticket's "Due 13:00", and counts from there. */
export function readyClockStartMs(
  order: Pick<Order, 'status_history' | 'created_at' | 'scheduled_for'>,
  localReadyAt?: number,
): number {
  const readyAt = readyStartedMs(order, localReadyAt);
  const due = parseTimestamp(order.scheduled_for);
  return Number.isFinite(due) && due > readyAt ? due : readyAt;
}

/** The kitchen lead a ticket's clock is read with: one figure for every ticket, or one per ticket
 *  (the board keeps, for each booked ticket, the lead in force when it first drew it, so a Busy tap
 *  later does not move a clock that is already running). */
export type TicketLead = number | ((order: Pick<Order, 'id' | 'prep_minutes'>) => number);

function leadOf(lead: TicketLead, order: Pick<Order, 'id' | 'prep_minutes'>): number {
  return typeof lead === 'function' ? lead(order) : lead;
}

/** A ticket's kitchen lead in ms: its own prep time (orders.prep_minutes: a big group order's, or
 *  one set in the Scheduled drawer) over the branch's lead, Busy included. The release job's rule
 *  (private.order_lead_min), so the board starts a clock when the job lets the ticket out. */
export function orderLeadMs(order: Pick<Order, 'prep_minutes'>, opsSettings: unknown): number {
  return orderLeadMin(order.prep_minutes, opsSettings) * 60_000;
}

/** One tap of the Scheduled drawer's prep stepper, in minutes. */
export const PREP_STEP_MIN = 5;

/** The prep stepper's next value, kept to what set_order_prep_minutes takes (0 to a week). */
export function stepPrepMinutes(current: number, delta: number): number {
  return Math.min(KITCHEN_MINUTES_MAX, Math.max(0, Math.round(current) + delta));
}

/** When a ticket became the kitchen's work.
 *
 *  For a scheduled order that is the moment private.release_scheduled_orders() let it out —
 *  scheduled_for − the branch's kitchen lead (kitchenLeadMin: prep time plus any Busy extra) —
 *  not the moment the diner typed it in. The board passes each booked ticket the lead it first
 *  drew it with (TicketLead): read with the lead in force now, a Busy +20 tap made every booked
 *  ticket on the board 20 minutes older at once, chiming late and pulsing red. A pickup
 *  booked at 09:00 for 13:00 reached the board at 12:40 already showing 3h 40m, wearing the
 *  urgent red skin with a pulsing critical ring, and dragged its stations into "drowning",
 *  which made every genuinely late ticket beside it unreadable. */
export function workStartedMs(
  order: Pick<Order, 'id' | 'created_at' | 'scheduled_for' | 'prep_minutes'>,
  leadMs: TicketLead,
): number {
  const created = new Date(order.created_at).getTime();
  if (!order.scheduled_for) return created;
  const due = new Date(order.scheduled_for).getTime();
  if (!Number.isFinite(due)) return created;
  // Clamped to created_at: a slot booked for sooner than the lead time is released
  // immediately, and such a ticket has been work since it was placed.
  return Math.max(created, due - leadOf(leadMs, order));
}

/** Whole minutes until a held booking reaches the board: private.release_scheduled_orders() lets
 *  it out at scheduled_for − lead (the branch's kitchenLeadMin), not at its booked time, so the
 *  Scheduled drawer counts down to that. Rounded up, so it never says 0 while there is time left;
 *  0 once the release is due (the minute cron has not run yet). Null without a readable time. */
export function minutesToRelease(order: Pick<Order, 'scheduled_for'>, leadMs: number, now: number): number | null {
  const due = parseTimestamp(order.scheduled_for);
  if (!Number.isFinite(due)) return null;
  return Math.max(0, Math.ceil((due - leadMs - now) / 60_000));
}

/** A booking's time as the board writes it ("Due 11:30"): on the branch's clock, not the tablet's,
 *  and with the weekday when it is not today there (a lead can be up to a week). An unknown zone
 *  falls back to the device's rather than throwing; '' without a readable time. */
export function dueTimeLabel(iso: string | null | undefined, now: number, intlLocale: string, timeZone: string | null): string {
  const at = parseTimestamp(iso);
  if (!Number.isFinite(at)) return '';
  const zoned = (opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
    try {
      return new Intl.DateTimeFormat(intlLocale, { ...opts, timeZone: timeZone ?? undefined });
    } catch {
      return new Intl.DateTimeFormat(intlLocale, opts);
    }
  };
  const day = zoned({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const sameDay = day.format(at) === day.format(now);
  return zoned(sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
}

/** Seconds since `fromMs`. Only clock skew (a stamp slightly in the future) is clamped; an old
 *  ticket shows its real age — the 12-hour clamp used to paint a forgotten ticket as a calm 0:00. */
export function safeElapsedSec(fromMs: number, now: number): number {
  if (!Number.isFinite(fromMs)) return 0;
  const raw = Math.floor((now - fromMs) / 1000);
  return raw < 0 ? 0 : raw;
}

export interface TimerFormatters {
  hoursMinutes: (hours: number, minutes: number) => string;
  daysHours: (days: number, hours: number) => string;
}
export function fmtTimer(sec: number, f: TimerFormatters): string {
  if (sec < 3600) return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  if (sec < 86_400) return f.hoursMinutes(Math.floor(sec / 3600), Math.floor((sec % 3600) / 60));
  return f.daysHours(Math.floor(sec / 86_400), Math.floor((sec % 86_400) / 3600));
}

export type TierKey = 'fresh' | 'work' | 'warn' | 'late' | 'crit';
export function agingTierKey(sec: number, lane: string): TierKey {
  if (lane === 'ready') return sec < 180 ? 'fresh' : sec < 300 ? 'warn' : 'late';
  return sec < 300 ? 'fresh' : sec < 600 ? 'work' : sec < 900 ? 'warn' : sec < 1200 ? 'late' : 'crit';
}

export function laneOf(status: string): 'new' | 'cooking' | 'ready' {
  return status === 'preparing' ? 'cooking' : status === 'ready' ? 'ready' : 'new';
}

/* ── what is on the board ──────────────────────────────────────────────── */

/** A ticket the cooks should see. A ticket with no lines yet is held back: place-order writes
 *  the order and its items in separate requests, and an empty card is not work. */
export function isOnBoard(o: Order): boolean {
  return !o.held && !o.awaiting_payment && ACTIVE_STATUSES.includes(o.status) && o.order_items.length > 0;
}

/** What the board says about itself, as keys under kitchen.header. */
export interface BoardHealth {
  /** The full-width red bar: the board is not to be trusted while it is up. One at a time. */
  banner: 'connectionLost' | 'readFailed' | null;
  /** The header's status line. */
  status: 'statusLive' | 'statusReconnecting' | 'statusRetrying';
  /** May an empty lane say "All clear"? */
  allClear: boolean;
}

/** `socketHealthy`: realtime is connected. `readFailed`: the last read of the tickets was refused.
 *  A refused read used to leave an empty board saying "0 active · live" and "All clear, chef."
 *  (the select named a column the database did not have yet, and no ticket reached the kitchen);
 *  an empty lane is only "clear" when the read that emptied it worked. A dropped socket keeps its
 *  own bar and wins: it is the one that explains a failed read as well. */
export function boardHealth(socketHealthy: boolean, readFailed: boolean): BoardHealth {
  if (!socketHealthy) return { banner: 'connectionLost', status: 'statusReconnecting', allClear: !readFailed };
  if (readFailed) return { banner: 'readFailed', status: 'statusRetrying', allClear: false };
  return { banner: null, status: 'statusLive', allClear: true };
}

/** A line the cook has ticked off. */
export function isLineDone(it: Pick<OrderItem, 'prep_status'>): boolean {
  return it.prep_status === 'ready' || it.prep_status === 'served';
}

/** A ticket with its lines in menu order, category by category, as the bill lists them. Applied
 *  wherever lines reach the board (first paint, a re-read, a line's realtime UPDATE, which is how
 *  the owner reordering the menu arrives), so the cards, the batch view and the 86 list all read
 *  the same order. The same ticket comes back when its lines are already in order. */
export function linesInMenuOrder<T extends Pick<Order, 'order_items'>>(o: T): T {
  const sorted = sortOrderLines(o.order_items);
  return sorted.every((it, i) => it === o.order_items[i]) ? o : { ...o, order_items: sorted };
}

/* ── group orders (docs/phase2/wave2-group-ordering.md §10.1) ─────────── */

/** One person's lines on a Group Order's ticket; `name` null: lines nobody's name is on. */
export interface RecipientLines {
  name: string | null;
  lines: OrderItem[];
}

// A fixed locale, so the server's render and the tablet's list the names alike.
const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** A ticket's lines under the station filter, by the person each is for (recipient_name). Names in
 *  name order, the order the group was sent in (the rows' own order changes between reads); lines
 *  without a name last. Each person's lines keep the ticket's order (linesInMenuOrder). A person
 *  with nothing at the station is left out. An ordinary order has no names: one null group. */
export function linesByRecipient(order: Pick<Order, 'order_items'>, station: string | null = null): RecipientLines[] {
  const named = new Map<string, OrderItem[]>();
  const unnamed: OrderItem[] = [];
  for (const it of order.order_items) {
    if (!lineMatchesStation(it, station)) continue;
    const name = it.recipient_name?.trim();
    if (!name) unnamed.push(it);
    else named.set(name, [...(named.get(name) ?? []), it]);
  }
  const groups: RecipientLines[] = [...named]
    .sort(([a], [b]) => NAME_ORDER.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, lines]) => ({ name, lines }));
  if (unnamed.length > 0) groups.push({ name: null, lines: unnamed });
  return groups;
}

/** What a Group Order's ticket says above its lines. Null for any other order, which reads as it
 *  always has. */
export interface GroupTicket {
  /** The group's title; null when the group cannot be read (purged, or hidden from this account). */
  title: string | null;
  /** Who collects it; not for a delivery. */
  pickupBy: string | null;
  /** The portions when more than LARGE_ORDER_PORTIONS (the size that gets its own prep time). */
  bigOrderPortions: number | null;
}

export function groupTicket(order: Pick<Order, 'group_order_id' | 'group' | 'channel' | 'order_items'>): GroupTicket | null {
  if (!order.group_order_id) return null;
  const g = order.group ?? null;
  // As group-orders' portionsOf counts them (an edge-function file the admin app cannot import).
  const portions = order.order_items.reduce((n, it) => n + (Number(it.quantity) || 0), 0);
  return {
    title: g?.title?.trim() || null,
    pickupBy: order.channel === 'delivery' ? null : g?.pickup_person_name?.trim() || null,
    bigOrderPortions: portions > LARGE_ORDER_PORTIONS ? portions : null,
  };
}

/** Fold a menu_items row (a realtime UPDATE, or this board's own 86) into the sold-out strip.
 *  Returns the SAME array when nothing changed: menu_items is updated on every sale (stock), and
 *  a new array each time would repaint the board for nothing. A dish taken off the menu
 *  (is_active false) leaves the strip: "Back on sale" would not bring it back to the diners. */
export function mergeSoldOut(
  list: SoldOutItem[],
  row: { id?: string | null; name?: string | null; sold_out_until?: string | null; is_active?: boolean | null },
  now: number,
): SoldOutItem[] {
  if (!row.id) return list;
  const existing = list.find((s) => s.id === row.id);
  const until = parseTimestamp(row.sold_out_until);
  if (row.is_active === false || !Number.isFinite(until) || until <= now) {
    return existing ? list.filter((s) => s.id !== row.id) : list;
  }
  const name = row.name ?? existing?.name;
  if (!name) return list;
  if (existing && existing.name === name && existing.sold_out_until === row.sold_out_until) return list;
  return [...list.filter((s) => s.id !== row.id), { id: row.id, name, sold_out_until: row.sold_out_until as string }].sort(
    (a, b) => a.name.localeCompare(b.name),
  );
}

/** Lay a fresh read over the rows held in state.
 *
 *  A read is a snapshot of the moment it started. While it was in flight a cook may have tapped
 *  Start (an optimistic change, then its realtime echo), or a cancel may have removed a ticket;
 *  replacing everything with the snapshot put the card back in New, or brought a cancelled ticket
 *  back, until the next event. So a row changed here after the read began (`changedSince`) keeps
 *  the version held in state, and stays gone if it was removed. A held row the read could not see
 *  yet (an Undo put back a bumped ticket) stays when `keepUnseen` says so. Everything else is the
 *  read's. */
export function overlaySnapshot<T extends { id: string }>(
  held: T[],
  fresh: T[],
  changedSince: (id: string) => boolean,
  keepUnseen: (row: T) => boolean,
): T[] {
  const heldById = new Map(held.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of fresh) {
    seen.add(r.id);
    if (!changedSince(r.id)) {
      out.push(r);
      continue;
    }
    const h = heldById.get(r.id);
    if (h) out.push(h);
  }
  for (const h of held) if (!seen.has(h.id) && changedSince(h.id) && keepUnseen(h)) out.push(h);
  return out;
}

/* ── combos and stations ───────────────────────────────────────────────── */

/** The station key, filter value and ?station= value of the "No station" pill: lines whose dish has
 *  no station. It lives with the branch's stations (@/lib/kitchen-stations): the database refuses it
 *  as a station's key, so no station the merchant adds can take the pill's place. */
export { NO_STATION };

export function parseComboContents(raw: unknown): ComboPart[] {
  if (!Array.isArray(raw)) return [];
  const out: ComboPart[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const o = entry as Record<string, unknown>;
    const name = [o.name, o.item_name, o.menu_item_name].find((v) => typeof v === 'string' && v.trim() !== '') as
      | string
      | undefined;
    if (!name) continue;
    const qty = Number(o.quantity ?? o.qty ?? 1);
    const id = [o.menu_item_id, o.id].find((v) => typeof v === 'string' && v !== '') as string | undefined;
    out.push({
      menu_item_id: id ?? null,
      name,
      quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
      station: typeof o.station === 'string' && o.station !== '' ? o.station : null,
    });
  }
  return out;
}

/** The dishes of a combo line, as the card lists them; none for a dish line. */
export function comboParts(it: OrderItem): ComboPart[] {
  return it.menu_item_id ? [] : parseComboContents(it.combo_contents);
}

/** Where one dish of a combo is made: its station, or NO_STATION. */
export function partStation(p: ComboPart): string {
  return p.station ?? NO_STATION;
}

/** Where a line is made, as the station keys it counts toward:
 *  - a combo: the stations of the dishes inside it;
 *  - any other line (and a combo whose dishes are unreadable): its own station;
 *  - no station at all: NO_STATION, and nothing else.
 *  A line with no station used to be put on EVERY station, so that no ticket could vanish from every
 *  screen but "All". That filled the Dessert screen with the soups and the drink of a ticket placed
 *  before the owner had given those dishes a station. Such a line is now found under "No station",
 *  and order_items.station follows the menu while the order is in the kitchen (migration
 *  20260922110000_kitchen_station_follows_menu), so giving the dish a station moves the line. */
export function lineStationKeys(it: OrderItem): string[] {
  const parts = comboParts(it);
  if (parts.length > 0) return [...new Set(parts.map(partStation))];
  return [it.station || NO_STATION];
}

/** Does this line belong on the screen filtered to `station` (null: All)? */
export function lineMatchesStation(it: OrderItem, station: string | null): boolean {
  return !station || lineStationKeys(it).includes(station);
}

/** Within a combo only the filtered station's dishes count: the card greys the others, and the
 *  batch strip leaves them out. */
export function partMatchesStation(p: ComboPart, station: string | null): boolean {
  return !station || partStation(p) === station;
}

/** The station pills after "All", in order:
 *  - the branch's stations in use, in the merchant's order (display_order, as the menu page lists
 *    them): one an active dish is made at (`dishStations`), or a line on the board (a dish moved to a
 *    new station mid-service brings its pill along). A station nothing uses gets no pill;
 *  - "No station", only while a line on the board has none;
 *  - last, in key order, any key the branch's list does not hold: an old line's station.
 *  The active filter always keeps its pill, so the board is never filtered by something the bar does
 *  not show (the last ticket without a station bumped, the last dish moved off the station). */
export function stationPills(
  stations: readonly KitchenStation[],
  dishStations: readonly string[],
  board: Order[],
  active: string | null,
): string[] {
  const used = new Set(dishStations.filter((s) => s !== '' && !isNoStation(s)));
  let unassigned = isNoStation(active);
  for (const o of board) {
    for (const it of o.order_items) {
      for (const key of lineStationKeys(it)) {
        if (isNoStation(key)) unassigned = true;
        else used.add(key);
      }
    }
  }
  if (active && !isNoStation(active)) used.add(active);
  // The database refuses NO_STATION as a key; a list that held it anyway must not put a station
  // where the "No station" pill goes.
  const listed = sortStations(stations).map((s) => s.key).filter((key) => !isNoStation(key));
  const pills = listed.filter((key) => used.has(key));
  if (unassigned) pills.push(NO_STATION);
  const known = new Set(listed);
  pills.push(...[...used].filter((key) => !known.has(key)).sort());
  return pills;
}

/** The stations the branch's active dishes are made at, each once: what keeps a station's pill up
 *  with nothing on the board. page.tsx (first paint) and the view's reload() read the same rows:
 *  menu_items.station of the branch's dishes on the menu (a hidden dish sends no ticket). */
export function dishStationKeys(rows: readonly { station?: string | null }[] | null | undefined): string[] {
  const keys = (rows ?? []).map((r) => r.station ?? '').filter((key) => key !== '' && !isNoStation(key));
  return [...new Set(keys)];
}

/** The dish stations after a dish's realtime UPDATE: a dish on the menu saved into a station no
 *  active dish used adds it, so that station's pill comes up at once, not at the board's next read.
 *  Add-only: the payload does not say which station the dish left, and another dish may still use
 *  it (a pill left counting 0 goes with the next read). Returns `curr` itself when nothing changes,
 *  so a sale (every sale is a stock UPDATE) repaints nothing. */
export function withDishStation(
  curr: string[],
  dish: { station?: string | null; is_active?: boolean | null } | null | undefined,
): string[] {
  const key = dish?.station ?? '';
  if (!dish || dish.is_active === false || key === '' || isNoStation(key) || curr.includes(key)) return curr;
  return [...curr, key];
}

/** The filter a board opens with, from its ?station=:
 *  - none, or a value that cannot be a station's key (`?station=Hot`): All;
 *  - "No station", or a station the branch has: that one;
 *  - a key the branch no longer has (the station was deleted while this tablet was off): All, as an
 *    open board does when its station is deleted (stationDeleted). Unless a ticket on the board is
 *    still made there (an old line), so the pill has something to show;
 *  - the branch's list could not be read (`stations` null): kept, not guessed at, until the view's
 *    first read of the list checks it (filterAfterStationsRead). */
export function openingStation(
  param: unknown,
  stations: readonly KitchenStation[] | null,
  board: Order[],
): string | null {
  if (typeof param !== 'string' || param === '') return null;
  if (isNoStation(param)) return NO_STATION;
  if (!isValidStationKey(param)) return null;
  if (!stations || findStation(stations, param)) return param;
  return board.some((o) => o.order_items.some((it) => lineStationKeys(it).includes(param))) ? param : null;
}

/** Was the filtered station deleted? It was on the list the board held, and the newest read of the
 *  list no longer has it. A key the list never held (NO_STATION, an old line's station) was not
 *  deleted: its pill stays. */
export function stationDeleted(
  active: string | null,
  before: readonly KitchenStation[],
  after: readonly KitchenStation[],
): boolean {
  return !!active && !!findStation(before, active) && !findStation(after, active);
}

/** The filter after a new read of the branch's stations (`after`):
 *  - `before` is the list the board held: All if the filtered station was deleted (stationDeleted),
 *    else the filter as it stands;
 *  - `before` is null (the server's read failed, so ?station= was kept unchecked at first paint):
 *    checked now, as first paint would have (openingStation). stationDeleted cannot tell from an
 *    empty list, and a tablet pinned to a station deleted while it was off kept it for good. */
export function filterAfterStationsRead(
  active: string | null,
  before: readonly KitchenStation[] | null,
  after: readonly KitchenStation[],
  board: Order[],
): string | null {
  if (before === null) return openingStation(active, after, board);
  return stationDeleted(active, before, after) ? null : active;
}

export interface StationStat {
  /** Tickets on the board with at least one line made at this station. */
  count: number;
  /** One of those tickets is late or critical. */
  drown: boolean;
}

/** Each pill's figure, in TICKETS: the unit "All" counts in. Counting lines put "Hot 11" beside
 *  "All 5" on a board of five tickets. */
export function stationStats(board: Order[], pills: string[], isLate: (o: Order) => boolean): Record<string, StationStat> {
  const stats: Record<string, StationStat> = {};
  for (const s of pills) stats[s] = { count: 0, drown: false };
  for (const o of board) {
    const keys = new Set(o.order_items.flatMap(lineStationKeys));
    const late = isLate(o);
    for (const key of keys) {
      const stat = stats[key];
      if (!stat) continue;
      stat.count += 1;
      if (late) stat.drown = true;
    }
  }
  return stats;
}

export interface BatchGroup {
  name: string;
  qty: number;
  /** "#1234 ×2", one per line that went into the total. */
  sources: string[];
}

/** The batch strip: how many of each dish the tickets being cooked add up to, under the station
 *  filter. A combo counts as the dishes inside it (the cook makes two soups, not "a Family Meal"),
 *  and only the filtered station's dishes; any other line by the same rule as the cards. Dishes are
 *  grouped by name and modifiers (`modsKey`), the largest total first. */
export function batchGroups(
  cooking: Order[],
  station: string | null,
  modsKey: (modifiers: unknown) => string,
): BatchGroup[] {
  const map = new Map<string, BatchGroup>();
  const add = (name: string, mods: string, qty: number, ticket: string) => {
    const sig = `${name}|${mods}`;
    const g = map.get(sig) ?? { name, qty: 0, sources: [] };
    g.qty += qty;
    g.sources.push(`#${ticket} ×${qty}`);
    map.set(sig, g);
  };
  for (const o of cooking) {
    const ticket = o.order_number.slice(-4);
    for (const it of o.order_items) {
      const parts = comboParts(it);
      if (parts.length > 0) {
        for (const p of parts) if (partMatchesStation(p, station)) add(p.name, '', p.quantity * it.quantity, ticket);
        continue;
      }
      if (lineMatchesStation(it, station)) add(it.item_name, modsKey(it.modifiers), it.quantity, ticket);
    }
  }
  return [...map.values()].sort((a, b) => b.qty - a.qty);
}

/** What the card's 86 menu may mark sold out: a dish by its menu item id, and for a combo each
 *  dish inside it (a combo is not a menu item). Deduplicated by id. */
export function eightySixTargets(items: OrderItem[]): { id: string; name: string }[] {
  const seen = new Map<string, string>();
  for (const it of items) {
    if (it.menu_item_id) {
      if (!seen.has(it.menu_item_id)) seen.set(it.menu_item_id, it.item_name);
      continue;
    }
    for (const p of parseComboContents(it.combo_contents)) {
      if (p.menu_item_id && !seen.has(p.menu_item_id)) seen.set(p.menu_item_id, p.name);
    }
  }
  return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

/* ── sound rules ───────────────────────────────────────────────────────── */

export const REMINDER_INTERVAL_MS = 30_000;
/** A ticket older than this in New is left-over data (a test order from last month), not a
 *  diner waiting: it stays red on the board but does not ring all night. */
export const REMINDER_MAX_AGE_MS = 12 * 3600_000;

/** How long an ACCEPTED ticket ('confirmed') waiting in New keeps reminding: about three reminders
 *  over its first two minutes. */
export const CONFIRMED_REMINDER_WINDOW_MS = 2 * 60_000;

/** Should the 30-second reminder ring? Only for a ticket that has waited in New for at least one
 *  reminder period, and not so long that it is clearly abandoned:
 *  - 'pending' (nobody has accepted it; the diner is waiting for that): every 30 s until Accept or
 *    Start cooking;
 *  - 'confirmed' (accepted already; counter, cash and dine-in orders arrive this way without anyone
 *    in the kitchen having seen them): only while it is young (CONFIRMED_REMINDER_WINDOW_MS) and
 *    nobody has touched this screen since it arrived (`heard`). It used to ring until Start cooking,
 *    so a normal queue of accepted tickets chimed every 30 s all service and cooks muted the board,
 *    new-order chimes included. */
export function reminderDue(
  board: Order[],
  now: number,
  leadMs: TicketLead,
  heard: ReadonlySet<string> = new Set(),
): boolean {
  return board.some((o) => {
    if (laneOf(o.status) !== 'new') return false;
    const age = now - workStartedMs(o, leadMs);
    if (age < REMINDER_INTERVAL_MS - 1_000 || age >= REMINDER_MAX_AGE_MS) return false;
    if (o.status === 'pending') return true;
    return !heard.has(o.id) && age < CONFIRMED_REMINDER_WINDOW_MS;
  });
}

/** The tickets a tap on the board acknowledges: every ticket in New. A pending one keeps reminding
 *  anyway until it is accepted (reminderDue ignores `heard` for it); marking it here means the tap
 *  on its own Accept button, which lands while it is still pending, also counts as seen once the
 *  ticket turns 'confirmed'. */
export function heardOnTap(board: Order[]): string[] {
  return board.filter((o) => laneOf(o.status) === 'new').map((o) => o.id);
}

/** Tickets in New or Cooking whose clock is in the late / critical tier. Ready tickets are the
 *  pass's business, not the cooks', and are left out. */
export function lateTicketIds(board: Order[], now: number, leadMs: TicketLead): string[] {
  return board
    .filter((o) => {
      const lane = laneOf(o.status);
      if (lane === 'ready') return false;
      const tier = agingTierKey(safeElapsedSec(workStartedMs(o, leadMs), now), lane);
      return tier === 'late' || tier === 'crit';
    })
    .map((o) => o.id);
}

/** "A-2609-001234" → "1 2 3 4": a speech engine reads a bare 1234 as a number. */
export function speakableTicket(orderNumber: string): string {
  return orderNumber.slice(-4).split('').join(' ');
}
