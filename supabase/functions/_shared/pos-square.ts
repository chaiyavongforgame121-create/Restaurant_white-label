// Square behind the POS interface, and what the three POS functions share (docs/phase2/wave5-couriers-pos.md
// §4.4-§4.6): pos-connect, pos-webhook and integration-sync.
//
// Part 1 is the adapter: every request that leaves for Square. I/O goes through the `fetch` passed in. Shapes are
// from Square's public documentation as of 2026-12-25 (API version below); "verify" marks what it does not say and
// only a sandbox run can answer.
// Part 2 is the account: the integrations row, its tokens, the switches, the queue and the staff notice.
//
// Tokens live in Vault under pos:<integration id>:token and are never logged, returned or put in config, which
// the store's staff can read. The database refuses a token there too (integrations_square_no_token).

import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { edgeBranchSwitchOn, edgeHasFeature, loadEntitlements } from './entitlements.ts';
import {
  orderToSquare,
  type PosAdapter,
  type PosLink,
  type PosLinkRef,
  type PosTokens,
  type SoldOutChanges,
  squarePayment,
} from './pos-core.ts';
import { stubAdapter } from './pos-stub.ts';

type Json = Record<string, unknown>;

// =============================================================================================
// Part 1. The adapter
// =============================================================================================

/** The three have a text on the POS page (pos.errors.*), but for a refusal, which carries Square's own words. */
export type PosErrorCode = 'token_revoked' | 'square_unreachable' | 'square_refused';
export class PosError extends Error {
  constructor(readonly code: PosErrorCode, readonly detail = '') {
    // As it is kept in last_error: a code the page can word, and only a refusal says more.
    super(code === 'square_refused' && detail ? clip(`${code}: ${detail}`, 200) : code);
  }
}

export interface PosIo {
  fetch: typeof fetch;
  nowMs(): number;
  env(name: string): string | undefined;
}
export interface TokenSource {
  get(): Promise<string>;
  /** Another one, after Square refused the last. Throws token_revoked when there is none to have. */
  renew(): Promise<string>;
}
export type PosEnvironment = 'production' | 'sandbox' | 'stub';

const SQUARE_VERSION = '2026-11-18';
const HOSTS = { production: 'https://connect.squareup.com', sandbox: 'https://connect.squareupsandbox.com' };
const CALL_MS = 10_000;
const PAGE_MS = 25_000;
const PAGE_SIZE = 1000;
/** 50,000 objects. More is a loop, and a list cut short would lose changes without a word. */
const MAX_PAGES = 50;

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
export const clip = (s: string, n: number) => Array.from(s).slice(0, n).join('');
function required<T>(v: T | null | undefined, what: string): T {
  // A success without its id: something may have been made, so it is asked again, under the same key.
  if (v === null || v === undefined) throw new PosError('square_unreachable', `answer without ${what}`);
  return v;
}

export function squareAdapter(environment: 'production' | 'sandbox', io: PosIo, tokens?: TokenSource): PosAdapter {
  const host = HOSTS[environment];
  const app = () => ({ client_id: io.env('SQUARE_APP_ID') ?? '', client_secret: io.env('SQUARE_APP_SECRET') ?? '' });

  /** One request. A 401 comes back as null, so that the caller can try a new token. */
  async function send(method: string, path: string, authorization: string | null, body?: unknown, timeoutMs = CALL_MS): Promise<Json | null> {
    let status: number;
    let answer: Json;
    try {
      const res = await io.fetch(host + path, {
        method,
        headers: {
          'Square-Version': SQUARE_VERSION,
          'Content-Type': 'application/json',
          ...(authorization && { Authorization: authorization }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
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
      throw new PosError('square_unreachable', err instanceof Error ? err.name : 'network');
    }
    if (status >= 200 && status < 300) return answer;
    if (status === 401) return null;
    const error = list(answer.errors)[0] ?? {};
    const detail = [status, str(error.code), str(error.detail)].filter(Boolean).join(' ');
    throw new PosError(status === 408 || status === 429 || status >= 500 ? 'square_unreachable' : 'square_refused', detail);
  }

  /** As the merchant. */
  async function api(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<Json> {
    if (!tokens) throw new Error('no merchant token');
    const first = await send(method, path, `Bearer ${await tokens.get()}`, body, timeoutMs);
    if (first) return first;
    const second = await send(method, path, `Bearer ${await tokens.renew()}`, body, timeoutMs);
    if (second) return second;
    throw new PosError('token_revoked', 'a new token was refused');
  }

  async function obtain(grant: Json): Promise<PosTokens> {
    const { client_id, client_secret } = app();
    // Ours to repair. Square would refuse, and every merchant would seem to have taken the access away.
    if (!client_id || !client_secret) throw new PosError('square_unreachable', 'SQUARE_APP_ID or SQUARE_APP_SECRET is not set');
    const a = await send('POST', '/oauth2/token', null, { client_id, client_secret, ...grant });
    if (!a) throw new PosError('square_refused', '401 on /oauth2/token');
    return {
      access: required(str(a.access_token), 'access_token'),
      // The code flow answers a refresh with the same refresh token.
      refresh: required(str(a.refresh_token) ?? str(grant.refresh_token), 'refresh_token'),
      expiresAt: required(str(a.expires_at), 'expires_at'),
      merchantId: required(str(a.merchant_id), 'merchant_id'),
    };
  }

  return {
    provider: 'square',

    authorizeUrl(state, scopes) {
      // session=false makes the seller sign in again instead of using whoever is signed in at Square; production needs
      // it. The code comes back to the redirect URL registered at Square, so none is sent.
      return `${host}/oauth2/authorize?${new URLSearchParams({ client_id: app().client_id, scope: scopes.join(' '), session: 'false', state })}`;
    },
    exchangeCode: (code) => obtain({ grant_type: 'authorization_code', code }),
    async refresh(refreshToken) {
      try {
        return await obtain({ grant_type: 'refresh_token', refresh_token: refreshToken });
      } catch (err) {
        // verify: which of its refusals means "the merchant took the access away". All of them end the same way.
        if (err instanceof PosError && err.code === 'square_refused') throw new PosError('token_revoked', err.detail);
        throw err;
      }
    },
    async revoke(token) {
      const { client_id, client_secret } = app();
      if (!(await send('POST', '/oauth2/revoke', `Client ${client_secret}`, { client_id, access_token: token }))) {
        throw new PosError('square_refused', '401 on /oauth2/revoke');
      }
    },

    async listLocations() {
      return list((await api('GET', '/v2/locations')).locations)
        .filter((l) => str(l.id) && l.status !== 'INACTIVE')
        .map((l) => ({ id: String(l.id), name: str(l.name) ?? String(l.id), merchantName: str(l.business_name) }));
    },

    async listCatalog(sinceIso) {
      const whole = ['ITEM', 'MODIFIER_LIST', 'CATEGORY'];
      const search = {
        // Square does not say that a changed variation or modifier counts as a change of what holds it.
        object_types: sinceIso ? [...whole, 'ITEM_VARIATION', 'MODIFIER'] : whole,
        include_deleted_objects: true,
        limit: PAGE_SIZE,
        ...(sinceIso && { begin_time: sinceIso }),
      };
      const objects = new Map<string, Json>();
      const parents = new Set<string>();
      let latestTime: string | null = null;
      let cursor: string | null = null;
      for (let page = 0; page === 0 || cursor; page++) {
        if (page === MAX_PAGES) throw new PosError('square_refused', 'the catalog is too long to read');
        const a: Json = await api('POST', '/v2/catalog/search', { ...search, ...(cursor && { cursor }) }, PAGE_MS);
        // The first page's: what changes while the others are read comes with the next pull.
        if (page === 0) latestTime = str(a.latest_time);
        for (const o of list(a.objects)) {
          const parent = str(obj(o.item_variation_data).item_id) ?? str(obj(o.modifier_data).modifier_list_id);
          if (whole.includes(String(o.type))) objects.set(String(o.id), o);
          else if (parent) parents.add(parent);
        }
        cursor = str(a.cursor);
      }
      const missing = [...parents].filter((id) => !objects.has(id));
      for (let i = 0; i < missing.length; i += PAGE_SIZE) {
        const a = await api('POST', '/v2/catalog/batch-retrieve', { object_ids: missing.slice(i, i + PAGE_SIZE), include_deleted_objects: true }, PAGE_MS);
        for (const o of list(a.objects)) objects.set(String(o.id), o);
      }
      return { objects: [...objects.values()], latestTime };
    },

    // Each step repeats under a key of its own, so a second try finds what the first one made.
    // shortcut: a try after the order's links or the store's prep time changed is another body under the same key,
    // which Square refuses, and staff see it as failed; keep the Square order id between the steps when stores push.
    async pushOrder({ order, lines, links, locationId }) {
      const sent = orderToSquare(order, lines, links, locationId);
      const made = obj((await api('POST', '/v2/orders', sent.body)).order);
      const externalId = required(str(made.id), 'order id');
      const total = obj(made.total_money).amount;
      const { body, diffCents } = squarePayment(sent, externalId, required(typeof total === 'number' ? total : null, 'total'));
      // An external payment for an order is approved first, and closed together with the order by PayOrder.
      const payment = body && str(obj((await api('POST', '/v2/payments', { ...body, autocomplete: false })).payment).id);
      await api('POST', `/v2/orders/${encodeURIComponent(externalId)}/pay`, {
        idempotency_key: `close-${sent.body.idempotency_key}`,
        payment_ids: body ? [required(payment, 'payment id')] : [],
      });
      return { externalId, diffCents };
    },

    async getOrder(id) {
      const order = obj((await api('GET', `/v2/orders/${encodeURIComponent(id)}`)).order);
      return { fulfillmentState: str(list(order.fulfillments)[0]?.state) ?? (order.state === 'CANCELED' ? 'CANCELED' : null) };
    },
  };
}

// =============================================================================================
// Part 2. The account
// =============================================================================================

export interface PosDeps {
  admin: SupabaseClient;
  io: PosIo;
}
export const posDeps = (admin: SupabaseClient): PosDeps => ({
  admin,
  io: { fetch: ((input: string, init?: RequestInit) => fetch(input, init)) as typeof fetch, nowMs: () => Date.now(), env: (name) => Deno.env.get(name) },
});

/**
 * integrations.config of a Square row. Staff with branch.settings read it.
 *
 * pending: no account yet. needs_location: connected, no location chosen. active: is_active is true, and only then.
 * error: Square no longer takes our token (last_error); connecting again repairs the same row, links included.
 * While somebody connects again the status stays as it is, so going back changes nothing.
 */
export interface PosConfig {
  status: 'pending' | 'needs_location' | 'active' | 'error';
  environment: PosEnvironment;
  /** The OAuth trip under way: SHA-256 of its state, and its end. Cleared by the callback. */
  state_hash?: string;
  state_expires_at?: string;
  /** SHA-256 of the ticket the callback gave the browser that came back from Square (pos-connect). */
  ticket_hash?: string;
  /** Who connected, and when. */
  connected_by?: string;
  connected_at?: string;
  merchant_id?: string;
  merchant_name?: string;
  location_id?: string;
  location_name?: string;
  token_expires_at?: string;
  /** Square's clock at the last pull. */
  catalog_cursor_at?: string;
  /** Dishes in Square that are not on the menu here. Exact after a reconcile, "at least" in between. */
  unlinked_count?: number;
  /** The token may write orders. */
  order_access?: boolean;
  order_push?: boolean;
}
export interface PosBranch {
  id: string;
  restaurant_id: string;
  settings: unknown;
  sales_tax_rate: number;
}
export interface PosRow {
  id: string;
  branch_id: string;
  is_active: boolean;
  config: PosConfig;
  branch: PosBranch;
}
export const ROW_COLUMNS = 'id, branch_id, is_active, config, branch:branches!inner(id, restaurant_id, settings, sales_tax_rate)';

/** The answer's rows; a database error throws. */
export async function rows<T>(q: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data as T;
}
/** Every row: PostgREST answers a thousand at a time. The query needs a fixed order. */
export async function all<T>(query: () => { range(from: number, to: number): PromiseLike<{ data: unknown; error: { message: string } | null }> }): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await rows<T[]>(query().range(from, from + 999));
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

export const loadIntegration = (d: PosDeps, by: { id: string } | { branch_id: string }): Promise<PosRow | null> =>
  rows(d.admin.from('integrations').select(ROW_COLUMNS).eq('provider', 'square').match(by).maybeSingle());

/** Every connected Square account, or a merchant's. */
export const activeIntegrations = (d: PosDeps, merchantId?: string): Promise<PosRow[]> =>
  all(() => {
    const q = d.admin.from('integrations').select(ROW_COLUMNS).eq('provider', 'square').eq('is_active', true).order('id');
    return merchantId ? q.eq('config->>merchant_id', merchantId) : q;
  });

/**
 * Changes config in one step: `change` sees it as it is now, and the write lands only if it still is. A key set to
 * undefined goes. null when `change` answered null, or the account is gone.
 */
export async function patchConfig(d: PosDeps, id: string, change: (now: PosConfig) => PosConfig | null, columns: Json = {}): Promise<PosConfig | null> {
  for (let i = 0; i < 5; i++) {
    const now = await rows<{ config: PosConfig } | null>(d.admin.from('integrations').select('config').eq('id', id).maybeSingle());
    const next = now && change(now.config);
    if (!next) return null;
    const written = await rows(
      d.admin.from('integrations').update({ config: next, ...columns }).eq('id', id).eq('config', JSON.stringify(now.config)).select('id').maybeSingle(),
    );
    if (written) return next;
  }
  throw new Error('integration config is busy');
}

// --- Switches ---------------------------------------------------------------------------------

/** The demo store, the only one the test account may serve. */
const DEMO_RESTAURANT_ID = '33333333-3333-3333-3333-333333333333';
export const stubAllowed = (restaurantId: string, env: PosIo['env']) => env('POS_STUB') === '1' && restaurantId === DEMO_RESTAURANT_ID;

/** Paid for, and switched on at this branch. */
export async function posOn(d: PosDeps, branch: Pick<PosBranch, 'id' | 'settings'>): Promise<boolean> {
  return edgeBranchSwitchOn(branch.settings, 'pos_integration') && edgeHasFeature(await loadEntitlements(d.admin, { branchId: branch.id }), 'pos_integration');
}

/** The platform's switch for sending orders to a POS (D6): off until it is settled who pays Square's 1%. */
export async function pushAvailable(d: PosDeps): Promise<boolean> {
  const settings = await rows<{ features: unknown } | null>(d.admin.from('platform_settings').select('features').eq('id', 1).maybeSingle());
  return obj(settings?.features).pos_order_push === true;
}

// --- Tokens -----------------------------------------------------------------------------------

const secretName = (id: string) => `pos:${id}:token`;
type StoredToken = Pick<PosTokens, 'access' | 'refresh'>;

export async function readToken(d: PosDeps, id: string): Promise<StoredToken | null> {
  const secret = await rows<string | null>(d.admin.rpc('integration_secret_get', { p_name: secretName(id) }));
  return secret ? (JSON.parse(secret) as StoredToken) : null;
}
export async function storeToken(d: PosDeps, id: string, t: PosTokens): Promise<void> {
  await rows(d.admin.rpc('integration_secret_put', { p_name: secretName(id), p_secret: JSON.stringify({ access: t.access, refresh: t.refresh }) }));
}
export async function dropToken(d: PosDeps, id: string): Promise<void> {
  await rows(d.admin.rpc('integration_secret_drop', { p_prefix: `pos:${id}` }));
}

const callbackUrl = (io: PosIo) => `${io.env('SUPABASE_URL')}/functions/v1/pos-connect/callback`;

/** Square before there is a merchant: where to send one, and what the code they come back with is worth. */
export function oauthAdapter(d: PosDeps, environment: PosEnvironment): PosAdapter {
  return environment === 'stub' ? stubAdapter(d.io.nowMs, callbackUrl(d.io)) : squareAdapter(environment, d.io);
}

/** The merchant's account. */
export function adapterOf(d: PosDeps, row: Pick<PosRow, 'id' | 'config' | 'branch'>): PosAdapter {
  const { environment } = row.config;
  if (environment === 'stub') {
    if (!stubAllowed(row.branch.restaurant_id, d.io.env)) throw new PosError('square_refused', 'the test account is switched off');
    return oauthAdapter(d, environment);
  }
  let used: string | null = null;
  const stored = async () => (await readToken(d, row.id)) ?? (() => { throw new PosError('token_revoked', 'no token'); })();
  return squareAdapter(environment, d.io, {
    get: async () => (used ??= (await stored()).access),
    renew: async () => {
      const { access } = await stored();
      // Another run renewed it meanwhile.
      return (used = access !== used ? access : await renewToken(d, row));
    },
  });
}

export async function renewToken(d: PosDeps, row: Pick<PosRow, 'id' | 'config'>): Promise<string> {
  const old = await readToken(d, row.id);
  if (!old) throw new PosError('token_revoked', 'no token');
  const fresh = await oauthAdapter(d, row.config.environment).refresh(old.refresh);
  // Disconnected, or connected again (maybe to another merchant) while Square answered: this token is nobody's now.
  const same = (c: PosConfig) => (c.connected_at === row.config.connected_at ? { ...c, token_expires_at: fresh.expiresAt } : null);
  if (!(await patchConfig(d, row.id, same))) throw new PosError('square_unreachable', 'the account changed meanwhile');
  await storeToken(d, row.id, fresh);
  return fresh.access;
}

/** Square no longer takes our token: stop, and tell the store to connect again. */
export async function markRevoked(d: PosDeps, row: PosRow): Promise<void> {
  // Not the account of somebody who has just connected again.
  const same = (c: PosConfig) => c.connected_at === row.config.connected_at && c.status !== 'error';
  if (await patchConfig(d, row.id, (c) => (same(c) ? { ...c, status: 'error' } : null), { is_active: false, last_error: 'token_revoked' })) {
    await notifyProblem(d, row);
  }
}

// --- Notices and the queue --------------------------------------------------------------------

/** To the staff: the database adds an email to each manager (20261224140000_wave5_close). `once`: not again while a notice like it is there. */
async function notifyStaff(d: PosDeps, row: PosRow, template: string, variables: Json, once: { since?: string; order_id?: string }): Promise<void> {
  try {
    let twin = d.admin.from('notifications_outbox').select('id').eq('branch_id', row.branch_id).eq('template', template);
    if (once.since) twin = twin.gt('created_at', once.since);
    if (once.order_id) twin = twin.eq('variables->>order_id', once.order_id);
    if ((await rows<unknown[]>(twin.limit(1))).length) return;
    await rows(d.admin.from('notifications_outbox').insert({
      branch_id: row.branch_id, recipient_type: 'staff', recipient_id: row.branch_id, channel: 'in_app', template, variables: { provider: 'Square', ...variables },
    }));
  } catch (err) {
    // The page shows it too.
    console.error('pos: staff notice failed', template, row.id, err instanceof Error ? err.message : err);
  }
}
/** At most once a day. */
export const notifyProblem = (d: PosDeps, row: PosRow) =>
  notifyStaff(d, row, 'pos_sync_failed', { admin_path: `/b/${row.branch_id}/pos` }, { since: new Date(d.io.nowMs() - 86_400_000).toISOString() });
export const notifyCancelled = (d: PosDeps, row: PosRow, order: { id: string; order_number: string }) =>
  notifyStaff(d, row, 'pos_order_cancelled', { order_id: order.id, order_number: order.order_number }, { order_id: order.id });

export type PosJobKind = 'pos_catalog_pull' | 'pos_reconcile' | 'pos_order_push' | 'pos_order_status';

/** Puts a job in line. One that waits already does for both. */
export async function enqueue(d: PosDeps, integrationId: string, kind: PosJobKind, payload: Json = {}): Promise<void> {
  const { error } = await d.admin.from('sync_jobs').insert({ integration_id: integrationId, kind, payload });
  if (error && error.code !== '23505') throw new Error(error.message);
}

export const workerConfigured = (d: PosDeps) => !!d.io.env('POS_WORKER_SECRET');

/** Wakes integration-sync now instead of at the next tick, which does it anyway when this fails. */
export async function kick(d: PosDeps): Promise<void> {
  const secret = d.io.env('POS_WORKER_SECRET');
  if (!secret) return;
  try {
    const res = await d.io.fetch(`${d.io.env('SUPABASE_URL')}/functions/v1/integration-sync?forceFunctionRegion=us-east-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-worker-secret': secret },
      body: JSON.stringify({ task: 'run' }),
      signal: AbortSignal.timeout(CALL_MS),
    });
    await res.body?.cancel();
    if (!res.ok) console.warn('pos: the worker did not start', res.status);
  } catch (err) {
    console.warn('pos: the worker did not start', err instanceof Error ? err.message : err);
  }
}

/** Runs on after the answer. Without the edge runtime (tests) the caller waits for it. */
export async function background(work: Promise<unknown>): Promise<void> {
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (edge) edge.waitUntil(work);
  else await work;
}

// --- Links and sold out -----------------------------------------------------------------------

interface LinkRow extends PosLinkRef {
  id: string;
}
type Local = PosLink['local'];

/**
 * The menu's links with their rows as they are now; those whose row is gone are left out. `prune` deletes them:
 * for integration-sync alone, which holds the account's menu while it runs.
 */
export async function loadLinks(d: PosDeps, row: Pick<PosRow, 'id' | 'branch_id'>, prune = false): Promise<PosLink[]> {
  const { admin } = d;
  // The links first: a row made after this read has no link in it yet.
  const links = await all<LinkRow>(() =>
    admin.from('pos_links').select('id, external_type, external_id, local_table, local_id').eq('integration_id', row.id).neq('external_type', 'order').order('id')
  );
  if (!links.length) return [];
  const here = (table: string, columns: string) => all<Local & { id: string }>(() => admin.from(table).select(columns).eq('branch_id', row.branch_id).order('id'));
  const [items, groups, categories, options, uses] = await Promise.all([
    here('menu_items', 'id, name, price, is_active, sold_out_until'),
    here('modifier_groups', 'id, name, is_required'),
    here('menu_categories', 'id, name'),
    all<Local & { id: string }>(() =>
      admin.from('modifier_options').select('id, name, price_delta, is_active, group_id, modifier_groups!inner(branch_id)')
        .eq('modifier_groups.branch_id', row.branch_id).order('id')
    ),
    all<{ menu_item_id: string; modifier_group_id: string }>(() =>
      admin.from('menu_item_modifiers').select('menu_item_id, modifier_group_id, menu_items!inner(branch_id)')
        .eq('menu_items.branch_id', row.branch_id).order('menu_item_id').order('modifier_group_id')
    ),
  ]);
  const local: Record<string, Map<string, Local>> = {
    menu_items: new Map(items.map((x) => [x.id, x])),
    modifier_groups: new Map(groups.map((x) => [x.id, x])),
    menu_categories: new Map(categories.map((x) => [x.id, x])),
    modifier_options: new Map(options.map((x) => [x.id, x])),
  };
  const dishes = new Set(links.filter((l) => l.external_type === 'item').map((l) => l.local_id));
  const dishOf = new Map(uses.filter((u) => dishes.has(u.menu_item_id)).map((u) => [u.modifier_group_id, u.menu_item_id]));

  const alive: PosLink[] = [];
  const dead: string[] = [];
  for (const { id, ...link } of links) {
    const found = local[link.local_table]?.get(link.local_id);
    if (!found) dead.push(id);
    else if (link.external_type === 'variation' && link.local_table === 'modifier_options') {
      alive.push({ ...link, local: { ...found, menu_item_id: dishOf.get(found.group_id!) } });
    } else alive.push({ ...link, local: found });
  }
  // In a URL, so a hundred ids at a time.
  for (let i = 0; prune && i < dead.length; i += 100) {
    await rows(admin.from('pos_links').delete().in('id', dead.slice(i, i + 100)));
  }
  return alive;
}

export async function writeSoldOut(d: PosDeps, changes: SoldOutChanges): Promise<number> {
  for (const i of changes.items) await rows(d.admin.from('menu_items').update({ sold_out_until: i.until }).eq('id', i.menuItemId));
  for (const o of changes.options) await rows(d.admin.from('modifier_options').update({ is_active: o.active }).eq('id', o.optionId));
  return changes.items.length + changes.options.length;
}
