// Outside couriers with no I/O (docs/phase2/wave5-couriers-pos.md §2.4-§2.5): the branch's courier
// settings, the customer's fee, which quote wins, and the courier job's state machine.
//
// Imports nothing on purpose: place-order and the four courier functions (Deno) import it, and Node tests
// can too. Money is whole cents, as the providers and the courier tables. Clocks are passed in as
// milliseconds; every other time is an ISO string, as the database and the providers send it.

export type CourierProvider = 'uber_direct' | 'nash' | 'doordash_drive';
export type CourierMode = 'off' | 'own_first' | 'courier_only' | 'manual';
/** courier_jobs.status. */
export type JobStatus =
  | 'booking'
  | 'searching'
  | 'assigned'
  | 'at_pickup'
  | 'picked_up'
  | 'at_dropoff'
  | 'delivered'
  | 'cancel_requested'
  | 'cancelled'
  | 'failed'
  | 'returned';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

// ---------------------------------------------------------------------------------------------
// Settings and money

export interface CourierSettings {
  mode: CourierMode;
  fallbackMin: number;
  adjustCents: number;
  capCents: number | null;
  provider: CourierProvider | 'cheapest';
  pickupPhone: string | null;
  pickupNotes: string | null;
}

/** order-pricing.ts's roundHalfUp on dollars: half away from zero, and never -0. */
const toCents = (dollars: number) => (dollars < 0 ? -Math.round(-dollars * 100) : Math.round(dollars * 100)) + 0;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** As private.dispatch_setting: a JSON number, or a string that is one. Anything else is null. */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v.trim()) ? Number(v) : null;
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/** branches.settings with §2.1's clamps. 20261224110000_couriers.sql reads courier_mode and courier_fallback_min the same way. */
export function courierSettings(raw: unknown): CourierSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const cap = num(s.courier_fee_cap);
  const phone = s.courier_pickup_phone;
  const notes = typeof s.courier_pickup_notes === 'string' ? s.courier_pickup_notes.trim() : '';
  return {
    mode: oneOf(s.courier_mode, ['off', 'own_first', 'courier_only', 'manual'], 'off'),
    fallbackMin: clamp(Math.round(num(s.courier_fallback_min) ?? 5), 0, 30),
    adjustCents: toCents(clamp(num(s.courier_fee_adjust) ?? 0, -20, 20)),
    capCents: cap === null ? null : toCents(clamp(cap, 0, 100)),
    provider: oneOf(s.courier_provider, ['cheapest', 'uber_direct', 'nash', 'doordash_drive'], 'cheapest'),
    pickupPhone: typeof phone === 'string' && /^\+[1-9][0-9]{7,14}$/.test(phone) ? phone : null,
    // By code point: a cut through an emoji would leave half a character in the provider's JSON.
    pickupNotes: Array.from(notes).slice(0, 200).join('') || null,
  };
}

/** What the customer pays for a courier the provider prices at feeCents (D3). */
export function courierCustomerFee(feeCents: number, adjustCents: number, capCents: number | null): number {
  const fee = Math.max(0, feeCents + adjustCents);
  return capCents === null ? fee : Math.min(fee, capCents);
}

// ---------------------------------------------------------------------------------------------
// Quotes

/** What pickQuote compares; the adapters' ProviderQuote has these and more. */
export interface QuoteChoice {
  provider: CourierProvider;
  feeCents: number;
  pickupEta: string | null;
  dropoffEta: string | null;
}

/**
 * The quote to use: the preferred provider's when it has one, else the cheapest, and the earlier
 * dropoff on a tie. A courier who comes more than slackMin after the food is ready is not an option;
 * a quote without a pickup time is.
 */
export function pickQuote<Q extends QuoteChoice>(
  quotes: readonly Q[],
  o: { preferred: CourierProvider | 'cheapest'; pickupAt: string; slackMin?: number },
): Q | null {
  const latest = Date.parse(o.pickupAt) + (o.slackMin ?? 10) * MINUTE_MS;
  const inTime = quotes.filter((q) => !(q.pickupEta && Date.parse(q.pickupEta) > latest));
  const preferred = inTime.filter((q) => q.provider === o.preferred);
  const dropoff = (q: Q) => (q.dropoffEta ? Date.parse(q.dropoffEta) : Number.MAX_SAFE_INTEGER);
  const best = (preferred.length ? preferred : inTime).sort(
    (a, b) => a.feeCents - b.feeCents || dropoff(a) - dropoff(b),
  );
  return best[0] ?? null;
}

export interface RequoteOutcome {
  kind: 'same' | 'lower' | 'absorb' | 'changed';
  /** What to charge; for 'changed', what to ask the customer to accept (409 courier_price_changed). */
  chargeCents: number;
}

/** The fee the customer saw against the fee now. A small rise is the store's (D3); a bigger one needs a new tap. */
export function requoteOutcome(shownCents: number | null, newCents: number, absorbCents = 100): RequoteOutcome {
  // The shown fee comes from the browser: a NaN or a negative one must be asked, never charged.
  if (shownCents === null || !(shownCents >= 0 && newCents - shownCents <= absorbCents)) {
    return { kind: 'changed', chargeCents: newCents };
  }
  if (newCents === shownCents) return { kind: 'same', chargeCents: newCents };
  return newCents < shownCents
    ? { kind: 'lower', chargeCents: newCents }
    : { kind: 'absorb', chargeCents: shownCents };
}

/** A courier_quotes row still good for this branch and address, with a minute left to book it. */
export function quoteUsable(
  row: { branch_id: string; dropoff_key: string; expires_at: string },
  o: { branchId: string; dropoffKey: string; now: number },
): boolean {
  return row.branch_id === o.branchId && row.dropoff_key === o.dropoffKey &&
    Date.parse(row.expires_at) > o.now + MINUTE_MS;
}

/** courier_quotes.dropoff_key: about 11 m of position and the first address line. */
export function dropoffKey(lat: number, lng: number, line1: string): string {
  return `${lat.toFixed(4)},${lng.toFixed(4)},${line1.trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

/** When the food is ready for the courier. courier_claim (20261224110000_couriers.sql) has the same rule. */
export function courierPickupAt(o: {
  scheduledFor?: string | null;
  confirmedAt?: string | null;
  createdAt: string;
  now: number;
  leadMin: number;
}): string {
  if (o.scheduledFor) return o.scheduledFor;
  const ready = Date.parse(o.confirmedAt ?? o.createdAt) + o.leadMin * MINUTE_MS;
  return new Date(Math.max(o.now, ready)).toISOString();
}

// ---------------------------------------------------------------------------------------------
// The courier job

/** How far along a live job is. The other statuses have no rank: nextJobStatus names their rules. */
export const JOB_RANK = {
  booking: 0,
  searching: 1,
  assigned: 2,
  at_pickup: 3,
  picked_up: 4,
  at_dropoff: 5,
  delivered: 6,
} as const;

const rankOf = (s: JobStatus): number => (JOB_RANK as Partial<Record<JobStatus, number>>)[s] ?? -1;

const TERMINAL: readonly JobStatus[] = ['delivered', 'cancelled', 'failed', 'returned'];

/** The courier has (or had) the food. */
export const isPickedUp = (s: JobStatus): boolean => rankOf(s) >= JOB_RANK.picked_up;

/** A cancel costs nothing before a courier is matched; after that the provider may bill it. */
export const canCancelFree = (s: JobStatus): boolean => s === 'booking' || s === 'searching';

/**
 * The status a job holds after an event; the same status means the event changes nothing (repeated,
 * out of order, unknown, or after the end). 'cancelled' answers a cancel we asked for: a provider that
 * cancels on its own has failed the job, so its end action runs.
 */
export function nextJobStatus(current: JobStatus, incoming: JobStatus | null): JobStatus {
  if (incoming === null || TERMINAL.includes(current)) return current;
  const cancelling = current === 'cancel_requested';
  switch (incoming) {
    // Asked to cancel and the provider gave up first: no courier is coming, which is what was asked.
    case 'cancelled':
    case 'failed':
      return cancelling ? 'cancelled' : 'failed';
    case 'returned':
      return 'returned';
    case 'cancel_requested':
      return isPickedUp(current) ? current : 'cancel_requested';
    default:
      // Too late to cancel once the courier has the food; anything before that is an old event.
      if (cancelling) return isPickedUp(incoming) ? incoming : current;
      return rankOf(incoming) > rankOf(current) ? incoming : current;
  }
}

/** The courier_jobs columns the delivery shows. */
export interface CourierJobFields {
  status: JobStatus;
  provider: CourierProvider;
  external_ref: string | null;
  courier_name: string | null;
  courier_vehicle: string | null;
  tracking_url: string | null;
  pickup_eta: string | null;
}

/** An update of public.deliveries: column names only, an absent key is left alone. */
export interface DeliveryPatch {
  status?: 'dispatching' | 'assigned' | 'picked_up' | 'in_transit' | 'delivered' | 'failed';
  courier_provider: CourierProvider;
  courier_fleet?: string | null;
  courier_name: string | null;
  courier_vehicle: string | null;
  courier_tracking_url: string | null;
  courier_ref: string | null;
  courier_pickup_eta: string | null;
  picked_up_at?: string;
  delivered_at?: string;
  pod_photo_url?: string;
  pod_uploaded_at?: string;
}

/**
 * The delivery after its job went from `from` to job.status (§2.5). No status for a job that failed
 * before pickup (its end action decides), nor for a cancel: a cancelled order's delivery is already
 * cancelled, and "Use our riders" is courier_release_to_own's. The times are stamped here because nothing
 * in the database does it and the delivery report reads them. extra.fleet is the partner that really
 * delivers (Nash); extra.podUrl is our copy of the photo, not the provider's link.
 */
export function deliveryPatchFor(
  job: CourierJobFields,
  from: JobStatus,
  nowMs: number,
  extra: { fleet?: string | null; podUrl?: string } = {},
): DeliveryPatch {
  const at = new Date(nowMs).toISOString();
  const status = deliveryStatusFor(job.status, isPickedUp(from));
  return {
    ...(status && { status }),
    courier_provider: job.provider,
    ...(extra.fleet !== undefined && { courier_fleet: extra.fleet }),
    courier_name: job.courier_name,
    courier_vehicle: job.courier_vehicle,
    courier_tracking_url: job.tracking_url,
    courier_ref: job.external_ref,
    courier_pickup_eta: job.pickup_eta,
    ...(isPickedUp(job.status) && !isPickedUp(from) && { picked_up_at: at }),
    ...(job.status === 'delivered' && from !== 'delivered' && { delivered_at: at }),
    ...(extra.podUrl && { pod_photo_url: extra.podUrl, pod_uploaded_at: at }),
  };
}

function deliveryStatusFor(job: JobStatus, hadFood: boolean): DeliveryPatch['status'] {
  switch (job) {
    case 'booking':
    case 'searching':
      return 'dispatching';
    case 'assigned':
    case 'at_pickup':
      return 'assigned';
    case 'picked_up':
      return 'picked_up';
    case 'at_dropoff':
      return 'in_transit';
    case 'delivered':
      return 'delivered';
    case 'returned':
      return 'failed';
    case 'failed':
      return hadFood ? 'failed' : undefined;
    default:
      return undefined;
  }
}

/**
 * What follows a job that ended (§2.5), null when nothing does. attempts counts this delivery's jobs,
 * this one included. 'rebook' tries another connected provider first; 'staff' marks the delivery failed
 * and tells the staff. With couriers switched off since, nothing new is booked.
 */
export function endAction(job: {
  status: JobStatus;
  pickedUp: boolean;
  attempts: number;
  mode: CourierMode;
  cancelReason?: string | null;
}): 'rebook' | 'own_riders' | 'staff' | null {
  if (job.status === 'cancelled') return job.cancelReason === 'use_own' ? 'own_riders' : null;
  if (job.status === 'returned') return 'staff';
  if (job.status !== 'failed') return null;
  if (job.pickedUp) return 'staff';
  if (job.mode === 'off') return 'own_riders';
  if (job.attempts < 2) return 'rebook';
  return job.mode === 'courier_only' ? 'staff' : 'own_riders';
}

// ---------------------------------------------------------------------------------------------
// Provider statuses. Unknown is null: keep it in courier_jobs.provider_status and change nothing.
// A 'cancelled' here is only the provider's word; nextJobStatus tells our cancel from theirs.

const UBER = new Map<string, JobStatus>([
  ['pending', 'searching'],
  ['pickup', 'assigned'],
  ['pickup_complete', 'picked_up'],
  ['dropoff', 'picked_up'],
  ['delivered', 'delivered'],
  ['canceled', 'cancelled'],
  ['returned', 'returned'],
]);

/**
 * Uber Direct's `status`. It has no arrival status: `courier_imminent` (about a minute away) is the
 * nearest it sends to "at the store" and "at the door".
 */
export function mapUberStatus(status: string, courierImminent = false): JobStatus | null {
  if (courierImminent && status === 'pickup') return 'at_pickup';
  if (courierImminent && status === 'dropoff') return 'at_dropoff';
  return UBER.get(status) ?? null;
}

// Left out on purpose: canceled_by_auto_reassign (Nash is already sending another courier, so failing
// the job would book a second one) and started (it does not say that a courier was assigned).
const NASH = new Map<string, JobStatus>([
  ['created', 'searching'],
  ['scheduled', 'searching'],
  ['not_assigned_driver', 'searching'],
  ['assigned_driver', 'assigned'],
  ['pickup_enroute', 'assigned'],
  ['pickup_arrived', 'at_pickup'],
  ['picking_complete', 'at_pickup'],
  ['items_pick_complete', 'at_pickup'],
  ['pickup_complete', 'picked_up'],
  ['pick_complete', 'picked_up'],
  ['dropoff_enroute', 'picked_up'],
  ['dropoff_arrived', 'at_dropoff'],
  ['dropoff_complete', 'delivered'],
  ['return_in_progress', 'returned'],
  ['return_arrived', 'returned'],
  ['returned', 'returned'],
  ['canceled_by_customer', 'cancelled'],
  ['canceled_by_provider', 'cancelled'],
  ['canceled_by_nash', 'cancelled'],
  ['expired', 'failed'],
  ['failed', 'failed'],
]);

/**
 * Nash's delivery status. One Nash job can hold several attempts: pass the status of the live one
 * (`jobConfigurations[].advancedTask`), or an old attempt's cancel ends a job another courier is on.
 * Any case: Nash documents lower case, but its own sample payload has "DROPOFF_COMPLETE".
 */
export function mapNashStatus(status: string): JobStatus | null {
  return NASH.get(status.toLowerCase()) ?? null;
}

// Webhook event names in capitals, then the delivery_status a poll returns.
const DOORDASH = new Map<string, JobStatus>([
  ['DASHER_CONFIRMED', 'assigned'],
  ['DASHER_CONFIRMED_PICKUP_ARRIVAL', 'at_pickup'],
  ['DASHER_PICKED_UP', 'picked_up'],
  ['DASHER_CONFIRMED_DROPOFF_ARRIVAL', 'at_dropoff'],
  ['DASHER_DROPPED_OFF', 'delivered'],
  ['DELIVERY_CANCELLED', 'cancelled'],
  ['DELIVERY_RETURN_INITIALIZED', 'returned'],
  ['DASHER_CONFIRMED_RETURN_ARRIVAL', 'returned'],
  ['DELIVERY_RETURNED', 'returned'],
  ['created', 'searching'],
  ['confirmed', 'assigned'],
  ['enroute_to_pickup', 'assigned'],
  ['arrived_at_pickup', 'at_pickup'],
  ['picked_up', 'picked_up'],
  ['enroute_to_dropoff', 'picked_up'],
  ['arrived_at_dropoff', 'at_dropoff'],
  ['delivered', 'delivered'],
  ['enroute_to_return', 'returned'],
  ['arrived_at_return', 'returned'],
  ['returned', 'returned'],
  ['cancelled', 'cancelled'],
]);

/** DoorDash Drive's webhook event_name, or the delivery_status of GET /drive/v2/deliveries/{id}. */
export function mapDoorDashEvent(event: string): JobStatus | null {
  return DOORDASH.get(event) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Courier location

const EARTH_M = 6_371_000;

function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Whether a courier position is worth a write (every write is a realtime message): the first one, one
 * 30 s after the last, or a move of 30 m. prev is the delivery's driver_lat, driver_lng and
 * driver_location_updated_at. A position off the map is never written.
 */
export function shouldWriteLocation(
  prev: { lat: number | null; lng: number | null; at: string | null } | null,
  next: { lat: number; lng: number },
  nowMs: number,
): boolean {
  if (!(Math.abs(next.lat) <= 90 && Math.abs(next.lng) <= 180)) return false;
  if (!prev || prev.lat === null || prev.lng === null || !prev.at) return true;
  return nowMs - Date.parse(prev.at) >= 30 * SECOND_MS ||
    metresBetween({ lat: prev.lat, lng: prev.lng }, next) >= 30;
}
