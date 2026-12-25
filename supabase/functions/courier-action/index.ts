// What people press about outside couriers: the accounts in branch settings, and the buttons on Live
// deliveries (docs/phase2/wave5-couriers-pos.md §2.7).
//
// POST { action, ... } with the caller's JWT:
//   connect     { restaurant_id, provider, environment, creds, terms: true }   owner; platform admin only for
//               environment 'stub' and for doordash_drive. Tests the credentials first and stores nothing when
//               they fail. Connecting again replaces them. 200 { connection, webhook_url }
//               creds: Uber { customer_id, client_id, client_secret, webhook_secret? },
//                      Nash { api_key, org_id?, webhook_secret? }, none for the other two.
//   retest      { connection_id }   owner. 200 { connection, webhook_url }
//   disconnect  { connection_id }   owner. 200 { ok: true }
//   book        { delivery_id }     delivery.manage, as all below. 200 { ok: true, status, provider }
//   cancel      { delivery_id }     200 { ok: true, status }: cancelled, or cancel_requested while the provider
//                                   has not confirmed (the worker carries on). Once cancelled, the delivery
//                                   is 'failed' and waits for book or use_own
//   use_own     { delivery_id }     cancels, then gives the delivery to the store's riders. As cancel.
//   rebook      { delivery_id }     cancels a live courier, then books another. As book.
//
// Errors: 400 bad_request, terms_required, creds_required; 401 auth_required; 403 owner_only, not_authorized,
// feature_not_entitled; 404 connection_not_found, delivery_not_found; 409 courier_jobs_active, courier_active,
// rider_assigned, delivery_closed, courier_picked_up, no_connection, phone_required, courier_unavailable;
// 422 credentials_rejected; 502 provider_unreachable; 503 worker_not_configured; 500 internal.
//
// A courier is booked only while COURIER_WORKER_SECRET is set: without the worker nobody would follow the job or
// cancel it. Cancelling works without it.
//
// Deploy: supabase functions deploy courier-action (the gateway's JWT check stays ON). It bundles
// _shared/courier-adapters.ts, courier-core.ts, courier-stub.ts, webhook-verify.ts and entitlements.ts.
// Secrets: COURIER_WORKER_SECRET, COURIER_STUB, DOORDASH_* as for courier-worker. Merchant credentials go to
// Vault and are never sent back or logged.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient, type User } from 'jsr:@supabase/supabase-js@2';
import {
  adapterFor,
  adapterOf,
  bookingConfigured,
  bookJob,
  BRANCH_COLUMNS,
  cancelJob,
  CONNECTION_COLUMNS,
  type ConnectionRow,
  type CourierBranch,
  type CourierDeps,
  courierDeps,
  CourierError,
  couriersOn,
  type Creds,
  doordashOn,
  type Environment,
  type JobRow,
  LEASE_MS,
  LIVE_STATUSES,
  loadConnection,
  loadJob,
  markFailing,
  pickupOf,
  stubAllowed,
  usableConnections,
} from '../_shared/courier-adapters.ts';
import { type CourierProvider, courierSettings, isPickedUp } from '../_shared/courier-core.ts';
import { edgeHasFeature, featureNotEntitledBody, loadEntitlements } from '../_shared/entitlements.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDERS: readonly string[] = ['uber_direct', 'nash', 'doordash_drive'];
const ENVIRONMENTS: readonly string[] = ['production', 'sandbox', 'stub'];
const CRED_FIELDS: Record<CourierProvider, { needed: string[]; optional: string[] }> = {
  uber_direct: { needed: ['customer_id', 'client_id', 'client_secret'], optional: ['webhook_secret'] },
  nash: { needed: ['api_key'], optional: ['org_id', 'webhook_secret'] },
  doordash_drive: { needed: [], optional: [] },
};

/** Ends the request with this answer. */
class Refusal extends Error {
  constructor(readonly status: number, readonly body: Json) {
    super(String(body.error));
  }
}
const refuse = (status: number, error: string): never => {
  throw new Refusal(status, { error });
};

interface Caller {
  d: CourierDeps;
  user: User;
  /** Speaks to the database as the caller. */
  asUser: SupabaseClient;
}

// --- Accounts ---------------------------------------------------------------------------------

const isPlatformAdmin = (user: User) => (user.app_metadata as Json | undefined)?.is_platform_admin === true;

/** The rule of private.user_owns_restaurant. */
async function requireOwner({ d, user }: Caller, restaurantId: string) {
  if (isPlatformAdmin(user)) return;
  const [{ data: restaurant }, { data: rows }] = await Promise.all([
    d.admin.from('restaurants').select('owner_user_id').eq('id', restaurantId).maybeSingle(),
    d.admin.from('staff_members').select('id').eq('restaurant_id', restaurantId).eq('user_id', user.id)
      .eq('status', 'active').eq('role', 'owner').limit(1),
  ]);
  if (restaurant?.owner_user_id !== user.id && !rows?.length) refuse(403, 'owner_only');
}

const webhookUrl = (conn: Pick<ConnectionRow, 'id' | 'provider' | 'environment'>) =>
  conn.environment === 'stub'
    ? null
    : `${Deno.env.get('SUPABASE_URL')}/functions/v1/courier-webhook/${conn.provider}?c=${conn.id}&forceFunctionRegion=us-east-1`;

async function jobsRunning(d: CourierDeps, connectionId: string): Promise<boolean> {
  const { count, error } = await d.admin.from('courier_jobs').select('id', { count: 'exact', head: true })
    .eq('connection_id', connectionId).in('status', LIVE_STATUSES);
  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}

/** A refusal of any kind means these details do not work; only silence is worth another try. */
const testFailure = (err: unknown): [number, string] =>
  err instanceof CourierError && err.code !== 'provider_unreachable' ? [422, 'credentials_rejected'] : [502, 'provider_unreachable'];

function labelOf(provider: CourierProvider, environment: Environment, creds: Creds): string {
  if (environment === 'stub') return 'Test courier';
  if (provider === 'doordash_drive') return 'DoorDash Drive · sandbox';
  // The account's name, never its secret.
  const id = provider === 'uber_direct' ? creds.customer_id : creds.org_id;
  return [provider === 'uber_direct' ? 'Uber Direct' : 'Nash', id && `…${id.slice(-4)}`, environment === 'sandbox' && 'sandbox'].filter(Boolean).join(' · ');
}

async function connect(caller: Caller, body: Json) {
  const { d, user } = caller;
  const { restaurant_id: restaurantId, provider: p, environment: e, terms } = body;
  if (typeof restaurantId !== 'string' || !UUID.test(restaurantId) || !PROVIDERS.includes(p as string) || !ENVIRONMENTS.includes(e as string)) {
    return refuse(400, 'bad_request');
  }
  const provider = p as CourierProvider;
  const environment = e as Environment;
  if (terms !== true) refuse(400, 'terms_required');
  await requireOwner(caller, restaurantId);
  if ((environment === 'stub' || provider === 'doordash_drive') && !isPlatformAdmin(user)) refuse(403, 'owner_only');
  if (environment === 'stub' && !stubAllowed(restaurantId, d.io.env)) refuse(403, 'not_authorized');
  if (provider === 'doordash_drive' && (environment === 'production' || !(await doordashOn(d)))) refuse(403, 'not_authorized');
  if (!edgeHasFeature(await loadEntitlements(d.admin, { restaurantId }), 'courier_delivery')) {
    throw new Refusal(403, featureNotEntitledBody('courier_delivery'));
  }

  const typed = (body.creds && typeof body.creds === 'object' ? body.creds : {}) as Json;
  const creds: Creds = {};
  if (environment !== 'stub') {
    const { needed, optional } = CRED_FIELDS[provider];
    for (const field of [...needed, ...optional]) {
      const value = typeof typed[field] === 'string' ? (typed[field] as string).trim() : '';
      if (value && value.length <= 500) creds[field] = value;
      else if (needed.includes(field)) refuse(400, 'creds_required');
    }
  }

  const { data: old, error: oldError } = await d.admin.from('courier_connections').select('id')
    .eq('restaurant_id', restaurantId).eq('provider', provider).maybeSingle();
  if (oldError) throw new Error(oldError.message);
  // Another account cannot follow or cancel what this one booked.
  if (old && (await jobsRunning(d, old.id))) refuse(409, 'courier_jobs_active');

  try {
    await adapterFor({ provider, environment, restaurant_id: restaurantId }, creds, d.io).test();
  } catch (err) {
    console.warn('courier-action: connection test failed', provider, err instanceof Error ? err.message : err);
    refuse(...testFailure(err));
  }

  const id: string = old?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  if (Object.keys(creds).length) {
    const { error } = await d.admin.rpc('integration_secret_put', { p_name: `courier:${id}:creds`, p_secret: JSON.stringify(creds) });
    if (error) throw new Error(error.message);
  }
  const { data: conn, error } = await d.admin.from('courier_connections').upsert({
    id,
    restaurant_id: restaurantId,
    provider,
    account: provider === 'doordash_drive' ? 'platform' : 'merchant',
    environment,
    status: 'active',
    label: labelOf(provider, environment, creds),
    has_webhook: !!creds.webhook_secret || (provider === 'doordash_drive' && environment !== 'stub' && !!d.io.env('DOORDASH_WEBHOOK_AUTH')),
    // The cached login belonged to the old credentials.
    token_expires_at: null,
    last_tested_at: now,
    last_error: null,
    terms_accepted_at: now,
    terms_accepted_by: user.id,
  }).select(CONNECTION_COLUMNS).single();
  if (error) {
    if (!old) await d.admin.rpc('integration_secret_drop', { p_prefix: `courier:${id}` });
    throw new Error(error.message);
  }
  return { connection: conn, webhook_url: webhookUrl(conn as unknown as ConnectionRow) };
}

async function ownConnection(caller: Caller, body: Json): Promise<ConnectionRow> {
  const id = body.connection_id;
  if (typeof id !== 'string' || !UUID.test(id)) return refuse(400, 'bad_request');
  const conn = (await loadConnection(caller.d, id)) ?? refuse(404, 'connection_not_found');
  await requireOwner(caller, conn.restaurant_id);
  return conn;
}

async function retest(caller: Caller, body: Json) {
  const { d } = caller;
  const conn = await ownConnection(caller, body);
  try {
    // Without the cached login: that one works for days after a secret was changed.
    await (await adapterOf(d, { ...conn, token_expires_at: null })).test();
  } catch (err) {
    const [status, code] = testFailure(err);
    if (status === 422) await markFailing(d, conn.id, err instanceof Error ? err.message : code);
    refuse(status, code);
  }
  const { data, error } = await d.admin.from('courier_connections')
    .update({ status: 'active', last_error: null, last_tested_at: new Date().toISOString() })
    .eq('id', conn.id).select(CONNECTION_COLUMNS).single();
  if (error) throw new Error(error.message);
  return { connection: data, webhook_url: webhookUrl(conn) };
}

async function disconnect(caller: Caller, body: Json) {
  const { d } = caller;
  const conn = await ownConnection(caller, body);
  // No new booking while we look, and the running ones need the credentials.
  await markFailing(d, conn.id, 'disconnecting');
  if (await jobsRunning(d, conn.id)) {
    await d.admin.from('courier_connections').update({ status: conn.status, last_error: conn.last_error }).eq('id', conn.id);
    refuse(409, 'courier_jobs_active');
  }
  const { error } = await d.admin.from('courier_connections').delete().eq('id', conn.id);
  if (error) throw new Error(error.message);
  const { error: dropError } = await d.admin.rpc('integration_secret_drop', { p_prefix: `courier:${conn.id}` });
  if (dropError) console.error('courier-action: secret not dropped', conn.id, dropError.message);
  return { ok: true };
}

// --- One delivery -----------------------------------------------------------------------------

interface Delivery {
  id: string;
  branch_id: string;
  courier_job_id: string | null;
}

async function ownDelivery({ d, asUser }: Caller, body: Json): Promise<Delivery> {
  const id = body.delivery_id;
  if (typeof id !== 'string' || !UUID.test(id)) return refuse(400, 'bad_request');
  const { data, error } = await d.admin.from('deliveries').select('id, branch_id, courier_job_id').eq('id', id).maybeSingle();
  if (error) throw new Error(error.message);
  const delivery = (data as Delivery | null) ?? refuse(404, 'delivery_not_found');
  const { data: caps, error: capError } = await asUser.rpc('my_capabilities', { p_branch_id: delivery.branch_id });
  if (capError || !Array.isArray(caps) || !(caps as unknown[]).includes('delivery.manage')) refuse(403, 'not_authorized');
  return delivery;
}

const currentJob = (d: CourierDeps, delivery: Delivery): Promise<JobRow | null> =>
  delivery.courier_job_id ? loadJob(d, { id: delivery.courier_job_id }) : Promise.resolve(null);
const isLive = (job: JobRow) => (LIVE_STATUSES as readonly string[]).includes(job.status);

/** What would stop a booking, before anything is written. courier_claim asks again under its locks. */
async function requireBookable({ d }: Caller, delivery: Delivery) {
  if (!bookingConfigured(d)) refuse(503, 'worker_not_configured');
  const { data, error } = await d.admin.from('branches').select(BRANCH_COLUMNS).eq('id', delivery.branch_id).single();
  if (error) throw new Error(error.message);
  const branch = data as unknown as CourierBranch;
  if (!(await couriersOn(d, branch))) throw new Refusal(403, featureNotEntitledBody('courier_delivery'));
  if (!pickupOf(branch, courierSettings(branch.settings))) refuse(409, 'phone_required');
  if (!(await usableConnections(d, branch.restaurant_id)).length) refuse(409, 'no_connection');
}

async function claimAndBook({ d }: Caller, delivery: Delivery, reason: 'staff' | 'rebook') {
  const { data, error } = await d.admin.rpc('courier_claim', { p_delivery_id: delivery.id, p_reason: reason });
  if (error) {
    if (/feature_not_entitled/.test(error.message)) throw new Refusal(403, featureNotEntitledBody('courier_delivery'));
    const known = /courier_active|rider_assigned|delivery_closed/.exec(error.message)?.[0];
    if (known) refuse(409, known);
    if (/delivery_not_found/.test(error.message)) refuse(404, 'delivery_not_found');
    throw new Error(error.message);
  }
  const claimed = (data as { job_id: string }[] | null)?.[0]?.job_id;
  if (!claimed) throw new Error('courier_claim returned nothing');
  await bookJob(d, claimed);
  // A first refusal has already put a second try in line; its job is the delivery's now.
  const { data: now } = await d.admin.from('deliveries').select('id, branch_id, courier_job_id').eq('id', delivery.id).single();
  const job = now ? await currentJob(d, now as Delivery) : null;
  if (!job || !(isLive(job) || job.status === 'delivered')) return refuse(409, 'courier_unavailable');
  return { ok: true, status: job.status, provider: job.provider };
}

/** Asks for the cancel and tries it at once. Returns the job as it is afterwards. */
async function cancelNow(d: CourierDeps, job: JobRow, reason: 'staff' | 'use_own' | 'rebook'): Promise<JobRow> {
  const now = Date.now();
  // An order's own cancel keeps its reason: that delivery goes to nobody.
  const why = job.cancel_reason === 'order_cancelled' ? {} : { cancel_reason: reason };
  const { data, error } = await d.admin.from('courier_jobs').update({
    ...why,
    status: 'cancel_requested',
    cancel_requested_at: job.cancel_requested_at ?? new Date(now).toISOString(),
    next_poll_at: new Date(now + LEASE_MS).toISOString(),
  }).eq('id', job.id).in('status', ['booking', 'searching', 'assigned', 'at_pickup', 'cancel_requested']).select('id').maybeSingle();
  if (error) throw new Error(error.message);
  if (data) await cancelJob(d, (await loadJob(d, { id: job.id }))!);
  return (await loadJob(d, { id: job.id }))!;
}

async function cancel(caller: Caller, body: Json) {
  const job = await currentJob(caller.d, await ownDelivery(caller, body));
  if (!job || !isLive(job)) return refuse(409, 'delivery_closed');
  const after = await cancelNow(caller.d, job, 'staff');
  if (isPickedUp(after.status)) refuse(409, 'courier_picked_up');
  return { ok: true, status: after.status };
}

async function useOwn(caller: Caller, body: Json) {
  const { d } = caller;
  const delivery = await ownDelivery(caller, body);
  const job = await currentJob(d, delivery);
  if (job && isLive(job)) {
    // The confirmed cancel hands the delivery over by itself.
    const after = await cancelNow(d, job, 'use_own');
    if (isPickedUp(after.status)) refuse(409, 'courier_picked_up');
    return { ok: true, status: after.status };
  }
  const { data, error } = await d.admin.rpc('courier_release_to_own', { p_delivery_id: delivery.id });
  if (error) {
    if (/courier_active/.test(error.message)) refuse(409, 'courier_active');
    throw new Error(error.message);
  }
  if ((data as { result?: string } | null)?.result === 'not_released') refuse(409, 'delivery_closed');
  return { ok: true, status: job?.status ?? null };
}

async function book(caller: Caller, body: Json) {
  const delivery = await ownDelivery(caller, body);
  await requireBookable(caller, delivery);
  return await claimAndBook(caller, delivery, 'staff');
}

async function rebook(caller: Caller, body: Json) {
  const delivery = await ownDelivery(caller, body);
  await requireBookable(caller, delivery);
  const job = await currentJob(caller.d, delivery);
  if (job && isLive(job)) {
    const after = await cancelNow(caller.d, job, 'rebook');
    if (isPickedUp(after.status)) refuse(409, 'courier_picked_up');
  }
  // While the cancel is not confirmed, courier_claim refuses with courier_active.
  return await claimAndBook(caller, delivery, 'rebook');
}

const ACTIONS: Record<string, (caller: Caller, body: Json) => Promise<unknown>> = {
  connect,
  retest,
  disconnect,
  book,
  cancel,
  use_own: useOwn,
  rebook,
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const url = Deno.env.get('SUPABASE_URL')!;
  try {
    const token = (req.headers.get('Authorization') ?? '').replace(/^bearer\s+/i, '').trim();
    if (!token) return json(401, { error: 'auth_required' });
    const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data } = await asUser.auth.getUser(token);
    if (!data?.user) return json(401, { error: 'auth_required' });

    const body = (await req.json().catch(() => null)) as Json | null;
    const name = body?.action;
    if (!body || typeof name !== 'string' || !Object.hasOwn(ACTIONS, name)) return json(400, { error: 'bad_request' });
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    return json(200, await ACTIONS[name]!({ d: courierDeps(admin), user: data.user, asUser }, body));
  } catch (err) {
    if (err instanceof Refusal) return json(err.status, err.body);
    console.error('courier-action failed', err instanceof Error ? err.message : err);
    return json(500, { error: 'internal' });
  }
});
