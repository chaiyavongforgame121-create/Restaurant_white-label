// Runs the queue of outside systems, public.sync_jobs. Square is the one that works
// (docs/phase2/wave5-couriers-pos.md §4.5); the other providers are the placeholders they always were.
//
//   { task: 'run' }        private.pos_tick, every 5 minutes and only when a job is due, and pos-connect and
//                          pos-webhook at once.
//   { task: 'reconcile' }  once a day: compares every connected menu with all of Square's, then runs.
//   202 { started: true }  401 unauthorized  503 worker_not_configured
//
//   pos_catalog_pull   what changed in Square since the last pull goes onto the menu: names, prices, options, sold out.
//   pos_reconcile      the same against the whole catalog, and a new token in good time.
//   pos_order_push     a paid order goes to Square. Only while the platform's switch and the store's are both on.
//   pos_order_status   an order we sent moved on Square's screens.
//
// Deploy: supabase functions deploy integration-sync --no-verify-jwt. The tick sends no JWT: the secret is the auth.
// It bundles _shared/pos-square.ts, pos-core.ts, pos-stub.ts, webhook-verify.ts, entitlements.ts and
// place-order/kitchen-lead.ts.
// Secrets: POS_WORKER_SECRET (the same value as the setting pos_worker_secret in private.app_settings); SQUARE_APP_ID
// and SQUARE_APP_SECRET, to renew tokens; POS_STUB=1 for the demo's test account.
//
// Runs may overlap: a job belongs to whoever moves it from 'queued' to 'running', and one account's menu is worked on
// by one job at a time. A run cut short leaves its job 'running'; a later run takes it up after ten minutes. Every
// job can be repeated: menu writes set what Square says, and an order goes out under its own idempotency keys.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { edgeBranchSwitchOn, type EdgeEntitlements, edgeHasFeature, loadEntitlements } from '../_shared/entitlements.ts';
import {
  type CatalogChanges,
  catalogChanges,
  fulfillmentToOrderStatus,
  type OrderChannel,
  type OrderStatus,
  type PushLine,
  type PushOrder,
  retryDelayMin,
  soldOutChanges,
} from '../_shared/pos-core.ts';
import {
  activeIntegrations,
  adapterOf,
  clip,
  enqueue,
  loadLinks,
  markRevoked,
  notifyCancelled,
  notifyProblem,
  patchConfig,
  type PosDeps,
  posDeps,
  PosError,
  posOn,
  type PosRow,
  pushAvailable,
  renewToken,
  ROW_COLUMNS,
  rows,
  writeSoldOut,
} from '../_shared/pos-square.ts';
import { timingSafeEqual } from '../_shared/webhook-verify.ts';
import { orderLeadMin } from '../place-order/kitchen-lead.ts';

type Json = Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const MAX_JOBS = 20;
/** No new job after this; the one under way finishes. */
const MAX_MS = 50_000;
const MINUTE = 60_000;
const DEAD_AFTER_MS = 10 * MINUTE;
/** A pull starts this much before the last one ended: an object may be stamped before Square lists it. */
const OVERLAP_MS = 10 * MINUTE;
/** Square asks for a new token every week; one lives 30 days. */
const RENEW_BELOW_MS = 23 * 24 * 60 * MINUTE;

const MENU_JOBS = ['pos_catalog_pull', 'pos_reconcile'];
const ORDER_JOBS = ['pos_order_push', 'pos_order_status'];

interface Job {
  id: string;
  integration_id: string;
  kind: string;
  payload: Json | null;
  attempts: number;
  integration: PosRow & { provider: string };
}
const JOB_COLUMNS = `id, integration_id, kind, payload, attempts, integration:integrations!inner(provider, ${ROW_COLUMNS})`;
type Outcome = 'done' | 'skipped' | 'retried' | 'failed';

const iso = (ms: number) => new Date(ms).toISOString();

// --- What a job does --------------------------------------------------------------------------

async function writeChanges(d: PosDeps, row: PosRow, c: CatalogChanges): Promise<number> {
  const { admin } = d;
  const tables = { menu_items: c.items, modifier_options: c.options, modifier_groups: c.groups, menu_categories: c.categories };
  let written = 0;
  for (const [table, changes] of Object.entries(tables)) {
    for (const { id, ...values } of changes) {
      await rows(admin.from(table).update(values).eq('id', id));
      written++;
    }
  }
  const mine = { integration_id: row.id, branch_id: row.branch_id };
  for (const link of c.goneLinks) await rows(admin.from('pos_links').delete().match({ integration_id: row.id, ...link }));
  if (c.newLinks.length) {
    await rows(admin.from('pos_links').upsert(c.newLinks.map((l) => ({ ...mine, ...l })), { onConflict: 'integration_id,external_type,external_id' }));
  }
  for (const { link, ...option } of c.newOptions) {
    const last = await rows<{ display_order: number } | null>(
      admin.from('modifier_options').select('display_order').eq('group_id', option.group_id).order('display_order', { ascending: false }).limit(1).maybeSingle(),
    );
    const id = crypto.randomUUID();
    // The link first: without its option it is dropped by the next pull, an option without a link would come twice.
    const { error } = await admin.from('pos_links').insert({ ...mine, ...link, local_table: 'modifier_options', local_id: id });
    // Another row here follows it already.
    if (error?.code === '23505') continue;
    if (error) throw new Error(error.message);
    await rows(admin.from('modifier_options').insert({ id, ...option, display_order: (last?.display_order ?? -1) + 1 }));
    written++;
  }
  return written;
}

async function syncMenu(d: PosDeps, row: PosRow, full: boolean): Promise<Json> {
  const { location_id: location, catalog_cursor_at: cursor, connected_at } = row.config;
  if (!location) throw new Error('no_location');
  const since = full || !cursor ? undefined : iso(Date.parse(cursor) - OVERLAP_MS);
  const { objects, latestTime } = await adapterOf(d, row).listCatalog(since);
  const changes = catalogChanges(objects, await loadLinks(d, row, true), location);
  const written = await writeChanges(d, row, changes);
  const soldOut = await writeSoldOut(d, soldOutChanges(objects, await loadLinks(d, row), location, d.io.nowMs()));
  await patchConfig(d, row.id, (c) => (c.connected_at !== connected_at ? null : {
    ...c,
    catalog_cursor_at: latestTime ?? c.catalog_cursor_at,
    unlinked_count: since ? Math.max(c.unlinked_count ?? 0, changes.unlinked) : changes.unlinked,
  }), { last_synced_at: iso(d.io.nowMs()), last_error: null });
  // What an earlier job of this kind did not manage is done now.
  await rows(d.admin.from('sync_jobs').update({ status: 'done', result: { skipped: 'superseded' } })
    .eq('integration_id', row.id).eq('status', 'failed').in('kind', MENU_JOBS));
  return { objects: objects.length, written, sold_out: soldOut };
}

async function reconcile(d: PosDeps, row: PosRow): Promise<Json> {
  const left = Date.parse(row.config.token_expires_at ?? '') - d.io.nowMs();
  if (!(left > RENEW_BELOW_MS)) {
    try {
      await renewToken(d, row);
    } catch (err) {
      // The old one may still work, and there is another night. A refusal too: a wrong SQUARE_APP_SECRET would else
      // disconnect every store at once. When the access is really gone, reading the menu below says so.
      if (!(err instanceof PosError)) throw err;
      console.error('integration-sync: token not renewed', row.id, err.code, err.detail);
    }
  }
  return await syncMenu(d, row, true);
}

const ORDER_COLUMNS = `id, order_number, status, channel, customer_name, customer_phone, customer_notes, delivery_address, scheduled_for,
  prep_minutes, subtotal, discount_amount, service_charge, service_fee, delivery_fee, tax_amount`;
const LINE_COLUMNS = 'id, menu_item_id, item_name, quantity, subtotal, modifiers, notes, recipient_name';

const orderLink = (d: PosDeps, row: PosRow, orderId: unknown) =>
  rows<{ external_id: string } | null>(
    d.admin.from('pos_links').select('external_id').eq('integration_id', row.id).eq('external_type', 'order').eq('local_id', String(orderId)).maybeSingle(),
  );

async function pushOrder(d: PosDeps, row: PosRow, orderId: unknown): Promise<Json> {
  const sent = await orderLink(d, row, orderId);
  if (sent) return { external_id: sent.external_id };
  const order = await rows<Omit<PushOrder, 'tax_rate'> & { status: OrderStatus } | null>(
    d.admin.from('orders').select(ORDER_COLUMNS).eq('id', String(orderId)).eq('branch_id', row.branch_id).maybeSingle(),
  );
  if (!order || order.status === 'cancelled' || order.status === 'refunded') return { skipped: 'order_closed' };
  // In a fixed order: a second try must send the same body under the same key.
  const lines = await rows<PushLine[]>(d.admin.from('order_items').select(LINE_COLUMNS).eq('order_id', order.id).order('id'));
  const { externalId, diffCents } = await adapterOf(d, row).pushOrder({
    order: { ...order, prep_minutes: orderLeadMin(order.prep_minutes, row.branch.settings), tax_rate: row.branch.sales_tax_rate },
    lines,
    links: await loadLinks(d, row),
    locationId: row.config.location_id!,
  });
  await rows(d.admin.from('pos_links').upsert({
    integration_id: row.id, branch_id: row.branch_id, external_type: 'order', external_id: externalId, local_table: 'orders', local_id: order.id,
  }, { onConflict: 'integration_id,external_type,external_id' }));
  return { external_id: externalId, diff_cents: diffCents };
}

async function followOrder(d: PosDeps, row: PosRow, orderId: unknown): Promise<Json> {
  const link = await orderLink(d, row, orderId);
  if (!link) return { skipped: 'not_sent' };
  const { fulfillmentState: state } = await adapterOf(d, row).getOrder(link.external_id);
  const order = await rows<{ id: string; order_number: string; status: OrderStatus; channel: OrderChannel } | null>(
    d.admin.from('orders').select('id, order_number, status, channel').eq('id', String(orderId)).eq('branch_id', row.branch_id).maybeSingle(),
  );
  const next = state && order ? fulfillmentToOrderStatus(state, order.status, order.channel) : null;
  if (!order || !next) return { state };
  if (next === 'notice') await notifyCancelled(d, row, order);
  else if (!(await rows(d.admin.from('orders').update({ status: next }).eq('id', order.id).eq('status', order.status).select('id').maybeSingle()))) {
    // The kitchen moved it meanwhile: look again.
    throw new Error('order_moved');
  }
  return { state, status: next };
}

function runPos(d: PosDeps, row: PosRow, job: Job): Promise<Json> {
  switch (job.kind) {
    case 'pos_catalog_pull':
      return syncMenu(d, row, false);
    case 'pos_reconcile':
      return reconcile(d, row);
    case 'pos_order_push':
      return pushOrder(d, row, job.payload?.order_id);
    case 'pos_order_status':
      return followOrder(d, row, job.payload?.order_id);
    default:
      throw new Error(`unknown_kind:${job.kind}`);
  }
}

/** The providers nobody has built: they say what is missing. A job of theirs fails at once, as before. */
function runOther(provider: string, config: Json, kind: string): Json {
  switch (provider) {
    case 'doordash':
    case 'ubereats':
    case 'grubhub':
      if (!config.api_key) throw new Error(`${provider}_missing_api_key`);
      return { provider, kind, note: 'stub — wire partner API client here' };
    case 'quickbooks':
    case 'xero':
      if (!config.refresh_token) throw new Error(`${provider}_missing_refresh_token`);
      return { provider, kind, note: 'stub — call OAuth refresh + push invoices' };
    case 'google_business':
    case 'yelp':
    case 'tripadvisor':
      if (!config.api_key && !config.account_id) throw new Error(`${provider}_missing_credentials`);
      return { provider, kind, note: 'stub — fetch reviews / update hours' };
    case 'mailchimp':
    case 'klaviyo':
      if (!config.api_key) throw new Error(`${provider}_missing_api_key`);
      return { provider, kind, note: 'stub — sync customer list' };
    case 'slack':
    case 'discord':
      if (!config.webhook_url) throw new Error(`${provider}_missing_webhook`);
      return { provider, kind, note: 'stub — post to channel' };
    default:
      throw new Error(`unknown_provider:${provider}`);
  }
}

// --- The queue --------------------------------------------------------------------------------

/** Ends this try, or puts the job back. Only while it is still ours: a run given up for dead may come back. */
async function settle(d: PosDeps, job: Job, values: Json): Promise<void> {
  const mine = (v: Json) => d.admin.from('sync_jobs').update(v).eq('id', job.id).eq('status', 'running').eq('attempts', job.attempts);
  const finished_at = iso(d.io.nowMs());
  const { error } = await mine(values.status === 'queued' ? values : { ...values, finished_at });
  // A newer job for the same waits already: it does for both.
  if (error?.code === '23505') await rows(mine({ status: 'done', result: { skipped: 'superseded' }, finished_at }));
  else if (error) throw new Error(error.message);
}

async function fail(d: PosDeps, job: Job, err: unknown): Promise<Outcome> {
  const row = job.integration;
  const message = clip(err instanceof Error ? err.message : 'unknown', 200);
  const square = row.provider === 'square';
  const revoked = err instanceof PosError && err.code === 'token_revoked';
  console.warn('integration-sync: job failed', job.kind, job.id, message);
  if (revoked) await markRevoked(d, row);
  else if (!square || MENU_JOBS.includes(job.kind)) await rows(d.admin.from('integrations').update({ last_error: message }).eq('id', row.id));
  const minutes = square && !revoked ? retryDelayMin(job.attempts) : null;
  if (minutes !== null) {
    await settle(d, job, { status: 'queued', last_error: message, scheduled_for: iso(d.io.nowMs() + minutes * MINUTE) });
    return 'retried';
  }
  await settle(d, job, { status: 'failed', last_error: message });
  if (square && !revoked) await notifyProblem(d, row);
  return 'failed';
}

async function work(d: PosDeps, job: Job, ent: EdgeEntitlements): Promise<Outcome> {
  const row = job.integration;
  const square = row.provider === 'square';
  const taken = await rows(
    d.admin.from('sync_jobs').update({ status: 'running', started_at: iso(d.io.nowMs()), attempts: job.attempts + 1 })
      .eq('id', job.id).eq('status', 'queued').eq('attempts', job.attempts).select('id').maybeSingle(),
  );
  if (!taken) return 'skipped';
  job.attempts++;
  const skip = async (why: string): Promise<Outcome> => (await settle(d, job, { status: 'done', result: { skipped: why } }), 'skipped');
  const putBack = async (values: Json = {}): Promise<Outcome> => (await settle(d, job, { status: 'queued', attempts: job.attempts - 1, ...values }), 'skipped');

  if (!row.is_active) {
    // Connecting again reads the whole menu; an order waits for Retry on the page.
    if (square && job.kind !== 'pos_order_push') return await skip('not_connected');
    await settle(d, job, { status: 'failed', last_error: 'integration_inactive' });
    return 'failed';
  }
  // Nothing is lost while a store's billing lapses; an hour further on, its jobs are not in the way of the others.
  if (!ent.entitled) return await putBack({ last_error: 'billing_inactive', scheduled_for: iso(d.io.nowMs() + 60 * MINUTE) });
  if (square) {
    if (!edgeHasFeature(ent, 'pos_integration') || !edgeBranchSwitchOn(row.branch.settings, 'pos_integration')) return await skip('feature_off');
    if (ORDER_JOBS.includes(job.kind) && (row.config.order_push !== true || !(await pushAvailable(d)))) return await skip('push_off');
    if (MENU_JOBS.includes(job.kind)) {
      const others = await rows<unknown[]>(
        d.admin.from('sync_jobs').select('id').eq('integration_id', row.id).eq('status', 'running').in('kind', MENU_JOBS).neq('id', job.id).limit(1),
      );
      // The run that has it looks at the queue again when it is done, and so does the next tick.
      if (others.length) return await putBack();
    }
  }
  try {
    const result = square ? await runPos(d, row, job) : runOther(row.provider, row.config as unknown as Json, job.kind);
    await settle(d, job, { status: 'done', result, last_error: null });
    if (!square) await rows(d.admin.from('integrations').update({ last_synced_at: iso(d.io.nowMs()), last_error: null }).eq('id', row.id));
    return 'done';
  } catch (err) {
    return await fail(d, job, err);
  }
}

async function run(d: PosDeps) {
  const started = d.io.nowMs();
  const tally = { done: 0, skipped: 0, retried: 0, failed: 0 };
  const dead = await rows<Job[]>(
    d.admin.from('sync_jobs').select(JOB_COLUMNS).eq('status', 'running').in('kind', [...MENU_JOBS, ...ORDER_JOBS])
      .lte('started_at', iso(started - DEAD_AFTER_MS)).order('started_at').limit(MAX_JOBS),
  );
  for (const job of dead) tally[await fail(d, job, new Error('worker_stopped'))]++;

  // One lookup for each branch: a run is mostly many jobs of a few.
  const entitlements = new Map<string, EdgeEntitlements>();
  const seen = new Set<string>();
  while (seen.size < MAX_JOBS && d.io.nowMs() - started < MAX_MS) {
    // Read again each time: a webhook may have queued more, and the switches may have changed.
    const due = await rows<Job[]>(
      d.admin.from('sync_jobs').select(JOB_COLUMNS).eq('status', 'queued').lte('scheduled_for', iso(d.io.nowMs())).order('scheduled_for').limit(MAX_JOBS),
    );
    const job = due.find((j) => !seen.has(j.id));
    if (!job) break;
    seen.add(job.id);
    const branch = job.integration.branch_id;
    if (!entitlements.has(branch)) entitlements.set(branch, await loadEntitlements(d.admin, { branchId: branch }));
    try {
      tally[await work(d, job, entitlements.get(branch)!)]++;
    } catch (err) {
      // The database: the job stays 'running' and is taken up again later.
      tally.failed++;
      console.error('integration-sync: job left', job.kind, job.id, err instanceof Error ? err.message : err);
    }
  }
  return tally;
}

async function reconcileAll(d: PosDeps) {
  for (const row of await activeIntegrations(d)) if (await posOn(d, row.branch)) await enqueue(d, row.id, 'pos_reconcile');
  return await run(d);
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const secret = Deno.env.get('POS_WORKER_SECRET') ?? '';
  if (!secret) return json(503, { error: 'worker_not_configured' });
  if (!timingSafeEqual(req.headers.get('x-worker-secret') ?? '', secret)) return json(401, { error: 'unauthorized' });
  const { task } = (await req.json().catch(() => null) ?? {}) as { task?: string };
  if (task !== 'run' && task !== 'reconcile') return json(400, { error: 'bad_request' });

  const d = posDeps(createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }));
  const running = (async () => {
    try {
      const tally = await (task === 'run' ? run(d) : reconcileAll(d));
      console.log(`integration-sync: ${task} done`, JSON.stringify(tally));
      return tally;
    } catch (err) {
      console.error(`integration-sync: ${task} failed`, err instanceof Error ? err.message : err);
      return { error: 'run_failed' };
    }
  })();
  // pg_net gives up after 5 s; the run goes on in the background.
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (!edge) return json(200, await running);
  edge.waitUntil(running);
  return json(202, { started: true });
});
