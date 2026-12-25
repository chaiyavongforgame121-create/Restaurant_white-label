// The POS page of the back office (docs/phase2/wave5-couriers-pos.md §4.5): connecting a Square account, choosing
// its location, importing its menu, and the buttons.
//
// POST { action, branch_id, ... } with the caller's JWT. All need branch.settings; import and link menu.manage too.
//   start         { environment?: 'stub' }   200 { url }: send the browser there. 'stub' is the demo's test account,
//                                            for platform admins, with POS_STUB=1.
//   locations     { ticket }                 200 { locations: [{ id, name }] }
//   set_location  { ticket, location_id }    200 { ok: true }: connected, and the menu is compared
//   import        200 { job_id, extraction }: the dishes in Square that are not linked yet, for the review
//   link          { job_id, maps }           after import_menu_batch, with the maps it answered. 200 { ok, linked }
//   sync_now      200 { ok: true }
//   retry         { job_id }                 a failed job goes back in the queue. 200 { ok: true }
//   set_push      { on }                     200 { ok: true }
//   disconnect    200 { ok: true }: works without the feature too
//
// GET /callback: Square sends the browser here. 302 to /b/<branch>/pos with
//   ?connected=1            connected again, to the same account and location
//   ?connected=<ticket>     now choose a location; pass it as `ticket`
//   ?error=oauth_denied | oauth_expired
//
// Errors: 400 bad_request; 401 auth_required; 403 not_authorized, feature_not_entitled; 404 branch_not_found,
// job_not_found, location_not_found; 409 not_connected, no_location, oauth_expired (start again), token_revoked,
// already_connected, nothing_to_import, push_not_available, order_access_missing (connect again to grant it); 502
// square_unreachable, square_refused; 503 square_not_configured, worker_not_configured; 500 internal.
//
// Whose account is it. The state is signed, names the branch and the user, ends after 15 minutes and works once (its
// hash is in the row, and the callback takes it out). Square's page knows nothing of who is signed in here, so a
// link sent to another shop's owner would put their account on the sender's store. Hence the ticket: only the
// browser that comes back from Square gets it, and without it nobody chooses a location, so nothing is read.
//
// Deploy: supabase functions deploy pos-connect --no-verify-jwt (the callback has no JWT; every action checks it).
// It bundles _shared/pos-square.ts, pos-core.ts, pos-stub.ts and entitlements.ts.
// Secrets: SQUARE_APP_ID, SQUARE_APP_SECRET, SQUARE_ENV ('production'; anything else is the sandbox),
// PUBLIC_ADMIN_URL, POS_WORKER_SECRET, POS_STUB. Redirect URL to register at Square, to the byte:
// https://<project>.supabase.co/functions/v1/pos-connect/callback

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type User } from 'jsr:@supabase/supabase-js@2';
import { featureNotEntitledBody } from '../_shared/entitlements.ts';
import { linkFromKey, type PosExternalType, type PosLinkRef, squareScopes, squareToExtraction } from '../_shared/pos-core.ts';
import {
  adapterOf,
  all,
  background,
  dropToken,
  enqueue,
  kick,
  loadIntegration,
  loadLinks,
  markRevoked,
  oauthAdapter,
  patchConfig,
  type PosBranch,
  type PosDeps,
  posDeps,
  type PosEnvironment,
  PosError,
  posOn,
  type PosRow,
  pushAvailable,
  readToken,
  rows,
  storeToken,
  stubAllowed,
  workerConfigured,
} from '../_shared/pos-square.ts';
import { timingSafeEqual } from '../_shared/webhook-verify.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  d: PosDeps;
  user: User;
  branch: PosBranch;
  row: PosRow | null;
}

// --- The trip to Square and back --------------------------------------------------------------

const TRIP_MS = 15 * 60_000;

interface Trip {
  /** The integrations row. */
  id: string;
  branch: string;
  user: string;
  environment: PosEnvironment;
  /** Order access was asked for. */
  orders: boolean;
  exp: number;
  nonce: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const base64Url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (s: string) => base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))));

async function signature(payload: string): Promise<string> {
  // A key only the server has; the prefix keeps these signatures from meaning anything elsewhere.
  const key = await crypto.subtle.importKey('raw', utf8(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(`pos-oauth:${payload}`))));
}
async function sealTrip(trip: Trip): Promise<string> {
  const payload = base64Url(utf8(JSON.stringify(trip)));
  return `${payload}.${await signature(payload)}`;
}
async function openTrip(state: string): Promise<Trip | null> {
  const [payload = '', mac = ''] = state.split('.');
  if (!payload || !timingSafeEqual(mac, await signature(payload))) return null;
  return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
}

async function start({ d, user, branch, row }: Caller, body: Json) {
  const stub = body.environment === 'stub';
  if (stub && !(isPlatformAdmin(user) && stubAllowed(branch.restaurant_id, d.io.env))) refuse(403, 'not_authorized');
  if (!stub && !(d.io.env('SQUARE_APP_ID') && d.io.env('SQUARE_APP_SECRET'))) refuse(503, 'square_not_configured');
  const environment: PosEnvironment = stub ? 'stub' : d.io.env('SQUARE_ENV') === 'production' ? 'production' : 'sandbox';

  let id = row?.id;
  if (!id) {
    const { data, error } = await d.admin.from('integrations')
      .insert({ branch_id: branch.id, provider: 'square', is_active: false, config: { status: 'pending', environment } }).select('id').maybeSingle();
    // Two people, or a double tap.
    if (error && error.code !== '23505') throw new Error(error.message);
    id = data?.id ?? (await loadIntegration(d, { branch_id: branch.id }))?.id ?? refuse(500, 'internal');
  }
  const orders = await pushAvailable(d);
  const exp = d.io.nowMs() + TRIP_MS;
  const state = await sealTrip({ id: id!, branch: branch.id, user: user.id, environment, orders, exp, nonce: randomToken() });
  const state_hash = await sha256(state);
  if (!(await patchConfig(d, id!, (c) => ({ ...c, state_hash, state_expires_at: new Date(exp).toISOString() })))) refuse(500, 'internal');
  return { url: oauthAdapter(d, environment).authorizeUrl(state, squareScopes(orders)) };
}

async function callback(d: PosDeps, params: URLSearchParams): Promise<Response> {
  const admin = (Deno.env.get('PUBLIC_ADMIN_URL') ?? 'https://admin.favornoms.com').replace(/\/$/, '');
  const go = (path: string) => new Response(null, { status: 302, headers: { Location: admin + path, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  const state = params.get('state') ?? '';
  const trip = await openTrip(state);
  if (!trip) return go('/');
  const back = (query: string) => go(`/b/${trip.branch}/pos?${query}`);

  try {
    const hash = await sha256(state);
    const row = await loadIntegration(d, { id: trip.id });
    // Whoever takes the hash out has the trip: a second visit, or a trip that a later start replaced, ends here.
    const mine = row?.branch_id === trip.branch &&
      (await patchConfig(d, trip.id, (c) => (c.state_hash === hash ? { ...c, state_hash: undefined, state_expires_at: undefined } : null)));
    if (!row || !mine) return back('error=oauth_expired');
    const over = async (error: string) => {
      // Never connected: nothing to keep. An account that is being connected again stays as it was.
      await rows(d.admin.from('integrations').delete().eq('id', trip.id).eq('config->>status', 'pending').is('config->>state_hash', null));
      return back(`error=${error}`);
    };
    const code = params.get('code');
    if (params.get('error') || !code) return await over('oauth_denied');
    if (trip.exp < d.io.nowMs()) return await over('oauth_expired');
    if (trip.environment === 'stub' && !stubAllowed(row.branch.restaurant_id, d.io.env)) return await over('oauth_denied');

    let tokens;
    try {
      tokens = await oauthAdapter(d, trip.environment).exchangeCode(code);
    } catch (err) {
      console.error('pos-connect: code not exchanged', trip.id, err instanceof PosError ? `${err.code} ${err.detail}` : err);
      return await over('oauth_expired');
    }

    const account = {
      environment: trip.environment,
      connected_by: trip.user,
      connected_at: new Date(d.io.nowMs()).toISOString(),
      token_expires_at: tokens.expiresAt,
      merchant_id: tokens.merchantId,
      order_access: trip.orders,
    };
    if (mine.merchant_id === tokens.merchantId && mine.location_id) {
      await storeToken(d, trip.id, tokens);
      // A token without order access cannot send orders: the switch must not go on saying that it does.
      await patchConfig(d, trip.id, (c) => ({ ...c, ...account, order_push: trip.orders && c.order_push, status: 'active', ticket_hash: undefined }), { is_active: true, last_error: null });
      await compareMenu(d, trip.id);
      return back('connected=1');
    }
    // Another account, or the first. The old one's links go before its token does, so nothing is read through both.
    const ticket = randomToken();
    const ticket_hash = await sha256(ticket);
    await patchConfig(d, trip.id, () => ({ ...account, status: 'needs_location', ticket_hash }), { is_active: false, last_error: null, last_synced_at: null });
    await rows(d.admin.from('pos_links').delete().eq('integration_id', trip.id));
    await storeToken(d, trip.id, tokens);
    return back(`connected=${ticket}`);
  } catch (err) {
    console.error('pos-connect: callback failed', trip.id, err instanceof Error ? err.message : err);
    return back('error=oauth_expired');
  }
}

/** The whole catalog: what an import linked just now has not changed in Square, so a pull would not see it. */
async function compareMenu(d: PosDeps, id: string) {
  await enqueue(d, id, 'pos_reconcile');
  await background(kick(d));
}

// --- The location -----------------------------------------------------------------------------

/** The row, for the user who connected it and holds the ticket the callback gave their browser. */
async function awaitingLocation({ user, row }: Caller, body: Json): Promise<PosRow> {
  if (!row || row.config.status === 'pending') return refuse(409, 'not_connected');
  if (row.config.status === 'error') return refuse(409, 'token_revoked');
  if (row.config.status === 'active') return refuse(409, 'already_connected');
  const { ticket_hash, connected_by } = row.config;
  const ticket = typeof body.ticket === 'string' ? body.ticket : '';
  if (!ticket_hash || connected_by !== user.id || !timingSafeEqual(ticket_hash, await sha256(ticket))) return refuse(409, 'oauth_expired');
  return row;
}

async function locations(caller: Caller, body: Json) {
  const row = await awaitingLocation(caller, body);
  const found = await adapterOf(caller.d, row).listLocations();
  const merchant_name = found.find((l) => l.merchantName)?.merchantName;
  if (merchant_name && merchant_name !== row.config.merchant_name) await patchConfig(caller.d, row.id, (c) => ({ ...c, merchant_name }));
  return { locations: found.map(({ id, name }) => ({ id, name })) };
}

async function setLocation(caller: Caller, body: Json) {
  const { d } = caller;
  const row = await awaitingLocation(caller, body);
  if (typeof body.location_id !== 'string') return refuse(400, 'bad_request');
  const place = (await adapterOf(d, row).listLocations()).find((l) => l.id === body.location_id);
  if (!place) return refuse(404, 'location_not_found');
  const { ticket_hash } = row.config;
  const chosen = await patchConfig(d, row.id, (c) => (c.status !== 'needs_location' || c.ticket_hash !== ticket_hash ? null : {
    ...c,
    status: 'active',
    ticket_hash: undefined,
    location_id: place.id,
    location_name: place.name,
    merchant_name: place.merchantName ?? c.merchant_name,
  }), { is_active: true, last_error: null });
  if (!chosen) return refuse(409, 'oauth_expired');
  await compareMenu(d, row.id);
  return { ok: true };
}

// --- The menu ---------------------------------------------------------------------------------

function connected({ row }: Caller): PosRow {
  if (!row || row.config.status === 'pending') return refuse(409, 'not_connected');
  if (row.config.status === 'error') return refuse(409, 'token_revoked');
  if (row.config.status === 'needs_location' || !row.config.location_id) return refuse(409, 'no_location');
  return row;
}

async function importMenu(caller: Caller) {
  const { d, user } = caller;
  const row = connected(caller);
  const links = await loadLinks(d, row);
  const { objects } = await adapterOf(d, row).listCatalog();
  const extraction = squareToExtraction(objects, row.config.location_id!, links);
  // A linked dish follows Square already; imported again it would take the link away from the one on the menu.
  const linked = new Set(links.filter((l) => l.external_type === 'item').map((l) => `sq:item:${l.external_id}`));
  extraction.categories = extraction.categories
    .map((c) => ({ ...c, items: c.items.filter((i) => !linked.has(i.key)) }))
    .filter((c) => c.items.length);
  if (!extraction.categories.length) refuse(409, 'nothing_to_import');
  const job_id = crypto.randomUUID();
  await rows(d.admin.from('menu_import_jobs').insert({ id: job_id, branch_id: row.branch_id, created_by: user.id, source_kind: 'pos' }));
  return { job_id, extraction };
}

const MAPS: Record<string, { table: PosLinkRef['local_table']; types: PosExternalType[] }> = {
  categories: { table: 'menu_categories', types: ['category'] },
  groups: { table: 'modifier_groups', types: ['modifier_list'] },
  options: { table: 'modifier_options', types: ['variation', 'modifier'] },
  items: { table: 'menu_items', types: ['item'] },
};

async function link({ d, row, branch }: Caller, body: Json) {
  // Also while Square refuses our token: without its links the import would be offered again.
  if (!row) return refuse(409, 'not_connected');
  const { job_id: jobId, maps } = body as { job_id?: unknown; maps?: Json };
  if (typeof jobId !== 'string' || !UUID.test(jobId) || !maps || typeof maps !== 'object') return refuse(400, 'bad_request');
  const job = await rows<unknown>(
    d.admin.from('menu_import_jobs').select('id').eq('id', jobId).eq('branch_id', branch.id).eq('source_kind', 'pos').eq('status', 'committed').maybeSingle(),
  );
  if (!job) return refuse(404, 'job_not_found');

  const links: (PosLinkRef & { integration_id: string; branch_id: string })[] = [];
  for (const [name, { table, types }] of Object.entries(MAPS)) {
    const entries = Object.entries((maps[name] ?? {}) as Json);
    if (!entries.length) continue;
    const made = new Set((await all<{ id: string }>(() =>
      table === 'modifier_options'
        ? d.admin.from(table).select('id, modifier_groups!inner(import_job_id)').eq('modifier_groups.import_job_id', jobId).order('id')
        : d.admin.from(table).select('id').eq('import_job_id', jobId).order('id')
    )).map((r) => r.id));
    for (const [key, id] of entries) {
      if (typeof id !== 'string' || !made.has(id)) return refuse(400, 'bad_request');
      const ref = key.length <= 64 ? linkFromKey(key) : null;
      // Added in the review, or a size group: Square has nothing like it.
      if (!ref) continue;
      if (!types.includes(ref.external_type)) return refuse(400, 'bad_request');
      links.push({ integration_id: row.id, branch_id: branch.id, ...ref, local_table: table, local_id: id });
    }
  }
  if (links.length) await rows(d.admin.from('pos_links').upsert(links, { onConflict: 'integration_id,external_type,external_id' }));
  await compareMenu(d, row.id);
  return { ok: true, linked: links.length };
}

async function syncNow(caller: Caller) {
  const { d } = caller;
  const row = connected(caller);
  if (!workerConfigured(d)) refuse(503, 'worker_not_configured');
  await enqueue(d, row.id, 'pos_catalog_pull');
  await background(kick(d));
  return { ok: true };
}

async function retry(caller: Caller, body: Json) {
  const { d } = caller;
  const row = connected(caller);
  if (typeof body.job_id !== 'string' || !UUID.test(body.job_id)) return refuse(400, 'bad_request');
  const change = (values: Json) =>
    d.admin.from('sync_jobs').update(values).eq('id', body.job_id).eq('integration_id', row.id).eq('status', 'failed').select('id').maybeSingle();
  const { data, error } = await change({ status: 'queued', attempts: 0, scheduled_for: new Date(d.io.nowMs()).toISOString(), last_error: null, finished_at: null });
  // One like it waits already.
  if (error?.code === '23505') await rows(change({ status: 'done', result: { skipped: 'superseded' } }));
  else if (error) throw new Error(error.message);
  else if (!data) refuse(404, 'job_not_found');
  await background(kick(d));
  return { ok: true };
}

// --- Orders, and the end ----------------------------------------------------------------------

async function setPush(caller: Caller, body: Json) {
  const { d } = caller;
  if (typeof body.on !== 'boolean') return refuse(400, 'bad_request');
  if (body.on) {
    await requireFeature(caller);
    if (!(await pushAvailable(d))) refuse(409, 'push_not_available');
    if (connected(caller).config.order_access !== true) refuse(409, 'order_access_missing');
  }
  const order_push = body.on;
  if (caller.row) await patchConfig(d, caller.row.id, (c) => ({ ...c, order_push }));
  return { ok: true };
}

async function disconnect({ d, row }: Caller) {
  if (!row) return { ok: true };
  const token = await readToken(d, row.id);
  await rows(d.admin.from('integrations').delete().eq('id', row.id));
  await dropToken(d, row.id);
  const { environment, merchant_id } = row.config;
  if (token && merchant_id) {
    try {
      // Revoking ends all our access to the merchant, that of their other branches included.
      const others = await rows<unknown[]>(d.admin.from('integrations').select('id').eq('provider', 'square').eq('config->>merchant_id', merchant_id).limit(1));
      if (!others.length) await oauthAdapter(d, environment).revoke(token.access);
    } catch (err) {
      // The token is gone from here, and the merchant can end it in Square.
      console.warn('pos-connect: access not revoked', row.id, err instanceof Error ? err.message : err);
    }
  }
  return { ok: true };
}

// --- Requests ---------------------------------------------------------------------------------

const isPlatformAdmin = (user: User) => (user.app_metadata as Json | undefined)?.is_platform_admin === true;

async function requireFeature({ d, branch }: Caller) {
  if (!(await posOn(d, branch))) throw new Refusal(403, featureNotEntitledBody('pos_integration'));
}

interface Action {
  run(caller: Caller, body: Json): Promise<unknown>;
  /** Also needs menu.manage. */
  menu?: true;
  /** Works when the store has lost the feature, or switched it off. */
  always?: true;
}
const ACTIONS: Record<string, Action> = {
  start: { run: start },
  locations: { run: locations },
  set_location: { run: setLocation },
  import: { run: importMenu, menu: true },
  link: { run: link, menu: true },
  sync_now: { run: syncNow },
  retry: { run: retry },
  set_push: { run: setPush, always: true },
  disconnect: { run: disconnect, always: true },
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const url = Deno.env.get('SUPABASE_URL')!;
  const here = new URL(req.url);
  const d = posDeps(createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }));
  if (req.method === 'GET' && here.pathname.endsWith('/callback')) return await callback(d, here.searchParams);
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  let caller: Caller | undefined;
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
    const branchId = body?.branch_id;
    if (!body || typeof name !== 'string' || !Object.hasOwn(ACTIONS, name) || typeof branchId !== 'string' || !UUID.test(branchId)) {
      return json(400, { error: 'bad_request' });
    }
    const { run, menu, always } = ACTIONS[name]!;
    const may = await rows<string[] | null>(asUser.rpc('my_capabilities', { p_branch_id: branchId }));
    if (!may?.includes('branch.settings') || (menu && !may.includes('menu.manage'))) return json(403, { error: 'not_authorized' });
    const [branch, row] = await Promise.all([
      rows<PosBranch | null>(d.admin.from('branches').select('id, restaurant_id, settings, sales_tax_rate').eq('id', branchId).maybeSingle()),
      loadIntegration(d, { branch_id: branchId }),
    ]);
    if (!branch) return json(404, { error: 'branch_not_found' });
    caller = { d, user: data.user, branch, row };
    if (!always) await requireFeature(caller);
    return json(200, await run(caller, body));
  } catch (err) {
    if (err instanceof Refusal) return json(err.status, err.body);
    if (err instanceof PosError) {
      console.warn('pos-connect: Square said no', err.code, err.detail);
      if (err.code !== 'token_revoked') return json(502, { error: err.code });
      if (caller?.row) await markRevoked(d, caller.row).catch((e) => console.error('pos-connect: account not marked', e));
      return json(409, { error: err.code });
    }
    console.error('pos-connect failed', err instanceof Error ? err.message : err);
    return json(500, { error: 'internal' });
  }
});
