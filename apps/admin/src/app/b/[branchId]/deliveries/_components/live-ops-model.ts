import type { BranchRider, LiveDelivery } from '@favornoms/database/queries';
import type { CourierMode, CourierProvider } from '../../branch/_components/courier-settings-model';
import {
  dispatchLine,
  findRiderAction,
  type DispatchAnswer,
  type DispatchLine,
  type FindRiderAction,
  type NoRiderReason,
  type OfferRef,
} from './dispatch-model';

// The dispatch wording both boards share lives in dispatch-model; re-exported so this board's
// callers keep one import.
export {
  describeDispatchFailure,
  type DispatchFailure,
  type DispatchFailureKey,
  type DispatchFailureText,
} from './dispatch-model';

// Everything the Live deliveries board decides without touching React or the network:
// what a card says (as keys and values — the view words it in the reader's language),
// whether a row is stale, which rider positions are real, which actions apply. Kept pure so
// the rules can be tested against the shapes that actually broke the screen (a "ETA 37104
// min" card, a scooter with no rider).

export type BadgeVariant = 'muted' | 'warning' | 'info' | 'default' | 'success' | 'danger';

/** A pending/dispatching row older than this has been forgotten, not delayed. */
export const OVERDUE_AFTER_MS = 30 * 60_000;
/**
 * Older than this and the row is a leftover — an abandoned test order, a kitchen that
 * never bumped the ticket. Live data at one branch carried 13 of them from June to
 * September, all "Finding driver". They are parked in their own section and kept off the
 * map so the real work is what the eye lands on, but every one stays actionable.
 */
export const STALE_AFTER_MS = 12 * 60 * 60_000;
/** An ETA is only believed while the fix it was computed from is this fresh. */
export const ETA_FRESH_MS = 10 * 60_000;
/** Longer than this is not an ETA anyone will wait for; it is arithmetic on a dead fix. */
export const ETA_MAX_MIN = 180;
/** arriving_at means "the rider is at the door" only for a little while afterwards. */
export const ARRIVING_WINDOW_MS = 30 * 60_000;

/**
 * One rider's turn at a delivery (public.delivery_assignments). The delivery row is reused by
 * every re-dispatch, so this is the only place a rider's own cancellation reason survives —
 * requeue_failed_delivery nulls deliveries.failed_reason, and a pre-pickup rider cancel never
 * wrote it at all.
 */
export interface DeliveryAssignmentRef {
  id: string;
  delivery_id: string;
  seq: number;
  driver_id: string;
  status: string;
  end_kind: string | null;
  end_reason: string | null;
  offered_at: string;
  ended_at: string | null;
}

/** The most recently ended turn that somebody actually explained. Null when nobody did. */
export function lastEndedWithReason(
  assignments: readonly DeliveryAssignmentRef[],
): DeliveryAssignmentRef | null {
  let best: DeliveryAssignmentRef | null = null;
  for (const a of assignments) {
    if (!a.ended_at || !a.end_reason) continue;
    if (!best || a.seq > best.seq) best = a;
  }
  return best;
}

/**
 * A duration in the parts the board writes it with: '<1 min', '3 min', '2 h 10 min', '3 d'.
 * `unknown` is drawn as '—'.
 */
export type AgeSpan =
  | { unit: 'unknown' }
  | { unit: 'underMinute' }
  | { unit: 'minutes'; minutes: number }
  | { unit: 'hours'; hours: number; minutes: number }
  | { unit: 'days'; days: number };

/** The badge on a card, as a key under `deliveries.status`. */
export type StatusLabelKey =
  | 'waitingKitchen'
  | 'findingRider'
  | 'noRiderFound'
  | 'notSearching'
  | 'readyToGo'
  | 'riderAccepted'
  | 'offered'
  | 'pickedUp'
  | 'arriving'
  | 'onTheWay'
  | 'failed'
  | 'unknown';

export interface StatusLabel {
  key: StatusLabelKey;
  /** The raw delivery status, only for `unknown`. */
  status?: string;
}

/**
 * The second line on a card, as a key under `deliveries.detail` plus what the sentence needs.
 * `reason` is always text somebody typed (a rider, a failed drop) and is shown as written.
 */
export type DeliveryDetail =
  /** Nothing worth saying. */
  | { key: 'none' }
  | { key: 'kitchenReady' }
  /** `status` is the order's own status code (orders.status). */
  | { key: 'kitchenStatus'; status: string }
  | { key: 'riderCancelled'; reason: string }
  | { key: 'askedRiders'; count: number }
  | { key: 'lookingForRider' }
  /** Every eligible rider has been asked; the server waits for one to become free. */
  | { key: 'waiting'; count: number; reason: NoRiderReason | 'none' }
  /** The round's search window ran out (only ever on the server's word). */
  | { key: 'noRiderFound'; reason: NoRiderReason }
  /** Ready, waiting for a rider, and nothing on the server is looking. */
  | { key: 'notSearching' }
  | { key: 'selfStaff' }
  | { key: 'noRiderHolds' }
  | { key: 'acceptedAgo'; age: AgeSpan }
  | { key: 'expiresIn'; countdown: string }
  | { key: 'offerExpired' }
  | { key: 'eta'; minutes: number }
  | { key: 'pickedUpAgo'; age: AgeSpan }
  | { key: 'atDoor' }
  | { key: 'etaUnknown' }
  /** A recorded failure reason, printed as written. */
  | { key: 'reason'; reason: string }
  | { key: 'noReason' };

export interface DeliveryDescription {
  label: StatusLabel;
  variant: BadgeVariant;
  /** Second line under the badge. `none` when there is nothing worth saying. */
  detail: DeliveryDetail;
  overdue: boolean;
}

/** The typed words a detail line already quotes, so the card does not print them twice. */
export function detailQuote(detail: DeliveryDetail): string | null {
  return detail.key === 'riderCancelled' || detail.key === 'reason' ? detail.reason : null;
}

function msSince(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return nowMs - t;
}

/** How long ago an ISO stamp was, in the units a person would use. Never negative. */
export function ageSpan(iso: string | null | undefined, nowMs: number): AgeSpan {
  const ms = msSince(iso, nowMs);
  if (ms == null) return { unit: 'unknown' };
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return { unit: 'underMinute' };
  if (min < 60) return { unit: 'minutes', minutes: min };
  const h = Math.floor(min / 60);
  if (h < 24) return { unit: 'hours', hours: h, minutes: min % 60 };
  return { unit: 'days', days: Math.floor(h / 24) };
}

/** 'm:ss' for a countdown; clamps at 0:00. */
export function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/**
 * Where the rider on this job is — or null. A position is only real when the row still
 * has a rider AND the rider is actually moving for it. reject_dispatch, offer expiry and
 * cancellation clear driver_id but leave driver_lat/lng behind, and a pending row cannot
 * have a rider position by definition; drawing those put a scooter on the map that
 * nobody was riding.
 */
export function riderPosition(
  d: Pick<LiveDelivery, 'driver_id' | 'driver_lat' | 'driver_lng' | 'status' | 'courier_job_id'>,
): { lat: number; lng: number } | null {
  if (!d.driver_id && !d.courier_job_id) return null;
  if (d.status !== 'assigned' && d.status !== 'picked_up' && d.status !== 'in_transit') return null;
  const { driver_lat: lat, driver_lng: lng } = d;
  if (lat == null || lng == null) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

export function dropoffPosition(d: Pick<LiveDelivery, 'dropoff_lat' | 'dropoff_lng'>): { lat: number; lng: number } | null {
  const { dropoff_lat: lat, dropoff_lng: lng } = d;
  if (lat == null || lng == null) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

/**
 * An ETA worth printing, or null. set_driver_location recomputes current_eta_min on every
 * ping, so a value that is enormous, or that rode in on a fix from last week, is not an
 * estimate — it is the last thing a dead rider session wrote.
 */
export function saneEta(
  etaMin: number | null | undefined,
  locationUpdatedAt: string | null | undefined,
  nowMs: number,
): number | null {
  if (etaMin == null || !Number.isFinite(etaMin)) return null;
  if (etaMin < 0 || etaMin > ETA_MAX_MIN) return null;
  const age = msSince(locationUpdatedAt, nowMs);
  if (age == null || age > ETA_FRESH_MS) return null;
  return Math.round(etaMin);
}

/** True while an offer is still open for the rider to answer. */
export function offerOpen(d: Pick<LiveDelivery, 'status' | 'driver_id' | 'accepted_at' | 'offer_expires_at'>, nowMs: number): boolean {
  if (d.status !== 'assigned' || !d.driver_id || d.accepted_at) return false;
  const exp = d.offer_expires_at ? new Date(d.offer_expires_at).getTime() : NaN;
  return Number.isFinite(exp) && exp > nowMs;
}

/** What else a card's dispatch line is read with, beyond its own row. */
export interface DispatchContext {
  /** The other stops of this delivery's stack (same batch_id): one round, one rider count. */
  stack?: readonly LiveDelivery[];
  /** This screen's last dispatch-driver answer for the delivery. */
  answer?: DispatchAnswer | null;
  /** The rider turns of the other stops, so a rider asked for either stop counts once. */
  stackAssignments?: readonly DeliveryAssignmentRef[];
}

/** Rider turns as the dispatch model counts them: who was offered, and when. */
function offersOf(assignments: readonly DeliveryAssignmentRef[]): OfferRef[] {
  return assignments.map((a) => ({ driver_id: a.driver_id, offered_at: a.offered_at }));
}

/**
 * A delivery still waiting for a rider whose order the kitchen has not marked ready (or has taken
 * back from the pass). No rider should be on their way to it yet, so it is the kitchen's, whatever
 * dispatch state an older round left on the row. Unknown when the order was not read. An outside
 * courier is booked while the food still cooks, so with one the search is real.
 */
export function kitchenNotReady(d: Pick<LiveDelivery, 'status' | 'order' | 'courier_job_id'>): boolean {
  if (d.courier_job_id) return false;
  if (d.status !== 'pending' && d.status !== 'dispatching') return false;
  const kitchen = d.order?.status;
  return kitchen === 'pending' || kitchen === 'confirmed' || kitchen === 'preparing';
}

/** The server's dispatch state for one card, read with its stack, turns and last answer. */
export function liveDispatchLine(
  d: LiveDelivery,
  nowMs: number,
  assignments: readonly DeliveryAssignmentRef[] = [],
  ctx: DispatchContext = {},
): DispatchLine {
  return dispatchLine(d, {
    nowMs,
    stack: ctx.stack ?? [],
    answer: ctx.answer ?? null,
    offers: offersOf([...assignments, ...(ctx.stackAssignments ?? [])]),
  });
}

export function describeDelivery(
  d: LiveDelivery,
  nowMs: number,
  selfDelivery: boolean,
  assignments: readonly DeliveryAssignmentRef[] = [],
  ctx: DispatchContext = {},
): DeliveryDescription {
  const age = msSince(d.created_at, nowMs) ?? 0;
  const kitchen = d.order?.status;

  if (d.courier_job_id) {
    // No round, no offer and no rider to accept. The card's courier line says who and when.
    const detail: DeliveryDetail = { key: 'none' };
    switch (d.status) {
      case 'dispatching':
        // Booked while the food cooks, often for an order placed days ahead: late only once food is waiting for it.
        return {
          label: { key: 'findingRider' },
          variant: 'warning',
          detail,
          overdue: kitchen === 'ready' && age > OVERDUE_AFTER_MS,
        };
      case 'assigned':
        return { label: { key: 'riderAccepted' }, variant: 'info', detail, overdue: false };
      case 'failed':
        return { label: { key: 'failed' }, variant: 'danger', detail, overdue: true };
    }
  }

  switch (d.status) {
    case 'pending': {
      const detail: DeliveryDetail =
        kitchen === 'ready'
          ? { key: 'kitchenReady' }
          : kitchen
            ? { key: 'kitchenStatus', status: kitchen }
            : { key: 'none' };
      return { label: { key: 'waitingKitchen' }, variant: 'muted', detail, overdue: age > OVERDUE_AFTER_MS };
    }
    case 'dispatching': {
      const overdue = age > OVERDUE_AFTER_MS;
      // The kitchen is not done with it: a ticket recalled from the pass, or a row from before the
      // rounds left 'dispatching' under an order the kitchen never finished. Nothing is offered to a
      // rider for food that is not cooked, and the search starts when the kitchen marks it ready,
      // so the card says what it waits for — not a search state, not a button it does not show.
      if (kitchenNotReady(d)) {
        return {
          label: { key: 'waitingKitchen' },
          variant: 'muted',
          detail: { key: 'kitchenStatus', status: kitchen! },
          overdue,
        };
      }
      const line = liveDispatchLine(d, nowMs, assignments, ctx);
      // The verdict is the server's (deliveries.dispatch_state), never a clock on this side.
      if (line.kind === 'noRiderFound') {
        return {
          label: { key: 'noRiderFound' },
          variant: 'danger',
          detail: { key: 'noRiderFound', reason: line.reason },
          overdue: true,
        };
      }
      if (line.kind === 'notStarted') {
        return { label: { key: 'notSearching' }, variant: 'danger', detail: { key: 'notSearching' }, overdue };
      }
      // A row back in the pool because a rider walked away is not the same as a row nobody has
      // answered yet, and "Asked 3 riders so far" said nothing about which one it was. The
      // rider's own words win over the count whenever there are any.
      const walked = lastEndedWithReason(assignments);
      if (walked?.end_reason && walked.end_kind?.startsWith('driver_cancelled')) {
        return {
          label: { key: 'findingRider' },
          variant: 'warning',
          detail: { key: 'riderCancelled', reason: walked.end_reason },
          overdue,
        };
      }
      if (line.kind === 'waiting') {
        return {
          label: { key: 'findingRider' },
          variant: 'warning',
          detail: { key: 'waiting', count: line.asked, reason: line.why ?? 'none' },
          overdue,
        };
      }
      // Searching, or read without dispatch_state (the count then falls back to the attempts the
      // row records, which is what this card printed before the server ran rounds).
      const n = line.kind === 'unknown' ? Math.max(line.asked, d.dispatch_attempts) : 'asked' in line ? line.asked : 0;
      const detail: DeliveryDetail = n > 0 ? { key: 'askedRiders', count: n } : { key: 'lookingForRider' };
      return { label: { key: 'findingRider' }, variant: 'warning', detail, overdue };
    }
    case 'assigned': {
      if (!d.driver_id) {
        return selfDelivery
          ? { label: { key: 'readyToGo' }, variant: 'info', detail: { key: 'selfStaff' }, overdue: age > OVERDUE_AFTER_MS }
          : { label: { key: 'findingRider' }, variant: 'warning', detail: { key: 'noRiderHolds' }, overdue: age > OVERDUE_AFTER_MS };
      }
      if (d.accepted_at) {
        return {
          label: { key: 'riderAccepted' },
          variant: 'info',
          detail: { key: 'acceptedAgo', age: ageSpan(d.accepted_at, nowMs) },
          overdue: false,
        };
      }
      const exp = d.offer_expires_at ? new Date(d.offer_expires_at).getTime() : NaN;
      if (Number.isFinite(exp) && exp > nowMs) {
        return {
          label: { key: 'offered' },
          variant: 'warning',
          detail: { key: 'expiresIn', countdown: formatCountdown(exp - nowMs) },
          overdue: false,
        };
      }
      return { label: { key: 'offered' }, variant: 'warning', detail: { key: 'offerExpired' }, overdue: true };
    }
    case 'picked_up': {
      const eta = saneEta(d.current_eta_min, d.driver_location_updated_at, nowMs);
      return {
        label: { key: 'pickedUp' },
        variant: 'default',
        detail:
          eta != null
            ? { key: 'eta', minutes: eta }
            : { key: 'pickedUpAgo', age: ageSpan(d.picked_up_at ?? d.created_at, nowMs) },
        overdue: false,
      };
    }
    case 'in_transit': {
      const arriving = msSince(d.arriving_at, nowMs);
      if (arriving != null && arriving >= 0 && arriving < ARRIVING_WINDOW_MS) {
        return { label: { key: 'arriving' }, variant: 'success', detail: { key: 'atDoor' }, overdue: false };
      }
      const eta = saneEta(d.current_eta_min, d.driver_location_updated_at, nowMs);
      return {
        label: { key: 'onTheWay' },
        variant: 'default',
        // etaUnknown waits for a rider's GPS; a courier company may never send one.
        detail: eta != null ? { key: 'eta', minutes: eta } : { key: d.courier_job_id ? 'none' : 'etaUnknown' },
        overdue: false,
      };
    }
    case 'failed': {
      // failed_reason is cleared by requeue_failed_delivery; the turn keeps what was said.
      const ended = lastEndedWithReason(assignments);
      const reason = d.failed_reason ?? ended?.end_reason ?? null;
      return {
        label: { key: 'failed' },
        variant: 'danger',
        detail: reason ? { key: 'reason', reason } : { key: 'noReason' },
        overdue: true,
      };
    }
    default:
      // LIVE_DELIVERY_STATUSES has no other value; a new one is shown as its raw code.
      return {
        label: { key: 'unknown', status: String(d.status) },
        variant: 'muted',
        detail: { key: 'none' },
        overdue: false,
      };
  }
}

/**
 * A row nobody has touched for STALE_AFTER_MS that is still waiting on a rider or the
 * kitchen. Rows a rider actually holds are never stale here — the food is moving.
 */
export function isStale(d: LiveDelivery, nowMs: number): boolean {
  const age = msSince(d.created_at, nowMs);
  if (age == null || age < STALE_AFTER_MS) return false;
  if (d.status === 'picked_up' || d.status === 'in_transit') return false;
  if (d.status === 'assigned' && d.accepted_at) return false;
  // Nor one a courier is booked for: an order placed days ahead is hours old when its search starts, and the server
  // ends a job nobody answers for.
  if (d.courier_job_id && d.status !== 'failed') return false;
  return true;
}

/** Manual offer to a specific rider. staff_assign_driver refuses once the rider accepted. */
export function canAssign(d: LiveDelivery, selfDelivery: boolean): boolean {
  if (selfDelivery || d.courier_job_id) return false;
  if (d.status !== 'pending' && d.status !== 'dispatching' && d.status !== 'assigned') return false;
  return !d.accepted_at;
}

/**
 * The rider-search button a card offers, if any. Only once there is food to collect: the
 * server offers the job the moment it is asked, and a rider sent to a kitchen that has not
 * started is a rider who leaves. `start` when nothing is looking for a rider; `restart` ("Find
 * rider again", a new round) only once the server has said no rider was found. While a round
 * is searching or waiting there is no button: the server is already on it, and a second
 * search on top of it is how one rider used to be offered the same order three times.
 */
export function findRiderFor(d: LiveDelivery, selfDelivery: boolean, line: DispatchLine): FindRiderAction {
  if (selfDelivery || d.courier_job_id) return null;
  if (d.status !== 'pending' && d.status !== 'dispatching') return null;
  if (d.order?.status !== 'ready') return null;
  return findRiderAction(line);
}

const COURIER_PROVIDERS: readonly CourierProvider[] = ['uber_direct', 'nash', 'doordash_drive'];

/** The company as a key under couriers.provider. Null while none has taken the job. */
export function courierProvider(value: string | null | undefined): CourierProvider | null {
  return COURIER_PROVIDERS.find((p) => p === value) ?? null;
}

export type CourierAction = 'book' | 'rebook' | 'cancel' | 'use_own';

export interface CourierActions {
  actions: CourierAction[];
  /** A courier is on the way: ending the job may cost a cancel fee. */
  mayCostFee: boolean;
}

/**
 * What staff can do about an outside courier. `mode` is 'off' unless couriers are on for the branch: then nothing
 * can be booked (courier_claim refuses it), but a job that is already running can still be ended.
 */
export function courierActions(d: LiveDelivery, mode: CourierMode): CourierActions {
  if (d.courier_job_id) {
    switch (d.status) {
      case 'dispatching':
      case 'assigned':
        return { actions: ['cancel', 'use_own'], mayCostFee: d.status === 'assigned' };
      case 'failed':
        return { actions: mode === 'off' ? ['use_own'] : ['rebook', 'use_own'], mayCostFee: false };
      default:
        return { actions: [], mayCostFee: false };
    }
  }
  // courier_claim's rule: never over a rider who holds the job, or food that has left the shop.
  const free = !d.driver_id && !d.accepted_at && d.status !== 'picked_up' && d.status !== 'in_transit';
  // courier_only books by itself, except an order paid neither by card nor by a company: that one is the staff's to book.
  const theirs =
    mode === 'manual' || mode === 'courier_only' || d.status === 'failed' || d.dispatch_state === 'no_rider_found';
  return { actions: mode !== 'off' && free && theirs ? ['book'] : [], mayCostFee: false };
}

/** A payments row as the booking question reads it: dollars, and the order's total beside it. */
export interface OrderPayment {
  method: string;
  status: string;
  amount: number;
  orders: { total: number } | null;
}

const cents = (dollars: number) => Math.round(Number(dollars) * 100);

/**
 * courier_due's rule for booking without being asked, turned round: nothing by card or on a company's bill, or part of the total still owed
 * (a catering deposit). A courier collects no money. No rows says nothing: a reader without payments.view gets none.
 */
export function moneyLeftToCollect(payments: readonly OrderPayment[]): boolean {
  const done = payments.filter((p) => p.status === 'completed');
  const paid = done.reduce((sum, p) => sum + cents(p.amount), 0);
  return payments.length > 0 && (!done.some((p) => p.method === 'card' || p.method === 'invoice') || paid < cents(payments[0]?.orders?.total ?? 0));
}

/** Cancelling from here is only offered while the food is still in the shop. */
export function canCancelDelivery(d: LiveDelivery): boolean {
  return d.status === 'pending' || d.status === 'dispatching' || d.status === 'assigned' || d.status === 'failed';
}

export type RiderPinState = 'busy' | 'available' | 'stale' | 'offline';

/**
 * How a rider shows on the map and in the list. `busy` wins: a rider on a job is drawn by
 * the job, not as an idle puck. `online` is sticky (riders forget to toggle off), so an
 * online rider whose last fix is older than the dispatch window is `stale`, which is also
 * exactly the rider find_dispatch_candidates will skip.
 */
export function riderPinState(r: BranchRider, nowMs: number, maxGpsAgeMin: number): RiderPinState {
  if (r.active_delivery_id) return 'busy';
  if (!r.online) return 'offline';
  const age = msSince(r.location_updated_at, nowMs);
  if (age != null && age <= Math.max(1, maxGpsAgeMin) * 60_000) return 'available';
  return 'stale';
}

/**
 * Whether a rider is on the strike cooldown right now. cooldown_until is the truth when the
 * server sends it (it also says until when); an older list_branch_riders only sent the flag.
 */
export function riderCoolingDown(r: Pick<BranchRider, 'cooling_down' | 'cooldown_until'>, nowMs: number): boolean {
  if (r.cooldown_until) {
    const until = new Date(r.cooldown_until).getTime();
    return Number.isFinite(until) ? until > nowMs : r.cooling_down;
  }
  return r.cooling_down;
}

/**
 * A rider the server could offer a job to right now: online with a fresh fix, free, and not on
 * a cooldown. "Ready" on the header used to count a rider on a cooldown, so the board said a
 * rider was ready while every search skipped them.
 */
export function riderReady(r: BranchRider, nowMs: number, maxGpsAgeMin: number): boolean {
  return riderPinState(r, nowMs, maxGpsAgeMin) === 'available' && !riderCoolingDown(r, nowMs);
}

export function riderMapPosition(r: BranchRider): { lat: number; lng: number } | null {
  if (r.lat == null || r.lng == null) return null;
  if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) return null;
  if (Math.abs(r.lat) > 90 || Math.abs(r.lng) > 180) return null;
  return { lat: r.lat, lng: r.lng };
}

export interface BoardCounts {
  waitingKitchen: number;
  findingRider: number;
  /** The server's round ended with nobody (dispatch_state no_rider_found): someone has to act. */
  noRiderFound: number;
  offered: number;
  accepted: number;
  onTheWay: number;
  failed: number;
}

export function boardCounts(ds: readonly LiveDelivery[]): BoardCounts {
  const c: BoardCounts = {
    waitingKitchen: 0,
    findingRider: 0,
    noRiderFound: 0,
    offered: 0,
    accepted: 0,
    onTheWay: 0,
    failed: 0,
  };
  for (const d of ds) {
    switch (d.status) {
      case 'pending':
        c.waitingKitchen += 1;
        break;
      case 'dispatching':
        // Counted the way its card is labelled: the kitchen's while the food is not ready.
        if (kitchenNotReady(d)) c.waitingKitchen += 1;
        else if (d.dispatch_state === 'no_rider_found') c.noRiderFound += 1;
        else c.findingRider += 1;
        break;
      case 'assigned':
        if (d.courier_job_id) c.accepted += 1;
        else if (!d.driver_id) c.findingRider += 1;
        else if (d.accepted_at) c.accepted += 1;
        else c.offered += 1;
        break;
      case 'picked_up':
      case 'in_transit':
        c.onTheWay += 1;
        break;
      case 'failed':
        c.failed += 1;
        break;
    }
  }
  return c;
}

/**
 * What a refetch does to the board. A read that FAILED keeps what is on screen — the
 * flicker this board used to have came from failed reads arriving as empty arrays. A read
 * that SUCCEEDED is the truth even when it is empty: the last delivery finishing while the
 * tab was hidden must clear the board when it wakes, not leave a ghost card until reload.
 */
export function mergeRefetch<T>(prev: T[], next: T[], hadError: boolean): T[] {
  return hadError ? prev : next;
}

/** Split the board into rows worth watching and rows that have been forgotten. */
export function partitionStale(ds: readonly LiveDelivery[], nowMs: number): { live: LiveDelivery[]; stale: LiveDelivery[] } {
  const live: LiveDelivery[] = [];
  const stale: LiveDelivery[] = [];
  for (const d of ds) (isStale(d, nowMs) ? stale : live).push(d);
  return { live, stale };
}

/**
 * The RPCs raise bare exception names; left alone they read as crashes, not rules. Each maps
 * to a sentence under `deliveries.rpcErrors`. The first code found in the message wins.
 */
export const RPC_ERRORS = {
  driver_busy: 'driverBusy',
  driver_not_eligible: 'driverNotEligible',
  already_accepted: 'alreadyAccepted',
  not_assignable: 'notAssignable',
  not_found: 'notFound',
  forbidden: 'forbidden',
  auth_required: 'authRequired',
  not_failed: 'notFailed',
  not_self_delivery: 'notSelfDelivery',
  bad_transition: 'badTransition',
  courier_active: 'courierActive',
  // advance_self_delivery and cancel_order name the same situations in their own words.
  delivery_not_found: 'notFound',
  order_not_found: 'orderNotFound',
  not_authorized: 'notAuthorized',
  cannot_cancel_status: 'cannotCancelStatus',
  // The online card rules (20260925100000, 20260925120000). An order waiting on the diner's card
  // cannot be moved on or settled here; a paid one is refunded as part of the cancel, so this
  // board only sees card_refund_required if that refund has not reached the books yet.
  card_payment_not_completed: 'cardUnpaid',
  stripe_payment_server_only: 'cardUnpaid',
  card_refund_required: 'cardRefundRequired',
} as const;

export type RpcErrorKey = (typeof RPC_ERRORS)[keyof typeof RPC_ERRORS];

/**
 * A Postgres error message may carry the bare code or wrap it; match the code anywhere.
 * Null when the message is none of ours: the caller shows a generic sentence and logs the raw one.
 */
export function rpcErrorKey(message: string): RpcErrorKey | null {
  const code = (Object.keys(RPC_ERRORS) as (keyof typeof RPC_ERRORS)[]).find((k) =>
    new RegExp(`\\b${k}\\b`).test(message),
  );
  return code ? RPC_ERRORS[code] : null;
}
