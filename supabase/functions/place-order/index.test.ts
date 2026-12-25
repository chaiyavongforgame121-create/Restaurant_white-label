// The whole handler against a fake Supabase: what v12.4, v12.5 and v12.6 refuse, spend and undo, and that the
// bodies of every older version still go through without a word about meal credit, a company or a courier.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/place-order/index.test.ts
// No network: every request the handler makes is answered by `answer` below.

const SERVICE_KEY = 'service-key';
const BRANCH = '11111111-1111-4111-8111-111111111111';
const PLAIN = '22222222-2222-4222-8222-222222222222'; // $10, the defaults: min 1, no lead time
const TRAY = '33333333-3333-4333-8333-333333333333'; // $20, at least 2, 24 hours ahead
const COMBO = '44444444-4444-4444-8444-444444444444'; // $15, one TRAY in it
const BANQUET = '77777777-7777-4777-8777-777777777778'; // $90, in a Catering-only category
const EGG = '55555555-5555-4555-8555-555555555555'; // $1.50 option of PLAIN, up to 3
const TABLE = '66666666-6666-4666-8666-666666666666';
const [GROUP, ROUND, USER, ANN, BO, CLICK] = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => `${c.repeat(8)}-7777-4777-8777-777777777777`);
const [ACCOUNT, DEPARTMENT, OFFICE] = ['1', '2', '3'].map((c) => `${c.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
const [QUOTE, NEW_QUOTE] = ['8', '9'].map((c) => `${c.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
const HOUR = 3_600_000;

interface Call {
  /** 'POST orders', 'rpc redeem_meal_credit' */
  what: string;
  // deno-lint-ignore no-explicit-any
  body: any;
}
interface World {
  /** meal_credit_available_for's answer. */
  credit: number;
  features: Record<string, boolean>;
  settings: Record<string, unknown>;
  /** The locked round: due in 3 hours, closed a minute ago. */
  round: { service_at: string; cutoff_at: string };
  /** corporate_order_context's answer. */
  company: Record<string, unknown>;
  /** quote_delivery's answer. */
  trip: Record<string, unknown> | null;
  /** The courier_quotes row, whatever id is asked. */
  quote: Record<string, unknown> | null;
  /** courier-quote's answer; null: it cannot be reached. */
  courier: [status: number, body: unknown] | null;
  /** Calls that fail, by name, with the database's message: a code is a refusal (P0001), words are a fault. */
  fails: Record<string, string>;
}
const FEATURES = { card_payment: true, delivery: true, meal_plans: true, group_ordering: true, corporate: true, courier_delivery: true };
const SETTINGS = { meal_plans_enabled: true, corporate_enabled: true, asap_delivery_enabled: true, delivery_fee: 5, service_fee_percent: 3 };

/** $15 of allowance left, no department budget, $100 of credit. */
const COMPANY = {
  account: { id: ACCOUNT, name: 'Acme' }, member: { id: 'member', display_name: 'Ann', role: 'employee' }, department: { id: DEPARTMENT, name: 'Sales', daily_allowance: 15 },
  service_date: '2027-01-05', allowance_left: 15, dept_left: null, credit_left: 100, office: null, timezone: 'UTC',
};

let world: World;
let calls: Call[] = [];

function rows(table: string, select: string): unknown[] {
  // Only the columns asked for, so one the handler forgets is missing here as it would be live.
  const asked = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => select.split(',').some((c) => c.split('(')[0] === k)));
  const dish = { branch_id: BRANCH, image_url: null, is_active: true, stock_quantity: null, track_stock: false, sold_out_until: null, station: null };
  switch (table) {
    case 'branches':
      return [{ id: BRANCH, restaurant_id: 'r1', is_active: true, settings: world.settings, sales_tax_rate: 0.1, geo_lat: null, geo_lng: null, branch_closures: [] }];
    case 'billing_entitlements':
      return [{ restaurant_id: 'r1', plan_code: 'pro', status: 'active', entitled_through: '2999-01-01T00:00:00Z', features: world.features }];
    case 'menu_items':
      return [
        { ...dish, id: PLAIN, name: 'Fried rice', price: 10, min_qty: 1, lead_hours: 0, menu_categories: null },
        { ...dish, id: TRAY, name: 'Pad Thai tray', price: 20, min_qty: 2, lead_hours: 24, menu_categories: { menu_scope: 'both' } },
        { ...dish, id: BANQUET, name: 'Banquet', price: 90, min_qty: 1, lead_hours: 0, menu_categories: { menu_scope: 'catering' } },
      ].map(asked);
    case 'menu_item_modifiers':
      return [{
        menu_item_id: PLAIN, modifier_group_id: 'g1', display_order: 0,
        modifier_groups: {
          id: 'g1', branch_id: BRANCH, name: 'Extras', source_group_id: null, kind: 'choice', selection_type: 'multiple', is_required: false,
          min_select: 0, max_select: 5, free_quantity: 0, display_order: 0, created_at: '2026-01-01T00:00:00Z',
          modifier_options: [{ id: EGG, name: 'Fried egg', price_delta: 1.5, is_active: true, max_quantity: 3, display_order: 0, created_at: '2026-01-01T00:00:00Z', modifier_option_rules: [] }],
        },
      }];
    case 'modifier_options':
      return [{ id: EGG, group_id: 'g1', name: 'Fried egg', price_delta: 1.5, is_active: true, modifier_groups: { branch_id: BRANCH } }];
    case 'combo_sets':
      return [{ id: COMBO, name: 'Party set', total_price: 15, image_url: null, branch_id: BRANCH, is_active: true, archived_at: null, combo_items: [{ menu_item_id: TRAY, quantity: 1, position: 0 }] }];
    case 'customers':
      return [{ id: 'cust', full_name: 'Ann', phone: '6265550100', preferred_language: 'en' }];
    case 'branch_payment_accounts':
      return [{ stripe_account_id: 'acct_123', charges_enabled: true }];
    case 'tables':
      return [{ id: TABLE, branch_id: BRANCH, is_active: true }];
    case 'table_sessions':
      return [{ id: 'sitting', status: 'open' }];
    case 'group_order_rounds':
      return [{ id: ROUND, group_order_id: GROUP, status: 'locked', ...world.round, group_orders: { branch_id: BRANCH, organizer_user_id: USER } }];
    case 'orders':
      return [{ id: 'order', order_number: 'A-2612-0001', customer_id: 'cust' }];
    case 'payments':
      return [{ id: 'payment' }];
    case 'customer_addresses':
      return [{ id: 'saved', address_line1: '2 Oak Ave', address_line2: 'Apt 4', city: 'Alhambra', state: 'CA', postal_code: '91801', lat: 34.12, lng: -118.12 }];
    case 'courier_quotes':
      return world.quote ? [asked(world.quote)] : [];
    default:
      return []; // branch_addons (no row: delivers), staff_members, link_clicks, ...
  }
}

const RPC: Record<string, () => unknown> = {
  check_rate_limit: () => ({ allowed: true }),
  is_branch_open: () => true,
  is_branch_open_for: () => true,
  is_schedule_window_open: () => true,
  staff_can_ring_up: () => true,
  get_effective_prices: () => [],
  next_order_number: () => 'A-2612-0001',
  check_gift_card: () => ({ valid: true, balance: 4 }),
  find_branch_customer_by_phone: () => 'cust',
  meal_credit_available_for: () => world.credit,
  validate_promo_code: () => ({ valid: true, amount_off: 20, promo_id: 'promo' }),
  corporate_order_context: () => world.company,
  corporate_bill_order: () => 'charge',
  quote_delivery: () => world.trip,
};

function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const { pathname: path, searchParams } = new URL(req.url);
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(status === 204 || req.method === 'HEAD' ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  if (path === '/auth/v1/user') return Promise.resolve(reply(200, { id: USER, aud: 'authenticated', email: 'ann@example.com' }));
  if (path === '/functions/v1/courier-quote') {
    return req.json().then((body) => {
      calls.push({ what: 'courier-quote', body: { ...body, key: req.headers.get('authorization') } });
      if (!world.courier) throw new TypeError('connection refused');
      return reply(...world.courier);
    });
  }
  const [, rpc, name] = path.match(/^\/rest\/v1\/(rpc\/)?(.+)$/) ?? [];
  if (!name) throw new Error(`unexpected request ${req.method} ${path}`);
  return req.text().then((text) => {
    const what = rpc ? `rpc ${name}` : `${req.method} ${name}`;
    calls.push({ what, body: text ? JSON.parse(text) : null });
    if (world.fails[what]) return reply(400, { code: world.fails[what].includes(' ') ? 'XX000' : 'P0001', message: world.fails[what], details: null, hint: null });
    if (rpc) return reply(200, RPC[name]?.() ?? null);
    if (req.method === 'DELETE' || req.method === 'PATCH') return reply(204, null);
    const one = (req.headers.get('accept') ?? '').includes('vnd.pgrst.object');
    // A company order's payments go in together, and come back told apart by method.
    const sent = calls.at(-1)!.body;
    const found = name === 'payments' && Array.isArray(sent)
      ? sent.map((r) => ({ id: `${r.method} payment`, method: r.method }))
      : rows(name, searchParams.get('select') ?? '');
    return reply(req.method === 'POST' ? 201 : 200, one ? found[0] : found, { 'content-range': '0-0/1' });
  });
}

let handler: (req: Request) => Promise<Response>;
Object.defineProperty(Deno, 'serve', { value: (h: typeof handler) => void (handler = h) });
globalThis.fetch = answer as typeof fetch;
Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
Deno.env.set('SUPABASE_ANON_KEY', 'anon-key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
await import('./index.ts');

async function place(body: Record<string, unknown>, over: Partial<World> = {}, key = 'diner-jwt') {
  world = { credit: 0, features: FEATURES, settings: SETTINGS, round: { service_at: at(3), cutoff_at: at(-1 / 60) }, company: COMPANY, trip: null, quote: null, courier: null, fails: {}, ...over };
  calls = [];
  const res = await handler(new Request('http://fake.localhost/place-order', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));
  const names = calls.map((c) => c.what);
  return { status: res.status, answer: await res.json(), names, bodyOf: (what: string) => calls.find((c) => c.what === what)?.body };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

const test = (name: string, fn: () => Promise<void>) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const CASH = { branch_id: BRANCH, channel: 'pickup', customer_name: 'Ann', customer_phone: '+16265550100', payment_method: 'cash', items: [{ menu_item_id: PLAIN, quantity: 2 }] };
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const tray = (quantity: number, over: Record<string, unknown> = {}) => ({ ...CASH, items: [{ menu_item_id: TRAY, quantity }], ...over });
/** Nothing was written: no order, no credit spent. */
const nothingWritten = (names: string[], what = '') =>
  same(names.filter((n) => /^(POST|DELETE|PATCH) |reserve|redeem/.test(n)), [], what);

// ---------------------------------------------------------------------------------------------
// Older payloads

const noCompany = (r: Awaited<ReturnType<typeof place>>) =>
  same([...r.names, ...Object.keys(r.bodyOf('POST orders')), ...Object.keys(r.answer)].filter((k) => /corporate|amount_due/.test(k)), []);
const PERSON = (id: string, name: string) => ({ group_participant_id: id, recipient_name: name });
const GROUP_ROUND = {
  ...CASH, source: 'web', group_order_id: GROUP, group_round_id: ROUND, acting_user_id: USER,
  items: [{ menu_item_id: PLAIN, quantity: 1, modifier_selections: [], ...PERSON(ANN, 'Ann') }, { menu_item_id: PLAIN, quantity: 2, modifier_selections: [], ...PERSON(BO, 'Bo') }],
};
const V11 = { ...CASH, payment_method: 'card', tip_amount: 3, items: [{ menu_item_id: PLAIN, quantity: 2, modifier_option_ids: [EGG] }] };
const OLDER: [name: string, body: Record<string, unknown>, total: number, key?: string][] = [
  ['v11 card', V11, 28.99], // 23 food, 2.30 tax, 0.69 card fee, 3 tip
  ['v12.0 selections and a combo, cash', { ...CASH, items: [{ menu_item_id: PLAIN, quantity: 1, modifier_option_ids: [EGG], modifier_selections: [{ option_id: EGG, quantity: 2 }] }], combos: [{ combo_id: COMBO, quantity: 1 }] }, 30.8],
  ['v12.1 language and click', { ...V11, customer_locale: 'th', marketing_click_id: CLICK }, 28.99],
  ['v12.1 with a gift card', { ...CASH, gift_card_code: 'GIFT' }, 18],
  ['a till sale', { ...CASH, source: 'counter', discount_percent: 10 }, 19.8],
  ['v12.2 group round, cash', GROUP_ROUND, 33, SERVICE_KEY],
  ['v12.3 split round, card', { ...GROUP_ROUND, payment_method: 'card', payment_plan: 'split', group_tip_percent: 10 }, 36.9, SERVICE_KEY],
];
for (const [name, body, total, key] of OLDER) {
  test(`older payload: ${name}`, async () => {
    // Credit and a company are there and the features on: an old client's order must still not touch them.
    const r = await place(body, { credit: 50 }, key);
    same([r.status, r.answer.total], [201, total]);
    same(r.names.filter((n) => n.includes('meal_credit')), []);
    same('meal_credit_amount' in r.bodyOf('POST orders'), false);
    noCompany(r);
  });
}
test('older payload: v12.4 meal credit', async () => {
  const r = await place({ ...CASH, use_meal_credit: true, meal_credit_shown: 12.34 }, { credit: 50 });
  same([r.status, r.answer.total, r.bodyOf('POST payments').amount], [201, 9.66, 9.66]);
  noCompany(r);
});

// ---------------------------------------------------------------------------------------------
// Minimum quantity and lead time

test('a diner under the minimum, or inside the lead time, is refused and nothing is written', async () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ['one tray', tray(1, { scheduled_for: at(48) }), { error: 'below_min_qty', item_id: TRAY, min_qty: 2 }],
    ['two trays now', tray(2), { error: 'needs_lead_time', item_id: TRAY, lead_hours: 24 }],
    ['two trays in 23 hours', tray(2, { scheduled_for: at(23) }), { error: 'needs_lead_time', item_id: TRAY, lead_hours: 24 }],
    ['after a dish that is fine', tray(1, { items: [{ menu_item_id: PLAIN, quantity: 1 }, { menu_item_id: TRAY, quantity: 1 }] }), { error: 'below_min_qty', item_id: TRAY, min_qty: 2 }],
    // The minimum is each line's: a note makes two lines of the same dish.
    ['one and one, noted', tray(1, { scheduled_for: at(48), items: [{ menu_item_id: TRAY, quantity: 1 }, { menu_item_id: TRAY, quantity: 1, notes: 'no nuts' }] }), { error: 'below_min_qty', item_id: TRAY, min_qty: 2 }],
  ];
  for (const [what, body, refusal] of cases) {
    const r = await place(body);
    same([r.status, r.answer], [409, refusal], what);
    nothingWritten(r.names, what);
  }
});

test('the minimum booked far enough ahead goes through, equal lines counted together', async () => {
  same((await place(tray(2, { scheduled_for: at(25) }))).status, 201);
  same((await place(tray(1, { scheduled_for: at(25), items: [{ menu_item_id: TRAY, quantity: 1 }, { menu_item_id: TRAY, quantity: 1 }] }))).status, 201);
});

test("a group round is a diner's order: each person's line is held to the dish, at the round's time", async () => {
  const round = (ann: number, bo: number) => ({
    ...GROUP_ROUND, items: [{ menu_item_id: TRAY, quantity: ann, ...PERSON(ANN, 'Ann') }, { menu_item_id: TRAY, quantity: bo, ...PERSON(BO, 'Bo') }],
  });
  // Three trays in all, but Ann's own line is one. The round is for 3 hours from now.
  for (const [body, refusal] of [
    [round(1, 2), { error: 'below_min_qty', item_id: TRAY, min_qty: 2 }],
    [round(2, 2), { error: 'needs_lead_time', item_id: TRAY, lead_hours: 24 }],
  ] as const) {
    const r = await place(body, {}, SERVICE_KEY);
    same([r.status, r.answer], [409, refusal]);
    nothingWritten(r.names);
  }
});

test('a group dish with a lead time goes through when the cutoff left exactly that long, however late the round is sent', async () => {
  const body = { ...GROUP_ROUND, items: [{ menu_item_id: TRAY, quantity: 2, ...PERSON(ANN, 'Ann') }] };
  // Sent 20 minutes after the cutoff: 23 h 40 min are left on the clock, 24 h were left at the cutoff.
  same((await place(body, { round: { service_at: at(24 - 1 / 3), cutoff_at: at(-1 / 3) } }, SERVICE_KEY)).status, 201);
  const short = await place(body, { round: { service_at: at(23.5 - 1 / 3), cutoff_at: at(-1 / 3) } }, SERVICE_KEY);
  same([short.status, short.answer], [409, { error: 'needs_lead_time', item_id: TRAY, lead_hours: 24 }]);
});

test('a Catering-only dish is refused as an unavailable one, except to staff', async () => {
  const items = [{ menu_item_id: PLAIN, quantity: 1 }, { menu_item_id: BANQUET, quantity: 1 }];
  const refusal = { error: 'item_inactive', item_id: BANQUET, reason: 'catering_only' };
  const web = await place({ ...CASH, items });
  same([web.status, web.answer], [400, refusal]);
  nothingWritten(web.names);
  const group = await place({ ...GROUP_ROUND, items: [{ menu_item_id: BANQUET, quantity: 1, ...PERSON(ANN, 'Ann') }] }, {}, SERVICE_KEY);
  same([group.status, group.answer], [400, refusal]);
  for (const source of ['counter', 'pos']) same((await place({ ...CASH, source, items })).status, 201, source);
});

test('staff sell any quantity now, and a combo is not held to its dishes', async () => {
  for (const source of ['counter', 'pos']) same((await place(tray(1, { source }))).status, 201, source);
  same((await place({ ...CASH, items: [], combos: [{ combo_id: COMBO, quantity: 1 }] })).status, 201);
});

// ---------------------------------------------------------------------------------------------
// Meal credit. CASH is 20.00 of food and 2.00 tax.

test('part of the bill: the rest is one payment, and the ledger takes the credit once the order exists', async () => {
  const r = await place({ ...CASH, use_meal_credit: true }, { credit: 12.34 });
  same([r.status, r.answer.total], [201, 9.66]);
  same([r.bodyOf('POST orders').meal_credit_amount, r.bodyOf('POST orders').total, r.bodyOf('POST payments').amount], [12.34, 9.66, 9.66]);
  same(r.bodyOf('rpc redeem_meal_credit'), { p_order_id: 'order', p_customer_id: 'cust', p_amount: 12.34 });
  same(r.names.indexOf('POST orders') < r.names.indexOf('rpc redeem_meal_credit') && r.names.indexOf('rpc redeem_meal_credit') < r.names.indexOf('POST order_items'), true);
});

test('all of the bill: no payment row, and the order waits for nothing', async () => {
  for (const payment_method of ['cash', 'card']) {
    const r = await place({ ...CASH, payment_method, use_meal_credit: true }, { credit: 100, settings: { ...SETTINGS, service_fee_percent: 0 } });
    same([r.status, r.answer.total, r.answer.payment_id, r.bodyOf('POST orders').meal_credit_amount], [201, 0, null, 22], payment_method);
    same([r.names.includes('POST payments'), r.bodyOf('POST orders').awaiting_payment], [false, false], payment_method);
  }
});

test('the tip and the card fee stay to pay; the gift card goes first; the delivery is covered', async () => {
  const card = await place({ ...CASH, payment_method: 'card', tip_amount: 3, use_meal_credit: true }, { credit: 100 });
  same([card.answer.total, card.bodyOf('POST orders').meal_credit_amount, card.bodyOf('POST payments').amount], [3.6, 22, 3.6]);
  const gift = await place({ ...CASH, gift_card_code: 'GIFT', use_meal_credit: true }, { credit: 100 });
  same([gift.answer.total, gift.bodyOf('POST orders').meal_credit_amount], [0, 18]);
  same(gift.names.indexOf('rpc reserve_order_credits') < gift.names.indexOf('rpc redeem_meal_credit'), true);
  const address = { line1: '1 Main St', dropoff_pref: 'hand_to_me' };
  const delivery = await place({ ...CASH, channel: 'delivery', delivery_address: address, use_meal_credit: true }, { credit: 100 });
  same([delivery.answer.total, delivery.bodyOf('POST orders').meal_credit_amount], [0, 27]);
});

test('credit spent by another checkout in between: the order is undone, the gift card given back', async () => {
  const r = await place({ ...CASH, gift_card_code: 'GIFT', use_meal_credit: true }, { credit: 100, fails: { 'rpc redeem_meal_credit': 'meal_credit_changed' } });
  same([r.status, r.answer], [409, { error: 'meal_credit_changed', hint: 'stale_client_refresh_required' }]);
  same(r.names.slice(r.names.indexOf('rpc redeem_meal_credit')), ['rpc redeem_meal_credit', 'rpc release_order_credits', 'DELETE orders']);
});

test('any other failure undoes the order too', async () => {
  const lost = await place({ ...CASH, use_meal_credit: true }, { credit: 100, fails: { 'rpc redeem_meal_credit': 'connection lost' } });
  same([lost.status, lost.answer.error], [500, 'credit_reservation_failed']);
  same(lost.names.slice(-2), ['rpc redeem_meal_credit', 'DELETE orders']);
  const lines = await place({ ...CASH, use_meal_credit: true }, { credit: 100, fails: { 'POST order_items': 'broken' } });
  same([lines.status, lines.answer.error], [500, 'order_items_insert_failed']);
  same(lines.names.slice(-2), ['POST order_items', 'DELETE orders']);
  const read = await place({ ...CASH, use_meal_credit: true }, { credit: 100, fails: { 'rpc meal_credit_available_for': 'broken' } });
  same([read.status, read.answer.error], [500, 'meal_credit_lookup_failed']);
  nothingWritten(read.names);
});

test('no credit this order can use is refused, never charged in full; it is read only for a diner with the feature', async () => {
  const cases: [string, Record<string, unknown>, Partial<World>, boolean][] = [
    ['none left', {}, { credit: 0 }, true],
    ['the restaurant lacks the feature', {}, { features: { ...FEATURES, meal_plans: false } }, false],
    ['the branch switch is off', {}, { settings: { ...SETTINGS, meal_plans_enabled: false } }, false],
    ["a till sale under a regular's number", { source: 'counter', customer_lookup_phone: '+16265550100' }, {}, false],
    ["a table's round", { channel: 'dine_in', table_id: TABLE }, {}, false],
  ];
  for (const [what, body, over, read] of cases) {
    const r = await place({ ...CASH, ...body, use_meal_credit: true }, { credit: 100, ...over });
    same([r.status, r.answer.error, r.names.includes('rpc meal_credit_available_for')], [409, 'meal_credit_changed', read], what);
    nothingWritten(r.names, what);
  }
});

test('the credit shown on the screen: never more is taken, and less is refused, whatever the payment', async () => {
  const card = { payment_method: 'card' };
  // [what, the rest of the body, credit now, credit shown, credit taken (null: refused), total]
  const cases: [string, Record<string, unknown>, number, number, number | null, number?][] = [
    ['the same', {}, 12.34, 12.34, 12.34, 9.66],
    ['a cent less', {}, 12.33, 12.34, null],
    ['a cent less, by card', card, 12.33, 12.34, null],
    ['none left, by card', card, 0, 12.34, null],
    ['more than shown', {}, 50, 12.34, 12.34, 9.66],
    ['all of the bill, and more left', {}, 50, 22, 22, 0],
    // The dish got cheaper since the screen loaded: the credit still covers it all, so the total is
    // not above the screen's.
    ['a smaller bill than the screen had', {}, 50, 30, 22, 0],
  ];
  for (const [what, body, credit, meal_credit_shown, taken, total] of cases) {
    const r = await place({ ...CASH, ...body, use_meal_credit: true, meal_credit_shown }, { credit });
    if (taken === null) {
      same([r.status, r.answer], [409, { error: 'meal_credit_changed', hint: 'stale_client_refresh_required' }], what);
      nothingWritten(r.names, what);
    } else {
      same([r.status, r.answer.total, r.bodyOf('POST orders').meal_credit_amount, r.bodyOf('rpc redeem_meal_credit').p_amount], [201, total, taken, taken], what);
    }
  }
  for (const meal_credit_shown of ['12.34', -1, {}]) {
    const r = await place({ ...CASH, use_meal_credit: true, meal_credit_shown }, { credit: 50 });
    same([r.status, r.answer], [400, { error: 'invalid_meal_credit_shown' }], String(meal_credit_shown));
    nothingWritten(r.names);
  }
});

test('only true asks for it, and a group order never may', async () => {
  for (const use_meal_credit of [false, null, 'true', 1]) {
    const r = await place({ ...CASH, use_meal_credit }, { credit: 100 });
    same([r.status, r.answer.total, r.names.some((n) => n.includes('meal_credit'))], [201, 22, false], String(use_meal_credit));
  }
  for (const [field, value] of [['use_meal_credit', true], ['meal_credit_shown', 5]] as const) {
    const r = await place({ ...GROUP_ROUND, [field]: value }, { credit: 100 }, SERVICE_KEY);
    same([r.status, r.answer], [400, { error: 'group_field_refused', field }]);
  }
});

// ---------------------------------------------------------------------------------------------
// Billed to a company (v12.5). CASH is 22.00 with its tax; the card fee would be 0.60.

const BILLED = { ...CASH, payment_method: 'card', corporate: { account_id: ACCOUNT } };
const company = (over: Record<string, unknown>) => ({ company: { ...COMPANY, ...over } });

test('the company pays up to the allowance, the card the rest: one statement, no card fee', async () => {
  const r = await place({ ...BILLED, corporate: { account_id: ACCOUNT, department_id: DEPARTMENT } });
  same([r.status, r.answer.total, r.answer.corporate_amount, r.answer.amount_due, r.answer.payment_id], [201, 22, 15, 7, 'card payment']);
  const order = r.bodyOf('POST orders');
  same([order.total, order.service_fee, order.corporate_account_id, order.corporate_amount, order.awaiting_payment], [22, 0, ACCOUNT, 15, true]);
  const { p_service_at: _, ...asked } = r.bodyOf('rpc corporate_order_context');
  same(asked, { p_user_id: USER, p_branch_id: BRANCH, p_account_id: ACCOUNT, p_kind: 'order', p_department_id: DEPARTMENT, p_office_id: null });
  same(r.bodyOf('rpc corporate_bill_order'), {
    p_order_id: 'order',
    p_ctx: { kind: 'order', account_id: ACCOUNT, branch_id: BRANCH, department_id: DEPARTMENT, member_id: 'member', office_id: null, amount: 15, service_date: '2027-01-05' },
  });
  const [card, invoice] = r.bodyOf('POST payments');
  same(card, { order_id: 'order', branch_id: BRANCH, amount: 7, method: 'card', status: 'pending', gateway: 'stripe', gateway_metadata: { pending: true, stripe_account: 'acct_123' } });
  same({ ...invoice, paid_at: typeof invoice.paid_at }, {
    order_id: 'order', branch_id: BRANCH, amount: 15, method: 'invoice', status: 'completed', paid_at: 'string', gateway: null,
    gateway_metadata: { corporate_account_id: ACCOUNT, charge_id: 'charge' },
  });
  same(r.names.filter((n) => /^POST|bill_order/.test(n)), ['POST orders', 'rpc corporate_bill_order', 'POST order_items', 'POST payments']);
});

test('all of it on the company: no payment method is asked, nothing waits', async () => {
  // A branch that takes neither card nor cash for now, and has no transfer QR.
  const over = { ...company({ allowance_left: 22 }), features: { ...FEATURES, card_payment: false }, settings: { ...SETTINGS, payment_methods: { asap: { card: false, cash: false } } } };
  for (const payment_method of ['card', 'cash', 'transfer']) {
    const r = await place({ ...BILLED, payment_method }, over);
    same([r.status, r.answer.total, r.answer.corporate_amount, r.answer.amount_due, r.answer.payment_id], [201, 22, 22, 0, null], payment_method);
    same([r.bodyOf('POST orders').awaiting_payment, r.bodyOf('POST payments').map((p: { method: string; amount: number }) => [p.method, p.amount])], [false, [['invoice', 22]]], payment_method);
    same(r.names.includes('GET branch_payment_accounts'), false, payment_method);
  }
});

test('a card part is never under 50 cents', async () => {
  const r = await place(BILLED, company({ allowance_left: 21.8 }));
  same([r.answer.corporate_amount, r.answer.amount_due], [21.5, 0.5]);
});

test('a free order bills nobody', async () => {
  const r = await place({ ...BILLED, promo_code: 'SAVE' });
  same([r.status, r.answer.total, r.answer.corporate_amount, r.answer.amount_due], [201, 0, 0, 0]);
  same(['corporate_account_id' in r.bodyOf('POST orders'), r.names.includes('rpc corporate_bill_order'), r.names.includes('POST payments')], [false, false, false]);
});

test('what is refused before anything is written', async () => {
  const cases: [string, Record<string, unknown>, Partial<World>, number, Record<string, unknown>][] = [
    ['no allowance left', {}, company({ allowance_left: 0 }), 409, { error: 'corporate_nothing_left', limited_by: 'allowance' }],
    ['no department budget left', {}, company({ dept_left: 0 }), 409, { error: 'corporate_nothing_left', limited_by: 'department' }],
    ['no credit left', {}, company({ credit_left: 0 }), 409, { error: 'corporate_nothing_left', limited_by: 'credit' }],
    ['the rest in cash', { payment_method: 'cash' }, {}, 409, { error: 'corporate_overage_card_only' }],
    ['the rest by transfer', { payment_method: 'transfer' }, {}, 409, { error: 'corporate_overage_card_only' }],
    ['the rest by card, not in the package', {}, { features: { ...FEATURES, card_payment: false } }, 403, { error: 'feature_not_entitled', feature: 'card_payment' }],
    ['the rest by card, switched off', {}, { settings: { ...SETTINGS, payment_methods: { asap: { card: false } } } }, 400, { error: 'payment_method_not_accepted' }],
    ['not a member', {}, { company: { error: 'corporate_not_member' } }, 403, { error: 'corporate_not_member' }],
    ['the wrong role', {}, { company: { error: 'corporate_role' } }, 403, { error: 'corporate_role' }],
    ['a company on hold', {}, { company: { error: 'account_blocked' } }, 409, { error: 'account_blocked' }],
    ['the restaurant lacks the feature', {}, { features: { ...FEATURES, corporate: false } }, 403, { error: 'feature_not_entitled', feature: 'corporate' }],
    ['the branch switch is off', {}, { settings: { ...SETTINGS, corporate_enabled: false } }, 403, { error: 'feature_not_entitled', feature: 'corporate' }],
    ['the limits cannot be read', {}, { fails: { 'rpc corporate_order_context': 'connection lost' } }, 500, { error: 'corporate_lookup_failed', detail: 'connection lost' }],
  ];
  for (const [what, body, over, status, refusal] of cases) {
    const r = await place({ ...BILLED, ...body }, over);
    same([r.status, r.answer], [status, refusal], what);
    nothingWritten(r.names, what);
  }
  const signedOut = await place(BILLED, {}, '');
  same([signedOut.status, signedOut.answer], [401, { error: 'corporate_sign_in_required' }]);
  nothingWritten(signedOut.names);
  // Which fields: CORPORATE_PLAN_CASES in ../_shared/order-pricing.cases.ts. Refused before any read.
  const field = await place({ ...BILLED, gift_card_code: 'GIFT' });
  same([field.status, field.answer, field.names], [400, { error: 'corporate_field_refused', field: 'gift_card_code' }, []]);
});

test("an office is delivered to at its own address, drop point and times, whatever the body's address", async () => {
  const office = { id: OFFICE, name: 'HQ', address: { line1: '9 Market St', city: 'Alhambra', lat: 34.1, lng: -118.1 }, drop_point: 'Lobby desk', drop_times: {} };
  const corporate = { account_id: ACCOUNT, office_id: OFFICE };
  const over = (o: Record<string, unknown> = {}) => company({ allowance_left: 100, office: { ...office, ...o } });
  const body = { ...BILLED, channel: 'delivery', corporate, saved_address_id: PLAIN, delivery_address: { line1: '1 Home St', notes: ' Ask for Ann ', gate_code: '99' } };
  const r = await place(body, over());
  same([r.status, r.answer.total, r.names.includes('GET customer_addresses')], [201, 27, false]);
  same(r.bodyOf('POST orders').delivery_address, { ...office.address, notes: 'Ask for Ann', dropoff_pref: 'other', dropoff_other: 'Lobby desk' });
  same(r.bodyOf('rpc quote_delivery'), { p_branch_id: BRANCH, p_lat: 34.1, p_lng: -118.1 });
  same(r.bodyOf('rpc corporate_bill_order').p_ctx.office_id, OFFICE);
  // The body may name the office alone, and an office without a drop point hands it over.
  const bare = await place({ ...BILLED, channel: 'delivery', corporate }, over({ drop_point: null }));
  same([bare.status, bare.bodyOf('POST orders').delivery_address], [201, { ...office.address, dropoff_pref: 'hand_to_me' }]);

  const slot = new Date(Date.now() + 25 * HOUR);
  slot.setUTCSeconds(0, 0);
  const drop_times = { [slot.getUTCDay() || 7]: [slot.toISOString().slice(11, 16)] };
  same((await place({ ...body, scheduled_for: slot.toISOString() }, over({ drop_times }))).status, 201);
  for (const scheduled_for of [new Date(slot.getTime() + 60_000).toISOString(), undefined]) {
    const late = await place({ ...body, scheduled_for }, over({ drop_times }));
    same([late.status, late.answer], [409, { error: 'office_time_invalid' }], scheduled_for);
    nothingWritten(late.names);
  }
});

test('the budget spent by another order in between: the order is undone, the promo given back', async () => {
  const promo = { promo_code: 'SAVE', items: [{ menu_item_id: PLAIN, quantity: 4 }] };
  const r = await place({ ...BILLED, ...promo }, { fails: { 'rpc corporate_bill_order': 'corporate_allowance' } });
  same([r.status, r.answer], [409, { error: 'corporate_budget_changed', reason: 'corporate_allowance' }]);
  same(r.names.slice(-4), ['rpc reserve_order_credits', 'rpc corporate_bill_order', 'rpc release_order_credits', 'DELETE orders']);
  const lost = await place(BILLED, { fails: { 'rpc corporate_bill_order': 'connection lost' } });
  same([lost.status, lost.answer.error, lost.names.slice(-2)], [500, 'corporate_bill_failed', ['rpc corporate_bill_order', 'DELETE orders']]);
});

test('lines or payments that cannot be written: the order goes, or is cancelled, and its charge with it', async () => {
  const lines = await place(BILLED, { fails: { 'POST order_items': 'broken' } });
  same([lines.status, lines.names.slice(-2)], [500, ['POST order_items', 'DELETE orders']]);
  for (const allowance_left of [15, 22]) {
    const r = await place(BILLED, { ...company({ allowance_left }), fails: { 'POST payments': 'broken' } });
    same([r.status, r.answer, r.names.slice(-2)], [500, { error: 'payment_insert_failed' }, ['POST payments', 'PATCH orders']], String(allowance_left));
    same(r.bodyOf('PATCH orders').status, 'cancelled');
  }
});

test('a group order is on the company whole, or refused', async () => {
  const body = { ...GROUP_ROUND, corporate: { account_id: ACCOUNT, department_id: DEPARTMENT, kind: 'group' } };
  const limits = { allowance_left: null, dept_left: 33 };
  const r = await place(body, { ...company(limits), settings: { ...SETTINGS, payment_methods: { scheduled: { cash: false } } } }, SERVICE_KEY);
  same([r.status, r.answer.total, r.answer.corporate_amount, r.answer.amount_due], [201, 33, 33, 0]);
  same([r.bodyOf('rpc corporate_order_context').p_kind, r.bodyOf('rpc corporate_order_context').p_user_id, r.bodyOf('rpc corporate_bill_order').p_ctx.kind], ['group', USER, 'group']);
  same(r.bodyOf('POST payments').map((p: { method: string; amount: number }) => [p.method, p.amount]), [['invoice', 33]]);
  for (const [over, error] of [[{ dept_left: 32.99 }, 'corporate_department_budget'], [{ credit_left: 32.99 }, 'corporate_credit_limit']] as const) {
    const no = await place(body, company({ ...limits, ...over }), SERVICE_KEY);
    same([no.status, no.answer], [409, { error }]);
    nothingWritten(no.names);
  }
});

// ---------------------------------------------------------------------------------------------
// Outside couriers only (v12.6). COURIER is 22.60 with its tax and card fee, plus the delivery.

const COURIER_ONLY = { ...SETTINGS, courier_mode: 'courier_only' };
const HOME = { line1: ' 1 Main  St', city: 'Alhambra', state: 'CA', postal_code: '91801', lat: 34.1, lng: -118.1, dropoff_pref: 'hand_to_me' };
const TRIP = { deliverable: true, distance_km: 3, fee: 5, eta_min: 40, surge: 1.5 };
const COURIER = { ...CASH, channel: 'delivery', payment_method: 'card', delivery_address: HOME, courier_quote_id: QUOTE, courier_fee_shown: 8.4 };
/** Asked a minute ago, for now: the food is ready 15 minutes after an order. */
const seen = (over: Record<string, unknown> = {}) => ({
  id: QUOTE, branch_id: BRANCH, dropoff_key: '34.1000,-118.1000,1 main st', pickup_at: at(14 / 60), customer_fee_cents: 840, eta_min: 28, expires_at: at(9 / 60), ...over,
});
const quoted = (delivery_fee: number): [number, unknown] => [200, { courier_quote_id: NEW_QUOTE, provider: 'uber_direct', delivery_fee, eta_min: 31, expires_at: at(1 / 6) }];
const courier = (over: Partial<World> = {}): Partial<World> => ({ settings: COURIER_ONLY, trip: TRIP, quote: seen(), ...over });
const asksCourier = (names: string[]) => names.filter((n) => /courier/.test(n));

test('no courier is read, asked or written anywhere else, whatever version sent the order', async () => {
  const older: [string, Record<string, unknown>, number, string?][] = [
    ...OLDER.map(([name, body, total, key]) => [name, body, total, key] as [string, Record<string, unknown>, number, string?]),
    ...OLDER.filter(([, body]) => body.source !== 'counter').map(([name, body, total, key]) =>
      [`${name}, delivered`, { ...body, channel: 'delivery', delivery_address: HOME }, r2(total + 5), key] as [string, Record<string, unknown>, number, string?]),
    // A checkout that kept a quote from before the branch changed its mode.
    ['v12.6 with a quote', COURIER, 27.6],
  ];
  const branches: [string, Partial<World>][] = [
    ...[undefined, 'off', 'own_first', 'manual', 'nonsense'].map((courier_mode) => [`mode ${courier_mode}`, courier({ settings: { ...SETTINGS, courier_mode } })] as [string, Partial<World>]),
    ['courier_only without the feature', courier({ features: { ...FEATURES, courier_delivery: false } })],
  ];
  for (const [mode, over] of branches) {
    for (const [name, body, total, key] of older) {
      const r = await place(body, over, key);
      same([r.status, r.answer.total, asksCourier(r.names)], [201, total, []], `${mode}: ${name}`);
      const delivery = r.bodyOf('POST deliveries');
      same(delivery && [delivery.delivery_fee, delivery.surge_multiplier, 'courier_quote_id' in delivery], body.channel === 'delivery' ? [5, 1.5, false] : undefined, `${mode}: ${name}`);
    }
  }
  // Nor at a courier_only branch, for an order nobody delivers.
  for (const [name, body, total, key] of OLDER) {
    const r = await place(body, courier(), key);
    same([r.status, r.answer.total, asksCourier(r.names)], [201, total, []], name);
  }
});

test("the quote on screen is charged as it is: one read, and no question to a courier", async () => {
  const r = await place(COURIER, courier());
  same([r.status, r.answer.total, r.answer.eta_min, asksCourier(r.names)], [201, 31, 28, ['GET courier_quotes']]);
  same([r.bodyOf('POST orders').delivery_fee, r.bodyOf('POST payments').amount], [8.4, 31]);
  const { delivery_fee, estimated_duration_min, courier_quote_id, distance_km, surge_multiplier } = r.bodyOf('POST deliveries');
  same([delivery_fee, estimated_duration_min, courier_quote_id, distance_km, surge_multiplier], [8.4, 28, QUOTE, 3, undefined]);
  // Booked for later, at the hour the quote is for.
  const later = at(3);
  same((await place({ ...COURIER, scheduled_for: later }, courier({ quote: seen({ pickup_at: later }) }))).answer.total, 31);
});

test('a quote that does not hold is asked again, as the order stands, and the diner pays no more than a dollar over what they saw unasked', async () => {
  const later = at(3);
  const ask = { branch_id: BRANCH, lat: 34.1, lng: -118.1, address_line: ' 1 Main  St', city: 'Alhambra', state: 'CA', postal_code: '91801' };
  const stale: [string, Record<string, unknown>, Partial<World>][] = [
    ['less than a minute left', {}, { quote: seen({ expires_at: at(59 / 3600) }) }],
    ['another address', {}, { quote: seen({ dropoff_key: '34.1000,-118.1000,2 main st' }) }],
    ['another branch', {}, { quote: seen({ branch_id: PLAIN }) }],
    ['purged', {}, { quote: null }],
    ['not an id', { courier_quote_id: 'x' }, {}],
    ['unreadable', {}, { fails: { 'GET courier_quotes': 'connection lost' } }],
    ['a price for now, an order for later', { scheduled_for: later }, {}],
    ['a price for later, an order for now', {}, { quote: seen({ pickup_at: later }) }],
  ];
  for (const [what, body, over] of stale) {
    const r = await place({ ...COURIER, ...body }, courier({ courier: quoted(8.4), ...over }));
    same([r.status, r.answer.total, r.answer.eta_min, r.bodyOf('POST deliveries').courier_quote_id], [201, 31, 31, NEW_QUOTE], what);
    same(r.bodyOf('courier-quote'), { ...ask, ...(body.scheduled_for ? { scheduled_for: later } : {}), key: `Bearer ${SERVICE_KEY}` }, what);
  }
  // [now, shown, charged (null: asked)]
  for (const [now, shown, charged] of [[8.4, 8.4, 8.4], [6, 8.4, 6], [9.4, 8.4, 8.4], [9.41, 8.4, null], [8.4, undefined, null], [8.4, '8.4', null], [8.4, -1, null], [0, 0, 0]] as const) {
    const r = await place({ ...COURIER, courier_fee_shown: shown }, courier({ quote: null, courier: quoted(now) }));
    if (charged === null) {
      same([r.status, r.answer], [409, { error: 'courier_price_changed', delivery_fee: now, courier_quote_id: NEW_QUOTE, eta_min: 31 }], `${now} for ${shown}`);
      nothingWritten(r.names);
    } else {
      same([r.status, r.bodyOf('POST orders').delivery_fee, r.answer.total], [201, charged, r2(22.6 + charged)], `${now} for ${shown}`);
    }
  }
});

test('what a courier_only delivery is refused, before anything is written', async () => {
  const refresh = { hint: 'stale_client_refresh_required' };
  const older = { courier_quote_id: undefined, courier_fee_shown: undefined };
  const { lat: _lat, lng: _lng, ...noPin } = HOME;
  const cases: [string, Record<string, unknown>, Partial<World>, number, Record<string, unknown>][] = [
    ['cash', { payment_method: 'cash' }, {}, 400, { error: 'courier_needs_card' }],
    ['transfer', { payment_method: 'transfer' }, { settings: { ...COURIER_ONLY, qr_transfer: { image_url: 'x' } } }, 400, { error: 'courier_needs_card' }],
    ['no phone to call', { customer_phone: '+10000000000' }, {}, 400, { error: 'courier_needs_phone' }],
    ['no map pin', { delivery_address: noPin }, {}, 409, { error: 'courier_unavailable' }],
    ['outside the radius', {}, { trip: { deliverable: false, reason: 'out_of_range', distance_km: 30, radius_km: 8 } }, 409, { error: 'delivery_out_of_range', distance_km: 30, radius_km: 8 }],
    ['no courier goes there', {}, { quote: null, courier: [409, { error: 'courier_unavailable' }] }, 409, { error: 'courier_unavailable' }],
    ['courier-quote fails', {}, { quote: null, courier: [500, { error: 'internal' }] }, 409, { error: 'courier_unavailable' }],
    ['courier-quote is down', {}, { quote: null, courier: null }, 409, { error: 'courier_unavailable' }],
    // An installed checkout that knows none of these codes: it is told to refresh.
    ['an older checkout', older, { courier: quoted(8.4) }, 409, { error: 'courier_price_changed', delivery_fee: 8.4, courier_quote_id: NEW_QUOTE, eta_min: 31, ...refresh }],
    ['an older checkout, cash', { ...older, payment_method: 'cash' }, {}, 400, { error: 'courier_needs_card', ...refresh }],
  ];
  for (const [what, body, over, status, refusal] of cases) {
    const r = await place({ ...COURIER, ...body }, courier(over));
    same([r.status, r.answer], [status, refusal], what);
    nothingWritten(r.names, what);
  }
});

test("a till's delivery and a group's keep the branch's own fee, however they pay", async () => {
  for (const payment_method of ['cash', 'card']) {
    const till = await place({ ...COURIER, payment_method, source: 'counter' }, courier());
    same([till.status, till.bodyOf('POST deliveries').delivery_fee, asksCourier(till.names)], [201, 5, []], payment_method);
  }
  for (const pay of [{}, { payment_method: 'card', payment_plan: 'split', group_tip_percent: 10 }]) {
    const round = await place({ ...GROUP_ROUND, channel: 'delivery', delivery_address: HOME, ...pay }, courier(), SERVICE_KEY);
    same([round.status, round.bodyOf('POST deliveries').delivery_fee, asksCourier(round.names)], [201, 5, []], JSON.stringify(pay));
  }
});

test("a company pays the courier's price too, and only the diner's part must be by card", async () => {
  const body = { ...COURIER, payment_method: 'cash', corporate: { account_id: ACCOUNT } };
  const whole = await place(body, courier(company({ allowance_left: 100 })));
  same([whole.status, whole.answer.total, whole.answer.corporate_amount, whole.bodyOf('POST deliveries').courier_quote_id], [201, 30.4, 30.4, QUOTE]);
  const part = await place(body, courier());
  same([part.status, part.answer], [409, { error: 'corporate_overage_card_only' }]);
  nothingWritten(part.names);
});

test('a saved address and a company office are priced where they are, not where the page says', async () => {
  const office = { id: OFFICE, address: { line1: '5 Office Rd', city: 'Alhambra', state: 'CA', postal_code: '91801', lat: 34.11, lng: -118.11 }, drop_point: 'Lobby', drop_times: {} };
  const cases: [string, Record<string, unknown>, Partial<World>, string, Record<string, unknown>][] = [
    ['saved address', { saved_address_id: 'saved' }, {}, '34.1200,-118.1200,2 oak ave', { lat: 34.12, lng: -118.12, address_line: '2 Oak Ave' }],
    ['office', { corporate: { account_id: ACCOUNT, office_id: OFFICE } }, company({ office }), '34.1100,-118.1100,5 office rd', { lat: 34.11, lng: -118.11, address_line: '5 Office Rd' }],
  ];
  for (const [what, body, over, dropoff_key, trip] of cases) {
    const good = await place({ ...COURIER, ...body }, courier({ ...over, quote: seen({ dropoff_key }) }));
    same([good.status, good.bodyOf('POST deliveries').delivery_fee, asksCourier(good.names)], [201, 8.4, ['GET courier_quotes']], what);
    // The quote for HOME, the address in the body, is not this trip's.
    const other = await place({ ...COURIER, ...body }, courier({ ...over, courier: quoted(12) }));
    same([other.status, other.answer.error, other.answer.delivery_fee], [409, 'courier_price_changed', 12], what);
    const { lat, lng, address_line } = other.bodyOf('courier-quote');
    same({ lat, lng, address_line }, trip, what);
  }
});

test('a code for free delivery frees the courier too, and its quote is still the one to book', async () => {
  const before = RPC.validate_promo_code!;
  RPC.validate_promo_code = () => ({ valid: true, amount_off: 0, free_delivery: true, promo_id: 'promo' });
  try {
    const r = await place({ ...COURIER, promo_code: 'FREE' }, courier());
    same([r.status, r.answer.total, r.bodyOf('POST deliveries').delivery_fee, r.bodyOf('POST deliveries').courier_quote_id], [201, 22.6, 0, QUOTE]);
  } finally {
    RPC.validate_promo_code = before;
  }
});
