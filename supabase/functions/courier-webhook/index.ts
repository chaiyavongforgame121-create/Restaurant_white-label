// What Uber Direct, Nash and DoorDash Drive tell us about a courier (docs/phase2/wave5-couriers-pos.md §2.7).
//
// POST /courier-webhook/{uber_direct|nash|doordash_drive}?c=<connection id>&forceFunctionRegion=us-east-1
//   200 { ok: true }          verified; whatever happens next is ours to solve, the worker's poll catches up
//   401 bad_signature         nothing was written
//   503 try_again             the signature could not be checked (our database): the provider sends it again
//
// `c` only picks the key the body is checked with; it proves nothing. An event moves only jobs that this very
// connection booked, so a store that knows its own key cannot touch another store's courier.
// The test courier sends no webhooks and its connection has no key, so everything claiming to be it is a 401.
//
// Deploy: supabase functions deploy courier-webhook --no-verify-jwt (the providers have no JWT; the signature
// is the auth). It bundles _shared/courier-adapters.ts, courier-core.ts, courier-stub.ts, webhook-verify.ts and
// entitlements.ts.
// Secrets: DOORDASH_WEBHOOK_AUTH (sandbox): the whole Authorization value typed into DoorDash's portal. Uber's
// and Nash's keys are the merchant's own, in Vault with the credentials (webhook_secret).

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  applyLocation,
  applyProviderJob,
  cancelLate,
  type ConnectionRow,
  type CourierDeps,
  courierDeps,
  loadConnection,
  loadCreds,
  loadJob,
  maybeBooked,
  parseDoorDash,
  parseNashJob,
  parseUberDelivery,
  type ProviderJob,
} from '../_shared/courier-adapters.ts';
import type { CourierProvider } from '../_shared/courier-core.ts';
import { verifyDoorDashAuth, verifySvix, verifyUberSignature } from '../_shared/webhook-verify.ts';

type Json = Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

const PROVIDERS: readonly string[] = ['uber_direct', 'nash', 'doordash_drive'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Uber signs no time, so an old position could be sent again for ever. */
const LOCATION_MAX_AGE_MS = 5 * 60_000;

async function verified(d: CourierDeps, provider: CourierProvider, connectionId: string, raw: string, h: Headers): Promise<boolean> {
  if (provider === 'doordash_drive') return verifyDoorDashAuth(h.get('authorization'), d.io.env('DOORDASH_WEBHOOK_AUTH'));
  const key = (await loadCreds(d, connectionId)).webhook_secret;
  if (provider === 'uber_direct') return await verifyUberSignature(raw, h.get('x-uber-signature'), key);
  return await verifySvix(
    raw,
    { id: h.get('svix-id'), timestamp: h.get('svix-timestamp'), signature: h.get('svix-signature') },
    key,
    Math.floor(d.io.nowMs() / 1000),
  );
}

interface Event {
  /** The provider's own id for this event; null for a position, which is not worth a row. */
  key: string | null;
  job: ProviderJob;
  /** Our name for the delivery (cj_<job id>), when the provider repeats it. */
  ref: unknown;
  locationOnly: boolean;
  sentAt: unknown;
}

function readEvent(provider: CourierProvider, body: Json, h: Headers): Event | null {
  if (provider === 'uber_direct') {
    const locationOnly = body.kind === 'event.courier_update';
    if (!locationOnly && body.kind !== 'event.delivery_status') return null;
    const data = { ...obj(body.data), id: body.delivery_id };
    const job = parseUberDelivery(locationOnly ? { ...data, courier: { ...obj(obj(body.data).courier), location: body.location } } : data);
    return { key: String(body.id ?? `${job.externalId}:${job.providerStatus}:${body.created}`), job, ref: obj(body.data).external_id, locationOnly, sentAt: body.created };
  }
  if (provider === 'nash') {
    const locationOnly = body.type === 'courier_location';
    if (!locationOnly && !['delivery', 'task', 'courier_name'].includes(String(body.type))) return null;
    const data = obj(body.data);
    // Svix signs the time itself.
    return { key: h.get('svix-id'), job: parseNashJob(data), ref: data.externalIdentifier, locationOnly, sentAt: null };
  }
  const job = parseDoorDash(body);
  // verify: DoorDash's events carry no id of their own.
  return { key: `${job.externalId}:${job.providerStatus}:${String(body.created_at ?? '')}`, job, ref: job.externalId, locationOnly: false, sentAt: null };
}

async function handle(d: CourierDeps, conn: ConnectionRow, event: Event): Promise<void> {
  const { job: pj, locationOnly } = event;
  const refId = /^cj_(.+)$/.exec(String(event.ref))?.[1] ?? '';
  const found = (await loadJob(d, { provider: conn.provider, external_id: pj.externalId })) ??
    (UUID.test(refId) ? await loadJob(d, { id: refId }) : null);
  const job = found?.connection_id === conn.id ? found : null;
  if (!locationOnly) {
    // Providers repeat events. The first one wins the row; the others stop here.
    const { error } = await d.admin.from('courier_events')
      .insert({ provider: conn.provider, event_key: event.key, job_id: job?.id ?? null, status: pj.providerStatus });
    if (error?.code === '23505') return;
    if (error) throw new Error(error.message);
  }
  if (!job) return;

  if (locationOnly) {
    const age = event.sentAt ? d.io.nowMs() - Date.parse(String(event.sentAt)) : 0;
    if (age <= LOCATION_MAX_AGE_MS) await applyLocation(d, job, pj.location, pj.dropoffEta);
    return;
  }
  // We gave this booking up without an answer, and here is its courier.
  if (maybeBooked(job) && ['searching', 'assigned', 'at_pickup'].includes(String(pj.status))) {
    await cancelLate(d, job, conn, pj.externalId);
    return;
  }
  // The booking's own answer is still being stored: it, or the next poll, has this news too.
  if (!job.external_id) return;
  try {
    await applyProviderJob(d, job, pj, conn);
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    await d.admin.from('courier_jobs').update({ last_error: message }).eq('id', job.id);
    throw err;
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const url = new URL(req.url);
  const provider = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const connectionId = url.searchParams.get('c') ?? '';
  const raw = await req.text();
  const d = courierDeps(createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }));

  let conn: ConnectionRow | null = null;
  try {
    if (PROVIDERS.includes(provider) && UUID.test(connectionId)) conn = await loadConnection(d, connectionId);
    if (!conn || conn.provider !== provider || conn.environment === 'stub' || !(await verified(d, conn.provider, conn.id, raw, req.headers))) {
      return json(401, { error: 'bad_signature' });
    }
  } catch (err) {
    console.error('courier-webhook: could not verify', provider, err instanceof Error ? err.message : err);
    return json(503, { error: 'try_again' });
  }

  const known = conn;
  const work = (async () => {
    try {
      const event = readEvent(known.provider, obj(JSON.parse(raw)), req.headers);
      if (event) await handle(d, known, event);
    } catch (err) {
      console.error('courier-webhook: event dropped', provider, err instanceof Error ? err.message : err);
    }
  })();
  // Copying a photo can take longer than a provider waits.
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (edge) edge.waitUntil(work);
  else await work;
  return json(200, { ok: true });
});
