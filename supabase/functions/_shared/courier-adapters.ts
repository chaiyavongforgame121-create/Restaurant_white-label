// The outside courier companies behind one interface, and what the four courier functions do with a job
// (docs/phase2/wave5-couriers-pos.md §2.5-§2.7).
//
// Part 1 is the adapters: Uber Direct, Nash, DoorDash Drive (sandbox only) and the stub. I/O goes through the
// `fetch` passed in. Shapes are from the vendors' public documentation as of 2026-12-25; "verify" marks what
// it does not say and only a sandbox run can answer.
// Part 2 is the job: quoting, booking, cancelling, applying what a provider reports, and what follows its end.
//
// ONE COURIER PER ORDER. The database allows one live job per delivery. Here:
//   - who is asked, and with which quote, is written on the job before the call. From then on only that
//     provider is asked again, under the job's own key, so a repeat finds the first booking;
//   - a call whose answer never came is not a refusal. After three minutes the job ends as
//     'booking_unconfirmed': no other courier is booked by itself, and a later one only after the provider
//     has said whether the first exists;
//   - a booking that turns up after its job ended is cancelled at the provider.
// Nothing is booked without COURIER_WORKER_SECRET (no worker would follow or cancel it) or without the
// feature and the branch's switch, read again right before the call.
//
// The whole tip goes to the courier: it is sent as it is, and kept out of the fee.
// Credentials live in Vault under courier:<connection id>:creds and are never logged or returned.

import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  type CourierMode,
  type CourierProvider,
  courierSettings,
  type CourierSettings,
  deliveryPatchFor,
  dropoffKey,
  endAction,
  isPickedUp,
  type JobStatus,
  mapDoorDashEvent,
  mapNashStatus,
  mapUberStatus,
  nextJobStatus,
  pickQuote,
  type QuoteChoice,
  quoteUsable,
  shouldWriteLocation,
} from './courier-core.ts';
import { stubBook, stubCancel, stubJob, stubQuote } from './courier-stub.ts';
import { edgeBranchSwitchOn, edgeHasFeature, loadEntitlements } from './entitlements.ts';
import { doordashJwt } from './webhook-verify.ts';

type Json = Record<string, unknown>;

// =============================================================================================
// Part 1. Adapters
// =============================================================================================

export interface Point {
  lat: number;
  lng: number;
}
export interface Place {
  /** One line: street, unit, city, state and zip. */
  address: string;
  at: Point | null;
}
export interface Pickup extends Place {
  name: string;
  phone: string;
  notes: string | null;
}
export interface QuoteReq {
  /** Our name for this quote: q_<courier_quotes.id>. */
  ref: string;
  pickup: Pickup;
  dropoff: Place;
  /** When the food is ready, as toISOString() writes it. */
  pickupAt: string;
  /** What the bag is worth; 0 while the cart is not known. */
  valueCents: number;
}
export interface BookReq extends Omit<QuoteReq, 'dropoff'> {
  jobId: string;
  orderNumber: string;
  createdAt: string;
  dropoff: Place & { name: string; phone: string; notes: string | null; leaveAtDoor: boolean };
  tipCents: number;
  externalQuoteId: string;
  externalOrderId: string | null;
}
export interface ProviderQuote {
  feeCents: number;
  pickupEta: string | null;
  dropoffEta: string | null;
  expiresAt: string | null;
  externalQuoteId: string;
  externalOrderId: string | null;
}
/** What a provider says about a delivery. Null: it did not say, keep what we have. */
export interface ProviderJob {
  externalId: string;
  ref: string | null;
  status: JobStatus | null;
  providerStatus: string | null;
  /** Without the tip. */
  feeCents: number | null;
  cancelFeeCents: number | null;
  courierName: string | null;
  courierVehicle: string | null;
  /** The partner that really delivers (Nash). */
  fleet?: string | null;
  trackingUrl: string | null;
  pickupEta: string | null;
  dropoffEta: string | null;
  location: Point | null;
  podUrl: string | null;
  reason: string | null;
}

export interface CourierAdapter {
  /** An authenticated read; throws a CourierError. */
  test(): Promise<void>;
  quote(req: QuoteReq): Promise<ProviderQuote>;
  /** Before asking a second time for one job, `find`: Nash has nothing that would refuse the second. */
  book(req: BookReq): Promise<ProviderJob>;
  /** The booking of this job, null when the provider has none. For a call whose answer never came. */
  find(jobId: string, externalOrderId: string | null): Promise<ProviderJob | null>;
  get(externalId: string): Promise<ProviderJob>;
  cancel(externalId: string): Promise<{ cancelled: boolean; feeCents: number }>;
}

/** Only 'provider_unreachable' leaves open whether a booking was made. */
export type CourierErrorCode = 'credentials_rejected' | 'provider_unreachable' | 'no_coverage' | 'refused';
export class CourierError extends Error {
  constructor(
    readonly code: CourierErrorCode,
    detail = '',
    readonly body: Json = {},
  ) {
    super(detail ? `${code}: ${detail}`.slice(0, 200) : code);
  }
}

export interface CourierIo {
  fetch: typeof fetch;
  nowMs(): number;
  env(name: string): string | undefined;
}
export interface TokenStore {
  read(): Promise<string | null>;
  write(token: string, expiresAt: string): Promise<void>;
}
export type Creds = Record<string, string>;
export type Environment = 'production' | 'sandbox' | 'stub';

/** The demo store, the only one the stub may deliver for. */
export const DEMO_RESTAURANT_ID = '33333333-3333-3333-3333-333333333333';
export const stubAllowed = (restaurantId: string, env: CourierIo['env']) =>
  env('COURIER_STUB') === '1' && restaurantId === DEMO_RESTAURANT_ID;

export const jobRef = (jobId: string) => `cj_${jobId}`;

const QUOTE_MS = 6_000;
const CALL_MS = 10_000;
const BOOK_MS = 20_000;
const MINUTE_MS = 60_000;

const iso = (ms: number) => new Date(ms).toISOString();
/** How long until the food is ready. A provider may refuse a time that has passed, so "ready now" sends none. */
const aheadMs = (req: { pickupAt: string }, io: CourierIo) => Date.parse(req.pickupAt) - io.nowMs();
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** Shown to the diner as a link, so never a `javascript:` one from a webhook. */
const link = (v: unknown): string | null => (/^https:\/\//i.test(str(v) ?? '') ? str(v) : null);
const cents = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;
/** By code point: a cut through an emoji would leave half a character. */
const clip = (s: string, n: number) => Array.from(s).slice(0, n).join('');
function isoTime(v: unknown): string | null {
  const s = str(v);
  // Nash's times are UTC without saying so.
  const ms = s ? Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(s) ? s : `${s}Z`) : NaN;
  return Number.isNaN(ms) ? null : iso(ms);
}
function pointOf(v: unknown): Point | null {
  const { lat, lng } = obj(v);
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
    ? { lat, lng }
    : null;
}
function required<T>(v: T | null | undefined, what: string): T {
  // A success without its id or price: something may have been made, so not a refusal.
  if (v === null || v === undefined) throw new CourierError('provider_unreachable', `answer without ${what}`);
  return v;
}

/** One request. A 401 comes back as null so that Uber can try a new token. */
async function send(io: CourierIo, method: string, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<Json | null> {
  let status: number;
  let answer: Json;
  try {
    const form = body instanceof URLSearchParams;
    const res = await io.fetch(url, {
      method,
      headers: { ...headers, ...(body !== undefined && !form && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    const text = await res.text();
    try {
      answer = obj(JSON.parse(text));
    } catch {
      if (res.ok) throw new Error('unreadable answer');
      answer = {};
    }
  } catch (err) {
    throw new CourierError('provider_unreachable', err instanceof Error ? err.name : 'network');
  }
  if (status >= 200 && status < 300) return answer;
  if (status === 401) return null;
  // The providers' own words, for the store's screen: codes and messages, never what was sent.
  const code = str(answer.code) ?? '';
  const detail = `${status} ${[code, str(answer.message) ?? str(answer.detail)].filter(Boolean).join(' ')}`.trim();
  if (code === 'couriers_busy') throw new CourierError('no_coverage', detail);
  if (status === 402 || status === 403) throw new CourierError('credentials_rejected', detail);
  if (status === 408 || status === 429 || status >= 500) throw new CourierError('provider_unreachable', detail);
  throw new CourierError('refused', detail, answer);
}

/** To a quote, every "no" means the same: this courier cannot take it. */
async function quoting(run: () => Promise<ProviderQuote>): Promise<ProviderQuote> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof CourierError && err.code === 'refused') throw new CourierError('no_coverage', err.message);
    throw err;
  }
}

/** Null instead of a refusal ("no such delivery"). An unreachable provider still throws. */
async function orNull<T>(run: Promise<T>): Promise<T | null> {
  try {
    return await run;
  } catch (err) {
    if (err instanceof CourierError && err.code === 'refused') return null;
    throw err;
  }
}

/** A cancel the provider answered. "No" is an answer: the courier already has the food. */
async function cancelling(run: Promise<ProviderJob>): Promise<{ cancelled: boolean; feeCents: number }> {
  const job = await orNull(run);
  const late = !job || (job.status !== null && (isPickedUp(job.status) || job.status === 'returned'));
  return { cancelled: !late, feeCents: job?.cancelFeeCents ?? 0 };
}

// --- Uber Direct ------------------------------------------------------------------------------
// developer.uber.com/docs/deliveries and the types of Uber's own SDK (github.com/uber/uber-direct-sdk).

/** A delivery as GET, create, cancel and both webhooks' `data` have it. */
export function parseUberDelivery(d: Json): ProviderJob {
  const courier = obj(d.courier);
  const cancel = obj(d.cancelation_reason);
  const status = str(d.status);
  return {
    externalId: required(str(d.id), 'id'),
    ref: str(d.id),
    status: status ? mapUberStatus(status, d.courier_imminent === true) : null,
    providerStatus: status,
    feeCents: null,
    // verify: no documented field says what a cancel cost, so the report cannot show Uber's cancel fees.
    cancelFeeCents: null,
    courierName: str(courier.name),
    courierVehicle: [str(courier.vehicle_color), str(courier.vehicle_make), str(courier.vehicle_model)].filter(Boolean).join(' ') ||
      str(courier.vehicle_type),
    trackingUrl: link(d.tracking_url),
    pickupEta: isoTime(d.pickup_eta),
    dropoffEta: isoTime(d.dropoff_eta),
    location: pointOf(courier.location),
    podUrl: link(obj(obj(obj(d.dropoff).verification).picture).image_url),
    reason: str(d.undeliverable_reason) ?? str(cancel.secondary_reason),
  };
}

function uberAdapter(creds: Creds, sandbox: boolean, io: CourierIo, tokens?: TokenStore): CourierAdapter {
  const base = `https://api.uber.com/v1/customers/${encodeURIComponent(creds.customer_id ?? '')}`;
  let token: string | null = null;

  async function login(): Promise<string> {
    const form = new URLSearchParams({
      client_id: creds.client_id ?? '',
      client_secret: creds.client_secret ?? '',
      grant_type: 'client_credentials',
      scope: 'eats.deliveries',
    });
    const res = await orNull(send(io, 'POST', 'https://auth.uber.com/oauth/v2/token', {}, form, CALL_MS));
    if (!res) throw new CourierError('credentials_rejected', 'Uber refused the client id or secret');
    const fresh = required(str(res.access_token), 'access_token');
    const seconds = typeof res.expires_in === 'number' ? res.expires_in : 3600;
    await tokens?.write(fresh, iso(io.nowMs() + seconds * 1000));
    return fresh;
  }

  async function api(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<Json> {
    token ??= (await tokens?.read()) ?? null;
    for (const last of [false, true]) {
      if (last || !token) token = await login();
      const res = await send(io, method, base + path, { Authorization: `Bearer ${token}` }, body, timeoutMs);
      if (res) return res;
    }
    throw new CourierError('credentials_rejected', 'Uber refused a new token');
  }

  const places = (req: QuoteReq | BookReq) => ({
    pickup_address: req.pickup.address,
    ...(req.pickup.at && { pickup_latitude: req.pickup.at.lat, pickup_longitude: req.pickup.at.lng }),
    pickup_phone_number: req.pickup.phone,
    ...(aheadMs(req, io) > MINUTE_MS && { pickup_ready_dt: req.pickupAt }),
    // An hour ahead is a scheduled delivery to Uber, which wants the end of the window too.
    ...(aheadMs(req, io) >= 60 * MINUTE_MS && { pickup_deadline_dt: iso(Date.parse(req.pickupAt) + 60 * MINUTE_MS) }),
    dropoff_address: req.dropoff.address,
    ...(req.dropoff.at && { dropoff_latitude: req.dropoff.at.lat, dropoff_longitude: req.dropoff.at.lng }),
    ...(req.valueCents > 0 && { manifest_total_value: req.valueCents }),
  });
  const get = async (id: string) => parseUberDelivery(await api('GET', `/deliveries/${encodeURIComponent(id)}`));

  return {
    async test() {
      await api('GET', '/deliveries?limit=1');
    },
    quote: (req) =>
      quoting(async () => {
        const q = await api('POST', '/delivery_quotes', places(req), QUOTE_MS);
        const minutes = cents(q.pickup_duration);
        return {
          feeCents: required(cents(q.fee), 'fee'),
          pickupEta: minutes === null ? null : iso(io.nowMs() + minutes * MINUTE_MS),
          dropoffEta: isoTime(q.dropoff_eta),
          expiresAt: isoTime(q.expires),
          externalQuoteId: required(str(q.id), 'id'),
          externalOrderId: null,
        };
      }),
    async book(req) {
      try {
        const d = await api('POST', '/deliveries', {
          ...places(req),
          quote_id: req.externalQuoteId,
          pickup_name: req.pickup.name,
          pickup_business_name: req.pickup.name,
          ...(req.pickup.notes && { pickup_notes: clip(req.pickup.notes, 280) }),
          dropoff_name: req.dropoff.name,
          dropoff_phone_number: req.dropoff.phone,
          ...(req.dropoff.notes && { dropoff_notes: clip(req.dropoff.notes, 280) }),
          deliverable_action: req.dropoff.leaveAtDoor ? 'deliverable_action_leave_at_door' : 'deliverable_action_meet_at_door',
          manifest_items: [{ name: `Order ${req.orderNumber}`, quantity: 1, size: 'small' }],
          manifest_reference: req.orderNumber,
          tip: req.tipCents,
          // The key lasts an hour. After it, Uber still refuses a second delivery with the same reference and id.
          idempotency_key: jobRef(req.jobId),
          external_id: jobRef(req.jobId),
          ...(sandbox && { test_specifications: { robo_courier_specification: { mode: 'auto' } } }),
        }, BOOK_MS);
        const fee = cents(d.fee);
        // Uber counts the tip in this fee.
        return { ...parseUberDelivery(d), feeCents: fee === null ? null : Math.max(0, fee - req.tipCents) };
      } catch (err) {
        const twin = err instanceof CourierError && err.body.code === 'duplicate_delivery' ? str(obj(err.body.metadata).delivery_id) : null;
        const theirs = twin ? await api('GET', `/deliveries/${encodeURIComponent(twin)}`) : null;
        // Only our own earlier call: another order's courier must not be followed as this one's.
        if (theirs?.external_id === jobRef(req.jobId)) return parseUberDelivery(theirs);
        throw err;
      }
    },
    async find(jobId) {
      // shortcut: the 100 newest running deliveries of the account; page through next_href for a store that runs more at once.
      const res = await api('GET', '/deliveries?filter=ongoing&limit=100');
      const mine = list(res.data).find((d) => d.external_id === jobRef(jobId));
      return mine ? parseUberDelivery(mine) : null;
    },
    get,
    cancel: (id) => cancelling(api('POST', `/deliveries/${encodeURIComponent(id)}/cancel`).then(parseUberDelivery)),
  };
}

// --- Nash -------------------------------------------------------------------------------------
// docs.usenash.com/api-reference (openapi.json) and its checkout and fast casual guides.

/** A Nash Job: what dispatch, GET and cancel answer, and a webhook's `data`. */
export function parseNashJob(job: Json): ProviderJob {
  const config = list(job.jobConfigurations)[0] ?? {};
  // The attempt under way: an older one's cancel must not end the job (mapNashStatus).
  const task = config.advancedTask ? obj(config.advancedTask) : list(config.tasks).at(-1) ?? {};
  const d = obj(task.delivery ?? config.delivery);
  const status = str(d.status) ?? str(task.status);
  const vehicle = obj(d.courierVehicle);
  const price = cents(d.totalPriceCents) ?? cents(d.priceCents);
  const photo = list(d.proofOfDelivery).find((p) => p.type === 'photo_proof_of_delivery');
  return {
    externalId: required(str(job.id), 'job id'),
    ref: str(job.shortReferenceCode) ?? str(job.id),
    // Before a provider has the job there is only the task, and only its failure matters.
    status: str(d.status) ? mapNashStatus(str(d.status)!) : /^(failed|dispatch_failure)$/i.test(status ?? '') ? 'failed' : 'searching',
    providerStatus: status,
    feeCents: price === null ? null : price + (cents(d.nashFeeCents) ?? 0),
    cancelFeeCents: cents(d.cancellationFeeCents),
    courierName: str(d.courierName),
    // verify: the vehicle is a free object in the documentation.
    courierVehicle: ['color', 'make', 'model'].map((k) => str(vehicle[k])).filter(Boolean).join(' ') || str(vehicle.type),
    fleet: str(obj(task.winnerQuote).providerName) ?? undefined,
    trackingUrl: link(config.publicTrackingUrl),
    pickupEta: isoTime(d.pickupEta),
    dropoffEta: isoTime(d.dropoffEta),
    location: pointOf(d.courierLocation),
    podUrl: link(photo?.url),
    reason: str(task.failureReason),
  };
}

function nashAdapter(creds: Creds, sandbox: boolean, io: CourierIo): CourierAdapter {
  const base = `https://api.${sandbox ? 'sandbox.' : ''}usenash.com/v1`;
  async function api(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<Json> {
    const headers = { Authorization: `Bearer ${creds.api_key ?? ''}`, ...(creds.org_id && { 'Nash-Org-Id': creds.org_id }) };
    const res = await send(io, method, base + path, headers, body, timeoutMs);
    if (!res) throw new CourierError('credentials_rejected', 'Nash refused the API key');
    return res;
  }

  const details = (req: QuoteReq | BookReq) => ({
    pickupAddress: req.pickup.address,
    pickupPhoneNumber: req.pickup.phone,
    pickupBusinessName: clip(req.pickup.name, 80),
    pickupFirstName: 'Manager',
    pickupLastName: 'Manager',
    ...(req.pickup.notes && { pickupInstructions: clip(req.pickup.notes, 280) }),
    dropoffAddress: req.dropoff.address,
    deliveryMode: aheadMs(req, io) >= 20 * MINUTE_MS ? 'scheduled' : 'now',
    ...(aheadMs(req, io) > MINUTE_MS && { pickupStartTime: `${req.pickupAt.slice(0, 19)}Z` }),
    ...(req.valueCents > 0 && { valueCents: req.valueCents }),
    itemsCount: 1,
  });
  const total = (q: Json) => (cents(q.totalPriceCents) ?? cents(q.priceCents) ?? Infinity) + (cents(q.nashFeeCents) ?? 0);
  /** The quote the merchant's own strategy in Nash prefers, else the cheapest. */
  const choose = (order: Json): Json | undefined => {
    const quotes = list(order.quotes).filter((q) => str(q.id) && Number.isFinite(total(q)));
    return quotes.find((q) => Array.isArray(q.tags) && q.tags.includes('autodispatch_preferred_quote')) ??
      quotes.sort((a, b) => total(a) - total(b))[0];
  };
  const get = async (id: string) => parseNashJob(await api('GET', `/jobs/${encodeURIComponent(id)}`));

  async function find(jobId: string, orderId: string | null): Promise<ProviderJob | null> {
    // verify: that a job carries its order's externalId. The order's own status is the second opinion.
    const job = await orNull(api('GET', `/jobs/external_identifier/${jobRef(jobId)}`));
    if (job && str(job.id)) return parseNashJob(job);
    const order = orderId ? await orNull(api('GET', `/order/${encodeURIComponent(orderId)}`)) : null;
    // Any status we do not know to be "not dispatched" may be a booking we cannot see.
    if (order && !['created', 'valid', 'confirmed', 'needs_attention'].includes(String(order.status).toLowerCase())) {
      throw new CourierError('provider_unreachable', `Nash order is ${str(order.status)}, its job was not found`);
    }
    return null;
  }

  return {
    async test() {
      await api('GET', '/orders?limit=1');
    },
    quote: (req) =>
      quoting(async () => {
        const order = await api('POST', '/order/get_quotes', {
          externalId: req.ref,
          // Nash refuses an order without a diner's name and phone and a value, all unknown at the checkout;
          // the booking sends the real ones.
          dropoffFirstName: 'Customer',
          dropoffPhoneNumber: req.pickup.phone,
          valueCents: 3000,
          ...details(req),
        }, QUOTE_MS);
        const q = choose(order);
        if (!q) throw new CourierError('no_coverage', 'Nash has no provider for this trip');
        return {
          feeCents: total(q),
          pickupEta: null,
          dropoffEta: isoTime(q.dropoffEta),
          expiresAt: isoTime(q.expireTime),
          externalQuoteId: str(q.id)!,
          externalOrderId: required(str(order.id), 'order id'),
        };
      }),
    async book(req) {
      const [first, ...rest] = req.dropoff.name.split(/\s+/);
      const order = await api('PATCH', `/order/${encodeURIComponent(req.externalOrderId ?? '')}`, {
        ...details(req),
        externalId: jobRef(req.jobId),
        referenceId: req.orderNumber,
        description: `Order ${req.orderNumber}`,
        dropoffPhoneNumber: req.dropoff.phone,
        dropoffFirstName: clip(first || 'Customer', 80),
        dropoffLastName: clip(rest.join(' ') || 'Customer', 80),
        ...(req.dropoff.notes && { dropoffInstructions: clip(req.dropoff.notes, 280) }),
        tipAmountCents: req.tipCents,
        // No `tags`: without 'quotes_only' Nash may dispatch by itself, and select_quote would send a second courier.
      });
      // An update makes Nash price the order again, and then the old quote's id no longer books.
      const fresh = list(order.quotes).some((q) => q.id === req.externalQuoteId) ? undefined : choose(order);
      // The quote we priced, not autodispatch: that may pick another provider at another price.
      // verify: that select_quote takes an order still tagged 'quotes_only'.
      const res = await api('POST', '/select_quote', { quoteId: fresh ? fresh.id : req.externalQuoteId }, BOOK_MS);
      const job = parseNashJob(obj(res.job));
      return { ...job, feeCents: job.feeCents ?? (fresh ? total(fresh) : null) };
    },
    find,
    get,
    cancel: (id) => cancelling(api('POST', `/jobs/${encodeURIComponent(id)}/cancel`).then((r) => parseNashJob(obj(r.job)))),
  };
}

// --- DoorDash Drive v2 ------------------------------------------------------------------------
// The types of DoorDash's own SDK (@doordash/sdk 0.6.13). FavorNoms' developer account, sandbox keys: the
// table refuses a 'production' connection.

/** GET, quote, accept and cancel answers. verify: a webhook's fields, read here under the same names. */
export function parseDoorDash(d: Json): ProviderJob {
  const status = str(d.event_name) ?? str(d.delivery_status);
  return {
    externalId: required(str(d.external_delivery_id), 'external_delivery_id'),
    ref: str(d.support_reference) ?? str(d.external_delivery_id),
    status: status ? mapDoorDashEvent(status) : null,
    providerStatus: status,
    feeCents: cents(d.fee),
    cancelFeeCents: null,
    courierName: str(d.dasher_name),
    courierVehicle: [str(d.dasher_vehicle_make), str(d.dasher_vehicle_model)].filter(Boolean).join(' ') || null,
    trackingUrl: link(d.tracking_url),
    pickupEta: isoTime(d.pickup_time_estimated),
    dropoffEta: isoTime(d.dropoff_time_estimated),
    location: pointOf(d.dasher_location),
    podUrl: link(d.dropoff_verification_image_url),
    reason: str(d.cancellation_reason),
  };
}

function doordashAdapter(io: CourierIo): CourierAdapter {
  async function api(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<Json> {
    const [dev, key, secret] = ['DOORDASH_DEVELOPER_ID', 'DOORDASH_KEY_ID', 'DOORDASH_SIGNING_SECRET'].map((k) => io.env(k));
    if (!dev || !key || !secret) throw new CourierError('credentials_rejected', 'DoorDash keys are not set');
    let jwt: string;
    try {
      jwt = await doordashJwt(dev, key, secret, Math.floor(io.nowMs() / 1000));
    } catch {
      throw new CourierError('credentials_rejected', 'DOORDASH_SIGNING_SECRET is not base64');
    }
    const res = await send(io, method, `https://openapi.doordash.com/drive/v2${path}`, { Authorization: `Bearer ${jwt}` }, body, timeoutMs);
    if (!res) throw new CourierError('credentials_rejected', 'DoorDash refused the keys');
    return res;
  }
  const at = (id: string) => `/deliveries/${encodeURIComponent(id)}`;
  const get = async (id: string) => parseDoorDash(await api('GET', at(id)));
  const quoteBody = (id: string, req: QuoteReq | BookReq, phone: string) => ({
    external_delivery_id: id,
    pickup_address: req.pickup.address,
    pickup_business_name: req.pickup.name,
    pickup_phone_number: req.pickup.phone,
    ...(req.pickup.notes && { pickup_instructions: req.pickup.notes }),
    dropoff_address: req.dropoff.address,
    ...(req.dropoff.at && { dropoff_location: req.dropoff.at }),
    dropoff_phone_number: phone,
    ...(req.valueCents > 0 && { order_value: req.valueCents }),
    ...(aheadMs(req, io) > MINUTE_MS && { pickup_time: req.pickupAt }),
  });
  /** A delivery that is still only a quote is no booking. */
  const booked = (job: ProviderJob | null) => (job && job.providerStatus !== 'quote' ? job : null);
  const find = async (jobId: string) => booked(await orNull(get(jobRef(jobId))));

  return {
    async test() {
      // Signed in, and no such delivery: the answer we want.
      await orNull(api('GET', at('cj_connection_test')));
    },
    quote: (req) =>
      quoting(async () => {
        // DoorDash wants a phone to quote and the diner's is not known yet; the booking sends the real one.
        const q = parseDoorDash(await api('POST', '/quotes', quoteBody(req.ref, req, req.pickup.phone), QUOTE_MS));
        return {
          feeCents: required(q.feeCents, 'fee'),
          pickupEta: q.pickupEta,
          dropoffEta: q.dropoffEta,
          expiresAt: iso(io.nowMs() + 5 * MINUTE_MS),
          externalQuoteId: q.externalId,
          externalOrderId: null,
        };
      }),
    async book(req) {
      // Quoted again under the job's id: an accept can change only the tip and the phone, and the id is what
      // makes a second try find the first.
      const id = jobRef(req.jobId);
      const [given, ...family] = req.dropoff.name.split(/\s+/);
      const quote = {
        ...quoteBody(id, req, req.dropoff.phone),
        pickup_reference_tag: req.orderNumber,
        dropoff_contact_given_name: given,
        ...(family.length && { dropoff_contact_family_name: family.join(' ') }),
        ...(req.dropoff.notes && { dropoff_instructions: req.dropoff.notes }),
        contactless_dropoff: req.dropoff.leaveAtDoor,
        tip: req.tipCents,
      };
      try {
        await api('POST', '/quotes', quote);
      } catch (err) {
        if (!(err instanceof CourierError) || err.body.code !== 'duplicate_delivery_id') throw err;
        const before = await get(id);
        if (booked(before)) return before;
      }
      return parseDoorDash(await api('POST', `/quotes/${encodeURIComponent(id)}/accept`, { tip: req.tipCents, dropoff_phone_number: req.dropoff.phone }, BOOK_MS));
    },
    find,
    get,
    cancel: (id) => cancelling(api('PUT', `${at(id)}/cancel`).then(parseDoorDash)),
  };
}

// --- The stub, and the choice -----------------------------------------------------------------

function stubAdapter(io: CourierIo): CourierAdapter {
  const get = (id: string) => {
    const job = stubJob(id, io.nowMs());
    return job ? Promise.resolve(job) : Promise.reject(new CourierError('refused', 'not a stub delivery'));
  };
  return {
    test: () => Promise.resolve(),
    quote: (req) => Promise.resolve(stubQuote(req, io.nowMs())),
    book: (req) => {
      const id = stubBook(req);
      return id ? get(id) : Promise.reject(new CourierError('refused', 'the address says FAIL'));
    },
    // Nothing is kept between calls, so there is never a booking to find.
    find: () => Promise.resolve(null),
    get,
    cancel: (id) => Promise.resolve(stubCancel(id, io.nowMs())),
  };
}

/** Throws when the stub is asked for anywhere but the demo. A real connection never reaches the stub. */
export function adapterFor(
  conn: { provider: CourierProvider; environment: Environment; restaurant_id: string },
  creds: Creds,
  io: CourierIo,
  tokens?: TokenStore,
): CourierAdapter {
  if (conn.environment === 'stub') {
    if (!stubAllowed(conn.restaurant_id, io.env)) throw new CourierError('credentials_rejected', 'the test courier is off');
    return stubAdapter(io);
  }
  const sandbox = conn.environment === 'sandbox';
  if (conn.provider === 'uber_direct') return uberAdapter(creds, sandbox, io, tokens);
  if (conn.provider === 'nash') return nashAdapter(creds, sandbox, io);
  if (!sandbox) throw new CourierError('credentials_rejected', 'DoorDash Drive is sandbox only');
  return doordashAdapter(io);
}

// =============================================================================================
// Part 2. The job
// =============================================================================================

export interface CourierDeps {
  admin: SupabaseClient;
  io: CourierIo;
  /** Requests sent to providers so far (the worker's budget). */
  calls: number;
}
export function courierDeps(admin: SupabaseClient): CourierDeps {
  const d: CourierDeps = {
    admin,
    calls: 0,
    io: {
      fetch: ((input: string, init?: RequestInit) => {
        d.calls++;
        return fetch(input, init);
      }) as typeof fetch,
      nowMs: () => Date.now(),
      env: (name) => Deno.env.get(name),
    },
  };
  return d;
}
export const bookingConfigured = (d: CourierDeps) => !!d.io.env('COURIER_WORKER_SECRET');

export interface ConnectionRow {
  id: string;
  restaurant_id: string;
  provider: CourierProvider;
  environment: Environment;
  status: 'active' | 'failing';
  label: string | null;
  has_webhook: boolean;
  token_expires_at: string | null;
  last_tested_at: string;
  last_error: string | null;
}
export const CONNECTION_COLUMNS =
  'id, restaurant_id, provider, environment, status, label, has_webhook, token_expires_at, last_tested_at, last_error';

export interface JobRow {
  id: string;
  delivery_id: string;
  order_id: string;
  branch_id: string;
  connection_id: string | null;
  provider: CourierProvider | null;
  attempt: number;
  status: JobStatus;
  provider_status: string | null;
  external_id: string | null;
  external_ref: string | null;
  quote_id: string | null;
  pickup_ready_at: string;
  pickup_eta: string | null;
  dropoff_eta: string | null;
  fee_cents: number | null;
  customer_fee_cents: number;
  tip_cents: number;
  courier_name: string | null;
  courier_vehicle: string | null;
  tracking_url: string | null;
  pod_url: string | null;
  last_error: string | null;
  cancel_requested_at: string | null;
  cancel_reason: string | null;
  next_poll_at: string | null;
  booked_at: string | null;
  finished_at: string | null;
  created_at: string;
}
const JOB_COLUMNS =
  'id, delivery_id, order_id, branch_id, connection_id, provider, attempt, status, provider_status, external_id, external_ref, quote_id, pickup_ready_at, pickup_eta, dropoff_eta, fee_cents, customer_fee_cents, tip_cents, courier_name, courier_vehicle, tracking_url, pod_url, last_error, cancel_requested_at, cancel_reason, next_poll_at, booked_at, finished_at, created_at';

export const LIVE_STATUSES = ['booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'cancel_requested'] as const;
const ended = (s: JobStatus) => !(LIVE_STATUSES as readonly string[]).includes(s);
/** How long whoever works on a job has it to himself; longer than all the timeouts of one booking. */
export const LEASE_MS = 2 * MINUTE_MS;
/** A booking that gets no answer is tried this long. */
const GIVE_UP_MS = 3 * MINUTE_MS;
/** last_error of a job that is over although its courier may exist, or does. Asked again before any other booking. */
const UNCONFIRMED = 'booking_unconfirmed';
const LATE = 'booked_late';
const LATE_RUNNING = 'booked_late_running';
export const maybeBooked = (job: Pick<JobRow, 'last_error'>) => job.last_error === UNCONFIRMED || job.last_error === LATE;

const PROVIDER_NAMES: Record<CourierProvider, string> = { uber_direct: 'Uber Direct', nash: 'Nash', doordash_drive: 'DoorDash' };

const errorText = (err: unknown) => clip(err instanceof Error ? err.message : String(err), 200);

/** The row, null when there is none; a database error throws. */
async function row<T>(q: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T | null> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data as T | null) ?? null;
}

export const loadJob = (d: CourierDeps, by: { id: string } | { provider: CourierProvider; external_id: string }) =>
  row<JobRow>(d.admin.from('courier_jobs').select(JOB_COLUMNS).match(by).maybeSingle());

export const loadConnection = (d: CourierDeps, id: string) =>
  row<ConnectionRow>(d.admin.from('courier_connections').select(CONNECTION_COLUMNS).eq('id', id).maybeSingle());

export async function loadCreds(d: CourierDeps, connectionId: string): Promise<Creds> {
  const secret = await row<string>(d.admin.rpc('integration_secret_get', { p_name: `courier:${connectionId}:creds` }));
  return secret ? (JSON.parse(secret) as Creds) : {};
}

export async function adapterOf(d: CourierDeps, conn: ConnectionRow): Promise<CourierAdapter> {
  const name = `courier:${conn.id}:token`;
  return adapterFor(conn, conn.environment === 'stub' ? {} : await loadCreds(d, conn.id), d.io, {
    read: async () =>
      conn.token_expires_at && Date.parse(conn.token_expires_at) > d.io.nowMs() + 60 * MINUTE_MS
        ? await row<string>(d.admin.rpc('integration_secret_get', { p_name: name }))
        : null,
    // Only a cache: a failure costs one more login next time.
    write: async (token, expiresAt) => {
      const { error } = await d.admin.rpc('integration_secret_put', { p_name: name, p_secret: token });
      if (!error) await d.admin.from('courier_connections').update({ token_expires_at: expiresAt }).eq('id', conn.id);
    },
  });
}

/** The provider no longer takes the credentials: skip the account until a test passes. */
export async function markFailing(d: CourierDeps, connectionId: string, error: string): Promise<void> {
  await d.admin.from('courier_connections').update({ status: 'failing', last_error: error }).eq('id', connectionId);
}

/** The restaurant's accounts that may be asked now. */
export async function usableConnections(d: CourierDeps, restaurantId: string): Promise<ConnectionRow[]> {
  const rows = (await row<ConnectionRow[]>(
    d.admin.from('courier_connections').select(CONNECTION_COLUMNS).eq('restaurant_id', restaurantId).eq('status', 'active'),
  )) ?? [];
  const doordash = rows.some((c) => c.provider === 'doordash_drive') && (await doordashOn(d));
  return rows.filter((c) =>
    (c.provider !== 'doordash_drive' || doordash) &&
    (c.environment !== 'stub' || stubAllowed(c.restaurant_id, d.io.env))
  );
}

/** The platform's switch for the DoorDash sandbox demo. */
export async function doordashOn(d: CourierDeps): Promise<boolean> {
  const settings = await row<{ features: unknown }>(d.admin.from('platform_settings').select('features').limit(1).maybeSingle());
  return obj(settings?.features).doordash_drive === true;
}

export interface CourierBranch {
  id: string;
  restaurant_id: string;
  name: string;
  address: string | null;
  geo_lat: number | null;
  geo_lng: number | null;
  settings: unknown;
}
export const BRANCH_COLUMNS = 'id, restaurant_id, name, address, geo_lat, geo_lng, settings';

/** Paid for, and switched on at this branch. */
export async function couriersOn(d: CourierDeps, branch: Pick<CourierBranch, 'id' | 'restaurant_id' | 'settings'>): Promise<boolean> {
  if (!edgeBranchSwitchOn(branch.settings, 'courier_delivery')) return false;
  return edgeHasFeature(await loadEntitlements(d.admin, { branchId: branch.id }), 'courier_delivery');
}

const pointFrom = (lat: unknown, lng: unknown) =>
  lat === null || lng === null || lat === undefined || lng === undefined ? null : pointOf({ lat: Number(lat), lng: Number(lng) });

export function pickupOf(branch: CourierBranch, settings: CourierSettings): Pickup | null {
  if (!settings.pickupPhone || !branch.address?.trim()) return null;
  return {
    name: branch.name,
    address: branch.address.trim(),
    at: pointFrom(branch.geo_lat, branch.geo_lng),
    phone: settings.pickupPhone,
    notes: settings.pickupNotes,
  };
}

/** "Street, unit, city, state zip". The checkout's line1 often has the unit already. */
export function oneLineAddress(a: { line1?: unknown; line2?: unknown; city?: unknown; state?: unknown; postal_code?: unknown }): string {
  const line1 = str(a.line1) ?? '';
  const line2 = str(a.line2);
  const region = [str(a.state), str(a.postal_code)].filter(Boolean).join(' ');
  return [line1, line2 && !line1.includes(line2) ? line2 : null, str(a.city), region].filter(Boolean).join(', ');
}

// --- Quotes -----------------------------------------------------------------------------------

export interface QuoteRow {
  id: string;
  branch_id: string;
  connection_id: string | null;
  provider: CourierProvider;
  dropoff_key: string;
  pickup_at: string;
  external_quote_id: string | null;
  external_order_id: string | null;
  fee_cents: number;
  customer_fee_cents: number;
  eta_min: number | null;
  expires_at: string;
}
export const QUOTE_COLUMNS =
  'id, branch_id, connection_id, provider, dropoff_key, pickup_at, external_quote_id, external_order_id, fee_cents, customer_fee_cents, eta_min, expires_at';

type Quoted = ProviderQuote & QuoteChoice & { id: string; connectionId: string };

/** Asks every account at once. `unreachable`: at least one did not answer, so "none" may not be final. */
export async function quoteAll(d: CourierDeps, conns: ConnectionRow[], req: Omit<QuoteReq, 'ref'>): Promise<{ quotes: Quoted[]; unreachable: boolean; error: string | null }> {
  let unreachable = false;
  let error: string | null = null;
  const quotes = await Promise.all(conns.map(async (c): Promise<Quoted[]> => {
    const id = crypto.randomUUID();
    try {
      const q = await (await adapterOf(d, c)).quote({ ...req, ref: `q_${id}` });
      return [{ ...q, id, connectionId: c.id, provider: c.provider }];
    } catch (err) {
      const e = err instanceof CourierError ? err : new CourierError('provider_unreachable', errorText(err));
      error = `${c.provider} ${e.message}`;
      if (e.code === 'provider_unreachable') unreachable = true;
      if (e.code === 'credentials_rejected') await markFailing(d, c.id, e.message);
      return [];
    }
  }));
  return { quotes: quotes.flat(), unreachable, error };
}

/** pickQuote, and a courier who comes late only when nobody comes in time: late is better than no delivery. */
export const bestQuote = (quotes: Quoted[], preferred: CourierSettings['provider'], pickupAt: string): Quoted | null =>
  pickQuote(quotes, { preferred, pickupAt }) ?? pickQuote(quotes, { preferred, pickupAt, slackMin: Infinity });

export async function saveQuote(
  d: CourierDeps,
  q: Quoted,
  o: { branchId: string; dropoffKey: string; pickupAt: string; customerFeeCents: number; etaFrom: number },
): Promise<QuoteRow> {
  const now = d.io.nowMs();
  const expires = Math.min(q.expiresAt ? Date.parse(q.expiresAt) : Infinity, now + 10 * MINUTE_MS);
  const saved = await row<QuoteRow>(
    d.admin.from('courier_quotes').insert({
      id: q.id,
      branch_id: o.branchId,
      connection_id: q.connectionId,
      provider: q.provider,
      dropoff_key: o.dropoffKey,
      pickup_at: o.pickupAt,
      external_quote_id: q.externalQuoteId,
      external_order_id: q.externalOrderId,
      fee_cents: q.feeCents,
      customer_fee_cents: o.customerFeeCents,
      eta_min: q.dropoffEta ? Math.max(1, Math.round((Date.parse(q.dropoffEta) - o.etaFrom) / MINUTE_MS)) : null,
      expires_at: iso(expires),
    }).select(QUOTE_COLUMNS).single(),
  );
  return saved!;
}

// --- Booking ----------------------------------------------------------------------------------

interface BookingRow extends JobRow {
  delivery: { dropoff_lat: number | null; dropoff_lng: number | null };
  order: { order_number: string; customer_name: string | null; customer_phone: string | null; delivery_address: unknown; subtotal: number | null };
  branch: CourierBranch;
}
const BOOKING_COLUMNS = `${JOB_COLUMNS}, delivery:deliveries!courier_jobs_delivery_id_fkey(dropoff_lat, dropoff_lng), order:orders!courier_jobs_order_id_fkey(order_number, customer_name, customer_phone, delivery_address, subtotal), branch:branches!courier_jobs_branch_id_fkey(${BRANCH_COLUMNS})`;

const E164 = /^\+(?:1[2-9][0-9]{9}|[2-9][0-9]{7,14})$/;
/** Orders keep the phone as it was typed: "(626) 555-0100" is a US number, as customer-auth reads it. */
function callable(typed: string | null): string | null {
  const digits = (typed ?? '').replace(/\D/g, '');
  const phone = `+${!typed?.startsWith('+') && digits.length === 10 ? '1' : ''}${digits}`;
  // Eleven digits with a leading 1 are a US number too; any other without its "+" is not guessed at.
  return E164.test(phone) && (typed!.startsWith('+') || phone.startsWith('+1')) ? phone : null;
}

/** The dropoff as a courier reads it. English: the couriers' apps are. */
function dropoffOf(b: BookingRow, pickup: Pickup): BookReq['dropoff'] {
  const a = obj(b.order.delivery_address);
  const phone = callable(str(b.order.customer_phone));
  const notes = [
    a.dropoff_pref === 'leave_at_door' && 'Leave at the door.',
    a.dropoff_pref === 'at_desk' && 'Leave at the front desk.',
    a.dropoff_pref === 'hand_to_me' && 'Hand it to the customer.',
    a.dropoff_pref === 'other' && str(a.dropoff_other),
    str(a.room) && `Room ${str(a.room)}.`,
    str(a.gate_code) && `Gate code ${str(a.gate_code)}.`,
    !phone && 'No customer phone: call the restaurant.',
    str(a.notes),
  ].filter(Boolean).join(' ');
  return {
    address: oneLineAddress(a),
    at: pointFrom(b.delivery.dropoff_lat ?? a.lat, b.delivery.dropoff_lng ?? a.lng),
    name: str(b.order.customer_name) ?? 'Customer',
    phone: phone ?? pickup.phone,
    notes: notes || null,
    leaveAtDoor: a.dropoff_pref === 'leave_at_door',
  };
}

/**
 * Books a job that is 'booking'. The caller holds its lease (courier_claim's, or the worker's). Never throws
 * for a provider's answer: the job says what happened.
 */
export async function bookJob(d: CourierDeps, jobId: string): Promise<void> {
  if (!bookingConfigured(d)) throw new Error('worker_not_configured');
  const b = await row<BookingRow>(d.admin.from('courier_jobs').select(BOOKING_COLUMNS).eq('id', jobId).maybeSingle());
  if (!b || b.status !== 'booking') return;
  const settings = courierSettings(b.branch.settings);
  const pickup = pickupOf(b.branch, settings);
  const pickupAt = iso(Date.parse(b.pickup_ready_at));
  const waited = d.io.nowMs() - Date.parse(b.created_at);
  let conn: ConnectionRow | null = null;
  // A provider has been chosen, and may have been called.
  let asked = b.connection_id !== null;
  // An earlier call never got its answer: until it is known, no error means "there is no courier".
  let unanswered = asked;
  try {
    const on = await couriersOn(d, b.branch);
    if (!asked && !on) return await failBooking(d, b, 'feature_not_entitled');
    if (!pickup) return await failBooking(d, b, 'pickup_phone_or_address_missing', asked);
    const dropoff = dropoffOf(b, pickup);
    const valueCents = Math.round(Number(b.order.subtotal ?? 0) * 100);

    let quote: QuoteRow | null;
    if (asked) {
      conn = await loadConnection(d, b.connection_id!);
      quote = b.quote_id ? await row<QuoteRow>(d.admin.from('courier_quotes').select(QUOTE_COLUMNS).eq('id', b.quote_id).maybeSingle()) : null;
    } else {
      if (!(await settleEarlier(d, b))) {
        const over = await endJob(d, b, 'failed', { last_error: 'earlier_courier_still_booked' });
        return over ? await handToStaff(d, over) : undefined;
      }
      const conns = await usableConnections(d, b.branch.restaurant_id);
      if (!conns.length) return await failBooking(d, b, 'no_connection');
      quote = await checkoutQuote(d, b, settings, conns);
      if (!quote) {
        const { quotes, unreachable, error } = await quoteAll(d, conns, { pickup, dropoff, pickupAt, valueCents });
        const failed = await failedProvider(d, b);
        const others = quotes.filter((q) => q.provider !== failed);
        const best = bestQuote(others.length ? others : quotes, settings.provider, pickupAt);
        if (!best) {
          if (unreachable && waited < GIVE_UP_MS) return await retryLater(d, b, error);
          return await failBooking(d, b, error ?? 'no_coverage');
        }
        // The customer paid the checkout's fee; a rise since is the store's.
        quote = await saveQuote(d, best, {
          branchId: b.branch_id,
          dropoffKey: keyOf(b),
          pickupAt,
          customerFeeCents: b.customer_fee_cents,
          etaFrom: d.io.nowMs(),
        });
      }
      const chosen = quote;
      conn = conns.find((c) => c.id === chosen.connection_id) ?? null;
    }
    if (!conn || !quote || conn.restaurant_id !== b.branch.restaurant_id) return await failBooking(d, b, 'no_connection', asked);

    if (!asked) {
      // From here a courier may exist. Nobody else gets this job, and a cancel knows whom to ask.
      const pinned = await row<{ id: string }>(
        d.admin.from('courier_jobs').update({
          connection_id: conn.id,
          provider: conn.provider,
          quote_id: quote.id,
          fee_cents: quote.fee_cents,
          next_poll_at: iso(d.io.nowMs() + LEASE_MS),
        }).eq('id', b.id).eq('status', 'booking').is('connection_id', null).select('id').maybeSingle(),
      );
      if (!pinned) return;
      asked = true;
    }
    const adapter = await adapterOf(d, conn);
    const before = unanswered ? await adapter.find(b.id, quote.external_order_id) : null;
    unanswered = false;
    // With the feature gone since the last try, nothing new is made.
    const job = before ?? (on
      ? await adapter.book({
        ref: jobRef(b.id),
        jobId: b.id,
        orderNumber: b.order.order_number,
        createdAt: b.created_at,
        pickup,
        dropoff,
        pickupAt,
        valueCents,
        tipCents: b.tip_cents,
        externalQuoteId: quote.external_quote_id ?? '',
        externalOrderId: quote.external_order_id,
      })
      : null);
    if (!job) return await failBooking(d, b, 'feature_not_entitled');
    const after = await applyProviderJob(d, { ...b, connection_id: conn.id, provider: conn.provider }, job, conn, {
      external_id: job.externalId,
      booked_at: iso(d.io.nowMs()),
      fee_cents: job.feeCents ?? quote.fee_cents,
    });
    // Cancelled, or given up, while the provider was booking.
    if (after?.status === 'cancel_requested') await cancelJob(d, after);
    else if (after && ended(after.status) && !(job.status && ended(job.status))) await cancelLate(d, after, conn, job.externalId);
  } catch (err) {
    const e = err instanceof CourierError ? err : null;
    if (e?.code === 'credentials_rejected' && conn) await markFailing(d, conn.id, e.message);
    if (e && e.code !== 'provider_unreachable') return await failBooking(d, b, e.message, unanswered);
    // Unknown outcome (or our own database): the same call again, then a person.
    if (waited < GIVE_UP_MS) return await retryLater(d, b, errorText(err));
    await failBooking(d, b, asked ? UNCONFIRMED : errorText(err), asked);
  }
}

const keyOf = (b: BookingRow) => {
  const a = obj(b.order.delivery_address);
  const at = pointFrom(b.delivery.dropoff_lat ?? a.lat, b.delivery.dropoff_lng ?? a.lng);
  return at ? dropoffKey(at.lat, at.lng, str(a.line1) ?? '') : `order:${b.order_id}`;
};

/**
 * The quote the customer saw, while it is good and its account still works. It books one courier: two orders to
 * one address may have been shown the same row, and behind it is one order at Nash. The first booking uses it up.
 */
async function checkoutQuote(d: CourierDeps, b: BookingRow, settings: CourierSettings, conns: ConnectionRow[]): Promise<QuoteRow | null> {
  if (!b.quote_id) return null;
  const q = await row<QuoteRow>(d.admin.from('courier_quotes').select(QUOTE_COLUMNS).eq('id', b.quote_id).maybeSingle());
  if (!q || !conns.some((c) => c.id === q.connection_id)) return null;
  if (settings.provider !== 'cheapest' && settings.provider !== q.provider) return null;
  if (!quoteUsable(q, { branchId: b.branch_id, dropoffKey: keyOf(b), now: d.io.nowMs() })) return null;
  return await row<QuoteRow>(
    d.admin.from('courier_quotes').update({ expires_at: iso(d.io.nowMs()) })
      .eq('id', q.id).eq('expires_at', q.expires_at).select(QUOTE_COLUMNS).maybeSingle(),
  );
}

/** Who failed this delivery last: somebody else goes first. */
async function failedProvider(d: CourierDeps, b: JobRow): Promise<CourierProvider | null> {
  if (b.attempt < 2) return null;
  const last = await row<{ provider: CourierProvider | null; status: string }>(
    d.admin.from('courier_jobs').select('provider, status').eq('delivery_id', b.delivery_id).neq('id', b.id)
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
  );
  return last?.status === 'failed' ? last.provider : null;
}

/** Before another courier: is there still one from an earlier job of this delivery? False while there may be. */
async function settleEarlier(d: CourierDeps, b: JobRow): Promise<boolean> {
  if (b.attempt < 2) return true;
  const open = (await row<(JobRow & { quote: { external_order_id: string | null } | null })[]>(
    d.admin.from('courier_jobs').select(`${JOB_COLUMNS}, quote:courier_quotes!courier_jobs_quote_id_fkey(external_order_id)`)
      .eq('delivery_id', b.delivery_id).neq('id', b.id).in('last_error', [UNCONFIRMED, LATE, LATE_RUNNING]),
  )) ?? [];
  for (const old of open) {
    const conn = old.connection_id ? await loadConnection(d, old.connection_id) : null;
    // The account is gone and with it the way to ask.
    if (!conn) return false;
    const adapter = await adapterOf(d, conn);
    const found = old.external_id ? await adapter.get(old.external_id) : await adapter.find(old.id, old.quote?.external_order_id ?? null);
    if (!found || (found.status && ended(found.status))) {
      await d.admin.from('courier_jobs').update({ last_error: 'no_courier_left' }).eq('id', old.id);
    } else if (!(await cancelLate(d, old, conn, found.externalId))) return false;
  }
  return true;
}

/** Cancels a booking whose job is already over. True when it is gone; if not, staff are told. */
export async function cancelLate(d: CourierDeps, job: JobRow, conn: ConnectionRow, externalId: string): Promise<boolean> {
  const mark = (patch: Json) => d.admin.from('courier_jobs').update(patch).eq('id', job.id);
  await mark({ external_id: externalId, last_error: LATE });
  let cancelled = false;
  try {
    const res = await (await adapterOf(d, conn)).cancel(externalId);
    cancelled = res.cancelled;
    await mark({ last_error: cancelled ? 'booked_late_cancelled' : LATE_RUNNING, cancel_fee_cents: res.feeCents });
  } catch (err) {
    console.error('courier: late booking not cancelled', job.id, errorText(err));
  }
  if (!cancelled) await notifyStaff(d, job);
  return cancelled;
}

async function retryLater(d: CourierDeps, job: JobRow, error: string | null, ms = 30_000): Promise<void> {
  await d.admin.from('courier_jobs').update({ last_error: error, next_poll_at: iso(d.io.nowMs() + ms) })
    .eq('id', job.id).eq('status', job.status);
}

/** `asked`: a provider may have a courier under way, so nobody else is booked by itself. */
async function failBooking(d: CourierDeps, job: JobRow, error: string, asked = false): Promise<void> {
  const after = await endJob(d, job, 'failed', { last_error: asked ? UNCONFIRMED : error });
  if (after) return await runEndAction(d, after, job.status);
  // It was cancelled meanwhile.
  const now = await loadJob(d, { id: job.id });
  if (now?.status === 'cancel_requested') await cancelJob(d, now);
}

/** Ends a job if it still has the status it was read with; null when somebody else moved it. */
const endJob = (d: CourierDeps, job: JobRow, status: 'cancelled' | 'failed', more: Json) =>
  row<JobRow>(
    d.admin.from('courier_jobs').update({ ...more, status, next_poll_at: null, finished_at: iso(d.io.nowMs()) })
      .eq('id', job.id).eq('status', job.status).select(JOB_COLUMNS).maybeSingle(),
  );

// --- What a provider reports ------------------------------------------------------------------

/** The new time, unless it is the old one give or take seconds. */
const newEta = (old: string | null, next: string | null) =>
  next && !(old && Math.abs(Date.parse(old) - Date.parse(next)) < MINUTE_MS) ? next : old;
const nameable = (s: JobStatus, name: string | null) => (s === 'assigned' || s === 'at_pickup') && !!name;

/**
 * The one way a provider's word reaches the job, the delivery and the people waiting: bookings, polls and
 * webhooks alike. Safe to repeat and to run twice at once. Returns the job as it is now.
 */
export async function applyProviderJob(d: CourierDeps, start: JobRow, pj: ProviderJob, conn: ConnectionRow, more: Json = {}): Promise<JobRow | null> {
  let before: JobRow | null = start;
  let after: JobRow | null = null;
  for (let i = 0; before && !after && i < 4; i++) {
    const status = nextJobStatus(before.status, pj.status);
    const over = ended(status);
    after = await row<JobRow>(
      d.admin.from('courier_jobs').update({
        status,
        provider_status: pj.providerStatus ?? before.provider_status,
        external_ref: pj.ref ?? before.external_ref,
        courier_name: pj.courierName ?? before.courier_name,
        courier_vehicle: pj.courierVehicle ?? before.courier_vehicle,
        tracking_url: pj.trackingUrl ?? before.tracking_url,
        pickup_eta: newEta(before.pickup_eta, pj.pickupEta),
        dropoff_eta: pj.dropoffEta ?? before.dropoff_eta,
        pod_url: pj.podUrl ?? before.pod_url,
        // A job that was over keeps why.
        last_error: ended(before.status) ? before.last_error : status === 'failed' || status === 'returned' ? pj.reason ?? pj.providerStatus : null,
        ...(pj.cancelFeeCents !== null && over && status !== 'delivered' && { cancel_fee_cents: pj.cancelFeeCents }),
        next_poll_at: over ? null : iso(d.io.nowMs() + pollMs(status, conn)),
        finished_at: over ? before.finished_at ?? iso(d.io.nowMs()) : null,
        ...more,
      }).eq('id', before.id).eq('status', before.status).select(JOB_COLUMNS).maybeSingle(),
    );
    // Somebody moved the job first: once more, from where it is now.
    if (!after) before = await loadJob(d, { id: start.id });
  }
  if (!before || !after) return null;

  const from = before.status;
  try {
    await updateDelivery(d, before, after, pj);
  } catch (err) {
    // Only a change reaches the delivery, so the job takes this one back and the next poll brings it again.
    await d.admin.from('courier_jobs').update({
      status: from,
      external_ref: before.external_ref,
      courier_name: before.courier_name,
      courier_vehicle: before.courier_vehicle,
      tracking_url: before.tracking_url,
      pickup_eta: before.pickup_eta,
      finished_at: before.finished_at,
      next_poll_at: ended(from) ? null : iso(d.io.nowMs() + MINUTE_MS),
    }).eq('id', after.id).eq('status', after.status);
    throw err;
  }
  if (nameable(after.status, after.courier_name) && !nameable(from, before.courier_name)) await notifyCustomer(d, after, pj.fleet);
  // We asked to cancel, but the courier already has the food.
  if (from === 'cancel_requested' && isPickedUp(after.status)) await notifyStaff(d, after);
  if (after.status === 'delivered' && pj.podUrl && !before.pod_url) await copyPhoto(d, after, pj.podUrl);
  if (from !== after.status && ended(after.status)) await runEndAction(d, after, from);
  return after;
}

const pollMs = (status: JobStatus, conn: Pick<ConnectionRow, 'has_webhook'>) =>
  status === 'cancel_requested' ? 30_000 : conn.has_webhook ? 3 * MINUTE_MS : MINUTE_MS;

/** Every write here is a realtime message to the diner, the kitchen and the board, so only what changed. */
async function updateDelivery(d: CourierDeps, before: JobRow, after: JobRow, pj: ProviderJob): Promise<void> {
  if (!after.provider) return;
  const changed = before.status !== after.status || before.external_id !== after.external_id ||
    before.external_ref !== after.external_ref || before.courier_name !== after.courier_name ||
    before.courier_vehicle !== after.courier_vehicle || before.tracking_url !== after.tracking_url ||
    before.pickup_eta !== after.pickup_eta;
  const patch = {
    ...(changed && deliveryPatchFor({ ...after, provider: after.provider }, before.status, d.io.nowMs(), { fleet: pj.fleet })),
    ...(!ended(after.status) && (await locationPatch(d, after, pj.location, after.dropoff_eta))),
  };
  if (Object.keys(patch).length === 0) return;
  // Never a delivery that went to somebody else, that staff closed, or whose order was cancelled.
  const { error } = await d.admin.from('deliveries').update(patch)
    .eq('id', after.delivery_id).eq('courier_job_id', after.id).not('status', 'in', '(delivered,cancelled)');
  if (error) throw new Error(`delivery update: ${error.message}`);
}

async function locationPatch(d: CourierDeps, job: JobRow, at: Point | null, dropoffEta: string | null): Promise<Json> {
  if (!at) return {};
  const prev = await row<{ driver_lat: number | null; driver_lng: number | null; driver_location_updated_at: string | null }>(
    d.admin.from('deliveries').select('driver_lat, driver_lng, driver_location_updated_at').eq('id', job.delivery_id).maybeSingle(),
  );
  const now = d.io.nowMs();
  if (!shouldWriteLocation(prev && { lat: prev.driver_lat, lng: prev.driver_lng, at: prev.driver_location_updated_at }, at, now)) return {};
  return {
    driver_lat: at.lat,
    driver_lng: at.lng,
    driver_location_updated_at: iso(now),
    ...(dropoffEta && { current_eta_min: Math.max(1, Math.round((Date.parse(dropoffEta) - now) / MINUTE_MS)) }),
  };
}

/** A position between two status events. */
export async function applyLocation(d: CourierDeps, job: JobRow, at: Point | null, dropoffEta: string | null): Promise<void> {
  if (!['assigned', 'at_pickup', 'picked_up', 'at_dropoff'].includes(job.status)) return;
  const patch = await locationPatch(d, job, at, dropoffEta ?? job.dropoff_eta);
  if (Object.keys(patch).length === 0) return;
  const { error } = await d.admin.from('deliveries').update(patch)
    .eq('id', job.delivery_id).eq('courier_job_id', job.id).not('status', 'in', '(delivered,cancelled)');
  if (error) throw new Error(`location: ${error.message}`);
}

const PHOTO_BYTES = 512 * 1024;
const PHOTO_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Our copy of the delivery photo (DoorDash's link dies after a week). Without one, the job keeps the link. */
async function copyPhoto(d: CourierDeps, job: JobRow, url: string): Promise<void> {
  try {
    // A store that signs its own webhooks picks this address: no bare IP, not this machine, and nowhere else from there.
    if (/^(\d|\[|localhost)/i.test(new URL(url).hostname)) return;
    const res = await fetch(url, { signal: AbortSignal.timeout(CALL_MS), redirect: 'error' });
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const ext = PHOTO_TYPES[type];
    if (!res.ok || !ext || !res.body || Number(res.headers.get('content-length') ?? 0) > PHOTO_BYTES) {
      await res.body?.cancel();
      return;
    }
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.length;
      if (size > PHOTO_BYTES) return;
      parts.push(part);
    }
    const now = iso(d.io.nowMs());
    const path = `courier-pod/${now.slice(0, 7)}/${job.delivery_id}.${ext}`;
    const store = d.admin.storage.from('branch-assets');
    const { error } = await store.upload(path, new Blob(parts, { type }), { contentType: type, upsert: true });
    if (error) throw error;
    await d.admin.from('deliveries').update({ pod_photo_url: store.getPublicUrl(path).data.publicUrl, pod_uploaded_at: now })
      .eq('id', job.delivery_id).eq('courier_job_id', job.id);
  } catch (err) {
    console.warn('courier: delivery photo not copied', job.id, errorText(err));
  }
}

// --- Polling and cancelling -------------------------------------------------------------------

/** A day after the pickup nobody will say more: a lost job must not be asked about for ever. */
const tooOld = (d: CourierDeps, job: JobRow) => d.io.nowMs() > Date.parse(job.pickup_ready_at) + 24 * 60 * MINUTE_MS;

/** Asks the provider how a booked job is doing. The caller holds the lease. */
export async function pollJob(d: CourierDeps, job: JobRow): Promise<void> {
  const conn = job.connection_id ? await loadConnection(d, job.connection_id) : null;
  if (!conn || !job.external_id || tooOld(d, job)) {
    const after = await endJob(d, job, 'failed', { last_error: conn ? 'no_final_answer' : 'no_connection' });
    if (after) await handToStaff(d, after);
    return;
  }
  try {
    await applyProviderJob(d, job, await (await adapterOf(d, conn)).get(job.external_id), conn);
  } catch (err) {
    const rejected = err instanceof CourierError && err.code === 'credentials_rejected';
    if (rejected) await markFailing(d, conn.id, err.message);
    await retryLater(d, job, errorText(err), rejected ? 15 * MINUTE_MS : MINUTE_MS);
  }
}

/** Cancels at the provider a job that is 'cancel_requested'. Unanswered, the worker tries again. */
export async function cancelJob(d: CourierDeps, job: JobRow): Promise<void> {
  if (job.status !== 'cancel_requested') return;
  const done = async (feeCents = 0, error: string | null = null) => {
    const after = await endJob(d, job, 'cancelled', { cancel_fee_cents: feeCents, last_error: error });
    if (after) await runEndAction(d, after, 'cancel_requested');
  };
  if (!job.connection_id) return await done();   // nobody was asked yet
  if (tooOld(d, job)) return await done(0, 'no_final_answer');
  try {
    const conn = await loadConnection(d, job.connection_id);
    if (!conn) throw new CourierError('credentials_rejected', 'the courier account is gone');
    const adapter = await adapterOf(d, conn);
    let externalId = job.external_id;
    if (!externalId) {
      const quote = job.quote_id
        ? await row<{ external_order_id: string | null }>(d.admin.from('courier_quotes').select('external_order_id').eq('id', job.quote_id).maybeSingle())
        : null;
      const found = await adapter.find(job.id, quote?.external_order_id ?? null);
      if (!found) {
        // The booking call may still be on its way.
        const settled = d.io.nowMs() - Date.parse(job.cancel_requested_at ?? job.created_at) > LEASE_MS;
        // Marked, so that a courier who turns up after all is cancelled too.
        return settled ? await done(0, UNCONFIRMED) : await retryLater(d, job, job.last_error);
      }
      externalId = found.externalId;
      await d.admin.from('courier_jobs').update({ external_id: externalId, booked_at: iso(d.io.nowMs()) }).eq('id', job.id);
    }
    const res = await adapter.cancel(externalId);
    if (res.cancelled) return await done(res.feeCents);
    const after = await applyProviderJob(d, { ...job, external_id: externalId }, await adapter.get(externalId), conn);
    if (after?.status === 'cancel_requested') await retryLater(d, after, 'cancel_refused');
  } catch (err) {
    const rejected = err instanceof CourierError && err.code === 'credentials_rejected';
    if (rejected) await markFailing(d, job.connection_id, err.message);
    await retryLater(d, job, errorText(err), rejected ? 15 * MINUTE_MS : 30_000);
  }
}

// --- What follows -----------------------------------------------------------------------------

/**
 * §2.5's end actions. Only the call that ended the job gets here, so each runs once.
 * shortcut: a function killed between ending the job and this leaves the delivery to the board's buttons;
 * let the worker sweep failed jobs whose delivery still waits if that is ever seen.
 */
async function runEndAction(d: CourierDeps, job: JobRow, from: JobStatus): Promise<void> {
  const branch = await row<Pick<CourierBranch, 'id' | 'restaurant_id' | 'settings'>>(
    d.admin.from('branches').select('id, restaurant_id, settings').eq('id', job.branch_id).maybeSingle(),
  );
  const mode: CourierMode = branch && bookingConfigured(d) && (await couriersOn(d, branch)) ? courierSettings(branch.settings).mode : 'off';
  let action = endAction({ status: job.status, pickedUp: isPickedUp(from), attempts: job.attempt, mode, cancelReason: job.cancel_reason });
  // A courier may still come: no second one.
  if (action === 'rebook' && job.last_error === UNCONFIRMED) action = null;
  if (action === 'rebook') {
    const { error } = await d.admin.rpc('courier_claim', { p_delivery_id: job.delivery_id, p_reason: 'rebook' });
    if (!error) {
      // The new job is the delivery's live one; the next tick books it.
      await d.admin.from('courier_jobs').update({ next_poll_at: iso(d.io.nowMs()) }).eq('delivery_id', job.delivery_id).eq('status', 'booking');
      return;
    }
    if (/courier_active|delivery_closed|rider_assigned/.test(error.message)) return;
    action = null;
  }
  if (job.status === 'failed' && action === null) action = mode === 'courier_only' ? 'staff' : 'own_riders';
  if (action === 'own_riders') {
    const { error } = await d.admin.rpc('courier_release_to_own', { p_delivery_id: job.delivery_id });
    if (error) return await handToStaff(d, job);
    if (job.status === 'failed') await notifyStaff(d, job);
  }
  if (action === 'staff') await handToStaff(d, job);
  // The staff did it, so no notice; but the board and the diner must stop waiting for this courier.
  // 'rebook' too: a cancel confirmed only later has nobody left who would book the next one.
  if (job.status === 'cancelled' && ['staff', 'rebook'].includes(job.cancel_reason ?? '')) await failDelivery(d, job);
}

const failDelivery = (d: CourierDeps, job: JobRow) =>
  d.admin.from('deliveries').update({ status: 'failed' })
    .eq('id', job.delivery_id).eq('courier_job_id', job.id).not('status', 'in', '(delivered,cancelled)');

/** The delivery stops on the board as failed, and the staff hear of it. */
async function handToStaff(d: CourierDeps, job: JobRow): Promise<void> {
  await failDelivery(d, job);
  await notifyStaff(d, job);
}

const orderOf = (d: CourierDeps, job: JobRow) =>
  row<{ order_number: string; customer_id: string | null }>(
    d.admin.from('orders').select('order_number, customer_id').eq('id', job.order_id).maybeSingle(),
  );

/** The database adds an email to each manager (notifications_staff_email, 20261224140000_wave5_close). */
async function notifyStaff(d: CourierDeps, job: JobRow): Promise<void> {
  const order = await orderOf(d, job);
  const { error } = await d.admin.from('notifications_outbox').insert({
    branch_id: job.branch_id,
    recipient_type: 'staff',
    recipient_id: job.branch_id,
    channel: 'in_app',
    template: 'courier_failed',
    variables: { order_id: job.order_id, order_number: order?.order_number, admin_path: `/b/${job.branch_id}/deliveries` },
  });
  if (error) console.error('courier: staff notice failed', job.id, error.message);
}

async function notifyCustomer(d: CourierDeps, job: JobRow, fleet: string | null | undefined): Promise<void> {
  const order = await orderOf(d, job);
  if (!order?.customer_id || !job.provider) return;
  const { error } = await d.admin.from('notifications_outbox').insert({
    branch_id: job.branch_id,
    recipient_type: 'customer',
    recipient_id: order.customer_id,
    channel: 'push',
    template: 'courier_assigned',
    variables: {
      order_id: job.order_id,
      order_number: order.order_number,
      courier_name: job.courier_name,
      provider: fleet || PROVIDER_NAMES[job.provider],
    },
  });
  if (error) console.error('courier: customer notice failed', job.id, error.message);
}
