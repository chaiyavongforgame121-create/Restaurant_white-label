import type {
  DashboardBookingChannel,
  DashboardKitchenOrder,
  DashboardScheduledDelivery,
  DashboardScheduledOrder,
  LiveDelivery,
} from '@favornoms/database/queries';
import { kitchenLeadMin } from '@favornoms/shared';
import {
  boardCounts,
  describeDelivery,
  OVERDUE_AFTER_MS,
  partitionStale,
  STALE_AFTER_MS,
} from '../../deliveries/_components/live-ops-model';
import type { NoRiderReason } from '../../deliveries/_components/dispatch-model';

// Everything the dashboard decides without React or the network. Every threshold here is
// either imported from the screen that owns it or mirrored with the line it came from:
// two screens disagreeing about the same number is worse than no number.
//
// Nothing here is worded: rows carry a reason code and a span, and the page puts them into
// the reader's language. Only the decisions live in this module.

export { OVERDUE_AFTER_MS, STALE_AFTER_MS };

/**
 * A ticket nobody has touched for this long is abandoned, not late. Same number and the
 * same reason as the delivery board's STALE_AFTER_MS and the kitchen display's
 * safeElapsedSec clamp (kitchen-view.tsx safeElapsedSec, 12 h) — imported, not re-typed.
 */
export const ABANDONED_AFTER_MS = STALE_AFTER_MS;
/** kitchen-view agingTier: a non-ready lane turns 'late' at 900 s. */
export const COOK_LATE_MS = 15 * 60_000;
/** kitchen-view agingTier: the ready lane turns 'late' at 300 s. */
export const PASS_LATE_MS = 5 * 60_000;
/** A diner who has not even been told yes. Deliberately tighter than COOK_LATE_MS. */
export const ACCEPT_LATE_MS = 10 * 60_000;
/** A booking this close that nobody has accepted is the merchant's problem now. */
export const SCHEDULED_SOON_MS = 3 * 60 * 60_000;
/**
 * A booking this close is drawn a step louder even once it is accepted: it is the next thing out
 * of the door. An hour is the lead time plus a delivery run with room to spare, and short enough
 * that a normal evening does not light up the whole list.
 */
export const BOOKING_DUE_SOON_MS = 60 * 60_000;
/**
 * How long past its booked time an unfinished booking stays on the list. Past that it is either
 * delivered or collected and nobody pressed the button, or forgotten test data — the kitchen and
 * delivery boards already have their own "stalled" rules for both.
 */
export const BOOKING_LATE_WINDOW_MS = 2 * 60 * 60_000;
/** How many of the upcoming bookings the dashboard lists before "See all". */
export const BOOKING_ROWS_SHOWN = 10;

/**
 * How long before its booked time a scheduled order is let into the kitchen, by the one shared
 * rule (kitchenLeadMin) that release_scheduled_orders (private.branch_kitchen_lead_min),
 * place-order and the kitchen board all follow: the prep time (else fifteen minutes) plus the
 * Busy extra while the kitchen has Busy on. Pass the whole settings object, Busy included: without
 * it, every booking names a later release than the database makes while Busy is on. A saved 0
 * prep time with Busy off ("let it in at the booked time") is an answer, not a gap. This once
 * used `||`, which read 0 as missing: every booking then said it would go to the kitchen fifteen
 * minutes before the database actually let it out, and was called stuck for those fifteen minutes.
 */
export function leadTimeMs(settings: Readonly<Record<string, unknown>>): number {
  return kitchenLeadMin(settings) * 60_000;
}

/**
 * A duration in the parts the screen writes it with: '<1 min', '3 min', '2 h 10 min', '3 d'.
 * Same cut-offs as the delivery board's ageLabel; `unknown` is its '—'.
 */
export type Span =
  | { unit: 'unknown' }
  | { unit: 'underMinute' }
  | { unit: 'minutes'; minutes: number }
  | { unit: 'hours'; hours: number; minutes: number }
  | { unit: 'days'; days: number };

/** Never negative; anything that is not a finite number is `unknown`. */
export function spanOf(ms: number | null | undefined): Span {
  if (ms == null || !Number.isFinite(ms)) return { unit: 'unknown' };
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return { unit: 'underMinute' };
  if (min < 60) return { unit: 'minutes', minutes: min };
  const h = Math.floor(min / 60);
  if (h < 24) return { unit: 'hours', hours: h, minutes: min % 60 };
  return { unit: 'days', days: Math.floor(h / 24) };
}

/** How long ago an ISO stamp was. */
export function spanSince(iso: string | null | undefined, nowMs: number): Span {
  if (!iso) return { unit: 'unknown' };
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? spanOf(nowMs - t) : { unit: 'unknown' };
}

/**
 * The right-hand column of a row. `waited` is how long it has sat there; `dueIn` is how long
 * until a booking is due. null prints nothing (stock has no waiting clock of its own).
 */
export type RowAge = { kind: 'waited' | 'dueIn'; span: Span } | null;

/** Why a row needs a human. The page turns each code into a sentence. */
export type RowReason =
  | { code: 'orderNotAccepted' }
  | { code: 'cookingLong'; minutes: number }
  | { code: 'acceptedNotStarted' }
  | { code: 'readyNotCollected' }
  | { code: 'deliveryWaitingKitchen' }
  | { code: 'deliveryKitchenReady' }
  /** `status` is the order's raw status code; the page labels it. */
  | { code: 'deliveryKitchenStatus'; status: string }
  | { code: 'deliveryLookingForRider' }
  | { code: 'deliveryAskedRiders'; count: number }
  /** Every eligible rider has been asked; the server offers it to the next one who becomes free. */
  | { code: 'deliveryWaiting'; count: number; reason: NoRiderReason | 'none' }
  /** The round ended with nobody (dispatch_state no_rider_found): nothing searches until staff start a new one. */
  | { code: 'deliveryNoRiderFound'; reason: NoRiderReason }
  /** Ready, waiting for a rider, and no round is running on the server. */
  | { code: 'deliveryNotSearching' }
  | { code: 'deliveryOwnStaff' }
  | { code: 'deliveryNoRiderHolds' }
  | { code: 'deliveryOfferExpired' }
  /** `reason` is what the rider typed, shown as written; null when nobody said. */
  | { code: 'deliveryFailed'; reason: string | null; startedAgo: Span }
  | { code: 'bookingNotAccepted' }
  | { code: 'bookingStillHeld' };

/** One line in Action Required: what it is, why it needs a human, how long it has waited. */
export interface ActionRow {
  key: string;
  /** '#A-2609-100001'. null only for a delivery with no order attached. */
  title: string | null;
  why: RowReason;
  age: RowAge;
  ageMs: number;
  href: string;
  /**
   * The order the row is about, when it is about one. A delivery row's key is the delivery's
   * own id (with its round, once that round found no rider), so this is how one order listed by
   * two buckets is recognised as one thing.
   */
  orderId?: string | null;
}

const byAgeDesc = (a: ActionRow, b: ActionRow) => b.ageMs - a.ageMs;

/**
 * status_history carries two stamp formats: place-order writes ISO
 * ('2026-09-06T15:22:07.534Z'), while the orders_after_status_update trigger writes
 * now()::text ('2026-09-06 15:26:50.190222+00'). Date.parse returns NaN for the second —
 * microsecond precision and a two-digit zone are both outside what it accepts — so the
 * space, the extra digits and the short offset are normalised before parsing, and the
 * result is verified rather than trusted.
 */
export function parseStamp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const iso = trimmed
    .replace(' ', 'T')
    .replace(/(T\d{2}:\d{2}:\d{2}\.\d{3})\d+/, '$1')
    .replace(/(T\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})$/, '$1$2:00');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/**
 * When this order last entered `ready`, or null. Only meaningful while the order still is
 * ready: recall_order puts a ticket back to `preparing` and leaves the old `ready` entry
 * behind, so reading this unconditionally would print a months-old age on live work.
 */
export function lastReadyAt(o: Pick<DashboardKitchenOrder, 'status_history'>): number | null {
  if (!Array.isArray(o.status_history)) return null;
  let latest: number | null = null;
  for (const entry of o.status_history) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (row.status !== 'ready') continue;
    const t = parseStamp(row.at);
    if (t != null && (latest == null || t > latest)) latest = t;
  }
  return latest;
}

/**
 * Where a ready ticket's "not collected" clock starts — kitchen-model's readyClockStartMs, the
 * board's own rule: when it last became ready (`fallback` when no stamp says), or, for a booked
 * order, its booked time if that is later. A pickup booked for 13:00 and finished at 12:40 keeps
 * nobody waiting until 13:00, because the customer is not due before then; counted from 12:40 it
 * was chased as "Ready on the pass, not collected" from 12:45 on.
 */
export function readyClockStartMs(
  o: Pick<DashboardKitchenOrder, 'status_history' | 'scheduled_for'>,
  fallback: number,
): number {
  const readyAt = lastReadyAt(o) ?? fallback;
  const due = o.scheduled_for ? parseStamp(o.scheduled_for) : null;
  return due != null && due > readyAt ? due : readyAt;
}

/**
 * When a ticket became the kitchen's work — kitchen-view's workStartedMs, verbatim. For a
 * scheduled order that is the moment release_scheduled_orders let it out, not the moment
 * the diner typed it in, or a lunch booked at breakfast lands on the board four hours late.
 */
export function workStartedMs(
  o: Pick<DashboardKitchenOrder, 'created_at' | 'scheduled_for'>,
  leadMs: number,
): number {
  const created = Date.parse(o.created_at);
  if (!o.scheduled_for) return created;
  const due = Date.parse(o.scheduled_for);
  if (!Number.isFinite(due)) return created;
  return Math.max(created, due - leadMs);
}

export type Lane = 'waiting' | 'cooking' | 'ready' | 'hidden';

/**
 * The kitchen display's lanes and its visibility filter, in one place. WAITING is the NEW
 * lane (pending + confirmed); held pre-orders live in their own drawer and awaiting_payment
 * tickets are not work yet, so neither is on the board and neither is counted here.
 */
export function laneOf(
  o: Pick<DashboardKitchenOrder, 'status' | 'held' | 'awaiting_payment'>,
): Lane {
  if (o.held || o.awaiting_payment) return 'hidden';
  if (o.status === 'pending' || o.status === 'confirmed') return 'waiting';
  if (o.status === 'preparing') return 'cooking';
  if (o.status === 'ready') return 'ready';
  return 'hidden';
}

export interface KitchenReading {
  waiting: number;
  cooking: number;
  ready: number;
  /** On the board more than 12 h: junk from an abandoned service, not urgency. */
  abandoned: number;
  /** Accepted work aging past the kitchen's own "late" threshold. */
  kitchenLate: ActionRow[];
  /** A diner waiting on someone: not accepted yet, or cooked and not collected. */
  customersWaiting: ActionRow[];
}

export function readKitchen(
  orders: readonly DashboardKitchenOrder[],
  nowMs: number,
  leadMs: number,
  branchId: string,
): KitchenReading {
  const reading: KitchenReading = {
    waiting: 0,
    cooking: 0,
    ready: 0,
    abandoned: 0,
    kitchenLate: [],
    customersWaiting: [],
  };
  const kitchenHref = `/kitchen/${branchId}`;

  for (const o of orders) {
    const lane = laneOf(o);
    if (lane === 'hidden') continue;
    if (lane === 'waiting') reading.waiting += 1;
    else if (lane === 'cooking') reading.cooking += 1;
    else reading.ready += 1;

    const started = workStartedMs(o, leadMs);
    // A booked ticket that is ready before its time has a clock that has not started yet: the
    // negative elapsed below skips it, so it is counted in its lane and chased by nothing.
    const from = lane === 'ready' ? readyClockStartMs(o, started) : started;
    const elapsed = nowMs - from;
    if (!Number.isFinite(elapsed) || elapsed < 0) continue;
    if (elapsed > ABANDONED_AFTER_MS) {
      reading.abandoned += 1;
      continue;
    }

    const base = {
      key: o.id,
      orderId: o.id,
      title: `#${o.order_number}`,
      ageMs: elapsed,
      age: { kind: 'waited', span: spanOf(elapsed) } as const,
    };
    // Split by WHO is waiting, so no ticket is counted in two buckets.
    if (o.status === 'pending' && elapsed > ACCEPT_LATE_MS) {
      reading.customersWaiting.push({
        ...base,
        href: `/b/${branchId}/orders?status=pending`,
        why: { code: 'orderNotAccepted' },
      });
    } else if ((o.status === 'confirmed' || o.status === 'preparing') && elapsed > COOK_LATE_MS) {
      reading.kitchenLate.push({
        ...base,
        href: kitchenHref,
        why:
          o.status === 'preparing'
            ? { code: 'cookingLong', minutes: COOK_LATE_MS / 60_000 }
            : { code: 'acceptedNotStarted' },
      });
    } else if (lane === 'ready' && o.channel !== 'delivery' && elapsed > PASS_LATE_MS) {
      reading.customersWaiting.push({
        ...base,
        href: kitchenHref,
        why: { code: 'readyNotCollected' },
      });
    }
  }

  reading.kitchenLate.sort(byAgeDesc);
  reading.customersWaiting.sort(byAgeDesc);
  return reading;
}

export interface DeliveryReading {
  inFlight: number;
  /** Rows the board parks as forgotten. Shown beside the tile so 0 does not read as broken. */
  stalled: number;
  unaccepted: ActionRow[];
  failed: ActionRow[];
}

/**
 * Why an overdue, unaccepted delivery is on the list: the second line the Live deliveries
 * board prints for the same row (its detail, else its label), as a code. Whether the row is
 * overdue at all stays describeDelivery's call; only the wording is mirrored here. Called
 * without assignments, as readDeliveries always did, so "Rider cancelled" never applies.
 *
 * A row still looking for a rider is read through describeDelivery itself, so the server's
 * round (deliveries.dispatch_state) speaks here exactly as it does on the board: a round that
 * ended as "no rider found" used to be listed as "Looking for a rider" while nothing was looking,
 * and a recalled ticket's delivery as a search while the food was back on the stove.
 */
export function unacceptedReason(d: LiveDelivery, selfDelivery: boolean, nowMs: number = Date.now()): RowReason {
  if (d.status === 'pending') {
    const kitchen = d.order?.status;
    if (kitchen === 'ready') return { code: 'deliveryKitchenReady' };
    if (kitchen) return { code: 'deliveryKitchenStatus', status: kitchen };
    return { code: 'deliveryWaitingKitchen' };
  }
  if (d.status === 'dispatching') {
    const detail = describeDelivery(d, nowMs, selfDelivery).detail;
    switch (detail.key) {
      case 'noRiderFound':
        return { code: 'deliveryNoRiderFound', reason: detail.reason };
      case 'waiting':
        return { code: 'deliveryWaiting', count: detail.count, reason: detail.reason };
      case 'notSearching':
        return { code: 'deliveryNotSearching' };
      case 'kitchenStatus':
        return { code: 'deliveryKitchenStatus', status: detail.status };
      case 'askedRiders':
        return { code: 'deliveryAskedRiders', count: detail.count };
      default:
        return { code: 'deliveryLookingForRider' };
    }
  }
  // `assigned` and not accepted. With no rider it is waiting on staff or on the pool; with a
  // rider, an offer still open is never overdue, so only an expired one reaches this list.
  if (!d.driver_id) {
    return selfDelivery ? { code: 'deliveryOwnStaff' } : { code: 'deliveryNoRiderHolds' };
  }
  return { code: 'deliveryOfferExpired' };
}

/**
 * The orders still held for their booked time, from every read that carries the flag.
 *
 * place-order creates a booking's delivery row the moment the diner books, as `pending`, and
 * neither the live-deliveries read nor describeDelivery knows the order is held — so half an hour
 * after tonight's booking was taken, its delivery counts as "overdue, nobody has taken it". It is
 * not waiting on anyone: release_scheduled_orders lets it into the kitchen at its lead time, and
 * a release that is late is the bookings group's "Not released", not a rider's problem.
 */
export function heldOrderIds(
  ...lists: ReadonlyArray<readonly { id: string; held: boolean }[]>
): Set<string> {
  const out = new Set<string>();
  for (const list of lists) for (const o of list) if (o.held) out.add(o.id);
  return out;
}

export function readDeliveries(
  all: readonly LiveDelivery[],
  nowMs: number,
  selfDelivery: boolean,
  branchId: string,
  /** See heldOrderIds. Only Action Required leaves them out; the tile still counts the board. */
  heldOrders: ReadonlySet<string> = new Set(),
): DeliveryReading {
  const { live, stale } = partitionStale(all, nowMs);
  const counts = boardCounts(live);
  // "In flight" is every live row the delivery board shows except `failed`, which is a job for a
  // human rather than food in motion. A round that found no rider is still an order waiting to go
  // out — it is also listed below as needing someone — and leaving it out made the tile drop by
  // one, as if the delivery had vanished.
  const inFlight =
    counts.waitingKitchen +
    counts.findingRider +
    counts.noRiderFound +
    counts.offered +
    counts.accepted +
    counts.onTheWay;

  const row = (d: LiveDelivery, href: string, why: RowReason): ActionRow => ({
    key: d.id,
    orderId: d.order?.id ?? null,
    href,
    ageMs: nowMs - Date.parse(d.created_at),
    age: { kind: 'waited', span: spanSince(d.created_at, nowMs) },
    title: d.order ? `#${d.order.order_number}` : null,
    why,
  });

  const deliveriesHref = `/b/${branchId}/deliveries`;
  const unaccepted = live
    .filter(
      (d) =>
        d.status === 'pending' ||
        d.status === 'dispatching' ||
        (d.status === 'assigned' && !d.accepted_at),
    )
    .filter((d) => !(d.order && heldOrders.has(d.order.id)))
    .filter((d) => describeDelivery(d, nowMs, selfDelivery).overdue)
    .map((d) => {
      const why = unacceptedReason(d, selfDelivery, nowMs);
      const listed = row(d, deliveriesHref, why);
      // A round ending with nobody is the moment someone has to act, even for a row already
      // listed as overdue while it was still searching. Its own key, once per round, is what
      // makes Action Required announce it (alert-model: a key not seen before is new).
      return why.code === 'deliveryNoRiderFound'
        ? { ...listed, key: `${d.id}:no-rider:${d.dispatch_round_started_at ?? ''}` }
        : listed;
    })
    .sort(byAgeDesc);

  // Failures are pulled from BOTH partitions: a rider's problem does not stop mattering
  // because it is twelve hours old — isStale only decides what the map draws. The age is
  // the delivery's own, because deliveries has no failed_at and no updated_at column.
  const failed = [...live, ...stale]
    .filter((d) => d.status === 'failed')
    .map((d) =>
      row(d, `/b/${branchId}/orders`, {
        code: 'deliveryFailed',
        reason: d.failed_reason ?? null,
        startedAgo: spanSince(d.created_at, nowMs),
      }),
    )
    .sort(byAgeDesc);

  return { inFlight, stalled: stale.length, unaccepted, failed };
}

/**
 * Pre-orders close enough to matter that nobody has taken responsibility for. `pending` is a
 * diner still waiting to hear yes; a `held` order whose lead time has already passed should
 * be on the board by now — release_scheduled_orders runs every minute, so if it is still
 * held something is wrong with it, not with the clock. Storefront bookings (delivery and pickup)
 * are not read here: readScheduledDeliveries has every one of them, near or far.
 */
export function readScheduled(
  rows: readonly DashboardScheduledOrder[],
  nowMs: number,
  leadMs: number,
  branchId: string,
): ActionRow[] {
  const href = `/b/${branchId}/orders?when=scheduled`;
  const out: ActionRow[] = [];
  for (const o of rows) {
    const due = Date.parse(o.scheduled_for);
    if (!Number.isFinite(due)) continue;
    const untilDue = Math.max(0, due - nowMs);
    const overdueRelease = o.held && due - leadMs < nowMs;
    if (o.status !== 'pending' && !overdueRelease) continue;
    out.push({
      key: o.id,
      title: `#${o.order_number}`,
      href,
      // For a booking the number a merchant acts on is the time LEFT, not the time since,
      // so that is what "how long has it waited" means in this one bucket.
      ageMs: untilDue,
      age: { kind: 'dueIn', span: spanOf(untilDue) },
      why: overdueRelease ? { code: 'bookingStillHeld' } : { code: 'bookingNotAccepted' },
    });
  }
  // Soonest first: the opposite of every other bucket, because here small means urgent.
  return out.sort((a, b) => a.ageMs - b.ageMs);
}

// ---------------------------------------------------------------------------------------
// Bookings: deliveries and pickups customers booked for a day and time
// ---------------------------------------------------------------------------------------

/**
 * Where a booking has got to, as the merchant would say it. One state per row, picked in the
 * order the checks are listed: payment blocks everything after it (the
 * orders_block_unpaid_transfer trigger keeps an unpaid transfer at `pending`), and a booking
 * still held past its release time is a fault whatever its status says. `onTheWay` is a delivery
 * with its rider; a pickup never reaches it (bookingState), its last state here is `ready`.
 */
export type BookingState =
  | 'unpaid'
  | 'stuckHeld'
  | 'notAccepted'
  | 'accepted'
  | 'inKitchen'
  | 'ready'
  | 'onTheWay';

/**
 * The catalogue key a row's state is worded with (dashboard.json bookings.state.*): the state
 * itself, except that a ready pickup is "Ready for collection" — it waits for the customer, not
 * for a rider. Kept apart from BookingState so the pill colours, keyed by state, need no new entry.
 */
export type BookingStateLabel = BookingState | 'readyForCollection';

export function bookingStateLabel(row: Pick<BookingRow, 'state' | 'channel'>): BookingStateLabel {
  return row.channel === 'pickup' && row.state === 'ready' ? 'readyForCollection' : row.state;
}

/**
 * How loudly a row is drawn. `strong` needs a human now; `normal` is the next thing out of the
 * door; `quiet` is simply coming up, listed so the owner can see the evening ahead.
 */
export type BookingWeight = 'strong' | 'normal' | 'quiet';

export interface BookingRow {
  key: string;
  orderNumber: string;
  /** As the diner typed it. */
  customerName: string | null;
  /** A booked delivery (the time the rider collects it here) or pickup (the time the customer does). */
  channel: DashboardBookingChannel;
  dueMs: number;
  /** Negative once the booked time has passed. */
  untilDueMs: number;
  /** When release_scheduled_orders lets it into the kitchen: the booked time less the lead. */
  releaseMs: number;
  state: BookingState;
  /**
   * Past its booked time and the restaurant's part not done: a delivery not on the road yet, a
   * pickup not ready yet. A ready pickup past its time is the customer's lateness, not the
   * restaurant's; once it has sat five minutes past that time, Customers waiting lists it
   * (readKitchen's readyNotCollected, counted from the booked time).
   */
  late: boolean;
  dueSoon: boolean;
  needsAction: boolean;
  /**
   * How an unpaid booking is being paid, when the page could tell (bookingPaymentMethods):
   * 'transfer' waits on a slip, 'card' on the diner's own card online. Null when it is paid, or
   * when the caller may not read payments (payments.view), so the words stay neutral.
   */
  unpaidBy: BookingPaymentMethod | null;
  /**
   * Another bucket lists this order already: a booking past its time is also a late kitchen
   * ticket, one nobody accepted is also a diner kept waiting, an unpaid one with its slip in is a
   * slip to approve. It is still drawn as needing action here; it is only not counted twice.
   */
  listedElsewhere: boolean;
  weight: BookingWeight;
  href: string;
}

export interface BookingReading {
  /** Soonest first, every row read; the page decides how many it lists. */
  rows: BookingRow[];
  /** Rows that need a human: the bucket's own "N need you". */
  needsAction: number;
  /**
   * Those of them no other bucket lists — the only ones this group adds to "N things waiting on
   * you". Counting a late booking in both groups said "2 things" about one order.
   */
  needsActionOnlyHere: number;
}

/**
 * Every order the given rows are about, plus any ids named directly (a slip is listed by its
 * payment, but it is about an order all the same).
 */
export function ordersListedIn(
  rowLists: ReadonlyArray<readonly ActionRow[]>,
  orderIds: readonly string[] = [],
): Set<string> {
  const out = new Set<string>(orderIds);
  for (const rows of rowLists) for (const r of rows) if (r.orderId) out.add(r.orderId);
  return out;
}

/** How a booking is paid, as far as the dashboard needs to know it. */
export type BookingPaymentMethod = 'card' | 'transfer';

/**
 * The payment method of each unpaid booking, from its payments rows. A storefront card order is
 * a Stripe card row (docs/PAYMENTS-STRIPE-CONNECT-2026-09-24.md); it waits on the diner's card
 * and is cancelled by itself if not paid in time, so it must not be worded as a transfer or flagged
 * as the restaurant's job. A card row wins over a transfer row: an order has one or the other.
 */
export function bookingPaymentMethods(
  rows: ReadonlyArray<{ order_id: string; method: string; gateway?: string | null }>,
): Map<string, BookingPaymentMethod> {
  const out = new Map<string, BookingPaymentMethod>();
  for (const r of rows) {
    if (r.method === 'card' && r.gateway === 'stripe') out.set(r.order_id, 'card');
    else if (r.method === 'transfer' && !out.has(r.order_id)) out.set(r.order_id, 'transfer');
  }
  return out;
}

export function bookingState(
  o: Pick<DashboardScheduledDelivery, 'status' | 'held' | 'awaiting_payment' | 'channel'>,
  releaseMs: number,
  nowMs: number,
): BookingState {
  if (o.awaiting_payment) return 'unpaid';
  // readScheduled's overdueRelease, for the same reason: the release job runs every minute.
  if (o.held && releaseMs < nowMs) return 'stuckHeld';
  switch (o.status) {
    case 'pending':
      return 'notAccepted';
    case 'confirmed':
      return o.held ? 'accepted' : 'inKitchen';
    case 'preparing':
      return 'inKitchen';
    case 'ready':
      return 'ready';
    case 'out_for_delivery':
      // No rider carries a pickup. Should a pickup ever carry this status it is still waiting at
      // the pass, and "On the way" would send the merchant looking for a rider who does not exist.
      return o.channel === 'pickup' ? 'ready' : 'onTheWay';
    default:
      // The read asks for unfinished statuses only; anything new is shown as accepted
      // rather than dropped, which would hide a booking.
      return 'accepted';
  }
}

/**
 * Whether the restaurant's part of a booking is done: a delivery handed to its rider, a pickup
 * ready for its customer. Past its booked time, a booking short of this is late.
 */
function handedOver(channel: DashboardBookingChannel, state: BookingState): boolean {
  return channel === 'pickup' ? state === 'ready' : state === 'onTheWay';
}

/**
 * Every booking still to go out — booked deliveries and, since 2026-12-12, booked pickups — with
 * what each one needs. A booking nobody has accepted needs a human however far off it is — the
 * diner is waiting to hear yes, and accepting it is the whole job — so unlike readScheduled there
 * is no "due soon" gate on that. An unpaid one only becomes the merchant's problem close to its
 * time (until then it is the diner's move, and the slip queue already asks for the decision once a
 * slip is in). An unpaid card booking never does: only the diner can pay it, online, and the
 * expiry job cancels it if they do not, so there is nothing for the restaurant to chase.
 */
export function readScheduledDeliveries(
  rows: readonly DashboardScheduledDelivery[],
  nowMs: number,
  leadMs: number,
  branchId: string,
  /** Orders another bucket already lists (ordersListedIn). */
  listedElsewhere: ReadonlySet<string> = new Set(),
  /** How each unpaid booking is paid (bookingPaymentMethods); missing when unknown. */
  paymentMethods: ReadonlyMap<string, BookingPaymentMethod> = new Map(),
): BookingReading {
  const out: BookingRow[] = [];
  for (const o of rows) {
    const dueMs = Date.parse(o.scheduled_for);
    if (!Number.isFinite(dueMs)) continue;
    const untilDueMs = dueMs - nowMs;
    const releaseMs = dueMs - leadMs;
    // No channel is a delivery: until the read took pickups too (2026-12-12) it took nothing else.
    const channel: DashboardBookingChannel = o.channel === 'pickup' ? 'pickup' : 'delivery';
    const state = bookingState({ ...o, channel }, releaseMs, nowMs);
    const unpaidBy = state === 'unpaid' ? (paymentMethods.get(o.id) ?? null) : null;
    const late = untilDueMs < 0 && !handedOver(channel, state);
    const dueSoon = untilDueMs <= BOOKING_DUE_SOON_MS;
    const needsAction =
      state === 'notAccepted' ||
      state === 'stuckHeld' ||
      (state === 'unpaid' && dueSoon && unpaidBy !== 'card') ||
      late;
    out.push({
      key: o.id,
      orderNumber: o.order_number,
      customerName: o.customer_name?.trim() || null,
      channel,
      dueMs,
      untilDueMs,
      releaseMs,
      state,
      late,
      dueSoon,
      needsAction,
      unpaidBy,
      listedElsewhere: listedElsewhere.has(o.id),
      weight: needsAction ? 'strong' : dueSoon && state !== 'onTheWay' ? 'normal' : 'quiet',
      // The order itself, found by its number, and not the scheduled filter: that one starts
      // at now(), so it would not show a booking that is already late.
      href: `/b/${branchId}/orders?q=${encodeURIComponent(o.order_number)}`,
    });
  }
  // By booked time, as the kitchen needs them; the number breaks a tie so two bookings for the
  // same slot do not swap places on every refresh.
  out.sort((a, b) => a.dueMs - b.dueMs || a.orderNumber.localeCompare(b.orderNumber));
  return {
    rows: out,
    needsAction: out.filter((r) => r.needsAction).length,
    needsActionOnlyHere: out.filter((r) => r.needsAction && !r.listedElsewhere).length,
  };
}
