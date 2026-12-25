// The courier adapters against answers written from the vendors' documentation, and the four courier functions
// (quote, action, webhook, worker) against a small in-memory PostgREST that filters rows for real: whether one
// order can get two couriers is decided by those filters.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/_shared/courier-adapters.test.ts
// No network: whatever leaves the code is answered below, and an unexpected request fails the test.

import {
  adapterFor,
  type BookReq,
  type CourierAdapter,
  CourierError,
  type Creds,
  type Environment,
  oneLineAddress,
  parseNashJob,
  parseUberDelivery,
  type QuoteReq,
} from './courier-adapters.ts';
import type { CourierProvider } from './courier-core.ts';

type Json = Record<string, unknown>;
type Row = Record<string, any>;

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

const START = Date.parse('2027-02-01T18:00:00Z');
let now = START;
Date.now = () => now;
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

const DEMO = '33333333-3333-3333-3333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const JOB = '11111111-1111-4111-8111-111111111111';

// =============================================================================================
// Vendors
// =============================================================================================

interface Sent {
  method: string;
  /** Host and path, without the scheme. */
  url: string;
  auth: string | null;
  body: any;
}
type Answer = { status?: number; body?: unknown } | 'silence';
type Vendor = (sent: Sent) => Answer | Promise<Answer>;

let vendor: Vendor = (s) => {
  throw new Error(`unexpected vendor request ${s.method} ${s.url}`);
};
let sent: Sent[] = [];

async function askVendor(req: Request): Promise<Response> {
  const text = await req.text();
  const form = req.headers.get('content-type')?.includes('urlencoded');
  const s: Sent = {
    method: req.method,
    url: req.url.replace('https://', ''),
    auth: req.headers.get('authorization'),
    body: form ? Object.fromEntries(new URLSearchParams(text)) : text ? JSON.parse(text) : null,
  };
  sent.push(s);
  const answer = await vendor(s);
  if (answer === 'silence') throw new DOMException('timed out', 'TimeoutError');
  return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
}
const urls = () => sent.map((s) => `${s.method} ${s.url}`);

const env: Record<string, string | undefined> = {};
const io = { fetch: ((i: string, o?: RequestInit) => askVendor(new Request(i, o))) as typeof fetch, nowMs: () => now, env: (k: string) => env[k] };
function adapter(provider: CourierProvider, creds: Creds, o: { environment?: Environment; token?: string } = {}): CourierAdapter {
  let token = o.token ?? null;
  return adapterFor({ provider, environment: o.environment ?? 'production', restaurant_id: OTHER }, creds, io, {
    read: () => Promise.resolve(token),
    write: (t) => Promise.resolve(void (token = t)),
  });
}
const codeOf = (run: Promise<unknown>) => run.then(() => 'ok', (err) => (err instanceof CourierError ? err.code : String(err)));

const QUOTE: QuoteReq = {
  ref: 'q_1',
  pickup: { name: 'Noodle Bar', address: '1 Main St, Austin, TX 78701', at: { lat: 30.27, lng: -97.74 }, phone: '+15125550100', notes: 'Back door' },
  dropoff: { address: '9 Oak Ave, Apt 4, Austin, TX 78702', at: { lat: 30.26, lng: -97.72 } },
  pickupAt: at(15),
  valueCents: 4200,
};
const BOOK: BookReq = {
  ...QUOTE,
  ref: `cj_${JOB}`,
  jobId: JOB,
  orderNumber: 'A-104',
  createdAt: at(0),
  dropoff: { ...QUOTE.dropoff, name: 'Mai Tran Le', phone: '+15125550199', notes: 'Gate code 12', leaveAtDoor: true },
  tipCents: 500,
  externalQuoteId: 'quote_1',
  externalOrderId: 'ord_1',
};

function test(name: string, fn: () => Promise<void> | void) {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const loud = [console.error, console.warn, console.log];
      console.error = console.warn = console.log = () => {};
      now = START;
      sent = [];
      for (const k of Object.keys(env)) delete env[k];
      vendor = (s) => {
        throw new Error(`unexpected vendor request ${s.method} ${s.url}`);
      };
      try {
        await fn();
      } finally {
        [console.error, console.warn, console.log] = loud as [typeof console.error, typeof console.warn, typeof console.log];
      }
    },
  });
}

// --- Uber Direct ------------------------------------------------------------------------------

const UBER = { customer_id: 'cus_1', client_id: 'id', client_secret: 'secret' };
const UBER_API = 'api.uber.com/v1/customers/cus_1';
const uberDelivery = (over: Json = {}) => ({
  id: 'del_1',
  external_id: `cj_${JOB}`,
  status: 'pending',
  fee: 1249,
  tracking_url: 'https://www.ubereats.com/orders/1',
  pickup_eta: at(12),
  dropoff_eta: at(30),
  ...over,
});

test('uber: a login is kept, and an old one is renewed once', async () => {
  vendor = (s) =>
    s.url === 'auth.uber.com/oauth/v2/token'
      ? { body: { access_token: 'fresh', expires_in: 2592000 } }
      : s.auth === 'Bearer fresh' ? { body: { data: [] } } : { status: 401, body: { code: 'unauthorized' } };
  const a = adapter('uber_direct', UBER, { token: 'stale' });
  await a.test();
  await a.test();
  same(urls(), [`GET ${UBER_API}/deliveries?limit=1`, 'POST auth.uber.com/oauth/v2/token', `GET ${UBER_API}/deliveries?limit=1`, `GET ${UBER_API}/deliveries?limit=1`]);
  same(sent[1]!.body, { client_id: 'id', client_secret: 'secret', grant_type: 'client_credentials', scope: 'eats.deliveries' });
});

test('uber: credentials that do not work say so, a wrong secret and a wrong customer alike', async () => {
  vendor = () => ({ status: 401, body: { error: 'invalid_client' } });
  same(await codeOf(adapter('uber_direct', UBER).test()), 'credentials_rejected');
  vendor = (s) => (s.url.startsWith('auth') ? { body: { access_token: 't', expires_in: 1 } } : { status: 401 });
  same(await codeOf(adapter('uber_direct', UBER).test()), 'credentials_rejected');
  same(sent.filter((s) => s.url.startsWith('auth')).length, 3, 'one new token each, then it is the account');
});

test('uber: a quote', async () => {
  vendor = () => ({ body: { id: 'dqt_1', fee: 749, pickup_duration: 16, dropoff_eta: at(38), expires: at(15) } });
  const a = adapter('uber_direct', UBER, { token: 't' });
  same(await a.quote(QUOTE), {
    feeCents: 749,
    pickupEta: at(16),
    dropoffEta: at(38),
    expiresAt: at(15),
    externalQuoteId: 'dqt_1',
    externalOrderId: null,
  });
  same(urls(), [`POST ${UBER_API}/delivery_quotes`]);
  same(sent[0]!.body, {
    pickup_address: '1 Main St, Austin, TX 78701',
    pickup_latitude: 30.27,
    pickup_longitude: -97.74,
    pickup_phone_number: '+15125550100',
    pickup_ready_dt: at(15),
    dropoff_address: '9 Oak Ave, Apt 4, Austin, TX 78702',
    dropoff_latitude: 30.26,
    dropoff_longitude: -97.72,
    manifest_total_value: 4200,
  });
  // Ready now: a time that has passed is not sent. Tomorrow: both ends of the window.
  await a.quote({ ...QUOTE, pickupAt: at(-2) });
  await a.quote({ ...QUOTE, pickupAt: at(24 * 60) });
  same(sent.slice(1).map((s) => [s.body.pickup_ready_dt, s.body.pickup_deadline_dt]), [[undefined, undefined], [at(24 * 60), at(25 * 60)]]);
});

test('uber: what an answer means', async () => {
  const cases: [Answer, string, string][] = [
    [{ status: 400, body: { code: 'address_undeliverable', message: 'no' } }, 'no_coverage', 'refused'],
    [{ status: 503, body: { code: 'couriers_busy' } }, 'no_coverage', 'no_coverage'],
    [{ status: 403, body: { code: 'customer_blocked' } }, 'credentials_rejected', 'credentials_rejected'],
    [{ status: 429, body: { code: 'customer_limited' } }, 'provider_unreachable', 'provider_unreachable'],
    [{ status: 500 }, 'provider_unreachable', 'provider_unreachable'],
    ['silence', 'provider_unreachable', 'provider_unreachable'],
    // Something may have been made.
    [{ status: 200, body: {} }, 'provider_unreachable', 'provider_unreachable'],
  ];
  const a = adapter('uber_direct', UBER, { token: 't' });
  for (const [answer, quote, book] of cases) {
    vendor = () => answer;
    same([await codeOf(a.quote(QUOTE)), await codeOf(a.book(BOOK))], [quote, book], JSON.stringify(answer));
  }
});

test('uber: a booking sends the whole tip and keeps it out of the fee', async () => {
  vendor = () => ({ body: uberDelivery() });
  const job = await adapter('uber_direct', UBER, { token: 't' }).book(BOOK);
  same([job.externalId, job.ref, job.status, job.feeCents, job.trackingUrl], ['del_1', 'del_1', 'searching', 749, 'https://www.ubereats.com/orders/1']);
  const b = sent[0]!.body;
  same([b.quote_id, b.tip, b.external_id, b.idempotency_key, b.manifest_reference], ['quote_1', 500, `cj_${JOB}`, `cj_${JOB}`, 'A-104']);
  same([b.dropoff_name, b.dropoff_phone_number, b.dropoff_notes, b.deliverable_action, b.pickup_notes], ['Mai Tran Le', '+15125550199', 'Gate code 12', 'deliverable_action_leave_at_door', 'Back door']);
  same(b.test_specifications, undefined, 'no robot courier in production');
  await adapter('uber_direct', UBER, { token: 't', environment: 'sandbox' }).book(BOOK);
  same(sent[1]!.body.test_specifications, { robo_courier_specification: { mode: 'auto' } });
});

test('uber: a booking that exists already is the booking', async () => {
  vendor = (s) => (s.method === 'POST' ? { status: 409, body: { code: 'duplicate_delivery', metadata: { delivery_id: 'del_9' } } } : { body: uberDelivery({ id: 'del_9' }) });
  same((await adapter('uber_direct', UBER, { token: 't' }).book(BOOK)).externalId, 'del_9');
  vendor = (s) => (s.method === 'POST' ? { status: 409, body: { code: 'duplicate_delivery', metadata: { delivery_id: 'del_9' } } } : { body: uberDelivery({ id: 'del_9', external_id: 'cj_else' }) });
  same(await codeOf(adapter('uber_direct', UBER, { token: 't' }).book(BOOK)), 'refused', 'another order’s courier');
  vendor = () => ({ body: { data: [uberDelivery({ id: 'x', external_id: 'cj_else' }), uberDelivery()] } });
  const a = adapter('uber_direct', UBER, { token: 't' });
  same([(await a.find(JOB, null))?.externalId, await a.find(OTHER, null)], ['del_1', null]);
});

test('uber: a cancel is refused once the courier has the food', async () => {
  const a = adapter('uber_direct', UBER, { token: 't' });
  vendor = () => ({ body: uberDelivery({ status: 'canceled' }) });
  same(await a.cancel('del_1'), { cancelled: true, feeCents: 0 });
  same(urls(), [`POST ${UBER_API}/deliveries/del_1/cancel`]);
  vendor = () => ({ body: uberDelivery({ status: 'dropoff' }) });
  same(await a.cancel('del_1'), { cancelled: false, feeCents: 0 });
  vendor = () => ({ status: 400, body: { code: 'noncancelable_delivery' } });
  same(await a.cancel('del_1'), { cancelled: false, feeCents: 0 });
  vendor = () => 'silence';
  same(await codeOf(a.cancel('del_1')), 'provider_unreachable');
});

test('uber: a delivery with its courier', () => {
  const job = parseUberDelivery(uberDelivery({
    status: 'pickup',
    courier_imminent: true,
    courier: { name: 'Ana P.', vehicle_type: 'car', vehicle_color: 'Blue', vehicle_make: 'Kia', vehicle_model: 'Rio', location: { lat: 30.1, lng: -97.1 } },
    dropoff: { verification: { picture: { image_url: 'https://img.uber.com/1.jpg' } } },
  }));
  same([job.status, job.courierName, job.courierVehicle, job.location, job.podUrl, job.feeCents], ['at_pickup', 'Ana P.', 'Blue Kia Rio', { lat: 30.1, lng: -97.1 }, 'https://img.uber.com/1.jpg', null]);
  same(parseUberDelivery(uberDelivery({ courier: { vehicle_type: 'bicycle' }, status: 'something_new' })).courierVehicle, 'bicycle');
  same(parseUberDelivery(uberDelivery({ status: 'something_new' })).status, null);
  same(parseUberDelivery(uberDelivery({ tracking_url: 'javascript:alert(1)' })).trackingUrl, null);
});

// --- Nash -------------------------------------------------------------------------------------

const NASH = { api_key: 'nk', org_id: 'org_1' };
const nashJob = (delivery: Json, over: Json = {}) => ({
  id: 'job_1',
  shortReferenceCode: 'NSH7',
  externalIdentifier: `cj_${JOB}`,
  jobConfigurations: [{
    publicTrackingUrl: 'https://track.usenash.com/1',
    advancedTask: { status: 'active', winnerQuote: { providerName: 'Relay' }, delivery },
  }],
  ...over,
});

test('nash: a quote takes the merchant’s preferred provider, else the cheapest', async () => {
  const quotes = [
    { id: 'a', priceCents: 900, totalPriceCents: 950, nashFeeCents: 50, dropoffEta: '2027-02-01T18:40:00', expireTime: '2027-02-01T18:10:00' },
    { id: 'b', priceCents: 700, nashFeeCents: 50, dropoffEta: '2027-02-01T18:45:00', expireTime: '2027-02-01T18:10:00' },
  ];
  vendor = () => ({ body: { id: 'ord_1', quotes } });
  const a = adapter('nash', NASH);
  same(await a.quote(QUOTE), { feeCents: 750, pickupEta: null, dropoffEta: at(45), expiresAt: at(10), externalQuoteId: 'b', externalOrderId: 'ord_1' });
  same([sent[0]!.url, sent[0]!.auth, sent[0]!.body.externalId, sent[0]!.body.deliveryMode, sent[0]!.body.pickupStartTime], ['api.usenash.com/v1/order/get_quotes', 'Bearer nk', 'q_1', 'now', '2027-02-01T18:15:00Z']);
  // At the checkout nobody knows the diner or the cart yet, and Nash quotes nothing without them.
  await a.quote({ ...QUOTE, valueCents: 0 });
  same(sent.splice(1).map(({ body: b }) => [b.dropoffFirstName, b.dropoffPhoneNumber, b.valueCents]), [['Customer', '+15125550100', 3000]]);
  same(sent[0]!.body.valueCents, 4200);
  vendor = () => ({ body: { id: 'ord_1', quotes: [{ ...quotes[0], tags: ['autodispatch_preferred_quote'] }, quotes[1]] } });
  same((await a.quote({ ...QUOTE, pickupAt: at(20) })).feeCents, 1000);
  same(sent[1]!.body.deliveryMode, 'scheduled');
  vendor = () => ({ body: { id: 'ord_1', quotes: [] } });
  same(await codeOf(a.quote(QUOTE)), 'no_coverage');
  vendor = () => ({ status: 401, body: { detail: 'bad key' } });
  same(await codeOf(adapter('nash', NASH, { environment: 'sandbox' }).test()), 'credentials_rejected');
  same(sent.at(-1)!.url, 'api.sandbox.usenash.com/v1/orders?limit=1');
});

test('nash: a booking completes the quoted order, then takes that very quote', async () => {
  vendor = (s) => (s.method === 'PATCH' ? { body: { id: 'ord_1' } } : { body: { job: nashJob({ status: 'created', totalPriceCents: 750, nashFeeCents: 50 }) } });
  const job = await adapter('nash', NASH).book(BOOK);
  same(urls(), ['PATCH api.usenash.com/v1/order/ord_1', 'POST api.usenash.com/v1/select_quote']);
  const p = sent[0]!.body;
  same([p.externalId, p.referenceId, p.dropoffFirstName, p.dropoffLastName, p.dropoffPhoneNumber, p.dropoffInstructions, p.tipAmountCents], [`cj_${JOB}`, 'A-104', 'Mai', 'Tran Le', '+15125550199', 'Gate code 12', 500]);
  same([sent[1]!.body, 'tags' in p], [{ quoteId: 'quote_1' }, false]);
  same([job.externalId, job.ref, job.status, job.feeCents, job.fleet, job.trackingUrl], ['job_1', 'NSH7', 'searching', 800, 'Relay', 'https://track.usenash.com/1']);
});

test('nash: when the update priced the order again, a quote that still works is taken', async () => {
  const quotes = [{ id: 'new_1', totalPriceCents: 990 }, { id: 'new_2', totalPriceCents: 940, nashFeeCents: 50 }];
  let answer: Json[] = quotes;
  vendor = (s) => (s.method === 'PATCH' ? { body: { id: 'ord_1', quotes: answer } } : { body: { job: nashJob({ status: 'created' }) } });
  const a = adapter('nash', NASH);
  same([(await a.book(BOOK)).feeCents, sent[1]!.body], [990, { quoteId: 'new_1' }]);
  answer = [quotes[0]!, { ...quotes[1], tags: ['autodispatch_preferred_quote'] }];
  await a.book(BOOK);
  answer = [...quotes, { id: 'quote_1', totalPriceCents: 1200 }];
  await a.book(BOOK);
  same([sent[3]!.body, sent[5]!.body], [{ quoteId: 'new_2' }, { quoteId: 'quote_1' }]);
});

test('nash: "not booked" only when the order says so too', async () => {
  const a = adapter('nash', NASH);
  let order: Answer = { body: { id: 'ord_1', status: 'valid' } };
  vendor = (s) => (s.url.includes('/jobs/') ? { status: 422, body: { message: 'not found' } } : order);
  same(await a.find(JOB, 'ord_1'), null);
  same(urls(), [`GET api.usenash.com/v1/jobs/external_identifier/cj_${JOB}`, 'GET api.usenash.com/v1/order/ord_1']);
  order = { body: { id: 'ord_1', status: 'needs_attention' } };
  same(await a.find(JOB, 'ord_1'), null);
  order = { body: { id: 'ord_1', status: 'dispatched' } };
  same(await codeOf(a.find(JOB, 'ord_1')), 'provider_unreachable');
  vendor = () => ({ body: nashJob({ status: 'created' }) });
  same((await a.find(JOB, 'ord_1'))?.externalId, 'job_1');
});

test('nash: a job with its courier, and one no provider took', () => {
  const job = parseNashJob(nashJob({
    status: 'assigned_driver',
    pickupEta: '2027-02-01T18:12:00.000000',
    courierName: 'Lee',
    courierVehicle: { make: 'Honda', model: 'Fit', color: 'Grey' },
    courierLocation: { lat: 1, lng: 2 },
    cancellationFeeCents: 300,
    proofOfDelivery: [{ type: 'signature', url: 'https://x/s' }, { type: 'photo_proof_of_delivery', url: 'https://x/p.jpg' }],
  }));
  same([job.status, job.pickupEta, job.courierName, job.courierVehicle, job.location, job.cancelFeeCents, job.podUrl], ['assigned', at(12), 'Lee', 'Grey Honda Fit', { lat: 1, lng: 2 }, 300, 'https://x/p.jpg']);
  same(parseNashJob({ id: 'j', jobConfigurations: [{ advancedTask: { status: 'failed' } }] }).status, 'failed');
  same(parseNashJob({ id: 'j', jobConfigurations: [{ advancedTask: { status: 'not_started' } }] }).status, 'searching');
});

// --- DoorDash Drive ---------------------------------------------------------------------------

const DOORDASH = { DOORDASH_DEVELOPER_ID: 'dev', DOORDASH_KEY_ID: 'key', DOORDASH_SIGNING_SECRET: btoa('secret') };
const DD = 'openapi.doordash.com/drive/v2';

test('doordash: off without its keys and never in production', async () => {
  same(await codeOf(adapter('doordash_drive', {}, { environment: 'sandbox' }).quote(QUOTE)), 'credentials_rejected');
  Object.assign(env, DOORDASH);
  let refused = '';
  try {
    adapter('doordash_drive', {});
  } catch (err) {
    refused = (err as CourierError).code;
  }
  same([refused, sent.length], ['credentials_rejected', 0]);
});

test('doordash: quote, then accept with the tip', async () => {
  Object.assign(env, DOORDASH);
  const a = adapter('doordash_drive', {}, { environment: 'sandbox' });
  const quoted = (id: string) => ({ external_delivery_id: id, delivery_status: 'quote', fee: 975, pickup_time_estimated: at(14), dropoff_time_estimated: at(33) });
  vendor = (s) => ({ body: s.url.endsWith('/accept') ? { ...quoted(`cj_${JOB}`), delivery_status: 'created', support_reference: '77', tracking_url: 'https://dd/1' } : quoted(s.body.external_delivery_id) });
  same(await a.quote(QUOTE), { feeCents: 975, pickupEta: at(14), dropoffEta: at(33), expiresAt: at(5), externalQuoteId: 'q_1', externalOrderId: null });
  same(sent[0]!.body.dropoff_phone_number, '+15125550100', 'the diner’s phone is not known yet');
  const job = await a.book(BOOK);
  same(urls().slice(1), [`POST ${DD}/quotes`, `POST ${DD}/quotes/cj_${JOB}/accept`]);
  same([sent[1]!.body.external_delivery_id, sent[1]!.body.dropoff_phone_number, sent[1]!.body.contactless_dropoff, sent[1]!.body.tip], [`cj_${JOB}`, '+15125550199', true, 500]);
  same(sent[2]!.body, { tip: 500, dropoff_phone_number: '+15125550199' });
  same([job.externalId, job.ref, job.status, job.feeCents], [`cj_${JOB}`, '77', 'searching', 975]);
});

test('doordash: a second try finds the first, booked or only quoted', async () => {
  Object.assign(env, DOORDASH);
  const a = adapter('doordash_drive', {}, { environment: 'sandbox' });
  let status = 'confirmed';
  vendor = (s) =>
    s.url.endsWith('/quotes') ? { status: 409, body: { code: 'duplicate_delivery_id' } } : { body: { external_delivery_id: `cj_${JOB}`, delivery_status: s.method === 'GET' ? status : 'created', fee: 1 } };
  await a.book(BOOK);
  same(urls(), [`POST ${DD}/quotes`, `GET ${DD}/deliveries/cj_${JOB}`]);
  same((await a.find(JOB, null))?.status, 'assigned');
  status = 'quote';
  same(await a.find(JOB, null), null);
  await a.book(BOOK);
  same(urls().at(-1), `POST ${DD}/quotes/cj_${JOB}/accept`);
});

// --- The stub ---------------------------------------------------------------------------------

test('the stub is only for the demo, only with COURIER_STUB, and only on a stub connection', () => {
  const open = (restaurant_id: string, environment: Environment) => {
    try {
      adapterFor({ provider: 'uber_direct', environment, restaurant_id }, {}, io);
      return 'ok';
    } catch (err) {
      return (err as CourierError).code;
    }
  };
  same(open(DEMO, 'stub'), 'credentials_rejected', 'without the secret');
  env.COURIER_STUB = '1';
  same([open(DEMO, 'stub'), open(OTHER, 'stub')], ['ok', 'credentials_rejected']);
});

test('the stub: same job, same courier; words in the address steer it', async () => {
  env.COURIER_STUB = '1';
  const stub = adapterFor({ provider: 'uber_direct', environment: 'stub', restaurant_id: DEMO }, {}, io);
  const q = await stub.quote(QUOTE);
  same([q.feeCents > 650, q.feeCents < 900, q.pickupEta], [true, true, at(15)]);
  const run = async (address: string) => {
    now = START;
    const { externalId } = await stub.book({ ...BOOK, dropoff: { ...BOOK.dropoff, address } });
    now = START + 60_000;
    same((await stub.book({ ...BOOK, dropoff: { ...BOOK.dropoff, address } })).externalId, externalId, 'a retry is the same booking');
    const seen: unknown[] = [];
    for (const m of [0, 1, 2, 3, 5, 10, 14]) {
      now = START + m * 60_000;
      seen.push((await stub.get(externalId)).status);
    }
    return seen;
  };
  same(await run('9 Oak Ave'), ['searching', 'assigned', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'delivered']);
  same((await run('9 CANCEL Ave')).slice(0, 3), ['searching', 'assigned', 'cancelled']);
  same((await run('9 RETURN Ave')).slice(3), ['at_pickup', 'picked_up', 'returned', 'returned']);
  same(await codeOf(run('9 FAIL Ave')), 'refused');
});

test('an address on one line', () => {
  same(oneLineAddress({ line1: '9 Oak Ave, Apt 4', line2: 'Apt 4', city: 'Austin', state: 'TX', postal_code: '78702' }), '9 Oak Ave, Apt 4, Austin, TX 78702');
  same(oneLineAddress({ line1: '9 Oak Ave', line2: 'Apt 4' }), '9 Oak Ave, Apt 4');
});

// =============================================================================================
// The functions, against a database in memory
// =============================================================================================

const BRANCH = '22222222-2222-4222-8222-222222222222';
const DELIVERY = '44444444-4444-4444-8444-444444444444';
const ORDER = '66666666-6666-4666-8666-666666666666';
const CUSTOMER = '77777777-7777-4777-8777-777777777777';
const UBER_CONN = '88888888-8888-4888-8888-888888888888';
const NASH_CONN = '99999999-9999-4999-8999-999999999999';
const USERS: Record<string, Json> = {
  owner: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', app_metadata: {} },
  manager: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', app_metadata: {} },
  platform: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', app_metadata: { is_platform_admin: true } },
  diner: { id: CUSTOMER, app_metadata: {} },
};
const COURIER_COLUMNS = {
  courier_job_id: null, courier_provider: null, courier_fleet: null, courier_name: null, courier_vehicle: null,
  courier_tracking_url: null, courier_ref: null, courier_pickup_eta: null,
};

let tables: Record<string, Row[]> = {};
let secrets: Record<string, string> = {};
/** Deliveries the tick's claim would find. */
let due: string[] = [];
let released: string[] = [];
let photos: { list: Json; removed: string[]; saved: string[] } = { list: {}, removed: [], saved: [] };
/** Every write but the rate limit's. */
let writes: string[] = [];
/** A write that the database refuses, once. */
let refused: string | null = null;

/** One restaurant that has everything: the feature, the switch, a phone, Uber with a webhook, one paid order. */
function seed(o: { restaurant?: string; mode?: string; settings?: Json } = {}) {
  const restaurant = o.restaurant ?? OTHER;
  tables = {
    restaurants: [{ id: restaurant, owner_user_id: USERS.owner!.id }],
    staff_members: [],
    platform_settings: [{ features: {} }],
    billing_entitlements: [{ restaurant_id: restaurant, plan_code: 'full', status: 'active', entitled_through: at(60 * 24 * 30), trial_ends_at: null, branch_seats: 1, monthly_total: 0, features: { courier_delivery: true }, addons: {} }],
    branches: [{
      id: BRANCH, restaurant_id: restaurant, name: 'Noodle Bar', address: '1 Main St, Austin, TX 78701', geo_lat: 30.27, geo_lng: -97.74,
      settings: { courier_mode: o.mode ?? 'courier_only', courier_pickup_phone: '+15125550100', ...o.settings },
    }],
    courier_connections: [connection(UBER_CONN, 'uber_direct', restaurant)],
    courier_quotes: [],
    courier_jobs: [],
    courier_events: [],
    orders: [{
      id: ORDER, order_number: 'A-104', customer_id: CUSTOMER, customer_name: 'Mai Tran', customer_phone: '+15125550199', subtotal: 42,
      delivery_address: { line1: '9 Oak Ave', city: 'Austin', state: 'TX', postal_code: '78702', lat: 30.26, lng: -97.72, dropoff_pref: 'leave_at_door', gate_code: '12' },
    }],
    deliveries: [{ id: DELIVERY, order_id: ORDER, branch_id: BRANCH, status: 'pending', driver_id: null, dropoff_lat: 30.26, dropoff_lng: -97.72, driver_lat: null, driver_lng: null, driver_location_updated_at: null, ...COURIER_COLUMNS }],
    notifications_outbox: [],
  };
  secrets = {
    [`courier:${UBER_CONN}:creds`]: JSON.stringify({ ...UBER, webhook_secret: 'uber-key' }),
    [`courier:${UBER_CONN}:token`]: 't',
    [`courier:${NASH_CONN}:creds`]: JSON.stringify({ ...NASH }),
  };
  due = [];
  released = [];
  photos = { list: {}, removed: [], saved: [] };
  writes = [];
  refused = null;
}
function connection(id: string, provider: string, restaurant_id: string, over: Json = {}): Row {
  return {
    id, restaurant_id, provider, environment: 'production', status: 'active', label: null, has_webhook: provider === 'uber_direct',
    token_expires_at: at(60 * 24 * 20), last_tested_at: at(-60), last_error: null, ...over,
  };
}

const LIVE = ['booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'cancel_requested', 'delivered'];
const raise = (message: string, code = 'P0001') => ({ status: 400, body: { code, message, details: null, hint: null } });

/** Stand-ins for the SQL: the parts of 20261224110000_couriers.sql these functions lean on. */
const RPC: Record<string, (args: any, token: string) => { status?: number; body: unknown }> = {
  check_rate_limit: () => ({ body: { allowed: true } }),
  my_capabilities: (_, token) => ({ body: token === 'owner' || token === 'manager' ? ['orders.view', 'delivery.manage'] : ['orders.view'] }),
  integration_secret_get: ({ p_name }) => ({ body: secrets[p_name] ?? null }),
  integration_secret_put: ({ p_name, p_secret }) => {
    secrets[p_name] = p_secret;
    return { body: null };
  },
  integration_secret_drop: ({ p_prefix }) => {
    for (const k of Object.keys(secrets)) if (k.startsWith(p_prefix)) delete secrets[k];
    return { body: null };
  },
  courier_claim: ({ p_delivery_id, p_reason }) => {
    const id = p_delivery_id ?? due.shift();
    if (!id) return { body: [] };
    const d = tables.deliveries!.find((x) => x.id === id);
    if (!d) return raise('delivery_not_found', 'P0002');
    const jobs = tables.courier_jobs!.filter((j) => j.delivery_id === id);
    if (['delivered', 'cancelled'].includes(d.status)) return raise('delivery_closed');
    if (jobs.some((j) => LIVE.includes(j.status))) return raise('courier_active');
    if (d.driver_id) return raise('rider_assigned');
    const job = {
      id: tables.courier_jobs!.length ? crypto.randomUUID() : JOB, delivery_id: id, order_id: d.order_id, branch_id: BRANCH, connection_id: null, provider: null,
      attempt: jobs.length + 1, reason: p_reason ?? 'auto', status: 'booking', provider_status: null, external_id: null, external_ref: null,
      quote_id: jobs.length ? null : d.courier_quote_id ?? null, pickup_ready_at: stamp(new Date(now + 15 * 60_000).toISOString()), pickup_eta: null, dropoff_eta: null,
      fee_cents: null, customer_fee_cents: 899, tip_cents: 500, cancel_fee_cents: 0, courier_name: null, courier_vehicle: null, tracking_url: null,
      pod_url: null, last_error: null, cancel_requested_at: null, cancel_reason: null, next_poll_at: stamp(new Date(now + 120_000).toISOString()),
      booked_at: null, finished_at: null, created_at: stamp(new Date(now).toISOString()),
    };
    tables.courier_jobs!.push(job);
    Object.assign(d, COURIER_COLUMNS, { courier_job_id: job.id, status: 'dispatching' });
    return { body: [{ job_id: job.id, delivery_id: id }] };
  },
  courier_release_to_own: ({ p_delivery_id }) => {
    const d = tables.deliveries!.find((x) => x.id === p_delivery_id)!;
    if (tables.courier_jobs!.some((j) => j.delivery_id === d.id && LIVE.includes(j.status))) return raise('courier_active');
    released.push(d.id);
    Object.assign(d, COURIER_COLUMNS, { status: 'pending' });
    return { body: { ok: true, result: 'waiting_for_ready' } };
  },
};

/** As PostgREST writes a time: never the string that was sent. */
function stamp<T>(v: T): T {
  return (typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? v.replace('Z', '000+00:00') : v) as T;
}
const stamped = (row: Json) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, stamp(v)]));
const comparable = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : v);

function matches(row: Row, column: string, filter: string): boolean {
  if (!(column in row)) throw new Error(`no such column ${column}`);
  const not = filter.startsWith('not.');
  const [, op, value] = /^(\w+)\.(.*)$/s.exec(not ? filter.slice(4) : filter)!;
  const have = comparable(row[column]) as any;
  const want = comparable(value) as any;
  const values = value!.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
  const hit = op === 'is' ? have === null
    : have === null ? false
    : op === 'eq' ? String(have) === String(want)
    : op === 'neq' ? String(have) !== String(want)
    : op === 'gt' ? have > want
    : op === 'lte' ? have <= want
    : op === 'in' ? values.includes(String(have))
    : (() => { throw new Error(`filter ${op}`); })();
  return hit !== not;
}

function database(method: string, url: URL, headers: Headers, body: any): Response {
  const name = url.pathname.slice('/rest/v1/'.length);
  const json = (status: number, b: unknown, extra: HeadersInit = {}) =>
    new Response(method === 'HEAD' ? null : JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...extra } });
  const token = headers.get('authorization')!.replace('Bearer ', '');
  if (name.startsWith('rpc/')) {
    const fn = name.slice(4);
    if (!RPC[fn]) throw new Error(`no such function ${fn}`);
    if (fn !== 'my_capabilities') same(token, 'service-key', fn);
    if (!/check_rate_limit|my_capabilities|_get$/.test(fn)) writes.push(fn);
    const { status = 200, body: b } = RPC[fn]!(body, token);
    return json(status, b);
  }
  same(token, 'service-key', `${name} is the service role’s`);
  const table = tables[name];
  if (!table) throw new Error(`no such table ${name}`);
  const special = ['select', 'order', 'limit', 'on_conflict', 'columns'];
  const filters = [...url.searchParams].filter(([k]) => !special.includes(k));
  const hits = () => table.filter((row) => filters.every(([k, f]) => matches(row, k, f)));
  let rows: Row[];
  if (method === 'GET' || method === 'HEAD') {
    rows = hits();
    const [by, dir] = (url.searchParams.get('order') ?? '').split('.');
    if (by) rows.sort((a, b) => Number(comparable(a[by])) - Number(comparable(b[by])));
    if (dir === 'desc') rows.reverse();
    if (headers.get('prefer')?.includes('count=exact')) return json(200, [], { 'content-range': `*/${rows.length}` });
    rows = rows.slice(0, Number(url.searchParams.get('limit') ?? Infinity));
    const select = url.searchParams.get('select') ?? '';
    rows = rows.map((r) => ({
      ...r,
      ...(select.includes('delivery:') && { delivery: tables.deliveries!.find((x) => x.id === r.delivery_id) }),
      ...(select.includes('order:') && { order: tables.orders!.find((x) => x.id === r.order_id) }),
      ...(select.includes('branch:') && { branch: tables.branches!.find((x) => x.id === r.branch_id) }),
      ...(select.includes('quote:') && { quote: tables.courier_quotes!.find((x) => x.id === r.quote_id) ?? null }),
    }));
  } else {
    if (refused === `${method} ${name}`) return (refused = null), json(500, { code: 'XX000', message: 'down', details: null, hint: null });
    writes.push(`${method} ${name}`);
    if (method === 'DELETE') {
      rows = hits();
      tables[name] = table.filter((r) => !rows.includes(r));
    } else if (method === 'PATCH') {
      rows = hits();
      for (const r of rows) Object.assign(r, stamped(body));
    } else {
      const row: Row = { ...stamped(body), created_at: stamp(new Date(now).toISOString()) };
      const twin = table.find((r) => (name === 'courier_events' ? r.provider === row.provider && r.event_key === row.event_key : r.id !== undefined && r.id === row.id));
      if (twin && !headers.get('prefer')?.includes('merge-duplicates')) return json(409, { code: '23505', message: 'duplicate key', details: null, hint: null });
      if (twin) Object.assign(twin, row);
      else table.push(row);
      rows = [twin ?? row];
    }
    if (!headers.get('prefer')?.includes('return=representation')) return json(method === 'POST' ? 201 : 200, null);
  }
  if (!headers.get('accept')?.includes('pgrst.object')) return json(200, rows);
  return rows.length === 1 ? json(200, rows[0]) : json(406, { code: 'PGRST116', message: 'not one row', details: `The result contains ${rows.length} rows`, hint: null });
}

function storage(method: string, path: string, body: any): Response {
  if (method === 'POST' && path === 'list/branch-assets') return Response.json(((photos.list as any)[body.prefix] ?? []).map((name: string) => ({ name })));
  if (method === 'DELETE') photos.removed.push(...body.prefixes);
  else photos.saved.push(path);
  return Response.json({ Key: path, data: [] });
}

const PHOTO = 'https://img.uber.com/pod.jpg';
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (req.url === PHOTO) return new Response(new Uint8Array(100), { headers: { 'content-type': 'image/jpeg' } });
  if (url.hostname !== 'fake.localhost') return await askVendor(req);
  if (url.pathname === '/auth/v1/user') {
    const user = USERS[req.headers.get('authorization')!.replace('Bearer ', '')];
    return user ? Response.json(user) : Response.json({ code: 401, msg: 'bad jwt' }, { status: 401 });
  }
  const raw = req.headers.get('content-type')?.includes('json') ? await req.text() : '';
  const body = raw ? JSON.parse(raw) : null;
  if (url.pathname.startsWith('/storage/v1/object/')) return storage(req.method, url.pathname.slice('/storage/v1/object/'.length), body);
  return database(req.method, url, req.headers, body);
}) as typeof fetch;

Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
Deno.env.set('SUPABASE_ANON_KEY', 'anon-key');
Deno.env.get = (name: string) => (name in env ? env[name] : name.startsWith('SUPABASE_') ? { SUPABASE_URL: 'http://fake.localhost', SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon-key' }[name] : undefined);

type Handler = (req: Request) => Promise<Response>;
let handler!: Handler;
Object.defineProperty(Deno, 'serve', { value: (h: Handler) => void (handler = h) });
async function load(path: string): Promise<Handler> {
  await import(path);
  return handler;
}
const quoteFn = await load('../courier-quote/index.ts');
const actionFn = await load('../courier-action/index.ts');
const webhookFn = await load('../courier-webhook/index.ts');
const workerFn = await load('../courier-worker/index.ts');

async function post(to: Handler, path: string, body: unknown, headers: Record<string, string> = {}): Promise<[number, any]> {
  const res = await to(new Request(`http://fake.localhost/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return [res.status, await res.json()];
}
const work = (task = 'run', secret = 'tick') => post(workerFn, 'courier-worker', { task }, { 'x-worker-secret': secret });
const act = (who: string, body: Json) => post(actionFn, 'courier-action', body, { authorization: `Bearer ${who}` });
const ask = (who: string, body: Json = {}) =>
  post(quoteFn, 'courier-quote', { branch_id: BRANCH, lat: 30.26, lng: -97.72, address_line: '9 Oak Ave', city: 'Austin', state: 'TX', postal_code: '78702', ...body }, { authorization: `Bearer ${who}` });
async function uberEvent(body: Json, o: { key?: string; conn?: string } = {}) {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(o.key ?? 'uber-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const signature = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  return post(webhookFn, `courier-webhook/uber_direct?c=${o.conn ?? UBER_CONN}&forceFunctionRegion=us-east-1`, raw, { 'x-uber-signature': signature });
}
const statusEvent = (id: string, status: string, over: Json = {}) => ({
  id, kind: 'event.delivery_status', delivery_id: 'del_1', status, created: new Date(now).toISOString(), data: uberDelivery({ status, ...over }),
});

const jobs = () => tables.courier_jobs!;
const job = () => jobs()[0]!;
const delivery = () => tables.deliveries![0]!;
const notices = () => tables.notifications_outbox!.map((n) => n.template);
const minutesOn = (m: number) => void (now += m * 60_000);

/** Uber as the store's account sees it: it books, remembers, and refuses a second delivery with the same id. */
function uberShop(o: { onCreate?: (n: number) => Answer | void; status?: string } = {}) {
  const made: Json[] = [];
  let creates = 0;
  vendor = (s) => {
    const id = /deliveries\/(del_\d+)/.exec(s.url)?.[1];
    if (s.url.endsWith('/delivery_quotes')) return { body: { id: 'dqt_1', fee: 749, pickup_duration: 12, dropoff_eta: new Date(now + 30 * 60_000).toISOString(), expires: new Date(now + 15 * 60_000).toISOString() } };
    const known = made.find((d) => d.id === id)!;
    if (s.url.endsWith('/cancel') && !['pending', 'pickup'].includes(String(known.status))) return { status: 400, body: { code: 'noncancelable_delivery' } };
    if (s.url.endsWith('/cancel')) return { body: Object.assign(known, { status: 'canceled' }) };
    if (id) return { body: known };
    if (s.method === 'GET') return { body: { data: made } };
    creates++;
    const twin = made.find((d) => d.external_id === s.body.external_id);
    if (twin) return { status: 409, body: { code: 'duplicate_delivery', metadata: { delivery_id: twin.id } } };
    const odd = o.onCreate?.(creates);
    if (odd && odd !== 'silence') return odd;
    made.push(uberDelivery({ id: `del_${made.length + 1}`, external_id: s.body.external_id, status: o.status ?? 'pending' }));
    return odd ?? { body: made.at(-1) };
  };
  return { made, creates: () => creates };
}
function on(options: Parameters<typeof seed>[0] = {}) {
  seed(options);
  env.COURIER_WORKER_SECRET = 'tick';
}

// --- Nobody books by accident -----------------------------------------------------------------

test('worker: nothing runs without its secret, or with another', async () => {
  seed();
  due = [DELIVERY];
  same(await work(), [503, { error: 'worker_not_configured' }]);
  env.COURIER_WORKER_SECRET = 'tick';
  same(await work('run', 'tock'), [401, { error: 'unauthorized' }]);
  same(await work('book'), [400, { error: 'bad_request' }]);
  same([writes, sent.length], [[], 0]);
});

test('worker: the courier gets the diner’s phone however it was typed, or the restaurant’s', async () => {
  for (const [typed, dialled] of [
    ['+15125550199', '+15125550199'],
    ['(512) 555-0199', '+15125550199'],
    ['1 512 555 0199', '+15125550199'],
    ['+84 90 123 4567', '+84901234567'],
    ['0901234567', null],
    ['+10000000000', null],
    [null, null],
  ] as const) {
    on();
    due = [DELIVERY];
    uberShop();
    tables.orders![0]!.customer_phone = typed;
    sent.length = 0;
    await work();
    const book = sent.at(-1)!.body;
    same(book.dropoff_phone_number, dialled ?? '+15125550100', String(typed));
    same(String(book.dropoff_notes).includes('No customer phone'), dialled === null, String(typed));
  }
});

test('worker: a due delivery gets one courier, with the whole tip', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  same((await work())[1], { cancelled: 0, booked: 1, polled: 0, failed: 0, provider_calls: 2 });
  same([job().status, job().external_id, job().provider, job().fee_cents, job().customer_fee_cents, job().tip_cents], ['searching', 'del_1', 'uber_direct', 749, 899, 500]);
  same([delivery().status, delivery().courier_provider, delivery().courier_ref, delivery().courier_tracking_url], ['dispatching', 'uber_direct', 'del_1', 'https://www.ubereats.com/orders/1']);
  const book = sent[1]!.body;
  same([book.tip, book.dropoff_address, book.dropoff_notes], [500, '9 Oak Ave, Austin, TX 78702', 'Leave at the door. Gate code 12.']);
  // The next ticks, on time and far too late, only ask how it goes.
  minutesOn(4);
  await work();
  same([uber.creates(), urls().at(-1)], [1, `GET ${UBER_API}/deliveries/del_1`]);
});

for (const [what, change] of [
  ['the package lost the feature', () => (tables.billing_entitlements![0]!.features = {})],
  ['the branch switch is off', () => (tables.branches![0]!.settings.courier_mode = 'off')],
  ['the package ran out', () => (tables.billing_entitlements![0]!.entitled_through = at(-1))],
] as [string, () => void][]) {
  test(`worker: ${what} after the claim, so no provider hears of it`, async () => {
    on();
    due = [DELIVERY];
    change();
    await work();
    same([sent.length, job().status, job().last_error, released, notices()], [0, 'failed', 'feature_not_entitled', [DELIVERY], ['courier_failed']]);
  });
}

test('worker: another restaurant’s account is never used, nor a stub outside the demo', async () => {
  on();
  due = [DELIVERY];
  env.COURIER_STUB = '1';
  tables.courier_connections = [connection(UBER_CONN, 'uber_direct', DEMO), connection(NASH_CONN, 'nash', OTHER, { environment: 'stub' })];
  await work();
  same([sent.length, job().status, jobs().every((j) => j.connection_id === null)], [0, 'failed', true]);
});

test('two runs at once book one courier', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({ onCreate: () => 'silence' });
  await work();
  same([job().status, uber.made.length], ['booking', 1]);
  minutesOn(0.6);
  sent = [];
  await Promise.all([work(), work(), work()]);
  same([uber.made.length, job().status, job().external_id, sent.length], [1, 'searching', 'del_1', 1]);
});

test('a booking whose answer got lost is found again, not repeated', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({ onCreate: () => 'silence' });
  await work();
  same([job().status, job().last_error, job().connection_id], ['booking', 'provider_unreachable: TimeoutError', UBER_CONN]);
  minutesOn(0.6);
  await work();
  same([job().status, job().external_id, uber.creates(), delivery().courier_ref], ['searching', 'del_1', 1, 'del_1']);
});

test('nash has nothing against a second booking, so the first one is looked for', async () => {
  on();
  tables.courier_connections = [connection(NASH_CONN, 'nash', OTHER)];
  due = [DELIVERY];
  let made = false;
  vendor = (s) => {
    if (s.url.endsWith('/get_quotes')) return { body: { id: 'ord_1', quotes: [{ id: 'nq_1', priceCents: 900 }] } };
    if (s.method === 'PATCH') return { body: { id: 'ord_1' } };
    if (s.url.endsWith('/select_quote')) return (made = true), 'silence';
    // At first not even the search answers.
    return !made || now < START + 60_000 ? 'silence' : { body: nashJob({ status: 'created', priceCents: 900 }) };
  };
  await work();
  minutesOn(0.6);
  await work();
  same([job().status, job().external_id], ['booking', null]);
  minutesOn(0.6);
  await work();
  same([job().status, job().external_id, delivery().courier_fleet, urls().filter((u) => u.endsWith('/select_quote')).length], ['searching', 'job_1', 'Relay', 1]);
});

test('the feature goes away while an answer is missing: what exists is followed, nothing new is made', async () => {
  for (const exists of [true, false]) {
    on();
    due = [DELIVERY];
    const uber = uberShop({ onCreate: () => 'silence' });
    await work();
    tables.billing_entitlements![0]!.features = {};
    if (!exists) uber.made.length = 0;
    minutesOn(0.6);
    await work();
    same([job().status, uber.creates(), released.length], exists ? ['searching', 1, 0] : ['failed', 1, 1]);
  }
});

test('no answer for three minutes: a person decides, nobody else is booked, and a late courier is sent away', async () => {
  on({ mode: 'own_first' });
  tables.courier_connections!.push(connection(NASH_CONN, 'nash', OTHER));
  due = [DELIVERY];
  const quotes: Vendor = (s) => (s.url.includes('delivery_quotes') ? { body: { id: 'dqt_1', fee: 749 } } : 'silence');
  vendor = quotes;
  for (let i = 0; i < 8; i++, minutesOn(0.6)) await work();
  same([jobs().length, job().status, job().last_error, released, notices()], [1, 'failed', 'booking_unconfirmed', [DELIVERY], ['courier_failed']]);
  same(sent.some((s) => s.url.includes('usenash') && !s.url.endsWith('get_quotes')), false, 'the other provider was only asked for a price');

  const uber = uberShop();
  uber.made.push(uberDelivery());
  same(await uberEvent(statusEvent('evt_1', 'pickup')), [200, { ok: true }]);
  same([uber.made[0]!.status, job().status, job().last_error, job().external_id], ['canceled', 'failed', 'booked_late_cancelled', 'del_1']);
  same(delivery().status, 'pending', 'the store’s rider keeps the delivery');
});

test('booking again after an unconfirmed one asks for the first courier before sending a second', async () => {
  on();
  due = [DELIVERY];
  vendor = (s) => (s.url.includes('delivery_quotes') ? { body: { id: 'dqt_1', fee: 749 } } : 'silence');
  for (let i = 0; i < 8; i++, minutesOn(0.6)) await work();
  same([job().last_error, delivery().status], ['booking_unconfirmed', 'failed']);
  const uber = uberShop();
  uber.made.push(uberDelivery({ status: 'pickup_complete' }));
  // It has the food: no second one.
  same(await act('manager', { action: 'book', delivery_id: DELIVERY }), [409, { error: 'courier_unavailable' }]);
  same([uber.creates(), jobs()[1]!.last_error, jobs().length], [0, 'earlier_courier_still_booked', 2]);
  uber.made[0]!.status = 'pickup';
  same((await act('manager', { action: 'book', delivery_id: DELIVERY }))[0], 200);
  same(uber.made.map((d) => d.status), ['canceled', 'pending']);
});

test('refused before pickup: one more try with somebody else, then the staff', async () => {
  on();
  tables.courier_connections!.push(connection(NASH_CONN, 'nash', OTHER));
  due = [DELIVERY];
  vendor = (s) => {
    if (s.url.endsWith('/delivery_quotes')) return { body: { id: 'dqt_1', fee: 500 } };
    if (s.url.endsWith('/get_quotes')) return { body: { id: 'ord_1', quotes: [{ id: 'nq_1', priceCents: 900 }] } };
    return { status: 400, body: { code: 'invalid_params', message: 'no' } };
  };
  await work();
  await work();
  same(jobs().map((j) => [j.provider, j.status, j.reason]), [['uber_direct', 'failed', 'auto'], ['nash', 'failed', 'rebook']]);
  same([delivery().status, notices(), released], ['failed', ['courier_failed'], []]);
});

test('credentials that stopped working park the account, not the order', async () => {
  on({ mode: 'manual' });
  due = [DELIVERY];
  vendor = () => ({ status: 403, body: { code: 'customer_blocked' } });
  await work();
  await work();
  same([tables.courier_connections![0]!.status, jobs().map((j) => j.last_error), sent.length, released], ['failing', ['uber_direct credentials_rejected: 403 customer_blocked', 'no_connection'], 1, [DELIVERY]]);
});

test('credentials refused at the booking: a clean "no" the first time, not after a call without an answer', async () => {
  const booking = (answer: Answer): Vendor => (s) => (s.url.includes('delivery_quotes') ? { body: { id: 'dqt_1', fee: 749 } } : answer);
  on();
  due = [DELIVERY];
  vendor = booking({ status: 403, body: { code: 'customer_blocked' } });
  await work();
  same([tables.courier_connections![0]!.status, jobs().map((j) => j.status)], ['failing', ['failed', 'booking']]);

  on();
  due = [DELIVERY];
  vendor = booking('silence');
  await work();
  minutesOn(0.6);
  vendor = booking({ status: 403, body: { code: 'customer_blocked' } });
  await work();
  same([tables.courier_connections![0]!.status, jobs().map((j) => j.last_error), notices()], ['failing', ['booking_unconfirmed'], ['courier_failed']]);
});

// --- Cancelling -------------------------------------------------------------------------------

test('an order cancelled while the provider was booking: the courier is cancelled at once', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({
    onCreate: () => {
      // What the order trigger does.
      Object.assign(job(), { status: 'cancel_requested', cancel_reason: 'order_cancelled', cancel_requested_at: stamp(new Date(now).toISOString()), next_poll_at: stamp(new Date(now).toISOString()) });
      delivery().status = 'cancelled';
    },
  });
  await work();
  same([uber.made.map((d) => d.status), job().status, delivery().status, jobs().length, released, notices()], [['canceled'], 'cancelled', 'cancelled', 1, [], []]);
});

test('an order cancelled while we compared prices: nobody is booked', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  const shop = vendor;
  vendor = (s) => {
    Object.assign(job(), { status: 'cancel_requested', cancel_reason: 'order_cancelled', next_poll_at: stamp(new Date(now).toISOString()) });
    return shop(s);
  };
  await work();
  await work();
  same([uber.creates(), job().status, sent.length], [0, 'cancelled', 1]);
});

test('cancel requested while nobody answers: asked again, and never booked again', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({ onCreate: () => 'silence' });
  await work();
  Object.assign(job(), { status: 'cancel_requested', cancel_reason: 'staff', cancel_requested_at: stamp(new Date(now).toISOString()), next_poll_at: stamp(new Date(now).toISOString()) });
  await work();
  same([uber.made.map((d) => d.status), uber.creates(), job().status], [['canceled'], 1, 'cancelled']);
});

test('a cancelled booking that turns up after all is cancelled at the provider', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({ onCreate: () => 'silence' });
  await work();
  const late = uber.made.splice(0);
  same((await act('manager', { action: 'cancel', delivery_id: DELIVERY }))[1], { ok: true, status: 'cancel_requested' });
  minutesOn(2.5);
  await work();
  same([job().status, job().last_error], ['cancelled', 'booking_unconfirmed']);
  uber.made.push(...late);
  await uberEvent(statusEvent('evt_1', 'pending'));
  same([uber.made[0]!.status, job().status, job().last_error], ['canceled', 'cancelled', 'booked_late_cancelled']);
});

test('action: use our riders cancels first, then hands over', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  same(await act('diner', { action: 'use_own', delivery_id: DELIVERY }), [403, { error: 'not_authorized' }]);
  same(await act('manager', { action: 'use_own', delivery_id: DELIVERY }), [200, { ok: true, status: 'cancelled' }]);
  same([uber.made[0]!.status, released, delivery().courier_job_id], ['canceled', [DELIVERY], null]);
});

test('action: a cancelled courier is no longer on its way, and the staff can book or ride', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop({ status: 'pickup' });
  await work();
  same(delivery().status, 'assigned');
  same(await act('manager', { action: 'cancel', delivery_id: DELIVERY }), [200, { ok: true, status: 'cancelled' }]);
  same([delivery().status, uber.made.length, notices().includes('courier_failed')], ['failed', 1, false]);
  await work();
  same(uber.made.length, 1, 'nobody is booked by itself');
  same((await act('manager', { action: 'book', delivery_id: DELIVERY }))[0], 200);
  same([uber.made.length, delivery().status], [2, 'assigned']);
});

test('action: too late to cancel once the courier has the food', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  uber.made[0]!.status = 'pickup_complete';
  same(await act('manager', { action: 'cancel', delivery_id: DELIVERY }), [409, { error: 'courier_picked_up' }]);
  same([job().status, delivery().status, released], ['picked_up', 'picked_up', []]);
  same(await act('manager', { action: 'rebook', delivery_id: DELIVERY }), [409, { error: 'courier_picked_up' }]);
  same(jobs().length, 1);
});

test('action: another courier only after the first one is cancelled', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  same(await act('manager', { action: 'book', delivery_id: DELIVERY }), [409, { error: 'courier_active' }]);
  const shop = vendor;
  vendor = (s) => (s.url.endsWith('/cancel') ? 'silence' : shop(s));
  same(await act('manager', { action: 'rebook', delivery_id: DELIVERY }), [409, { error: 'courier_active' }]);
  same([uber.creates(), job().status], [1, 'cancel_requested']);
  vendor = shop;
  same((await act('manager', { action: 'rebook', delivery_id: DELIVERY }))[1], { ok: true, status: 'searching', provider: 'uber_direct' });
  same(uber.made.map((d) => d.status), ['canceled', 'pending']);
});

test('action: another courier was asked for, but the cancel is confirmed only later: the board says so', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  const shop = vendor;
  vendor = (s) => (s.url.endsWith('/cancel') ? 'silence' : shop(s));
  same(await act('manager', { action: 'rebook', delivery_id: DELIVERY }), [409, { error: 'courier_active' }]);
  vendor = shop;
  minutesOn(2.5);
  await work();
  same([job().status, delivery().status, uber.made.length], ['cancelled', 'failed', 1]);
  same((await act('manager', { action: 'book', delivery_id: DELIVERY }))[0], 200);
});

test('action: booking needs the worker, the feature, a phone and an account', async () => {
  const book = () => act('manager', { action: 'book', delivery_id: DELIVERY });
  seed();
  same(await book(), [503, { error: 'worker_not_configured' }]);
  env.COURIER_WORKER_SECRET = 'tick';
  tables.billing_entitlements![0]!.features = {};
  same(await book(), [403, { error: 'feature_not_entitled', feature: 'courier_delivery' }]);
  seed({ settings: { courier_pickup_phone: null } });
  same(await book(), [409, { error: 'phone_required' }]);
  seed();
  tables.courier_connections![0]!.status = 'failing';
  same(await book(), [409, { error: 'no_connection' }]);
  same([writes, sent.length], [[], 0]);
});

// --- Webhooks ---------------------------------------------------------------------------------

test('webhook: without the right signature nothing is written', async () => {
  on();
  due = [DELIVERY];
  uberShop();
  await work();
  writes = [];
  const event = statusEvent('evt_1', 'pickup');
  const no = [401, { error: 'bad_signature' }];
  same(await uberEvent(event, { key: 'guess' }), no);
  same(await uberEvent(event, { conn: OTHER }), no, 'unknown connection');
  same(await post(webhookFn, `courier-webhook/nash?c=${UBER_CONN}`, event), no, 'another provider’s address');
  delete secrets[`courier:${UBER_CONN}:creds`];
  same(await uberEvent(event, { key: '' }).catch(() => no), no, 'no key saved');
  tables.courier_connections![0]!.environment = 'stub';
  secrets[`courier:${UBER_CONN}:creds`] = JSON.stringify({ webhook_secret: 'uber-key' });
  same(await uberEvent(event), no, 'the test courier sends nothing');
  same([writes, job().status], [[], 'searching']);
});

test('webhook: the courier moves the order along, each event once and never backwards', async () => {
  on();
  due = [DELIVERY];
  uberShop();
  await work();
  const courier = { name: 'Ana P.', vehicle_type: 'car' };
  await uberEvent(statusEvent('evt_1', 'pickup', { courier }));
  same([job().status, delivery().status, delivery().courier_name, notices()], ['assigned', 'assigned', 'Ana P.', ['courier_assigned']]);
  same(tables.notifications_outbox![0]!.variables, { order_id: ORDER, order_number: 'A-104', courier_name: 'Ana P.', provider: 'Uber Direct' });
  writes = [];
  await uberEvent(statusEvent('evt_1', 'pickup', { courier }));
  same(writes, ['POST courier_events'], 'the same event again');
  await uberEvent(statusEvent('evt_3', 'pickup_complete', { courier }));
  await uberEvent(statusEvent('evt_2', 'pickup', { courier }));
  same([job().status, delivery().status], ['picked_up', 'picked_up']);
  await uberEvent(statusEvent('evt_4', 'delivered', { dropoff: { verification: { picture: { image_url: PHOTO } } } }));
  same([job().status, job().next_poll_at, delivery().status, delivery().courier_name, notices().length], ['delivered', null, 'delivered', 'Ana P.', 1]);
  same([photos.saved, delivery().pod_photo_url], [[`branch-assets/courier-pod/2027-02/${DELIVERY}.jpg`], `http://fake.localhost/storage/v1/object/public/branch-assets/courier-pod/2027-02/${DELIVERY}.jpg`]);
  await uberEvent(statusEvent('evt_5', 'canceled'));
  same([job().status, delivery().status], ['delivered', 'delivered']);
});

test('webhook: a photo link into our own network is kept as a link and never opened', async () => {
  for (const url of ['https://169.254.169.254/pod.jpg', 'https://[::1]/pod.jpg', 'https://localhost/pod.jpg']) {
    on();
    due = [DELIVERY];
    uberShop();
    await work();
    sent = [];
    await uberEvent(statusEvent('evt_1', 'delivered', { dropoff: { verification: { picture: { image_url: url } } } }));
    same([job().status, job().pod_url, photos.saved, urls()], ['delivered', url, [], []]);
  }
});

test('webhook: a store with its own key cannot move another store’s courier', async () => {
  on();
  due = [DELIVERY];
  uberShop();
  await work();
  tables.courier_connections!.push(connection(NASH_CONN, 'uber_direct', DEMO));
  secrets[`courier:${NASH_CONN}:creds`] = JSON.stringify({ webhook_secret: 'mine' });
  same(await uberEvent(statusEvent('evt_1', 'delivered'), { key: 'mine', conn: NASH_CONN }), [200, { ok: true }]);
  same([job().status, delivery().status], ['searching', 'dispatching']);
});

test('webhook: positions are stored sparingly, without an event row, and not from the past', async () => {
  on();
  due = [DELIVERY];
  uberShop();
  await work();
  await uberEvent(statusEvent('evt_1', 'pickup', { courier: { name: 'Ana P.' } }));
  const position = (lat: number, created = now) => uberEvent({ id: `evt_${lat}`, kind: 'event.courier_update', delivery_id: 'del_1', created: new Date(created).toISOString(), location: { lat, lng: -97.7 }, data: {} });
  await position(30.1);
  same([delivery().driver_lat, tables.courier_events!.length, delivery().courier_name], [30.1, 1, 'Ana P.']);
  writes = [];
  minutesOn(0.05);
  await position(30.10001);
  same(writes, []);
  minutesOn(2);
  await position(31, now - 10 * 60_000);
  same(delivery().driver_lat, 30.1);
});

test('a delivery that missed its news hears it at the next poll', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  Object.assign(uber.made[0]!, { status: 'delivered', courier: { name: 'Ana P.' } });
  minutesOn(4);
  refused = 'PATCH deliveries';
  await work();
  same([refused, job().status, delivery().status], [null, 'searching', 'dispatching']);
  minutesOn(2);
  await work();
  same([job().status, delivery().status, delivery().courier_name], ['delivered', 'delivered', 'Ana P.']);
});

test('returned after pickup: the staff are told and nothing is booked', async () => {
  on();
  due = [DELIVERY];
  uberShop();
  await work();
  await uberEvent(statusEvent('evt_1', 'pickup_complete', { courier: { name: 'Ana P.' } }));
  await uberEvent(statusEvent('evt_2', 'returned', { undeliverable_reason: 'nobody_home' }));
  same([job().status, job().last_error, delivery().status, notices(), jobs().length], ['returned', 'nobody_home', 'failed', ['courier_failed'], 1]);
});

// --- Quotes -----------------------------------------------------------------------------------

test('quote: only for a branch that has the feature and delivers with couriers alone', async () => {
  const no = [403, { error: 'feature_not_entitled', feature: 'courier_delivery' }];
  for (const mode of ['off', 'own_first', 'manual']) {
    seed({ mode });
    same(await ask('diner'), no, mode);
  }
  seed();
  tables.billing_entitlements![0]!.features = { courier_delivery: false };
  same(await ask('diner'), no);
  same((await ask('nobody'))[0], 401);
  same([sent.length, writes], [0, []]);
});

test('quote: the customer’s fee, once per address', async () => {
  on({ settings: { courier_fee_adjust: 1, courier_fee_cap: 8 } });
  uberShop();
  const [status, first] = await ask('diner');
  same([status, first.provider, first.delivery_fee, first.eta_min, Date.parse(first.expires_at)], [200, 'uber_direct', 8, 30, START + 10 * 60_000]);
  same([sent[0]!.body.dropoff_address, sent[0]!.body.manifest_total_value], ['9 Oak Ave, Austin, TX 78702', undefined]);
  same([tables.courier_quotes![0]!.fee_cents, tables.courier_quotes![0]!.customer_fee_cents], [749, 800]);
  minutesOn(3);
  same([(await ask('service-key'))[1].courier_quote_id, sent.length], [first.courier_quote_id, 1]);
  same([(await ask('diner', { address_line: '10 Oak Ave' }))[1].courier_quote_id === first.courier_quote_id, sent.length], [false, 2]);
  // The booking uses the price the customer saw.
  delivery().courier_quote_id = first.courier_quote_id;
  due = [DELIVERY];
  await work();
  same([job().quote_id, sent.at(-1)!.body.quote_id, sent.length], [first.courier_quote_id, 'dqt_1', 3]);
});

test('quote: two orders to one address, each with a quote of its own to book', async () => {
  on();
  const uber = uberShop();
  const id = (await ask('diner'))[1].courier_quote_id;
  const [second, secondOrder] = [crypto.randomUUID(), crypto.randomUUID()];
  tables.orders!.push({ ...tables.orders![0], id: secondOrder, order_number: 'A-105' });
  tables.deliveries!.push({ ...delivery(), id: second, order_id: secondOrder });
  for (const x of tables.deliveries!) x.courier_quote_id = id;
  due = [DELIVERY, second];
  await Promise.all([work(), work()]);
  same([uber.made.length, jobs().map((j) => j.status), jobs().filter((j) => j.quote_id === id).length], [2, ['searching', 'searching'], 1]);
  same((await ask('diner'))[1].courier_quote_id === id, false, 'the next customer gets a new one');
});

test('quote: nobody can come, too many asks, and nonsense', async () => {
  seed();
  uberShop();
  same([await ask('diner'), sent.length], [[409, { error: 'courier_unavailable' }], 0], 'nobody would book it');
  on();
  vendor = () => ({ status: 400, body: { code: 'address_undeliverable' } });
  same(await ask('diner'), [409, { error: 'courier_unavailable' }]);
  same(tables.courier_connections![0]!.status, 'active');
  tables.courier_quotes = Array.from({ length: 500 }, (_, i) => ({ branch_id: BRANCH, dropoff_key: `k${i}`, created_at: at(-60) }));
  same((await ask('diner'))[0], 429);
  for (const body of [{ branch_id: 'x' }, { lat: 91 }, { lng: '1' }, { address_line: ' ' }, { scheduled_for: 'soon' }]) same((await ask('diner', body))[0], 400, JSON.stringify(body));
});

// --- Accounts ---------------------------------------------------------------------------------

const CONNECT = { action: 'connect', restaurant_id: OTHER, provider: 'uber_direct', environment: 'production', terms: true, creds: { ...UBER, webhook_secret: ' key ' } };

test('connect: tested first, stored in Vault, never sent back', async () => {
  seed();
  tables.courier_connections = [];
  secrets = {};
  vendor = () => ({ status: 401 });
  same(await act('owner', CONNECT), [422, { error: 'credentials_rejected' }]);
  vendor = () => 'silence';
  same(await act('owner', CONNECT), [502, { error: 'provider_unreachable' }]);
  same([writes, secrets], [[], {}], 'a failed test leaves nothing');
  vendor = (s) => ({ body: s.url.startsWith('auth') ? { access_token: 't', expires_in: 9 } : { data: [] } });
  const [status, body] = await act('owner', CONNECT);
  const row = tables.courier_connections![0]!;
  same([status, body.webhook_url], [200, `http://fake.localhost/functions/v1/courier-webhook/uber_direct?c=${row.id}&forceFunctionRegion=us-east-1`]);
  same([row.label, row.account, row.has_webhook, row.status, row.terms_accepted_by], ['Uber Direct · …us_1', 'merchant', true, 'active', USERS.owner!.id]);
  same(JSON.parse(secrets[`courier:${row.id}:creds`]!), { ...UBER, webhook_secret: 'key' });
  same(JSON.stringify(body).includes('secret'), false);
});

test('connect: who may, and what is asked of them', async () => {
  seed();
  env.COURIER_STUB = '1';
  const no = async (who: string, over: Json) => (await act(who, { ...CONNECT, ...over })).join(' ').replace('[object Object]', '') + ((await act(who, { ...CONNECT, ...over }))[1].error);
  same(await no('manager', {}), '403 owner_only');
  same(await no('owner', { terms: undefined }), '400 terms_required');
  same(await no('owner', { creds: { customer_id: 'x' } }), '400 creds_required');
  same(await no('owner', { provider: 'doordash_drive', environment: 'sandbox' }), '403 owner_only');
  same(await no('platform', { provider: 'doordash_drive', environment: 'sandbox' }), '403 not_authorized', 'the platform’s flag is off');
  same(await no('owner', { environment: 'stub' }), '403 owner_only');
  same(await no('platform', { environment: 'stub' }), '403 not_authorized', 'not the demo');
  tables.billing_entitlements![0]!.features = {};
  same(await no('owner', {}), '403 feature_not_entitled');
  same([writes, sent.length], [[], 0]);
});

test('an account with a courier on the way can be neither replaced nor removed', async () => {
  on();
  due = [DELIVERY];
  const uber = uberShop();
  await work();
  same(await act('owner', CONNECT), [409, { error: 'courier_jobs_active' }]);
  same(await act('owner', { action: 'disconnect', connection_id: UBER_CONN }), [409, { error: 'courier_jobs_active' }]);
  same(tables.courier_connections![0]!.status, 'active');
  uber.made[0]!.status = 'delivered';
  minutesOn(4);
  await work();
  same(await act('manager', { action: 'disconnect', connection_id: UBER_CONN }), [403, { error: 'owner_only' }]);
  same(await act('owner', { action: 'disconnect', connection_id: UBER_CONN }), [200, { ok: true }]);
  same([tables.courier_connections!.length, Object.keys(secrets).filter((k) => k.includes(UBER_CONN))], [0, []]);
});

test('retest: an account that failed works again', async () => {
  seed();
  Object.assign(tables.courier_connections![0]!, { status: 'failing', last_error: 'x' });
  vendor = (s) => ({ status: s.url.startsWith('auth') ? 200 : 401, body: { access_token: 't', expires_in: 9 } });
  same(await act('owner', { action: 'retest', connection_id: UBER_CONN }), [422, { error: 'credentials_rejected' }]);
  vendor = (s) => ({ body: s.url.startsWith('auth') ? { access_token: 't', expires_in: 9 } : { data: [] } });
  same((await act('owner', { action: 'retest', connection_id: UBER_CONN }))[1].connection.status, 'active');
});

// --- The demo, start to end -------------------------------------------------------------------

test('the demo: a whole delivery by the test courier, without one request to the outside', async () => {
  on({ restaurant: DEMO });
  env.COURIER_STUB = '1';
  tables.courier_connections = [];
  same((await act('platform', { action: 'connect', restaurant_id: DEMO, provider: 'uber_direct', environment: 'stub', terms: true }))[1].connection.label, 'Test courier');
  due = [DELIVERY];
  const seen: string[] = [];
  for (let i = 0; i < 40 && job()?.status !== 'delivered'; i++, minutesOn(0.5)) {
    await work();
    if (seen.at(-1) !== `${job().status}/${delivery().status}`) seen.push(`${job().status}/${delivery().status}`);
  }
  same(seen, ['searching/dispatching', 'assigned/assigned', 'at_pickup/assigned', 'picked_up/picked_up', 'at_dropoff/in_transit', 'delivered/delivered']);
  same([notices(), jobs().length, sent.length, delivery().driver_lat !== null], [['courier_assigned'], 1, 0, true]);
});

test('the demo: the test courier refuses, twice, and the store’s riders take over', async () => {
  on({ restaurant: DEMO, mode: 'own_first' });
  env.COURIER_STUB = '1';
  tables.courier_connections = [connection(UBER_CONN, 'uber_direct', DEMO, { environment: 'stub', has_webhook: false })];
  tables.orders![0]!.delivery_address.line1 = '9 FAIL Ave';
  due = [DELIVERY];
  await work();
  await work();
  same([jobs().map((j) => j.status), released, notices(), sent.length], [['failed', 'failed'], [DELIVERY], ['courier_failed'], 0]);
});

test('purge: photos of months that are over, no others', async () => {
  on();
  photos.list = { 'courier-pod': ['2026-08', '2026-09', '2026-10', '2027-02', 'readme'], 'courier-pod/2026-08': ['a.jpg'], 'courier-pod/2026-09': ['b.jpg', 'c.png'] };
  same((await work('purge'))[1], { removed: 3 });
  same(photos.removed, ['courier-pod/2026-08/a.jpg', 'courier-pod/2026-09/b.jpg', 'courier-pod/2026-09/c.png']);
});
