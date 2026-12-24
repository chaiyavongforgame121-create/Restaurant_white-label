// The whole handler against a fake Supabase: what v12.4 refuses, spends and undoes, and that the bodies of
// every older version still go through without a word about meal credit.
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
  /** Calls that fail, by name, with the database's message. */
  fails: Record<string, string>;
}
const FEATURES = { card_payment: true, delivery: true, meal_plans: true, group_ordering: true };
const SETTINGS = { meal_plans_enabled: true, asap_delivery_enabled: true, delivery_fee: 5, service_fee_percent: 3 };

let world: World;
let calls: Call[] = [];

function rows(table: string, select: string): unknown[] {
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
        // Only the columns asked for, so one the handler forgets is missing here as it would be live.
      ].map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => select.split(',').some((c) => c.split('(')[0] === k))));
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
};

function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const { pathname: path, searchParams } = new URL(req.url);
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(status === 204 || req.method === 'HEAD' ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  if (path === '/auth/v1/user') return Promise.resolve(reply(200, { id: USER, aud: 'authenticated', email: 'ann@example.com' }));
  const [, rpc, name] = path.match(/^\/rest\/v1\/(rpc\/)?(.+)$/) ?? [];
  if (!name) throw new Error(`unexpected request ${req.method} ${path}`);
  return req.text().then((text) => {
    const what = rpc ? `rpc ${name}` : `${req.method} ${name}`;
    calls.push({ what, body: text ? JSON.parse(text) : null });
    if (world.fails[what]) return reply(400, { code: 'P0001', message: world.fails[what], details: null, hint: null });
    if (rpc) return reply(200, RPC[name]?.() ?? null);
    if (req.method === 'DELETE' || req.method === 'PATCH') return reply(204, null);
    const one = (req.headers.get('accept') ?? '').includes('vnd.pgrst.object');
    const found = rows(name, searchParams.get('select') ?? '');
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
  world = { credit: 0, features: FEATURES, settings: SETTINGS, round: { service_at: at(3), cutoff_at: at(-1 / 60) }, fails: {}, ...over };
  calls = [];
  const res = await handler(new Request('http://fake.localhost/place-order', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));
  const names = calls.map((c) => c.what);
  return { status: res.status, answer: await res.json(), names, bodyOf: (what: string) => calls.find((c) => c.what === what)?.body };
}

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
    // Credit is there and the feature on: an old client's order must still not touch it.
    const r = await place(body, { credit: 50 }, key);
    same([r.status, r.answer.total], [201, total]);
    same(r.names.filter((n) => n.includes('meal_credit')), []);
    same('meal_credit_amount' in r.bodyOf('POST orders'), false);
  });
}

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
