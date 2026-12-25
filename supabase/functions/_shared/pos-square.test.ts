// The Square adapter against answers written from Square's public reference (2026-12-25), and the three POS functions
// (pos-connect, pos-webhook, integration-sync) against a small in-memory PostgREST that filters rows for real: who
// may connect whose account, and whether an order can go out twice, is decided by those filters.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/_shared/pos-square.test.ts
// No network: whatever leaves the code is answered below, and an unexpected request fails the test.

import { POS_CATALOG } from './notify-catalog-pos.ts';
import { NO_END, type PosOrderPush, squareToExtraction } from './pos-core.ts';
import { PosError, type PosIo, squareAdapter, type TokenSource } from './pos-square.ts';
import { stubAdapter } from './pos-stub.ts';

type Json = Record<string, unknown>;
type Row = Record<string, any>;

/** As jsonb: the order of an object's keys is no difference. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
function same(actual: unknown, expected: unknown, what = '') {
  const a = canonical(actual);
  const b = canonical(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
async function fails(work: Promise<unknown>, code: string): Promise<PosError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof PosError && err.code === code) return err;
    throw err;
  }
  throw new Error(`did not fail with ${code}`);
}

const START = Date.parse('2027-02-01T18:00:00Z');
const MINUTE = 60_000;
const DAY = 24 * 60;
let now = START;
Date.now = () => now;
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
const later = (minutes: number) => void (now += minutes * MINUTE);

// =============================================================================================
// Square
// =============================================================================================

interface Sent {
  method: string;
  url: string;
  auth: string | null;
  body: any;
}
type Answer = { status?: number; body?: unknown } | 'silence';
type Vendor = (sent: Sent) => Answer;

const nobody: Vendor = (s) => {
  throw new Error(`unexpected vendor request ${s.method} ${s.url}`);
};
let vendor = nobody;
let sent: Sent[] = [];
const paths = () => sent.map((s) => `${s.method} ${new URL(s.url).pathname}`);

async function askVendor(req: Request): Promise<Response> {
  const text = await req.text();
  const s: Sent = { method: req.method, url: req.url, auth: req.headers.get('authorization'), body: text ? JSON.parse(text) : null };
  sent.push(s);
  let answer: Answer;
  try {
    answer = vendor(s);
  } catch (err) {
    // The code under test would take it for a network error.
    unexpected ??= err as Error;
    throw err;
  }
  if (answer === 'silence') throw new DOMException('timed out', 'TimeoutError');
  return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
}
let unexpected: Error | null = null;

const HERE = 'LOC1';
const usd = (amount: number) => ({ amount, currency: 'USD' });
const variation = (id: string, itemId: string, name: string, cents: number, soldOut = false): Json => ({
  type: 'ITEM_VARIATION', id, present_at_all_locations: true,
  item_variation_data: {
    item_id: itemId, name, pricing_type: 'FIXED_PRICING', price_money: usd(cents),
    ...(soldOut && { location_overrides: [{ location_id: HERE, sold_out: true }] }),
  },
});
const item = (id: string, name: string, variations: Json[], data: Json = {}, extra: Json = {}): Json => ({
  type: 'ITEM', id, present_at_all_locations: true, ...extra, item_data: { name, variations, ...data },
});
const modifier = (id: string, listId: string, name: string, cents: number): Json => ({
  type: 'MODIFIER', id, present_at_all_locations: true, modifier_data: { name, price_money: usd(cents), modifier_list_id: listId },
});
const list = (id: string, name: string, modifiers: Json[]): Json => ({
  type: 'MODIFIER_LIST', id, present_at_all_locations: true, modifier_list_data: { name, modifiers },
});

const env: Record<string, string | undefined> = {};
const io: PosIo = { fetch: (input, init) => askVendor(new Request(input as string, init)), nowMs: () => now, env: (name) => env[name] };

function reset() {
  now = START;
  vendor = nobody;
  sent = [];
  unexpected = null;
  for (const k of Object.keys(env)) delete env[k];
  Object.assign(env, { SQUARE_APP_ID: 'app-id', SQUARE_APP_SECRET: 'app-secret', PUBLIC_ADMIN_URL: 'https://admin.test/' });
}
function test(name: string, run: () => Promise<void> | void) {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      reset();
      await run();
      if (unexpected) throw unexpected;
    },
  });
}

/** A merchant's tokens: T1, then T2 and so on, each time it is asked for another. */
function merchant() {
  let n = 1;
  const source: TokenSource = { get: () => Promise.resolve(`T${n}`), renew: () => Promise.resolve(`T${++n}`) };
  return squareAdapter('production', io, source);
}

test('adapter: where the merchant is sent', () => {
  const url = new URL(squareAdapter('production', io).authorizeUrl('a.b', ['ITEMS_READ', 'INVENTORY_READ']));
  same([url.origin + url.pathname, Object.fromEntries(url.searchParams)], [
    'https://connect.squareup.com/oauth2/authorize',
    { client_id: 'app-id', scope: 'ITEMS_READ INVENTORY_READ', session: 'false', state: 'a.b' },
  ]);
  same(new URL(squareAdapter('sandbox', io).authorizeUrl('s', [])).origin, 'https://connect.squareupsandbox.com');
});

test('adapter: codes and tokens', async () => {
  const square = squareAdapter('sandbox', io);
  vendor = (s) => ({ body: { access_token: `for ${s.body.code ?? s.body.refresh_token}`, refresh_token: s.body.code && 'R', expires_at: at(30 * DAY), merchant_id: 'M1' } });
  same(await square.exchangeCode('c1'), { access: 'for c1', refresh: 'R', expiresAt: at(30 * DAY), merchantId: 'M1' });
  // Square may leave the refresh token out when it stays the same.
  same((await square.refresh('R')).refresh, 'R');
  same(sent.map((s) => s.body), [
    { client_id: 'app-id', client_secret: 'app-secret', grant_type: 'authorization_code', code: 'c1' },
    { client_id: 'app-id', client_secret: 'app-secret', grant_type: 'refresh_token', refresh_token: 'R' },
  ]);
  await square.revoke('A');
  same([sent.at(-1)!.auth, sent.at(-1)!.body], ['Client app-secret', { client_id: 'app-id', access_token: 'A' }]);

  for (const status of [400, 401, 403]) {
    vendor = () => ({ status, body: { errors: [{ code: 'UNAUTHORIZED' }] } });
    await fails(square.refresh('R'), 'token_revoked');
    await fails(square.exchangeCode('c'), 'square_refused');
  }
  for (const answer of ['silence', { status: 429 }, { status: 503 }, { body: { access_token: 'A' } }] as Answer[]) {
    vendor = () => answer;
    await fails(square.refresh('R'), 'square_unreachable');
  }
  // Our own secret is missing: no merchant took anything away, and Square is not asked.
  sent = [];
  delete env.SQUARE_APP_SECRET;
  await fails(square.refresh('R'), 'square_unreachable');
  same(sent.length, 0);
});

test('adapter: a refused token is renewed once', async () => {
  const good = { body: { locations: [{ id: 'L1', name: 'Downtown', business_name: 'Noodle Bar', status: 'ACTIVE' }, { id: 'L2', name: 'Closed', status: 'INACTIVE' }] } };
  vendor = (s) => (s.auth === 'Bearer T1' ? { status: 401 } : good);
  same(await merchant().listLocations(), [{ id: 'L1', name: 'Downtown', merchantName: 'Noodle Bar' }]);
  same(sent.map((s) => s.auth), ['Bearer T1', 'Bearer T2']);
  sent = [];
  vendor = () => ({ status: 401 });
  await fails(merchant().listLocations(), 'token_revoked');
  same(sent.length, 2);
  vendor = () => ({ status: 403, body: { errors: [{ code: 'INSUFFICIENT_SCOPES', detail: 'no ITEMS_READ' }] } });
  same((await fails(merchant().listLocations(), 'square_refused')).message, 'square_refused: 403 INSUFFICIENT_SCOPES no ITEMS_READ');
});

test('adapter: the whole catalog, page by page', async () => {
  vendor = (s) => ({
    body: s.body.cursor
      ? { objects: [list('L', 'Add-ons', [])], latest_time: 'second' }
      : { objects: [item('I1', 'Soup', [])], cursor: 'p2', latest_time: 'first' },
  });
  const { objects, latestTime } = await merchant().listCatalog();
  same([objects.map((o: any) => o.id), latestTime], [['I1', 'L'], 'first']);
  same(sent.map((s) => s.body), [
    { object_types: ['ITEM', 'MODIFIER_LIST', 'CATEGORY'], include_deleted_objects: true, limit: 1000 },
    { object_types: ['ITEM', 'MODIFIER_LIST', 'CATEGORY'], include_deleted_objects: true, limit: 1000, cursor: 'p2' },
  ]);
  // Never cut short in silence.
  vendor = () => ({ body: { objects: [], cursor: 'again' } });
  await fails(merchant().listCatalog(), 'square_refused');
});

test('adapter: what changed comes with what it belongs to', async () => {
  vendor = (s) =>
    s.url.endsWith('/batch-retrieve')
      ? { body: { objects: [item('I2', 'Curry', []), list('L1', 'Add-ons', [])] } }
      : { body: { objects: [item('I1', 'Soup', []), variation('V1', 'I1', 'Bowl', 1), variation('V2', 'I2', 'Large', 1), modifier('M1', 'L1', 'Egg', 1)], latest_time: 'T' } };
  const { objects } = await merchant().listCatalog(at(-60));
  same(objects.map((o: any) => o.id), ['I1', 'I2', 'L1']);
  same([sent[0]!.body.begin_time, sent[0]!.body.object_types, sent[1]!.body], [
    at(-60), ['ITEM', 'MODIFIER_LIST', 'CATEGORY', 'ITEM_VARIATION', 'MODIFIER'], { object_ids: ['I2', 'L1'], include_deleted_objects: true },
  ]);
});

const PUSH: PosOrderPush = {
  order: {
    id: 'O1', order_number: 'A-1', channel: 'pickup', customer_name: 'Mai', customer_phone: null, customer_notes: null, delivery_address: null,
    scheduled_for: null, prep_minutes: 15, subtotal: 20, discount_amount: 0, service_charge: 0, service_fee: 0, delivery_fee: 0, tax_amount: 0, tax_rate: 0,
  },
  lines: [{ menu_item_id: null, item_name: 'Soup', quantity: 2, subtotal: 20, modifiers: [], notes: null, recipient_name: null }],
  links: [],
  locationId: HERE,
};
function till(total: number): Vendor {
  return (s) => {
    const path = new URL(s.url).pathname;
    if (path === '/v2/orders') return { body: { order: { id: 'SQ1', total_money: usd(total) } } };
    if (path === '/v2/payments') return { body: { payment: { id: 'P1', status: 'APPROVED' } } };
    if (path === '/v2/orders/SQ1/pay') return { body: { order: { id: 'SQ1' } } };
    return nobody(s);
  };
}

test('adapter: an order is made, paid outside Square, and closed', async () => {
  vendor = till(2000);
  same(await merchant().pushOrder(PUSH), { externalId: 'SQ1', diffCents: 0 });
  const [order, payment, pay] = sent.map((s) => s.body);
  same(paths(), ['POST /v2/orders', 'POST /v2/payments', 'POST /v2/orders/SQ1/pay']);
  same([payment.order_id, payment.amount_money, payment.source_id, payment.autocomplete, pay.payment_ids], ['SQ1', usd(2000), 'EXTERNAL', false, ['P1']]);
  // Every step has a key of its own, and a second try the same ones.
  const keys = [order, payment, pay].map((b) => b.idempotency_key);
  same(new Set(keys).size, 3);
  await merchant().pushOrder(PUSH);
  same(sent.slice(3).map((s) => s.body), [order, payment, pay]);
  // Nothing to pay: closed without a payment.
  sent = [];
  vendor = till(0);
  await merchant().pushOrder({ ...PUSH, order: { ...PUSH.order, subtotal: 0 }, lines: [{ ...PUSH.lines[0]!, subtotal: 0 }] });
  same([paths(), sent[1]!.body.payment_ids], [['POST /v2/orders', 'POST /v2/orders/SQ1/pay'], []]);
  // An answer without an id may have made one: asked again, not given up.
  vendor = () => ({ body: {} });
  await fails(merchant().pushOrder(PUSH), 'square_unreachable');
});

test('adapter: where an order is', async () => {
  for (const [order, state] of [
    [{ state: 'OPEN', fulfillments: [{ state: 'PREPARED' }] }, 'PREPARED'], [{ state: 'CANCELED' }, 'CANCELED'], [{ state: 'OPEN' }, null],
  ] as const) {
    vendor = () => ({ body: { order } });
    same(await merchant().getOrder('SQ 1'), { fulfillmentState: state });
  }
  same(new URL(sent[0]!.url).pathname, '/v2/orders/SQ%201');
});

test('stub: eight dishes, two with sizes, one list, one sold out', async () => {
  const stub = stubAdapter(io.nowMs, 'http://x/callback');
  const { objects } = await stub.listCatalog();
  const [place] = await stub.listLocations();
  const { categories, currency } = squareToExtraction(objects, place!.id);
  const dishes = categories.flatMap((c) => c.items);
  same([place!.name, currency, categories.length, dishes.length], ['Demo Location', 'USD', 3, 8]);
  same(dishes.filter((x) => x.groups.some((g) => g.kind === 'size')).map((x) => x.name), ['Tom Yum Soup', 'Thai Iced Tea']);
  same([...new Set(dishes.flatMap((x) => x.groups).filter((g) => g.kind === 'options').map((g) => g.name))], ['Add-ons']);
  same(await stub.pushOrder(PUSH), { externalId: 'stub_O1', diffCents: 0 });
  same(sent.length, 0);
});

test('notices: every language, with the same blanks', () => {
  const blanks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
  for (const [key, entry] of Object.entries(POS_CATALOG)) {
    for (const part of [entry.title, entry.body]) {
      same(Object.keys(part), ['en', 'es', 'vi', 'th'], key);
      for (const words of Object.values(part)) same(blanks(words), blanks(part.en), key);
    }
  }
});

// =============================================================================================
// The functions, against a database in memory
// =============================================================================================

const DEMO = '33333333-3333-3333-3333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const BRANCH_2 = '22222222-2222-4222-8222-222222222223';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ORDER = '66666666-6666-4666-8666-666666666666';
const USERS: Record<string, Json> = {
  manager: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', app_metadata: {} },
  colleague: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', app_metadata: {} },
  settings: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', app_metadata: {} },
  waiter: { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', app_metadata: {} },
  platform: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', app_metadata: { is_platform_admin: true } },
};
const MAY: Record<string, string[]> = {
  manager: ['branch.settings', 'menu.manage'], colleague: ['branch.settings', 'menu.manage'], platform: ['branch.settings', 'menu.manage'],
  settings: ['branch.settings'], waiter: ['orders.view'],
};

let tables: Record<string, Row[]> = {};
let secrets: Record<string, string> = {};
let writes: string[] = [];
let kicks = 0;

const ACTIVE = {
  status: 'active', environment: 'production', connected_by: USERS.manager!.id, connected_at: at(-DAY), merchant_id: 'M1', merchant_name: 'Noodle Bar',
  location_id: HERE, location_name: 'Downtown', token_expires_at: at(29 * DAY), catalog_cursor_at: at(-60),
};
const account = (config: Json = {}, over: Json = {}): Row => ({
  id: ACCOUNT, branch_id: BRANCH, provider: 'square', is_active: true, last_error: null, last_synced_at: null, config: { ...ACTIVE, ...config }, ...over,
});
const newJob = (kind: string, over: Json = {}): Row => ({
  id: crypto.randomUUID(), integration_id: ACCOUNT, kind, payload: {}, status: 'queued', attempts: 0, scheduled_for: at(-1), started_at: null,
  finished_at: null, last_error: null, result: null, created_at: at(-1), ...over,
});
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pos = (type: string, external_id: string, local_table: string, local_id: string): Row => ({
  id: crypto.randomUUID(), integration_id: ACCOUNT, branch_id: BRANCH, external_type: type, external_id, local_table, local_id,
});

/** A store with the feature and the switch; `connected`: with an account, a soup, and a curry in two sizes. */
function seed(o: { restaurant?: string; settings?: Json; connected?: boolean; config?: Json; push?: boolean } = {}) {
  const restaurant = o.restaurant ?? OTHER;
  const dish = (id: number, name: string, price: number): Row => ({
    id: uuid(id), branch_id: BRANCH, name, price, is_active: true, sold_out_until: null, import_job_id: null,
  });
  const branch = (id: string): Row => ({ id, restaurant_id: restaurant, sales_tax_rate: 0, settings: { pos_integration_enabled: true, prep_time_min: 20, ...o.settings } });
  tables = {
    platform_settings: [{ id: 1, features: o.push ? { pos_order_push: true } : {} }],
    billing_entitlements: [{ restaurant_id: restaurant, plan_code: 'full', status: 'active', entitled_through: at(30 * DAY), trial_ends_at: null, branch_seats: 1, monthly_total: 0, features: { pos_integration: true }, addons: {} }],
    branches: [branch(BRANCH), branch(BRANCH_2)],
    integrations: o.connected ? [account(o.config)] : [],
    sync_jobs: [],
    menu_import_jobs: [],
    menu_categories: [],
    menu_items: o.connected ? [dish(1, 'Soup', 9), dish(2, 'Curry', 12)] : [],
    modifier_groups: o.connected ? [{ id: uuid(10), branch_id: BRANCH, name: 'Size', is_required: true, min_select: 1, import_job_id: null }] : [],
    modifier_options: o.connected
      ? [['Small', 0], ['Large', 3]].map(([name, price_delta], i) => ({ id: uuid(20 + i), group_id: uuid(10), name, price_delta, is_active: true, display_order: i }))
      : [],
    menu_item_modifiers: o.connected ? [{ menu_item_id: uuid(2), modifier_group_id: uuid(10), display_order: 0 }] : [],
    pos_links: o.connected
      ? [
        pos('item', 'I_SOUP', 'menu_items', uuid(1)), pos('variation', 'V_SOUP', 'menu_items', uuid(1)), pos('item', 'I_CURRY', 'menu_items', uuid(2)),
        pos('variation', 'V_S', 'modifier_options', uuid(20)), pos('variation', 'V_L', 'modifier_options', uuid(21)),
      ]
      : [],
    orders: [{
      id: ORDER, branch_id: BRANCH, order_number: 'A-104', status: 'confirmed', channel: 'pickup', customer_name: 'Mai', customer_phone: null, customer_notes: null,
      delivery_address: null, scheduled_for: null, prep_minutes: null, subtotal: 20, discount_amount: 0, service_charge: 0, service_fee: 0, delivery_fee: 0, tax_amount: 0,
    }],
    order_items: [{ id: uuid(30), order_id: ORDER, menu_item_id: uuid(1), item_name: 'Soup', quantity: 2, subtotal: 20, modifiers: [], notes: null, recipient_name: null }],
    notifications_outbox: [],
  };
  secrets = o.connected ? { [`pos:${ACCOUNT}:token`]: JSON.stringify({ access: 'A1', refresh: 'R1' }) } : {};
  writes = [];
  kicks = 0;
  env.POS_WORKER_SECRET = 'tick';
}

/** As PostgREST writes a time: never the string that was sent. */
const stamp = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? v.replace('Z', '000+00:00') : v);
const stamped = (row: Json) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, stamp(v)]));
const comparable = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : v);

const PARENTS: Record<string, (row: Row) => Row | undefined> = {
  modifier_groups: (r) => tables.modifier_groups!.find((g) => g.id === r.group_id),
  menu_items: (r) => tables.menu_items!.find((i) => i.id === r.menu_item_id),
};
function read(row: Row, column: string): unknown {
  const [json, key] = column.split('->>');
  if (key) return row[json!]?.[key] ?? null;
  const [parent, field] = column.split('.');
  if (field) return PARENTS[parent!]!(row)?.[field];
  if (!(column in row)) throw new Error(`no such column ${column}`);
  return row[column];
}
function matches(row: Row, column: string, filter: string): boolean {
  const [, op, value] = /^(\w+)\.(.*)$/s.exec(filter)!;
  const raw = read(row, column);
  if (column === 'config') return op === 'eq' && canonical(raw) === canonical(JSON.parse(value!));
  const have = comparable(raw) as any;
  const want = comparable(value) as any;
  switch (op) {
    case 'is': return have === null;
    case 'eq': return have !== null && String(have) === String(want);
    case 'neq': return have !== null && String(have) !== String(want);
    case 'gt': return have !== null && have > want;
    case 'lte': return have !== null && have <= want;
    case 'in': return value!.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, '')).includes(String(have));
    default: throw new Error(`filter ${op}`);
  }
}
/** The unique indexes the functions lean on. */
const UNIQUE: Record<string, (r: Row) => string | null> = {
  integrations: (r) => `${r.branch_id} ${r.provider}`,
  pos_links: (r) => `${r.integration_id} ${r.external_type} ${r.external_id}`,
  sync_jobs: (r) => (r.status === 'queued' && ['pos_catalog_pull', 'pos_reconcile'].includes(r.kind) ? `${r.integration_id} ${r.kind}` : null),
};
const DEFAULTS: Record<string, () => Row> = {
  sync_jobs: () => newJob('', { scheduled_for: new Date(now).toISOString() }),
  integrations: () => ({ last_error: null, last_synced_at: null }),
  modifier_options: () => ({ is_active: true }),
  menu_import_jobs: () => ({ status: 'open' }),
};

function database(method: string, url: URL, headers: Headers, body: any): Response {
  const name = url.pathname.slice('/rest/v1/'.length);
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const token = headers.get('authorization')!.replace('Bearer ', '');
  if (name === 'rpc/my_capabilities') return json(200, body.p_branch_id === BRANCH || body.p_branch_id === BRANCH_2 ? MAY[token] : []);
  same(token, 'service-key', `${name} is the service role’s`);
  if (name === 'rpc/integration_secret_get') return json(200, secrets[body.p_name] ?? null);
  if (name === 'rpc/integration_secret_put') return (secrets[body.p_name] = body.p_secret), json(200, null);
  if (name === 'rpc/integration_secret_drop') {
    for (const k of Object.keys(secrets)) if (k.startsWith(body.p_prefix)) delete secrets[k];
    return json(200, null);
  }
  const table = tables[name];
  if (!table) throw new Error(`no such table ${name}`);
  const special = ['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'];
  const filters = [...url.searchParams].filter(([k]) => !special.includes(k));
  const hits = () => table.filter((row) => filters.every(([k, f]) => matches(row, k, f)));
  const conflict = () => json(409, { code: '23505', message: 'duplicate key', details: null, hint: null });
  const twinOf = (row: Row, self?: Row) => {
    const key = UNIQUE[name]?.(row);
    return key ? table.find((r) => r !== self && UNIQUE[name]!(r) === key) : undefined;
  };
  let rows: Row[];
  if (method === 'GET') {
    rows = hits();
    const [by, dir] = (url.searchParams.get('order') ?? '').split(',')[0]!.split('.');
    if (by) rows.sort((a, b) => (comparable(a[by])! < comparable(b[by])! ? -1 : 1));
    if (dir === 'desc') rows.reverse();
    const offset = Number(url.searchParams.get('offset') ?? 0);
    rows = rows.slice(offset, offset + Math.min(1000, Number(url.searchParams.get('limit') ?? Infinity)));
    const select = url.searchParams.get('select') ?? '';
    const withBranch = (r: Row) => ({ ...r, branch: tables.branches!.find((b) => b.id === r.branch_id) });
    rows = rows.map((r) => structuredClone(
      select.includes('integration:') ? { ...r, integration: withBranch(tables.integrations!.find((i) => i.id === r.integration_id)!) }
        : select.includes('branch:') ? withBranch(r) : r,
    ));
  } else {
    writes.push(`${method} ${name}`);
    if (method === 'DELETE') {
      rows = hits();
      tables[name] = table.filter((r) => !rows.includes(r));
      if (name === 'integrations') {
        for (const child of ['pos_links', 'sync_jobs']) tables[child] = tables[child]!.filter((r) => !rows.some((i) => i.id === r.integration_id));
      }
    } else if (method === 'PATCH') {
      rows = hits();
      if (rows.some((r) => twinOf({ ...r, ...body }, r))) return conflict();
      for (const r of rows) Object.assign(r, stamped(body));
    } else {
      rows = [];
      for (const b of Array.isArray(body) ? body : [body]) {
        const row = { id: crypto.randomUUID(), created_at: stamp(new Date(now).toISOString()), ...DEFAULTS[name]?.(), ...stamped(b) } as Row;
        const twin = twinOf(row);
        if (twin && !headers.get('prefer')?.includes('merge-duplicates')) return conflict();
        if (twin) Object.assign(twin, stamped(b));
        else table.push(row);
        rows.push(twin ?? row);
      }
    }
    if (!headers.get('prefer')?.includes('return=representation')) return json(method === 'POST' ? 201 : 200, null);
  }
  if (!headers.get('accept')?.includes('pgrst.object')) return json(200, rows);
  return rows.length === 1 ? json(200, rows[0]) : json(406, { code: 'PGRST116', message: 'not one row', details: `The result contains ${rows.length} rows`, hint: null });
}

const FAKE = 'http://fake.localhost';
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin !== FAKE) return await askVendor(req);
  if (url.pathname === '/functions/v1/integration-sync') {
    same([req.headers.get('x-worker-secret'), url.search], ['tick', '?forceFunctionRegion=us-east-1']);
    kicks++;
    return Response.json({ started: true }, { status: 202 });
  }
  if (url.pathname === '/auth/v1/user') {
    const user = USERS[req.headers.get('authorization')!.replace('Bearer ', '')];
    return user ? Response.json(user) : Response.json({ code: 401, msg: 'bad jwt' }, { status: 401 });
  }
  const raw = await req.text();
  return database(req.method, url, req.headers, raw ? JSON.parse(raw) : null);
}) as typeof fetch;

const PLATFORM: Record<string, string> = { SUPABASE_URL: FAKE, SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon-key' };
Deno.env.get = (name: string) => env[name] ?? PLATFORM[name];

type Handler = (req: Request) => Promise<Response>;
let handler!: Handler;
Object.defineProperty(Deno, 'serve', { value: (h: Handler) => void (handler = h) });
async function load(path: string): Promise<Handler> {
  await import(path);
  return handler;
}
const connectFn = await load('../pos-connect/index.ts');
const webhookFn = await load('../pos-webhook/index.ts');
const workerFn = await load('../integration-sync/index.ts');

async function post(to: Handler, path: string, body: unknown, headers: Record<string, string> = {}): Promise<[number, any]> {
  const res = await to(new Request(`${FAKE}/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return [res.status, await res.json()];
}
const act = (who: string, action: string, body: Json = {}) =>
  post(connectFn, 'pos-connect', { action, branch_id: BRANCH, ...body }, { authorization: `Bearer ${who}` });
const work = (task = 'run', secret = 'tick') => post(workerFn, 'integration-sync', { task }, { 'x-worker-secret': secret });
/** The browser comes back from Square. The part of the address after /b/<branch>/pos. */
async function comeBack(query: Record<string, string>): Promise<string> {
  const res = await connectFn(new Request(`${FAKE}/pos-connect/callback?${new URLSearchParams(query)}`));
  same(res.status, 302);
  return res.headers.get('location')!.replace(`https://admin.test/b/${BRANCH}/pos?`, '');
}
const WEBHOOK_URL = 'https://project.supabase.co/functions/v1/pos-webhook?forceFunctionRegion=us-east-1';
async function event(type: string, object: Json = {}, o: { key?: string; created?: string; merchant?: string } = {}) {
  env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'sig-key';
  env.SQUARE_WEBHOOK_URL = WEBHOOK_URL;
  const raw = JSON.stringify({ merchant_id: o.merchant ?? 'M1', type, event_id: crypto.randomUUID(), created_at: o.created ?? new Date(now).toISOString(), data: { type, id: 'x', object } });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(o.key ?? 'sig-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(WEBHOOK_URL + raw)));
  return post(webhookFn, 'pos-webhook', raw, { 'x-square-hmacsha256-signature': btoa(String.fromCharCode(...mac)) });
}

const integration = () => tables.integrations![0]!;
const jobs = () => tables.sync_jobs!;
const queue = () => jobs().map((j) => [j.kind, j.status]);
const notices = () => tables.notifications_outbox!.map((n) => n.template);
const dish = (name: string) => tables.menu_items!.find((i) => i.name === name)!;
const option = (name: string) => tables.modifier_options!.find((i) => i.name === name)!;
const token = () => JSON.parse(secrets[`pos:${ACCOUNT}:token`] ?? 'null');

/** Square, with one merchant for each code: 'M1' gives merchant M1. */
function square(o: { objects?: () => Json[]; places?: string[]; on?: (s: Sent) => Answer | void } = {}): void {
  vendor = (s) => {
    const special = o.on?.(s);
    if (special) return special;
    const path = new URL(s.url).pathname;
    if (path === '/oauth2/token') return { body: { access_token: `A-${s.body.code ?? 'new'}`, refresh_token: 'R', expires_at: new Date(now + 30 * DAY * MINUTE).toISOString(), merchant_id: s.body.code ?? 'M1' } };
    if (path === '/oauth2/revoke') return { body: { success: true } };
    if (path === '/v2/locations') return { body: { locations: (o.places ?? [HERE]).map((id) => ({ id, name: `At ${id}`, business_name: 'Noodle Bar', status: 'ACTIVE' })) } };
    if (path === '/v2/catalog/search') return { body: { objects: o.objects?.() ?? [], latest_time: new Date(now).toISOString() } };
    return nobody(s);
  };
}
const SOUP = (cents = 900, soldOut = false) => item('I_SOUP', 'Soup', [variation('V_SOUP', 'I_SOUP', 'Regular', cents, soldOut)]);
const CURRY = (large = 1500, soldOut = false) => item('I_CURRY', 'Curry', [variation('V_S', 'I_CURRY', 'Small', 1200), variation('V_L', 'I_CURRY', 'Large', large, soldOut)]);
const stateOf = (answer: [number, any]) => new URL(answer[1].url).searchParams.get('state')!;

// --- Connecting -------------------------------------------------------------------------------

test('connect: who may, and when', async () => {
  seed();
  same((await post(connectFn, 'pos-connect', { action: 'start', branch_id: BRANCH }))[0], 401);
  same((await act('nobody', 'start'))[0], 401);
  for (const name of ['start', 'locations', 'set_location', 'import', 'link', 'sync_now', 'retry', 'set_push', 'disconnect']) {
    same(await act('waiter', name), [403, { error: 'not_authorized' }], name);
    // A branch of another restaurant.
    same(await act('manager', name, { branch_id: OTHER }), [403, { error: 'not_authorized' }], name);
  }
  for (const name of ['import', 'link']) same(await act('settings', name), [403, { error: 'not_authorized' }], name);
  for (const body of [{ action: 'callback' }, { action: 'toString' }, { branch_id: 'x' }]) same((await act('manager', 'start', body))[0], 400);
  same([writes, sent.length], [[], 0]);

  tables.branches![0]!.settings.pos_integration_enabled = false;
  same((await act('manager', 'start'))[0], 403, 'the switch is off');
  tables.branches![0]!.settings.pos_integration_enabled = true;
  tables.billing_entitlements![0]!.features = {};
  same((await act('manager', 'start'))[1].error, 'feature_not_entitled', 'the package has lost it');
  tables.billing_entitlements![0]!.features = { pos_integration: true };
  delete env.SQUARE_APP_SECRET;
  same(await act('manager', 'start'), [503, { error: 'square_not_configured' }]);
  same(writes, []);
});

test('connect: the test account is for the demo and platform admins', async () => {
  seed();
  env.POS_STUB = '1';
  same(await act('platform', 'start', { environment: 'stub' }), [403, { error: 'not_authorized' }], 'another store');
  seed({ restaurant: DEMO });
  same(await act('manager', 'start', { environment: 'stub' }), [403, { error: 'not_authorized' }], 'its own staff');
  delete env.POS_STUB;
  same(await act('platform', 'start', { environment: 'stub' }), [403, { error: 'not_authorized' }], 'switched off');
  same(writes, []);
});

test('connect: there and back, choose a location, and the menu is compared', async () => {
  seed();
  square({ places: [HERE, 'LOC2'], objects: () => [SOUP()] });
  const url = new URL((await act('manager', 'start'))[1].url);
  same([url.host, url.searchParams.get('scope')], ['connect.squareupsandbox.com', 'MERCHANT_PROFILE_READ ITEMS_READ INVENTORY_READ']);
  same([integration().is_active, integration().config.status], [false, 'pending']);
  same(await act('manager', 'locations'), [409, { error: 'not_connected' }]);

  const query = await comeBack({ code: 'M1', state: url.searchParams.get('state')! });
  const ticket = query.replace('connected=', '');
  same([integration().is_active, integration().config.status, integration().config.merchant_id], [false, 'needs_location', 'M1']);
  same(JSON.parse(secrets[`pos:${integration().id}:token`]!), { access: 'A-M1', refresh: 'R' });
  // Nothing of the account is read before a location is chosen.
  for (const name of ['import', 'sync_now']) same(await act('manager', name), [409, { error: 'no_location' }]);

  same(await act('manager', 'locations', { ticket }), [200, { locations: [{ id: HERE, name: `At ${HERE}` }, { id: 'LOC2', name: 'At LOC2' }] }]);
  same(await act('manager', 'set_location', { ticket, location_id: 'LOC9' }), [404, { error: 'location_not_found' }]);
  same(await act('manager', 'set_location', { ticket, location_id: 'LOC2' }), [200, { ok: true }]);
  const { config, is_active } = integration();
  same([is_active, config.status, config.location_id, config.location_name, config.merchant_name, config.ticket_hash], [true, 'active', 'LOC2', 'At LOC2', 'Noodle Bar', undefined]);
  same([queue(), kicks], [[['pos_reconcile', 'queued']], 1]);
  same(await act('manager', 'set_location', { ticket, location_id: HERE }), [409, { error: 'already_connected' }]);
  // Nothing in the row, which staff read, is a secret.
  same(/A-M1|"R"/.test(JSON.stringify(integration())), false);
  await work();
  same([queue()[0], integration().config.unlinked_count, integration().last_error], [['pos_reconcile', 'done'], 1, null]);
});

test('connect: a state works once, for fifteen minutes, and only as it was signed', async () => {
  seed();
  square();
  const state = stateOf(await act('manager', 'start'));
  const [payload, mac] = state.split('.') as [string, string];
  const other = btoa(JSON.stringify({ ...JSON.parse(atob(payload)), branch: BRANCH_2 })).replace(/=+$/, '');
  for (const forged of ['', 'x', payload, `${other}.${mac}`, `${payload}.${mac.slice(1)}`, `.${mac}`]) {
    same(await comeBack({ code: 'M1', state: forged }), 'https://admin.test/', forged);
  }
  same([sent.length, integration().config.status], [0, 'pending']);

  // A later start replaces it.
  const second = stateOf(await act('manager', 'start'));
  same(await comeBack({ code: 'M1', state }), 'error=oauth_expired');
  same(sent.length, 0);
  const query = await comeBack({ code: 'M1', state: second });
  same(query.startsWith('connected='), true);
  // The page is loaded again: nothing is exchanged and the token stays.
  const before = structuredClone([secrets, tables.integrations]);
  same(await comeBack({ code: 'M2', state: second }), 'error=oauth_expired');
  same([[secrets, tables.integrations], sent.length], [before, 1]);

  seed();
  const late = stateOf(await act('manager', 'start'));
  later(16);
  same(await comeBack({ code: 'M1', state: late }), 'error=oauth_expired');
  same([tables.integrations, sent.length], [[], 1]);
});

test('connect: declined, or a code Square does not take', async () => {
  seed();
  square({ on: () => ({ status: 400, body: { errors: [{ code: 'BAD_REQUEST' }] } }) });
  same(await comeBack({ error: 'access_denied', state: stateOf(await act('manager', 'start')) }), 'error=oauth_denied');
  same([tables.integrations, sent.length], [[], 0]);
  same(await comeBack({ code: 'M1', state: stateOf(await act('manager', 'start')) }), 'error=oauth_expired');
  same([tables.integrations, secrets], [[], {}]);
  // An account that works goes on working.
  seed({ connected: true });
  same(await comeBack({ error: 'access_denied', state: stateOf(await act('manager', 'start')) }), 'error=oauth_denied');
  same([integration().is_active, integration().config, tables.pos_links!.length, token().access], [true, ACTIVE, 5, 'A1']);
});

test('connect: somebody else’s account cannot be put on a store', async () => {
  // The manager starts, and sends Square's page to the owner of another shop, who agrees.
  seed();
  square();
  const ticket = (await comeBack({ code: 'VICTIM', state: stateOf(await act('manager', 'start')) })).replace('connected=', '');
  // Their browser has the ticket; the manager's does not.
  for (const body of [{}, { ticket: 'guess' }, { ticket: integration().config.ticket_hash }]) {
    same(await act('manager', 'locations', body), [409, { error: 'oauth_expired' }]);
    same(await act('manager', 'set_location', { ...body, location_id: HERE }), [409, { error: 'oauth_expired' }]);
  }
  // Nor is a ticket worth anything to another user.
  same(await act('colleague', 'locations', { ticket }), [409, { error: 'oauth_expired' }]);
  same([sent.length, integration().is_active], [1, false]);
});

test('connect again: the same account carries on, another one starts over', async () => {
  seed({ connected: true, config: { status: 'error', order_push: true, unlinked_count: 4 } });
  integration().is_active = false;
  square({ objects: () => [SOUP()] });
  same(await act('manager', 'sync_now'), [409, { error: 'token_revoked' }]);
  const first = stateOf(await act('manager', 'start'));
  same(integration().config.status, 'error', 'until Square says yes');
  same(await comeBack({ code: 'M1', state: first }), 'connected=1');
  same([integration().is_active, integration().config.status, tables.pos_links!.length, token().access, queue()], [true, 'active', 5, 'A-M1', [['pos_reconcile', 'queued']]]);

  const query = await comeBack({ code: 'M2', state: stateOf(await act('manager', 'start')) });
  const { config } = integration();
  same([query.length > 40, integration().is_active, config.status, config.merchant_id, config.location_id, config.order_push, tables.pos_links!.length], [true, false, 'needs_location', 'M2', undefined, undefined, 0]);
  // What waited for the old account is over.
  await work();
  same([queue(), jobs()[0]!.result], [[['pos_reconcile', 'done']], { skipped: 'not_connected' }]);
});

test('disconnect: works without the feature, and spares the other branch', async () => {
  seed({ connected: true });
  tables.billing_entitlements![0]!.features = {};
  jobs().push(newJob('pos_catalog_pull'));
  tables.integrations!.push(account({}, { id: uuid(99), branch_id: BRANCH_2 }));
  square();
  same(await act('settings', 'disconnect'), [200, { ok: true }]);
  // Revoking would have ended the other branch's access too.
  same([tables.integrations!.length, tables.pos_links!.length, jobs().length, secrets, sent.length], [1, 0, 0, {}, 0]);
  same(tables.menu_items!.length, 2);
  secrets[`pos:${uuid(99)}:token`] = JSON.stringify({ access: 'A2', refresh: 'R2' });
  square({ on: () => ({ status: 500 }) });
  same(await act('settings', 'disconnect', { branch_id: BRANCH_2 }), [200, { ok: true }], 'also when Square is down');
  same([paths(), sent[0]!.body.access_token, tables.integrations, secrets], [['POST /oauth2/revoke'], 'A2', [], {}]);
  same(await act('settings', 'disconnect'), [200, { ok: true }], 'again');
});

// --- The demo, from end to end ----------------------------------------------------------------

/** What import_menu_batch does with a plan made of the whole extraction. */
function commit(jobId: string, extraction: any) {
  const maps: Record<string, Record<string, string>> = { categories: {}, groups: {}, options: {}, items: {} };
  const add = (table: string, map: string, key: string, row: Row) => {
    if (maps[map]![key]) return maps[map]![key];
    const id = (maps[map]![key] = crypto.randomUUID());
    tables[table]!.push({ id, ...row });
    return id;
  };
  for (const c of extraction.categories) {
    add('menu_categories', 'categories', c.key, { branch_id: BRANCH, name: c.name, import_job_id: jobId });
    for (const i of c.items) {
      const menu_item_id = add('menu_items', 'items', i.key, { branch_id: BRANCH, name: i.name, price: i.price, is_active: true, sold_out_until: null, import_job_id: jobId });
      for (const g of i.groups) {
        const modifier_group_id = add('modifier_groups', 'groups', g.key, { branch_id: BRANCH, name: g.name, is_required: g.required, import_job_id: jobId });
        tables.menu_item_modifiers!.push({ menu_item_id, modifier_group_id, display_order: 0 });
        for (const [n, x] of g.options.entries()) {
          add('modifier_options', 'options', x.key, { group_id: modifier_group_id, name: x.name, price_delta: x.price_delta, is_active: true, display_order: n });
        }
      }
    }
  }
  tables.menu_import_jobs!.find((j) => j.id === jobId)!.status = 'committed';
  return maps;
}

test('demo: connect, import, and the mango is sold out; no request leaves', async () => {
  seed({ restaurant: DEMO });
  env.POS_STUB = '1';
  delete env.SQUARE_APP_ID;
  const url = new URL((await act('platform', 'start', { environment: 'stub' }))[1].url);
  same(url.origin + url.pathname, `${FAKE}/functions/v1/pos-connect/callback`);
  const ticket = (await comeBack(Object.fromEntries(url.searchParams))).replace('connected=', '');
  const [, { locations }] = await act('platform', 'locations', { ticket });
  same(locations, [{ id: 'STUB_LOCATION', name: 'Demo Location' }]);
  same(await act('platform', 'set_location', { ticket, location_id: locations[0].id }), [200, { ok: true }]);
  await work();
  same(integration().config.unlinked_count, 8);

  const [status, { job_id, extraction }] = await act('manager', 'import');
  same([status, tables.menu_import_jobs![0]!.source_kind, tables.menu_import_jobs![0]!.created_by], [200, 'pos', USERS.manager!.id]);
  same(await act('manager', 'link', { job_id, maps: {} }), [404, { error: 'job_not_found' }], 'before the commit');
  const maps = commit(job_id, extraction);
  // Only what this import made can be linked, and only to what it is.
  tables.menu_items!.push({ id: uuid(77), branch_id: BRANCH, name: 'Own dish', price: 5, is_active: true, sold_out_until: null, import_job_id: null });
  const mango = Object.keys(maps.items!).find((k) => k.includes('MANGO'))!;
  for (const bad of [{ items: { [mango]: uuid(77) } }, { items: { 'sq:cat:STUB_MANGO': maps.items![mango] } }, { options: maps.items }]) {
    same((await act('manager', 'link', { job_id, maps: bad }))[0], 400);
  }
  same(tables.pos_links, []);
  const [, linked] = await act('manager', 'link', { job_id, maps });
  same(linked, { ok: true, linked: tables.pos_links!.length });
  same([...new Set(tables.pos_links!.map((l) => l.external_type))].sort(), ['category', 'item', 'modifier', 'modifier_list', 'variation']);
  same(dish('Mango Sticky Rice').sold_out_until, null);
  await work();
  same(tables.menu_items!.filter((i) => i.sold_out_until).map((i) => [i.name, Date.parse(i.sold_out_until)]), [['Mango Sticky Rice', Date.parse(NO_END)]]);
  same([integration().config.unlinked_count, integration().last_error], [0, null]);
  // All eight follow Square now.
  same(await act('manager', 'import'), [409, { error: 'nothing_to_import' }]);
  // An import that was undone is offered again.
  tables.menu_items = tables.menu_items!.filter((i) => i.name !== 'Pad Thai');
  await work('reconcile');
  same([integration().config.unlinked_count, (await act('manager', 'import'))[1].extraction.categories.flatMap((c: any) => c.items.map((i: any) => i.name))], [1, ['Pad Thai']]);
  same([sent.length, notices()], [0, []]);
  // Switched off for the project: the account does nothing any more.
  delete env.POS_STUB;
  same((await act('manager', 'import'))[0], 502);
});

// --- The menu follows Square ------------------------------------------------------------------

test('pull: prices, a new size and sold out; the next one asks only for what changed', async () => {
  seed({ connected: true });
  jobs().push(newJob('pos_catalog_pull'));
  const curry = CURRY(1600, true) as any;
  curry.item_data.variations.push(variation('V_XL', 'I_CURRY', 'Family', 2200));
  square({ objects: () => [SOUP(950, true), curry, item('I_NEW', 'Satay', [variation('V_N', 'I_NEW', 'Regular', 700)])] });
  same(await work(), [200, { done: 1, skipped: 0, retried: 0, failed: 0 }]);
  same(sent[0]!.body.begin_time, at(-70));
  same([dish('Soup').price, Date.parse(dish('Soup').sold_out_until), dish('Curry').sold_out_until], [9.5, Date.parse(NO_END), null]);
  same([option('Large').price_delta, option('Large').is_active], [4, false]);
  const family = option('Family');
  same([family.group_id, family.price_delta, family.is_active, family.display_order], [uuid(10), 10, true, 2]);
  same(tables.pos_links!.find((l) => l.external_id === 'V_XL')!.local_id, family.id);
  same([integration().config.unlinked_count, integration().last_error, Date.parse(integration().last_synced_at)], [1, null, START]);
  // Again, back on sale: only what is different is written.
  later(30);
  writes = [];
  square({ objects: () => [SOUP(950), CURRY(1600)] });
  same(await act('manager', 'sync_now'), [200, { ok: true }]);
  await work();
  same(sent.at(-1)!.body.begin_time, at(-10));
  same([dish('Soup').sold_out_until, option('Large').is_active, option('Family').is_active], [null, true, false]);
  same(tables.modifier_options!.length, 3);
  // A size that another row here follows is not added, and holds nothing up.
  tables.pos_links!.push(pos('variation', 'V_XXL', 'menu_items', uuid(1)));
  jobs().push(newJob('pos_catalog_pull'));
  const party = CURRY(1600) as any;
  party.item_data.variations.push(variation('V_XXL', 'I_CURRY', 'Party', 9000));
  square({ objects: () => [party] });
  same([(await work())[1].done, tables.modifier_options!.length], [1, 3]);
  // Dishes deleted here lose their links; deleted in Square they only leave the menu.
  tables.menu_items = tables.menu_items!.filter((i) => i.name !== 'Soup');
  jobs().push(newJob('pos_catalog_pull'));
  square({ objects: () => [{ ...CURRY(), is_deleted: true }] });
  await work();
  same([dish('Curry').is_active, tables.pos_links!.some((l) => l.local_id === uuid(1))], [false, false]);
});

test('sync now: needs a worker', async () => {
  seed({ connected: true });
  delete env.POS_WORKER_SECRET;
  same(await act('manager', 'sync_now'), [503, { error: 'worker_not_configured' }]);
  same(await work(), [503, { error: 'worker_not_configured' }]);
  env.POS_WORKER_SECRET = 'tick';
  same(await work('run', 'tock'), [401, { error: 'unauthorized' }]);
  same(await work('other'), [400, { error: 'bad_request' }]);
  same(writes, []);
  // Two taps, one job.
  await act('manager', 'sync_now');
  await act('manager', 'sync_now');
  same([queue(), kicks], [[['pos_catalog_pull', 'queued']], 2]);
});

test('worker: the rest of the old queue as before', async () => {
  seed();
  const row = (n: number, provider: string, config: Json, is_active = true) => tables.integrations!.push({ id: uuid(n), branch_id: BRANCH, provider, is_active, config, last_error: null, last_synced_at: null });
  row(1, 'slack', { webhook_url: 'https://hooks.example' });
  row(2, 'doordash', {});
  row(3, 'yelp', { api_key: 'k' }, false);
  for (const n of [1, 2, 3]) jobs().push(newJob('custom', { integration_id: uuid(n), scheduled_for: at(-n) }));
  same((await work())[1], { done: 1, skipped: 0, retried: 0, failed: 2 });
  same(jobs().map((j) => [j.status, j.attempts, j.last_error]), [['done', 1, null], ['failed', 1, 'doordash_missing_api_key'], ['failed', 1, 'integration_inactive']]);
  same([tables.integrations!.map((i) => i.last_error), notices(), sent.length], [[null, 'doordash_missing_api_key', null], [], 0]);
});

test('worker: tries again, later each time, then tells the staff once a day', async () => {
  seed({ connected: true });
  jobs().push(newJob('pos_catalog_pull'));
  square({ on: () => ({ status: 503 }) });
  for (const minutes of [1, 5, 15, 60]) {
    same((await work())[1].retried, 1);
    same([jobs()[0]!.status, Date.parse(jobs()[0]!.scheduled_for) - now, jobs()[0]!.last_error, integration().last_error], ['queued', minutes * MINUTE, 'square_unreachable', 'square_unreachable']);
    same((await work())[1], { done: 0, skipped: 0, retried: 0, failed: 0 }, 'not before its time');
    later(minutes);
  }
  same((await work())[1].failed, 1);
  same([queue(), jobs()[0]!.attempts, notices(), tables.notifications_outbox![0]!.variables], [[['pos_catalog_pull', 'failed']], 5, ['pos_sync_failed'], { provider: 'Square', admin_path: `/b/${BRANCH}/pos` }]);
  same([integration().is_active, integration().config.status], [true, 'active']);
  jobs().push(newJob('pos_reconcile', { attempts: 4 }));
  await work();
  same(notices().length, 1);
  // Retry by hand, and a good run settles what failed before it.
  square();
  same(await act('manager', 'retry', { job_id: uuid(1) }), [404, { error: 'job_not_found' }]);
  same(await act('manager', 'retry', { job_id: jobs()[0]!.id }), [200, { ok: true }]);
  same([jobs()[0]!.status, jobs()[0]!.attempts], ['queued', 0]);
  await work();
  same([queue(), jobs()[1]!.result, integration().last_error], [[['pos_catalog_pull', 'done'], ['pos_reconcile', 'done']], { skipped: 'superseded' }, null]);
});

test('retry: one that waits already is enough', async () => {
  seed({ connected: true });
  jobs().push(newJob('pos_catalog_pull', { status: 'failed', attempts: 5 }), newJob('pos_catalog_pull'));
  same(await act('manager', 'retry', { job_id: jobs()[0]!.id }), [200, { ok: true }]);
  same(queue(), [['pos_catalog_pull', 'done'], ['pos_catalog_pull', 'queued']]);
});

test('worker: access taken away in Square', async () => {
  seed({ connected: true });
  jobs().push(newJob('pos_catalog_pull'));
  square({ on: () => ({ status: 401, body: { errors: [{ code: 'ACCESS_TOKEN_REVOKED' }] } }) });
  await work();
  same([integration().is_active, integration().config.status, integration().last_error, jobs()[0]!.status, notices()], [false, 'error', 'token_revoked', 'failed', ['pos_sync_failed']]);
  // An expired token alone is renewed, and kept.
  seed({ connected: true });
  jobs().push(newJob('pos_catalog_pull'));
  square({ on: (s) => (s.auth === 'Bearer A1' ? { status: 401 } : undefined) });
  await work();
  same([jobs()[0]!.status, token(), Date.parse(integration().config.token_expires_at)], ['done', { access: 'A-new', refresh: 'R' }, START + 30 * DAY * MINUTE]);
});

test('worker: one job at a time for a menu, and nothing is lost when a run dies', async () => {
  seed({ connected: true });
  square();
  jobs().push(newJob('pos_reconcile', { status: 'running', attempts: 1, started_at: at(-3) }), newJob('pos_catalog_pull'));
  same((await work())[1], { done: 0, skipped: 1, retried: 0, failed: 0 });
  same(jobs().map((j) => [j.status, j.attempts]), [['running', 1], ['queued', 0]]);
  // Ten minutes on, the first was cut short.
  later(8);
  same((await work())[1], { done: 1, skipped: 0, retried: 1, failed: 0 });
  same(jobs().map((j) => [j.status, j.last_error]), [['queued', 'worker_stopped'], ['done', null]]);
  later(1);
  await work();
  same(jobs()[0]!.status, 'done');
});

test('worker: what the store has switched off, or not paid, is not done', async () => {
  seed({ connected: true });
  tables.branches![0]!.settings.pos_integration_enabled = false;
  jobs().push(newJob('pos_catalog_pull'));
  await work();
  same([jobs()[0]!.status, jobs()[0]!.result], ['done', { skipped: 'feature_off' }]);
  await work('reconcile');
  same(jobs().length, 1);
  seed({ connected: true });
  tables.billing_entitlements![0]!.entitled_through = at(-1);
  jobs().push(newJob('pos_catalog_pull'));
  await work();
  same([jobs()[0]!.status, jobs()[0]!.attempts, jobs()[0]!.last_error, Date.parse(jobs()[0]!.scheduled_for)], ['queued', 0, 'billing_inactive', START + 60 * MINUTE]);
  same(sent.length, 0);
});

test('reconcile: every store once, the whole catalog, and a new token in time', async () => {
  seed({ connected: true, config: { token_expires_at: at(22 * DAY), unlinked_count: 9 } });
  square({ objects: () => [SOUP(), CURRY()] });
  same((await work('reconcile'))[1].done, 1);
  same([paths(), sent[1]!.body.begin_time, sent[1]!.auth], [['POST /oauth2/token', 'POST /v2/catalog/search'], undefined, 'Bearer A-new']);
  same([integration().config.unlinked_count, Date.parse(integration().config.token_expires_at)], [0, START + 30 * DAY * MINUTE]);
  // Square down for tokens only: the old one still works.
  integration().config.token_expires_at = at(20 * DAY);
  square({ on: (s) => (s.url.includes('/oauth2/') ? 'silence' : undefined) });
  same((await work('reconcile'))[1].done, 1);
  // Nor does a refusal (a wrong app secret refuses every store) end an account whose token still works.
  const refused = (s: Sent): Answer | void => (s.url.includes('/oauth2/') ? { status: 401 } : undefined);
  square({ on: refused });
  same((await work('reconcile'))[1].done, 1);
  same([integration().is_active, integration().config.status, notices()], [true, 'active', []]);
  // With the old one refused as well, the access is gone.
  square({ on: (s) => refused(s) ?? { status: 401 } });
  same((await work('reconcile'))[1].failed, 1);
  same([integration().is_active, integration().config.status, notices()], [false, 'error', ['pos_sync_failed']]);
});

test('reconcile: a token that comes after the account changed is not kept', async () => {
  // Connected to another merchant, or disconnected, while Square answers the renewal of the old one.
  for (const change of [
    () => {
      Object.assign(integration().config, { merchant_id: 'M2', connected_at: at(0) });
      secrets[`pos:${ACCOUNT}:token`] = JSON.stringify({ access: 'A-M2', refresh: 'R-M2' });
    },
    () => {
      tables.integrations = [];
      secrets = {};
    },
  ]) {
    seed({ connected: true, config: { token_expires_at: at(22 * DAY) } });
    let done: unknown;
    square({ on: (s) => (s.url.includes('/oauth2/token') && !done ? (change(), done = structuredClone(secrets), undefined) : undefined) });
    await work('reconcile');
    same(secrets, done);
  }
});

// --- Orders -----------------------------------------------------------------------------------

test('order push: off at the platform, and then nothing goes out', async () => {
  seed({ connected: true, config: { order_push: true, order_access: true } });
  same(await act('manager', 'set_push', { on: true }), [409, { error: 'push_not_available' }]);
  jobs().push(newJob('pos_order_push', { payload: { order_id: ORDER } }), newJob('pos_order_status', { payload: { order_id: ORDER } }));
  await work();
  same(jobs().map((j) => j.result), [{ skipped: 'push_off' }, { skipped: 'push_off' }]);
  same(await act('manager', 'set_push', { on: false }), [200, { ok: true }]);
  same([integration().config.order_push, sent.length], [false, 0]);
  // On at the platform and off at the store.
  tables.platform_settings![0]!.features = { pos_order_push: true };
  jobs().push(newJob('pos_order_push', { payload: { order_id: ORDER } }));
  await work();
  same([jobs()[2]!.result, sent.length], [{ skipped: 'push_off' }, 0]);
  // The token must allow it, which one from before the switch does not.
  integration().config.order_access = false;
  same(await act('manager', 'set_push', { on: true }), [409, { error: 'order_access_missing' }]);
  square();
  const start = await act('manager', 'start');
  same(new URL(start[1].url).searchParams.get('scope')!.includes('ORDERS_WRITE'), true);
  await comeBack({ code: 'M1', state: stateOf(start) });
  same(await act('manager', 'set_push', { on: true }), [200, { ok: true }]);
  same(integration().config.order_push, true);
  // Connected again with order access: still on. Without it, no order could go out: off.
  await comeBack({ code: 'M1', state: stateOf(await act('manager', 'start')) });
  same(integration().config.order_push, true);
  tables.platform_settings![0]!.features = {};
  await comeBack({ code: 'M1', state: stateOf(await act('manager', 'start')) });
  same([integration().config.order_push, integration().config.order_access, integration().is_active], [false, false, true]);
});

test('order push: once, with the same body when it has to be tried again', async () => {
  seed({ connected: true, push: true, config: { order_push: true, order_access: true } });
  jobs().push(newJob('pos_order_push', { payload: { order_id: ORDER } }));
  let down = true;
  const shop = till(2000);
  vendor = (s) => (down && s.url.endsWith('/pay') ? 'silence' : shop(s));
  same((await work())[1].retried, 1);
  same(tables.pos_links!.filter((l) => l.external_type === 'order'), []);
  down = false;
  later(1);
  same((await work())[1].done, 1);
  same(sent.slice(0, 3).map((s) => s.body), sent.slice(3).map((s) => s.body));
  same(jobs()[0]!.result, { external_id: 'SQ1', diff_cents: 0 });
  same(sent[0]!.body.order.line_items.map((l: any) => l.catalog_object_id), ['V_SOUP']);
  // Queued again by hand: it is there.
  jobs().push(newJob('pos_order_push', { payload: { order_id: ORDER } }));
  await work();
  same([jobs()[1]!.status, sent.length], ['done', 6]);
  // Cancelled before it went out, or another branch's.
  tables.pos_links = tables.pos_links!.filter((l) => l.external_type !== 'order');
  for (const change of [{ status: 'cancelled' }, { status: 'confirmed', branch_id: BRANCH_2 }]) {
    Object.assign(tables.orders![0]!, change);
    jobs().push(newJob('pos_order_push', { payload: { order_id: ORDER } }));
    await work();
    same([jobs().at(-1)!.result, sent.length], [{ skipped: 'order_closed' }, 6]);
  }
});

test('order status: follows Square forwards, and a cancel only tells the staff', async () => {
  seed({ connected: true, push: true, config: { order_push: true, order_access: true } });
  tables.pos_links!.push(pos('order', 'SQ1', 'orders', ORDER));
  let state = 'PREPARED';
  square({ on: (s) => (s.url.endsWith('/v2/orders/SQ1') ? { body: { order: { fulfillments: [{ state }] } } } : undefined) });
  const moved = (order_id = 'SQ1') => event('order.fulfillment.updated', { order_fulfillment_updated: { order_id, state: 'whatever' } });
  same(await moved(), [200, { ok: true }]);
  // A sale of the store's own till.
  await moved('SQ_OTHER');
  same([jobs().map((j) => [j.kind, j.payload]), kicks], [[['pos_order_status', { order_id: ORDER }]], 1]);
  await work();
  same(tables.orders![0]!.status, 'ready');
  state = 'RESERVED';
  await moved();
  await work();
  same(tables.orders![0]!.status, 'ready', 'never backwards');
  state = 'CANCELED';
  await moved();
  await work();
  await moved();
  await work();
  same([tables.orders![0]!.status, notices(), tables.notifications_outbox![0]!.variables.order_number], ['ready', ['pos_order_cancelled'], 'A-104']);
  // Off: Square's events are not looked at.
  tables.platform_settings![0]!.features = {};
  const before = jobs().length;
  await moved();
  same(jobs().length, before);
});

// --- Webhooks ---------------------------------------------------------------------------------

test('webhook: only what Square signed', async () => {
  seed({ connected: true });
  same(await event('catalog.version.updated', {}, { key: 'other' }), [401, { error: 'bad_signature' }]);
  same(await post(webhookFn, 'pos-webhook', '{}'), [401, { error: 'bad_signature' }]);
  same(writes, []);
  delete env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  same((await post(webhookFn, 'pos-webhook', '{}', { 'x-square-hmacsha256-signature': 'x' }))[0], 401);
});

test('webhook: a change queues one pull, for that merchant’s branches', async () => {
  seed({ connected: true });
  tables.integrations!.push(account({}, { id: uuid(98), branch_id: BRANCH_2 }), account({ merchant_id: 'M2' }, { id: uuid(99), branch_id: uuid(9) }));
  tables.branches!.push({ ...tables.branches![0]!, id: uuid(9) });
  await event('catalog.version.updated');
  await event('catalog.version.updated');
  same(jobs().map((j) => [j.integration_id, j.kind, j.status]), [[uuid(98), 'pos_catalog_pull', 'queued'], [ACCOUNT, 'pos_catalog_pull', 'queued']]);
  same(kicks, 2);
  for (const nothing of ['payment.created', 'toString']) await event(nothing);
  await event('catalog.version.updated', {}, { merchant: 'M9' });
  same([jobs().length, kicks], [2, 2]);
});

test('webhook: a dish that ran out goes at once; back on sale is for the pull', async () => {
  seed({ connected: true });
  const count = (id: string, quantity: string, created?: string, location_id = HERE) =>
    event('inventory.count.updated', { inventory_counts: [{ catalog_object_id: id, catalog_object_type: 'ITEM_VARIATION', state: 'IN_STOCK', location_id, quantity }] }, { created });
  await count('V_OTHER', '0');
  await count('V_SOUP', '0', undefined, 'LOC2');
  await count('V_SOUP', '7');
  same([dish('Soup').sold_out_until, queue(), kicks], [null, [], 0]);
  await count('V_SOUP', '0');
  same([Date.parse(dish('Soup').sold_out_until), queue(), kicks, sent.length], [Date.parse(NO_END), [['pos_catalog_pull', 'queued']], 1, 0]);
  await count('V_SOUP', '4');
  same(dish('Soup').sold_out_until !== null, true);
  // An old event, sent again: Square is asked instead.
  await count('V_L', '0', at(-10));
  same([option('Large').is_active, queue().length], [true, 1]);
  await count('V_L', '0');
  same([option('Large').is_active, dish('Curry').sold_out_until], [false, null]);
  // Not with the switch off.
  tables.branches![0]!.settings.pos_integration_enabled = false;
  await count('V_S', '0');
  same(option('Small').is_active, true);
});

test('webhook: access taken away, but not by an old event', async () => {
  seed({ connected: true });
  const revoked = (revoked_at: string) => event('oauth.authorization.revoked', { revocation: { revoked_at, revoker_type: 'MERCHANT' } });
  await revoked(at(-2 * DAY));
  same(integration().config.status, 'active');
  await revoked(at(0));
  await revoked(at(0));
  same([integration().is_active, integration().config.status, integration().last_error, notices()], [false, 'error', 'token_revoked', ['pos_sync_failed']]);
});
