import type { DeliveryDispatchState } from '@favornoms/database/queries';
import { formatDistance, type DistanceUnit } from '@favornoms/shared';

// What the kitchen board and Live deliveries say about finding a rider. Both boards used to
// guess: the kitchen spun "Searching for a rider…" for 120 seconds after "ready" with nothing
// running on the server, then printed "No rider found — tap to retry", and the retry wiped the
// round so the rider who had just declined was asked again (and struck again, which is how two
// riders ended up on a cooldown). The server now runs the round (docs/DISPATCH-FIXES-2026-10-05.md
// D1/D2) and writes where it stands on the delivery row; everything here reads that row, and the
// answer dispatch-driver gave this screen, and nothing else. No clock on this side ever decides
// that nobody was found.
//
// Pure: no React, no network. The view words every result in the reader's language.

/** Why a round found nobody (or is waiting), as a key the views word. The five of D7, plus every
 *  rider busy on another job (the commonest reason at a busy branch) and a setup gap (no map pin,
 *  nobody approved or verified, nobody in range) that no amount of waiting fixes. */
export type NoRiderReason =
  | 'everyoneAsked'
  | 'cooldown'
  | 'nobodyOnline'
  | 'noFreshGps'
  | 'allBusy'
  | 'notSetUp'
  | 'windowOver';

/** The delivery-row fields the dispatch line is read from. Both boards' row types fit it. */
export interface DispatchRowFields {
  status: string;
  driver_id: string | null;
  accepted_at?: string | null;
  offer_expires_at?: string | null;
  /**
   * `undefined` means the row was read without the column (an older select, or a database the
   * migration has not reached); `null` means the server has no round running for it.
   */
  dispatch_state?: DeliveryDispatchState | string | null;
  dispatch_round_started_at?: string | null;
  dispatch_history?: unknown;
  batch_id?: string | null;
}

/**
 * The gate counts dispatch_candidate_diagnostics returns. Each count is independent of the
 * others (not a funnel), and any of them may be missing from an older server.
 */
export interface DispatchDiagnostics {
  branch_has_pin?: boolean;
  max_gps_age_min?: number;
  radius_km?: number;
  approved?: number;
  online?: number;
  kyc_verified?: number;
  not_cooling_down?: number;
  /** Riders the round skipped because they are on a cooldown. */
  cooling_down?: number;
  has_location?: number;
  gps_fresh?: number;
  in_radius?: number;
  not_busy?: number;
  /** Riders already asked in this round, who are not asked again until a new one. */
  already_asked?: number;
  /**
   * private.dispatch_funnel's verdict: the first gate, in find_dispatch_candidates' order, that
   * left nobody ('no_branch_pin', 'none_approved', 'nobody_online', 'kyc_not_verified',
   * 'cooling_down', 'no_fresh_gps', 'out_of_radius', 'riders_busy', 'everyone_asked'). The counts
   * above are independent of each other and cannot say that; the server's funnel can.
   */
  reason?: string;
}

export interface DispatchFailure {
  error?: string;
  /** Why a refusal refused: private.dispatch_delivery's not_dispatchable reason. */
  reason?: string;
  diagnostics?: DispatchDiagnostics | null;
}

/** Every sentence a dispatch failure can be, as keys under both boards' `dispatch` messages. */
export const DISPATCH_FAILURE_KEYS = [
  'maxAttempts',
  'notEntitled',
  'notDispatchable',
  'orderClosed',
  'kitchenNotReady',
  'offerOpen',
  'alreadyAccepted',
  'authRequired',
  'notAuthorized',
  'failed',
  'noneAvailable',
  'noPin',
  'noneApproved',
  'noneOnline',
  'noneVerified',
  'allCoolingDown',
  'noLocation',
  'gpsStale',
  'allBusy',
  'outOfRangeMiles',
  'outOfRange',
  'alreadyAsked',
  'someCoolingDown',
] as const;

export type DispatchFailureKey = (typeof DISPATCH_FAILURE_KEYS)[number];

/** A sentence to show, as a key under `<namespace>.dispatch` plus its values. */
export interface DispatchFailureText {
  key: DispatchFailureKey;
  values?: Record<string, number | string>;
  /** The server's own code when this screen does not know it — for the log, never the screen. */
  code?: string;
}

const isZero = (n: number | undefined): boolean => n != null && n <= 0;

/**
 * The sentence for private.dispatch_delivery's not_dispatchable, by its reason. 'order_closed' is
 * an order cancelled, refunded or completed under the delivery (nothing to find a rider for, and
 * no point pressing again); 'kitchen_not_ready' an order taken back from the pass before the press
 * landed (the search starts again when it is ready); 'offer_open' a press that crossed an offer the
 * board had not shown yet. Every other reason (the delivery's own status: delivered, cancelled,
 * failed) is past dispatching.
 */
function notDispatchableFailure(reason: unknown): DispatchFailureText {
  if (reason === 'order_closed') return { key: 'orderClosed' };
  if (reason === 'kitchen_not_ready') return { key: 'kitchenNotReady' };
  if (reason === 'offer_open') return { key: 'offerOpen' };
  return { key: 'notDispatchable' };
}

/** Turn dispatch-driver's gate counts into the one sentence that tells the merchant where to
 *  look. Ordered from "nothing is set up" to "everyone free was already asked", so the first
 *  failing gate is the one reported. A count the server did not send is skipped, never read as
 *  zero. `status` is the HTTP status of the response the body came from; `unit` is the branch's
 *  distance unit, for the search radius. */
export function describeDispatchFailure(
  body: DispatchFailure | null,
  status?: number,
  unit: DistanceUnit = 'mi',
): DispatchFailureText {
  // Every answer dispatch-driver writes itself carries `error`, and its no-rider answer also
  // carries `diagnostics`. A body with neither never reached the function: the platform
  // gateway rejected the JWT itself (401 {"code":401,"message":"Invalid JWT"}, e.g. a stale
  // token after a key rotation) or failed (5xx). Reading that as "no rider available" sent
  // the merchant after riders, and nothing was logged.
  if (!body?.error && !body?.diagnostics) {
    if (status === 401) return { key: 'authRequired' };
    if (status === 403) return { key: 'notAuthorized' };
    return status != null ? { key: 'failed', code: `http_${status}` } : { key: 'failed' };
  }
  if (body?.error && body.error !== 'no_drivers_available' && body.error !== 'no_rider_found') {
    // A server before the 2026-10-05 rounds stopped after driver_max_attempts offers.
    if (body.error === 'max_attempts_reached') return { key: 'maxAttempts' };
    // Only a dispatch-driver older than v2.5 sends this; kept so a stale deployment reads right.
    if (body.error === 'feature_not_entitled') return { key: 'notEntitled' };
    // Past dispatching (picked up, cancelled), or gone altogether: either way nothing to search for.
    if (body.error === 'delivery_not_dispatchable' || body.error === 'not_dispatchable') {
      return notDispatchableFailure(body.reason);
    }
    if (body.error === 'delivery_not_found') return { key: 'notDispatchable' };
    // D6: a new round is refused once a rider has accepted — the job is no longer looking.
    if (body.error === 'already_accepted') return { key: 'alreadyAccepted' };
    // The two refusals, both before anything is written: the session has expired, or the
    // caller lacks delivery.manage / kitchen.access at the delivery's branch.
    if (body.error === 'auth_required') return { key: 'authRequired' };
    if (body.error === 'not_authorized' || body.error === 'forbidden') return { key: 'notAuthorized' };
    // Any other code is server vocabulary, not a sentence for the merchant.
    return { key: 'failed', code: body.error };
  }
  const d = body?.diagnostics;
  if (!d) return { key: 'noneAvailable' };
  const funnel = gateFromFunnel(d, unit);
  if (funnel) return funnel;
  if (d.branch_has_pin === false) return { key: 'noPin' };
  if (isZero(d.approved)) return { key: 'noneApproved' };
  if (isZero(d.online)) return { key: 'noneOnline', values: { approved: d.approved ?? 0 } };
  const online = d.online ?? 0;
  if (isZero(d.kyc_verified)) return { key: 'noneVerified', values: { online } };
  // The reason the owner never saw: riders online, but every one of them on the strike
  // cooldown. Named, so the merchant knows the cooldown can be lifted on Drivers.
  if (isZero(d.not_cooling_down) || (d.cooling_down != null && d.online != null && d.cooling_down >= d.online)) {
    return { key: 'allCoolingDown', values: { online } };
  }
  if (isZero(d.has_location)) return { key: 'noLocation', values: { online } };
  if (isZero(d.gps_fresh)) return { key: 'gpsStale', values: { online, minutes: d.max_gps_age_min ?? 5 } };
  if (isZero(d.not_busy)) return { key: 'allBusy', values: { online } };
  if (isZero(d.in_radius)) return outOfRangeFailure(d, online, unit);
  const cooling = Math.max(0, d.cooling_down ?? 0);
  if ((d.already_asked ?? 0) > 0) {
    return { key: 'alreadyAsked', values: { asked: d.already_asked ?? 0, cooling } };
  }
  if (cooling > 0) return { key: 'someCoolingDown', values: { online, cooling } };
  return { key: 'noneAvailable' };
}

/** The sentence for the server's own funnel verdict, with the counts it has; null when the
 *  diagnostics carry no verdict this screen knows (an older server), so the counts decide. */
function gateFromFunnel(d: DispatchDiagnostics, unit: DistanceUnit): DispatchFailureText | null {
  const online = Math.max(0, d.online ?? 0);
  switch (d.reason) {
    case 'no_branch_pin':
      return { key: 'noPin' };
    case 'none_approved':
      return { key: 'noneApproved' };
    case 'nobody_online':
      return { key: 'noneOnline', values: { approved: Math.max(0, d.approved ?? 0) } };
    case 'kyc_not_verified':
      return { key: 'noneVerified', values: { online } };
    case 'cooling_down':
      return { key: 'allCoolingDown', values: { online } };
    case 'no_fresh_gps':
      return isZero(d.has_location)
        ? { key: 'noLocation', values: { online } }
        : { key: 'gpsStale', values: { online, minutes: d.max_gps_age_min ?? 5 } };
    case 'out_of_radius':
      return outOfRangeFailure(d, online, unit);
    case 'riders_busy':
      return { key: 'allBusy', values: { online } };
    case 'everyone_asked':
      return { key: 'alreadyAsked', values: { asked: Math.max(0, d.already_asked ?? 0), cooling: Math.max(0, d.cooling_down ?? 0) } };
    default:
      return null;
  }
}

/** Nobody in the search radius. The radius arrives formatted in the branch's unit ("5 mi", "8 km");
 *  the key keeps its old name, which the message files use. */
function outOfRangeFailure(d: DispatchDiagnostics, online: number, unit: DistanceUnit): DispatchFailureText {
  return d.radius_km != null
    ? { key: 'outOfRangeMiles', values: { online, distance: formatDistance(d.radius_km, unit, { digits: 0 }) } }
    : { key: 'outOfRange', values: { online } };
}

/** The gate sentence a reason line stands for, read down to the reasons the boards word. */
function reasonFromFailure(key: DispatchFailureKey): NoRiderReason | null {
  switch (key) {
    case 'noneOnline':
      return 'nobodyOnline';
    case 'noPin':
    case 'noneApproved':
    case 'noneVerified':
    case 'outOfRange':
    case 'outOfRangeMiles':
      return 'notSetUp';
    case 'allCoolingDown':
    case 'someCoolingDown':
      return 'cooldown';
    case 'noLocation':
    case 'gpsStale':
      return 'noFreshGps';
    case 'allBusy':
      return 'allBusy';
    case 'alreadyAsked':
    case 'maxAttempts':
      return 'everyoneAsked';
    default:
      return null;
  }
}

/** private.dispatch_funnel's reason codes (and 'round_over', a staff "find" on a round that
 *  already ended), as the reasons the boards word. */
const REASON_CODES: Record<string, NoRiderReason> = {
  everyone_asked: 'everyoneAsked',
  cooling_down: 'cooldown',
  nobody_online: 'nobodyOnline',
  no_fresh_gps: 'noFreshGps',
  riders_busy: 'allBusy',
  none_approved: 'notSetUp',
  kyc_not_verified: 'notSetUp',
  no_branch_pin: 'notSetUp',
  out_of_radius: 'notSetUp',
  round_over: 'windowOver',
};

/**
 * The server's reason code (or, failing that, its gate counts) as one of the reasons the boards
 * word. Known codes are read exactly; anything else is matched loosely, because a reason this
 * screen cannot read must still fall back to something true rather than to nothing. Null when
 * neither the code nor the counts say anything.
 */
export function noRiderReasonOf(reason: unknown, diagnostics?: DispatchDiagnostics | null): NoRiderReason | null {
  if (typeof reason === 'string' && reason.trim() !== '') {
    const r = reason.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(REASON_CODES, r)) return REASON_CODES[r]!;
    if (r.includes('cool')) return 'cooldown';
    if (r.includes('online') || r.includes('offline')) return 'nobodyOnline';
    if (r.includes('gps') || r.includes('location')) return 'noFreshGps';
    if (r.includes('busy')) return 'allBusy';
    if (r.includes('pin') || r.includes('radius') || r.includes('kyc') || r.includes('approved')) return 'notSetUp';
    if (r.includes('ask') || r.includes('declin') || r.includes('reject') || r.includes('exhaust') || r.includes('everyone')) {
      return 'everyoneAsked';
    }
    if (r.includes('window') || r.includes('time')) return 'windowOver';
  }
  if (diagnostics) return reasonFromFailure(describeDispatchFailure({ diagnostics }).key);
  return null;
}

// ---------------------------------------------------------------------------------------
// The per-offer log (deliveries.dispatch_history)

interface LogEntry {
  type: string;
  driverId: string | null;
  atMs: number | null;
  roundMs: number | null;
  reason: unknown;
  diagnostics: DispatchDiagnostics | null;
  /** The round's asked count as the server wrote it on a waiting / no_rider_found entry. */
  asked: number | null;
}

function parseMs(v: unknown): number | null {
  if (typeof v !== 'string' || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** dispatch_history as entries. Every field is read defensively: the log has been written by
 *  three generations of dispatch code (`result: 'no_drivers'`, `attempted_at`, `at`). */
function readLog(raw: unknown): LogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LogEntry[] = [];
  for (const item of raw) {
    const e = asObject(item);
    if (!e) continue;
    const type = typeof e.type === 'string' ? e.type : typeof e.result === 'string' ? e.result : '';
    out.push({
      type,
      driverId: typeof e.driver_id === 'string' ? e.driver_id : null,
      atMs: parseMs(e.at) ?? parseMs(e.attempted_at) ?? parseMs(e.ts),
      roundMs: parseMs(e.round_started_at) ?? parseMs(e.round_start) ?? parseMs(e.round),
      reason: e.reason,
      diagnostics: asObject(e.diagnostics) as DispatchDiagnostics | null,
      asked: typeof e.asked === 'number' && Number.isFinite(e.asked) ? e.asked : null,
    });
  }
  return out;
}

/** Postgres keeps microseconds that JavaScript drops; a stamp within this is the same stamp. */
const SAME_STAMP_MS = 2;

/** Whether an entry belongs to the round that started at `roundMs`. Entries name their round;
 *  older ones only carry a time, and an entry written at or after the start is in it. */
function inRound(e: LogEntry, roundMs: number | null): boolean {
  if (roundMs == null) return true;
  if (e.roundMs != null) return Math.abs(e.roundMs - roundMs) < SAME_STAMP_MS;
  return e.atMs != null && e.atMs > roundMs - SAME_STAMP_MS;
}

/** A rider's turn at a delivery (delivery_assignments) — another record of who was asked. */
export interface OfferRef {
  driver_id: string;
  offered_at: string;
}

/**
 * How many different riders this round has asked — the same rule as the server's
 * private.dispatch_asked_riders: every rider named by a log entry of the round (offered, then
 * declined, expired, withdrawn, or a rider who handed an accepted job back), and every rider turn
 * offered since the round began. A stack is one unit (D5): a rider asked for either stop counts
 * once. The count the server itself wrote on its latest waiting / no_rider_found entry is a floor,
 * so a log entry it trimmed is not a rider forgotten.
 */
export function askedInRound(rows: readonly DispatchRowFields[], offers: readonly OfferRef[] = []): number {
  const asked = new Set<string>();
  let earliestRound: number | null = null;
  let written = 0;
  for (const row of rows) {
    const roundMs = parseMs(row.dispatch_round_started_at ?? null);
    if (roundMs != null) earliestRound = earliestRound == null ? roundMs : Math.min(earliestRound, roundMs);
    for (const e of readLog(row.dispatch_history)) {
      if (!inRound(e, roundMs)) continue;
      if (e.driverId) asked.add(e.driverId);
      if (e.asked != null) written = Math.max(written, e.asked);
    }
  }
  // An assignment row has no round of its own; it is in the round if it was offered after the
  // round began. Without a round start there is nothing to tie it to, so it is not counted.
  if (earliestRound != null) {
    for (const o of offers) {
      const at = parseMs(o.offered_at);
      if (at != null && at > earliestRound - SAME_STAMP_MS) asked.add(o.driver_id);
    }
  }
  return Math.max(asked.size, written);
}

/** The newest entry of one of `types` in its row's current round, across a stack's rows. */
function latestInRound(rows: readonly DispatchRowFields[], types: readonly string[]): LogEntry | null {
  let best: LogEntry | null = null;
  let bestOrder = -Infinity;
  for (const row of rows) {
    const roundMs = parseMs(row.dispatch_round_started_at ?? null);
    const log = readLog(row.dispatch_history);
    for (let i = 0; i < log.length; i += 1) {
      const e = log[i]!;
      if (!types.includes(e.type) || !inRound(e, roundMs)) continue;
      // Entries without a time keep their order in the log.
      const order = e.atMs ?? i;
      if (order >= bestOrder) {
        best = e;
        bestOrder = order;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------
// dispatch-driver's answer

export type DispatchAnswer =
  | { kind: 'offered'; driverId: string | null; expiresAt: string | null; asked: number | null }
  | { kind: 'searching'; asked: number | null }
  | { kind: 'waiting'; asked: number | null; why: NoRiderReason | null; failure: DispatchFailureText | null }
  | { kind: 'noRiderFound'; asked: number | null; reason: NoRiderReason; failure: DispatchFailureText | null }
  /** D6: a new round was refused because a rider has already accepted. */
  | { kind: 'alreadyAccepted' }
  /** Nothing was dispatched; `failure` says why (signed out, not allowed, not dispatchable…). */
  | { kind: 'refused'; failure: DispatchFailureText };

function numberOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * dispatch-driver's reply as one of the things it can mean. The server's own `result`
 * (public.staff_dispatch_delivery) wins whatever the HTTP status; the older replies — 200
 * `{status:'offered'}`, 503 `no_drivers_available` with gate counts, 409 refusals — are still
 * read, so the boards keep working against a deployment that has not caught up. `unit` is the
 * branch's distance unit, for the search radius in a failure sentence.
 */
export function readDispatchAnswer(status: number | null, body: unknown, unit: DistanceUnit = 'mi'): DispatchAnswer {
  const b = asObject(body);
  const diagnostics = (asObject(b?.diagnostics) as DispatchDiagnostics | null) ?? null;
  const asked = numberOf(b?.asked_count);
  const result =
    typeof b?.result === 'string' ? b.result : b?.status === 'offered' ? 'offered' : null;
  const gate = diagnostics ? describeDispatchFailure({ diagnostics }, undefined, unit) : null;

  switch (result) {
    case 'offered':
    case 'offered_batch':
      return {
        kind: 'offered',
        driverId: typeof b?.driver_id === 'string' ? b.driver_id : null,
        expiresAt: typeof b?.offer_expires_at === 'string' ? b.offer_expires_at : null,
        asked,
      };
    case 'searching':
      return { kind: 'searching', asked };
    case 'waiting':
      return { kind: 'waiting', asked, why: noRiderReasonOf(b?.reason, diagnostics), failure: gate };
    case 'no_rider_found':
      return {
        kind: 'noRiderFound',
        asked,
        reason: noRiderReasonOf(b?.reason, diagnostics) ?? 'windowOver',
        failure: gate,
      };
    case 'already_accepted':
      return { kind: 'alreadyAccepted' };
    case 'not_dispatchable':
      return { kind: 'refused', failure: notDispatchableFailure(b?.reason) };
    default:
      break;
  }

  const error = typeof b?.error === 'string' ? b.error : null;
  if (error === 'already_accepted') return { kind: 'alreadyAccepted' };
  if (status != null && status >= 200 && status < 300 && !error) {
    // The server took the job and said nothing this screen recognises: it is searching.
    return { kind: 'searching', asked };
  }
  return { kind: 'refused', failure: describeDispatchFailure(b as DispatchFailure | null, status ?? undefined, unit) };
}

// ---------------------------------------------------------------------------------------
// The line a card prints

export type DispatchLine =
  /** The rider accepted; they are heading to the shop. */
  | { kind: 'accepted' }
  /** The food has left with the rider. */
  | { kind: 'withRider' }
  /** One rider has the offer on their screen until `expiresAt`. */
  | { kind: 'offered'; driverId: string; expiresAt: string; asked: number }
  /** The offer ran out a moment ago; the expiry sweep (every 30 s) moves it to the next rider. */
  | { kind: 'offerLapsed'; asked: number }
  /** The round is offering it rider by rider. */
  | { kind: 'searching'; asked: number }
  /** Every eligible rider has been asked; the sweep offers it to the next one who becomes free. */
  | { kind: 'waiting'; asked: number; why: NoRiderReason | null }
  /** The search window ran out (D2). Only ever because the server said so. */
  | { kind: 'noRiderFound'; asked: number; reason: NoRiderReason }
  /** Waiting for a rider with no round running: nothing on the server is looking. */
  | { kind: 'notStarted' }
  /** The row was read without dispatch_state: say it is looking, never that nobody was found. */
  | { kind: 'unknown'; asked: number }
  /** A self-delivery branch's order, parked at assigned with nobody on it: its own staff carry it. */
  | { kind: 'selfDelivery' }
  /** Failed, delivered or cancelled — not this line's business. */
  | { kind: 'closed' };

export interface DispatchLineInput {
  nowMs: number;
  /** The other stops of the same stack (same batch_id). Their riders count toward this one. */
  stack?: readonly DispatchRowFields[];
  /** This screen's last dispatch-driver answer for the delivery, if any. */
  answer?: DispatchAnswer | null;
  /** delivery_assignments rows for the delivery (and its stack), where the board loads them. */
  offers?: readonly OfferRef[];
}

/** The delivery-row columns the dispatch line reads that a board's select may not name. */
const DISPATCH_COLUMNS = ['offer_expires_at', 'dispatch_state', 'dispatch_round_started_at', 'dispatch_history'] as const;

/**
 * A delivery row just read, with the dispatch columns the board already holds for it when the
 * read did not name them. A board whose select predates those columns learns them from realtime
 * payloads (which carry the whole row); without this, every refetch — on reconnect, on focus,
 * after a tap — dropped them again and the card fell back to "Searching…". The read still wins
 * for every column it did name, and a column it named as null stays null.
 */
export function withKnownDispatchColumns<T extends { id: string }>(read: T, known: T | null | undefined): T {
  if (!known || known.id !== read.id) return read;
  let out: T | null = null;
  for (const col of DISPATCH_COLUMNS) {
    if (col in read || !(col in known)) continue;
    out ??= { ...read };
    (out as Record<string, unknown>)[col] = (known as Record<string, unknown>)[col];
  }
  return out ?? read;
}

/** The stops of `row`'s stack among `all`, excluding `row` itself. Empty when not stacked. */
export function stackPeers<T extends DispatchRowFields & { id: string }>(row: T, all: readonly T[]): T[] {
  if (!row.batch_id) return [];
  return all.filter((o) => o.id !== row.id && o.batch_id === row.batch_id);
}

/**
 * What the card says about finding a rider. The row is the truth; the answer this screen got
 * from dispatch-driver only fills what the row cannot say yet — a reason the log does not
 * carry, or a whole verdict while the row was read without dispatch_state.
 */
export function dispatchLine(row: DispatchRowFields, input: DispatchLineInput): DispatchLine {
  const { nowMs, stack = [], answer = null, offers = [] } = input;
  const rows = [row, ...stack];
  const computed = askedInRound(rows, offers);
  const fromAnswer = answer && 'asked' in answer ? answer.asked : null;
  const asked = computed > 0 ? computed : Math.max(0, fromAnswer ?? 0);

  switch (row.status) {
    case 'picked_up':
    case 'in_transit':
      return { kind: 'withRider' };
    case 'pending':
    case 'dispatching':
      break;
    case 'assigned': {
      if (row.accepted_at) return { kind: 'accepted' };
      // assigned with nobody on it is how a self-delivery branch parks a ready order for its own
      // staff (the server refuses to dispatch it: 'self_delivery'). No rider is being looked for.
      if (!row.driver_id) return { kind: 'selfDelivery' };
      const exp = parseMs(row.offer_expires_at ?? null);
      if (exp != null && exp > nowMs) return { kind: 'offered', driverId: row.driver_id, expiresAt: row.offer_expires_at!, asked };
      return { kind: 'offerLapsed', asked };
    }
    default:
      return { kind: 'closed' };
  }

  const state = row.dispatch_state;
  if (state === 'no_rider_found') {
    const entry = latestInRound(rows, ['no_rider_found']);
    const reason =
      noRiderReasonOf(entry?.reason, entry?.diagnostics) ??
      (answer?.kind === 'noRiderFound' ? answer.reason : null) ??
      'windowOver';
    return { kind: 'noRiderFound', asked, reason };
  }
  if (state === 'waiting') {
    const entry = latestInRound(rows, ['waiting']);
    const why =
      noRiderReasonOf(entry?.reason, entry?.diagnostics) ??
      (answer?.kind === 'waiting' ? answer.why : null);
    return { kind: 'waiting', asked, why };
  }
  if (state === 'searching') return { kind: 'searching', asked };

  // No state on the row. Either the row was read without the column (undefined), or the server
  // has nothing running (null). The answer this screen just got is newer than both.
  const verdict = lineFromAnswer(answer, asked);
  if (verdict) return verdict;
  return state === null ? { kind: 'notStarted' } : { kind: 'unknown', asked };
}

function lineFromAnswer(answer: DispatchAnswer | null, asked: number): DispatchLine | null {
  switch (answer?.kind) {
    case 'searching':
      return { kind: 'searching', asked };
    case 'waiting':
      return { kind: 'waiting', asked, why: answer.why };
    case 'noRiderFound':
      return { kind: 'noRiderFound', asked, reason: answer.reason };
    // An offer answer is followed by the row turning `assigned`; until it lands, the round is
    // simply under way.
    case 'offered':
      return { kind: 'searching', asked: Math.max(asked, 1) };
    default:
      return null;
  }
}

/** The button a card offers for finding a rider. `start` continues or starts the round;
 *  `restart` is "Find rider again": a new round in which everyone may be asked again. */
export type FindRiderAction = 'start' | 'restart' | null;

export function findRiderAction(line: DispatchLine): FindRiderAction {
  switch (line.kind) {
    case 'notStarted':
    // Read without dispatch_state, a press is what the board did before the server ran rounds,
    // and it is harmless: the server continues whatever round there is.
    case 'unknown':
      return 'start';
    case 'noRiderFound':
      return 'restart';
    default:
      return null;
  }
}

/**
 * Whether "Find rider again" (a new round) may be offered at all: until a rider accepts. The
 * server refuses it after that (409 already_accepted), and the kitchen's menu used to offer
 * "Re-dispatch (start over)" on a ticket whose rider was already on the way to the shop.
 */
export function canRestartDispatch(row: Pick<DispatchRowFields, 'status' | 'accepted_at' | 'driver_id'>): boolean {
  if (row.accepted_at) return false;
  // A self-delivery order parked for the shop's own staff is not looking for a rider at all.
  if (row.status === 'assigned' && !row.driver_id) return false;
  return row.status === 'pending' || row.status === 'dispatching' || row.status === 'assigned';
}

/**
 * Whether a restart right now takes an offer back from a rider who has not answered it (on their
 * screen, or just run out and not yet moved on). That press is a cook moving the order on from a
 * rider who is not answering, so the button says it asks another rider: the server withdraws the
 * offer without a strike and does not hand the order straight back to the same rider.
 */
export function restartWithdrawsOffer(row: Pick<DispatchRowFields, 'status' | 'accepted_at' | 'driver_id'>): boolean {
  return row.status === 'assigned' && !!row.driver_id && !row.accepted_at;
}

// ---------------------------------------------------------------------------------------
// Whether a press's answer is still about the row

/**
 * Where a delivery row's round stands, as one comparable value: its status and rider, the round
 * and its state, and the newest log entry. Any change means the server has moved on, so what this
 * screen was told before that change is no longer about the same thing. Never a clock: the
 * board's clock and the server's do not agree, and a tablet a few seconds behind used to hide the
 * answer to its own press.
 */
export function dispatchMark(row: DispatchRowFields): string {
  const raw: unknown[] = Array.isArray(row.dispatch_history) ? row.dispatch_history : [];
  const last = asObject(raw[raw.length - 1]);
  return JSON.stringify([
    row.status,
    row.driver_id ?? null,
    stampKey(row.accepted_at),
    row.dispatch_state === undefined ? '?' : row.dispatch_state,
    stampKey(row.dispatch_round_started_at),
    raw.length,
    last ? [last.type ?? last.result ?? null, stampKey(last.at ?? last.attempted_at)] : null,
  ]);
}

/**
 * A timestamp as the instant it names, so the same stamp read twice (a realtime payload, then a
 * refetch) is the same value whatever text it came as: Postgres's own form ('2026-10-05
 * 15:40:00.123456+00') and ISO are both read, to the millisecond. Text that is no time is kept.
 */
function stampKey(v: unknown): number | string | null {
  if (typeof v !== 'string' || v.trim() === '') return null;
  const iso = v
    .trim()
    .replace(' ', 'T')
    .replace(/(T\d{2}:\d{2}:\d{2}\.\d{3})\d+/, '$1')
    .replace(/(T\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})$/, '$1$2:00');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : v;
}

/**
 * Whether the row now says what `answer` said. The row is the truth (D7): a waiting or no-rider
 * answer agrees only while the row is in that state and its newest log entry is the one the server
 * wrote for that answer — the same reason and, where both carry it, the same asked count. Any newer
 * entry (an offer, a decline, waiting for another reason) and it no longer does, so the gate counts
 * of an old press are never printed under a newer, different reason. An offer agrees while the row
 * holds it. A refusal is about the press, not a state of the row. A row read without the dispatch
 * columns cannot contradict anything.
 */
export function answerAgrees(answer: DispatchAnswer, row: DispatchRowFields): boolean {
  if (row.dispatch_state === undefined) return true;
  switch (answer.kind) {
    case 'waiting':
    case 'noRiderFound': {
      const state = answer.kind === 'waiting' ? 'waiting' : 'no_rider_found';
      if (row.status !== 'pending' && row.status !== 'dispatching') return false;
      if (row.dispatch_state !== state) return false;
      const log = readLog(row.dispatch_history);
      const last = log[log.length - 1];
      if (!last || last.type !== state) return false;
      if (!inRound(last, parseMs(row.dispatch_round_started_at ?? null))) return false;
      const said = answer.kind === 'waiting' ? answer.why : answer.reason;
      const rowSays = noRiderReasonOf(last.reason, last.diagnostics);
      if (said != null && rowSays != null && said !== rowSays) return false;
      return answer.asked == null || last.asked == null || answer.asked === last.asked;
    }
    case 'offered':
      return (
        row.status === 'assigned' &&
        !!row.driver_id &&
        !row.accepted_at &&
        (answer.driverId == null || answer.driverId === row.driver_id)
      );
    case 'searching':
      return row.dispatch_state === 'searching';
    default:
      return true;
  }
}

/**
 * One press of a find-rider button and what came of it, as the screen that pressed keeps it: the
 * server's answer (which fills only what the row cannot say yet) and the note shown under the
 * card. It is about the row as it stood when the answer was given, and that is the row it is
 * bound to once the row shows it (the answer may land before or after realtime brings the press's
 * own writes). From then on it lives exactly as long as the row stays where it was.
 */
export interface DispatchPress<N> {
  /** Which press this is, so a newer press is never settled as an older one. */
  seq: number;
  answer: DispatchAnswer | null;
  note: N | null;
  /** The row's dispatchMark once the row agreed with the answer; null until it has caught up. */
  bound: string | null;
}

/**
 * What becomes of a press as its row changes: bound to the row once the row agrees with it, kept
 * while the row stays as it was bound, dropped the moment the row moves on (a new round, another
 * state, a newer log entry). Returns the same object when nothing changes.
 */
export function settlePress<P extends DispatchPress<unknown>>(press: P | null, mark: string, agrees: boolean): P | null {
  if (!press) return press;
  if (press.bound != null) return press.bound === mark ? press : null;
  return agrees ? { ...press, bound: mark } : press;
}

/** Whether a press still speaks for the row now: bound to it, or not bound yet and agreeing. */
export function pressCurrent(press: DispatchPress<unknown> | null, mark: string, agrees: boolean): boolean {
  if (!press) return false;
  return press.bound != null ? press.bound === mark : agrees;
}

/** The answer a card's dispatch line may read: a press the row has not caught up with yet, or one
 *  bound to the row as it still is. Never one whose row has since moved on. */
export function pressAnswer(press: DispatchPress<unknown> | null, mark: string): DispatchAnswer | null {
  if (!press) return null;
  return press.bound == null || press.bound === mark ? press.answer : null;
}
