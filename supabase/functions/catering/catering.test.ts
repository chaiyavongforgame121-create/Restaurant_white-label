// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/catering/catering.test.ts
// No network: logic.ts is pure, and the last tests run the real handler against a fake database.
import { SCHEDULE_CONSENT_VERSION } from '../_shared/payment-policy.ts';
import type { CoreGroup } from '../_shared/order-pricing.ts';
import {
  type AcceptContext,
  acceptPlan,
  type CateringMenu,
  type ContextSettings,
  dbRefusal,
  deliveryFeeOf,
  type DishRow,
  isInstant,
  linkTtlMs,
  priceMenuLine,
  priceRequestLines,
  priceStaffLines,
  readBillTo,
  readRequest,
  readSave,
  statusOf,
  totalsFor,
} from './logic.ts';

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
/** Only the keys `expected` names. */
function has(actual: object, expected: Record<string, unknown>, what = '') {
  for (const [k, v] of Object.entries(expected)) same((actual as Record<string, unknown>)[k], v, `${what} ${k}`);
}
const refusalOf = (r: object) => ('refusal' in r ? (r.refusal as { error: string; [k: string]: unknown }) : null);

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 28, 18, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const BRANCH = id(1);
const TRAY = id(10);
const HEADCOUNT = id(11);
const REGULAR = id(12);
const OFF = id(13);
const ELSEWHERE = id(14);
const NO_CATEGORY = id(15);
const SMALL = id(20);
const LARGE = id(21);
const EGG = id(22);

const dish = (over: Partial<DishRow>): DishRow => ({
  id: TRAY, branch_id: BRANCH, name: 'Pad Thai tray', price: '45.00', is_active: true, sell_unit: 'tray', serves: 10, min_qty: 1,
  lead_hours: 0, menu_categories: { menu_scope: 'catering' }, ...over,
});
const option = (oid: string, name: string, price_delta: number) => ({ id: oid, name, price_delta, max_quantity: 2, rules: [] });
const group = (over: Partial<CoreGroup>): CoreGroup => ({
  id: id(30), name: 'Size', source_group_id: null, kind: 'size', selection_type: 'single', is_required: true, min_select: 1, max_select: 1,
  free_quantity: 0, options: [option(SMALL, 'Half tray', 0), option(LARGE, 'Full tray', 40)], ...over,
});
const EXTRAS = group({
  id: id(31), name: 'Extras', kind: 'options', selection_type: 'multiple', is_required: false, min_select: 0, max_select: 3,
  options: [option(EGG, 'Egg', 1.5)],
});
const MENU: CateringMenu = {
  branchId: BRANCH,
  dishes: new Map([
    dish({ min_qty: 2, lead_hours: 48 }),
    dish({ id: HEADCOUNT, name: 'Buffet', price: 18.5, sell_unit: 'per_person', serves: null, menu_categories: [{ menu_scope: 'both' }] }),
    dish({ id: REGULAR, menu_categories: { menu_scope: 'regular' } }),
    dish({ id: OFF, is_active: false }),
    dish({ id: ELSEWHERE, branch_id: id(2) }),
    dish({ id: NO_CATEGORY, menu_categories: null }),
  ].map((d) => [d.id, d])),
  groupsOf: (dishId) => (dishId === TRAY ? [group({}), EXTRAS] : []),
  optionServes: new Map([[LARGE, 20]]),
};
const full = (quantity = 2, extra = {}) => ({ menu_item_id: TRAY, quantity, modifier_selections: [{ option_id: LARGE, quantity: 1 }], ...extra });

const SETTINGS: ContextSettings = {
  require_quote: false, deposit_percent: 25, balance_days: 3,
  refund_tiers: [{ min_days: 7, percent: 100 }, { min_days: 0, percent: 0 }],
  deduction_percent: 3, service_charge_percent: 10, service_charge_taxed: true,
};

const EVENT = {
  name: '  Sales lunch ', event_at: iso(NOW + 10 * 24 * HOUR), guests: 40, channel: 'pickup',
  onsite_contact_name: 'Ann', onsite_contact_phone: '555 0100', notes: ' ',
};
const REQUEST = { action: 'request', branch_id: BRANCH, event: EVENT, lines: [{ item_id: TRAY, quantity: 2 }] };

Deno.test('request: the body as the database takes it', () => {
  const got = readRequest(REQUEST);
  if ('refusal' in got) throw new Error(JSON.stringify(got));
  const { lines, ...head } = got.request;
  same(head, {
    branchId: BRANCH,
    addressId: null,
    readyAtMs: NOW + 10 * 24 * HOUR - HOUR / 2,
    event: {
      event_name: 'Sales lunch', event_at: iso(NOW + 10 * 24 * HOUR), ready_at: iso(NOW + 10 * 24 * HOUR - HOUR / 2), guests: 40,
      channel: 'pickup', onsite_contact_name: 'Ann', onsite_contact_phone: '555 0100', customer_notes: null,
    },
  });
  same(lines.length, 1);
  has(lines[0]!, { menu_item_id: TRAY, quantity: 2, modifier_selections: [] });
});

Deno.test('request: an address only counts for a delivery, and a delivery needs one', () => {
  const read = (event: object) => readRequest({ ...REQUEST, event: { ...EVENT, ...event } });
  const pickup = read({ address_id: id(50) });
  const delivery = read({ channel: 'delivery', address_id: id(50) });
  if ('refusal' in pickup || 'refusal' in delivery) throw new Error('refused');
  same([pickup.request.addressId, delivery.request.addressId], [null, id(50)]);
  same(refusalOf(read({ channel: 'delivery' })), { error: 'bad_request', field: 'address_id' });
});

Deno.test('request: every bad field is refused by name', () => {
  const event: [string, unknown][] = [
    ['name', ''], ['name', 'x'.repeat(81)], ['name', 7], ['event_at', 'soon'], ['event_at', '2027-01-05T18:00:00'], ['event_at', 1767657600000],
    ['ready_at', iso(NOW + 11 * 24 * HOUR)], ['ready_at', 'noon'], ['guests', 0], ['guests', 5001], ['guests', 2.5], ['guests', '40'],
    ['channel', 'dine_in'], ['onsite_contact_name', 'x'.repeat(81)], ['onsite_contact_phone', '5'.repeat(31)], ['notes', 'x'.repeat(1001)],
  ];
  for (const [field, value] of event) {
    same(refusalOf(readRequest({ ...REQUEST, event: { ...EVENT, [field]: value } })), { error: 'bad_request', field }, `${field} ${value}`);
  }
  same(refusalOf(readRequest({ ...REQUEST, branch_id: 'x' })), { error: 'bad_request', field: 'branch_id' });
  same(refusalOf(readRequest({ ...REQUEST, event: [] })), { error: 'bad_request', field: 'event' });
  const line = { item_id: TRAY, quantity: 1 };
  for (const lines of [
    undefined, [], Array(101).fill(line), [null], [{ ...line, item_id: 'x' }], [{ ...line, quantity: 0 }], [{ ...line, quantity: 1000 }],
    [{ ...line, quantity: 1.5 }], [{ ...line, notes: 'x'.repeat(201) }], [{ ...line, modifier_selections: 'egg' }],
    [{ ...line, modifier_selections: [{ option_id: EGG, quantity: 0 }] }], [{ ...line, quantity: 600 }, { ...line, quantity: 600 }],
  ]) {
    same(refusalOf(readRequest({ ...REQUEST, lines })), { error: 'bad_request', field: 'lines' }, JSON.stringify(lines)?.slice(0, 80));
  }
});

Deno.test('request: the same dish twice is one line, and a price in the body is never read', () => {
  const got = readRequest({
    ...REQUEST,
    lines: [{ item_id: TRAY, quantity: 1, unit_price: 0.01 }, { item_id: TRAY, quantity: 1, notes: ' ' }, { item_id: TRAY, quantity: 1, notes: 'no peanuts' }],
  });
  if ('refusal' in got) throw new Error(JSON.stringify(got));
  same(got.request.lines.map((l) => [l.quantity, l.notes ?? null, 'unit_price' in l]), [[2, null, false], [1, 'no peanuts', false]]);
});

Deno.test('a dish line: base price, options, the size in its name and what that size feeds', () => {
  const got = priceMenuLine(full(3, { modifier_selections: [{ option_id: LARGE, quantity: 1 }, { option_id: EGG, quantity: 2 }], notes: 'mild' }), MENU);
  if ('refusal' in got) throw new Error(JSON.stringify(got));
  has(got.line, {
    kind: 'menu', menu_item_id: TRAY, name: 'Pad Thai tray (Full tray)', quantity: 3, unit_price: 45, modifier_total: 43, sell_unit: 'tray',
    serves: 20, notes: 'mild', line_total: 264,
  });
  same(got.line.modifiers.length, 2);
  const half = priceMenuLine(full(1, { modifier_selections: [{ option_id: SMALL, quantity: 1 }] }), MENU);
  has('line' in half ? half.line : {}, { name: 'Pad Thai tray (Half tray)', serves: 10, line_total: 45 }, 'a size that does not say');
  const long = priceMenuLine(full(), { ...MENU, dishes: new Map([[TRAY, dish({ name: '🍜'.repeat(79) + 'xyz' })]]) });
  same('line' in long ? [...long.line.name].length : 0, 80);
});

Deno.test('a dish line: what it refuses', () => {
  const refuse = (menu_item_id: string, modifier_selections: { option_id: string; quantity: number }[] = []) =>
    refusalOf(priceMenuLine({ menu_item_id, quantity: 5, modifier_selections }, MENU));
  for (const gone of [OFF, ELSEWHERE, id(99)]) same(refuse(gone), { error: 'item_unavailable', item_id: gone });
  for (const regular of [REGULAR, NO_CATEGORY]) same(refuse(regular), { error: 'not_on_catering_menu', item_id: regular });
  has(refuse(TRAY)!, { error: 'modifier_selection_invalid', item_id: TRAY, reason: 'below_min' });
  has(refuse(TRAY, [{ option_id: LARGE, quantity: 1 }, { option_id: SMALL, quantity: 1 }])!, { error: 'modifier_selection_invalid', reason: 'above_max' });
  same(refuse(HEADCOUNT, [{ option_id: EGG, quantity: 1 }]), { error: 'modifier_selection_invalid', item_id: HEADCOUNT, option_id: EGG, reason: 'not_on_item' });
});

Deno.test('minimum and notice bind the customer, not staff', () => {
  const ready = NOW + 48 * HOUR;
  same(refusalOf(priceRequestLines([full(1)], MENU, ready, NOW)), { error: 'below_min_qty', item_id: TRAY, min_qty: 2 });
  same(refusalOf(priceRequestLines([full(2)], MENU, ready - 1, NOW)), { error: 'needs_lead_time', item_id: TRAY, lead_hours: 48 });
  same(refusalOf(priceRequestLines([full(2)], MENU, ready, NOW)), null);
  same(refusalOf(priceStaffLines([{ menu: full(1) }], MENU)), null);
  same(refusalOf(priceStaffLines([{ menu: { ...full(1), menu_item_id: REGULAR } }], MENU)), { error: 'not_on_catering_menu', item_id: REGULAR });
});

const SAVE = { action: 'save', quote_id: id(40), lines: [{ kind: 'menu', item_id: TRAY, quantity: 1, modifier_selections: [{ option_id: LARGE, quantity: 1 }] }] };

Deno.test('save: staff set a price, a custom line, a discount and a fee', () => {
  const got = readSave({
    ...SAVE,
    lines: [{ ...SAVE.lines[0], unit_price: 30 }, { kind: 'custom', name: ' Setup fee ', quantity: 2, unit_price: 12.5, notes: 'x' }],
    discount: 10.1, delivery_fee: 0, message: ' See you ', patch: { guests: 50, status: 'accepted', order_id: id(9), equipment: ['Chafing dish'] },
  });
  if ('refusal' in got) throw new Error(JSON.stringify(got));
  has(got.save, { discount: 10.1, deliveryFee: 0, message: 'See you', patch: { guests: 50, equipment: ['Chafing dish'] } });
  const priced = priceStaffLines(got.save.lines, MENU);
  if ('refusal' in priced) throw new Error(JSON.stringify(priced));
  has(priced.lines[0]!, { unit_price: 30, modifier_total: 40, line_total: 70 });
  same(priced.lines[1], { kind: 'custom', name: 'Setup fee', quantity: 2, unit_price: 12.5, modifier_total: 0, modifiers: [], notes: 'x', line_total: 25 });
  // 95.00 - 10.10 = 84.90; service 8.49; tax 8.875% of 93.39 = 8.29.
  has(totalsFor(priced.lines, SETTINGS, { taxRate: '0.08875', discount: got.save.discount, deliveryFee: 0 }), {
    subtotal: 95, discount: 10.1, service_charge: 8.49, tax: 8.29, total: 101.68, serves_total: 20,
  });
});

Deno.test('save: a new address brings its own map point, or none', () => {
  const patchOf = (patch: unknown) => {
    const got = readSave({ ...SAVE, patch });
    return 'save' in got ? got.save.patch : got.refusal;
  };
  const line1 = { line1: '1 Main St' };
  same(patchOf({ event_address: line1 }), { event_address: line1, dropoff_lat: null, dropoff_lng: null, saved_address_id: null });
  same(patchOf({ event_address: line1, dropoff_lat: 1, dropoff_lng: 2 }), { event_address: line1, dropoff_lat: 1, dropoff_lng: 2, saved_address_id: null });
  // Someone else's address id cannot be put on a quote.
  same(patchOf({ saved_address_id: id(50) }), {});
  same(patchOf(undefined), {});
  same(patchOf({ event_address: '1 Main St' }), { error: 'bad_request', field: 'event_address' });
  same(patchOf({ dropoff_lat: '1' }), { error: 'bad_request', field: 'dropoff_lat' });
  same(patchOf({ event_at: '2027-01-05T18:00' }), { error: 'bad_request', field: 'event_at' });
  same(patchOf([]), { error: 'bad_request', field: 'patch' });
});

Deno.test('save: every bad field is refused by name', () => {
  const custom = { kind: 'custom', name: 'Setup', quantity: 1, unit_price: 5 };
  const cases: [string, object][] = [
    ['quote_id', { quote_id: null }], ['lines', { lines: [] }], ['lines', { lines: [{ ...custom, kind: 'other' }] }], ['lines', { lines: [{ ...custom, name: ' ' }] }],
    ['lines', { lines: [{ ...custom, unit_price: undefined }] }], ['lines', { lines: [{ ...custom, quantity: 0 }] }], ['unit_price', { lines: [{ ...custom, unit_price: -5 }] }],
    ['unit_price', { lines: [{ ...SAVE.lines[0], unit_price: 1.005 }] }], ['unit_price', { lines: [{ ...custom, unit_price: 100000 }] }], ['discount', { discount: -1 }],
    ['discount', { discount: '5' }], ['delivery_fee', { delivery_fee: 500.01 }], ['delivery_fee', { delivery_fee: Number.NaN }], ['message', { message: 'x'.repeat(1001) }],
  ];
  for (const [field, over] of cases) same(refusalOf(readSave({ ...SAVE, ...over })), { error: 'bad_request', field }, JSON.stringify(over).slice(0, 90));
});

Deno.test('delivery: the fee, no fee, or no delivery', () => {
  same(deliveryFeeOf({ deliverable: true, fee: 7.25 }), { fee: 7.25 });
  same(deliveryFeeOf({ deliverable: false, reason: 'out_of_range', distance_km: 30, radius_km: 8 }), {
    refusal: { error: 'out_of_range', distance_km: 30, radius_km: 8 },
  });
  same(deliveryFeeOf({ deliverable: false, reason: 'delivery_not_entitled' }), { refusal: { error: 'feature_not_entitled', feature: 'delivery' } });
  for (const q of [{ deliverable: false, reason: 'invalid_coordinates' }, { deliverable: false, reason: 'branch_unavailable' }, null]) same(deliveryFeeOf(q), { fee: null });
});

Deno.test('instant only when nothing is left for staff to decide', () => {
  same(isInstant({ require_quote: false }, 'pickup', null), true);
  same(isInstant({ require_quote: false }, 'delivery', 0), true);
  same(isInstant({ require_quote: false }, 'delivery', null), false);
  same(isInstant({ require_quote: true }, 'pickup', null), false);
});

const ACCEPT: AcceptContext = {
  branch_id: BRANCH, payer_user_id: id(3), event_at: iso(NOW + 10 * 24 * HOUR), ready_at: iso(NOW + 10 * 24 * HOUR - HOUR / 2), version: 2,
  totals: {
    subtotal: 225, discount: 0, service_charge: 22.5, service_charge_percent: 10, service_charge_taxed: true, delivery_fee: 0, tax: 17.35, tax_rate: 0.0701,
    total: 264.85, serves_total: 40,
  },
  settings: SETTINGS, card_ready: true, saved_cards: false, cash_allowed: true,
};
const planOf = (over: Partial<AcceptContext> = {}, tip: unknown = 20, agree: unknown = true) => {
  const got = acceptPlan({ ...ACCEPT, ...over }, tip, agree, NOW);
  if ('refusal' in got) throw new Error(JSON.stringify(got));
  return got;
};

Deno.test('accept: the tip is in the installments, and the policy is the one shown', () => {
  const plan = planOf();
  same(plan.installments.map((p) => [p.seq, p.kind, p.amount, p.collect]), [[1, 'deposit', 71.21, 'link'], [2, 'balance', 213.64, 'link']]);
  same(plan.schedule, {
    policy: {
      refund_tiers: SETTINGS.refund_tiers, processing_deduction_percent: 3, event_at: ACCEPT.event_at, disclosed_at: iso(NOW),
      consent: SCHEDULE_CONSENT_VERSION,
    },
  });
  same(planOf({ saved_cards: true }).installments[1]!.collect, 'auto_card');
});

Deno.test('accept: the policy must be agreed to when there is something to pay', () => {
  for (const agree of [undefined, false, 'true', 1]) same(refusalOf(acceptPlan(ACCEPT, 0, agree, NOW)), { error: 'policy_not_agreed' });
  same(planOf({ card_ready: false }, 0, undefined).installments, []);
});

Deno.test('accept: at the event only where the branch takes cash for it', () => {
  same(refusalOf(acceptPlan({ ...ACCEPT, card_ready: false, cash_allowed: false }, 0, true, NOW)), { error: 'payment_unavailable' });
  same(planOf({ cash_allowed: false }).installments.length, 2);
});

Deno.test('accept: a tip of 0 to 30% of the food, in cents', () => {
  for (const tip of [0, 0.01, 67.5]) same(planOf({}, tip).tip, tip);
  same(planOf({}, 0.1 + 0.2).tip, 0.3, 'float noise never reaches the database');
  for (const tip of [67.51, -1, 1.005, '20', null, Number.NaN, Infinity]) same(refusalOf(acceptPlan(ACCEPT, tip, true, NOW)), { error: 'bad_tip' }, String(tip));
});

Deno.test('accept: whom to bill', () => {
  for (const none of [undefined, null]) same(readBillTo(none), { billTo: null });
  same(readBillTo({ account_id: id(60) }), { billTo: { accountId: id(60), departmentId: null } });
  same(readBillTo({ account_id: id(60), department_id: id(61), member_id: id(62) }), { billTo: { accountId: id(60), departmentId: id(61) } });
  for (const raw of ['', false, id(60), [], {}, { account_id: 'x' }, { account_id: null }, { account_id: id(60), department_id: 'x' }]) {
    same(refusalOf(readBillTo(raw)), { error: 'bad_request', field: 'bill_to' }, JSON.stringify(raw));
  }
});

Deno.test('accept: a company is billed whole, with no policy to agree to, and its tip is still checked', () => {
  const billed = (over: Partial<AcceptContext>, tip: unknown) => acceptPlan({ ...ACCEPT, ...over }, tip, undefined, NOW, true);
  for (const over of [{}, { card_ready: false, cash_allowed: false }]) has(billed(over, 20), { tip: 20, installments: [] });
  same(refusalOf(billed({}, 67.51)), { error: 'bad_tip' });
});

Deno.test('a pay link near the event', () => {
  const at = (hours: number) => NOW + hours * HOUR;
  for (const kind of ['deposit', 'charge']) {
    same([240, 73, 10, 1.5, 1, 0.5, -1].map((h) => linkTtlMs(kind, at(h), NOW)), [72, 72, 9, 0.5, null, null, null].map((h) => h && h * HOUR), kind);
  }
  same([240, 72, 10, 0.5, 0, -5].map((h) => linkTtlMs('balance', at(h), NOW)), [72, 72, 10, 0.5, 72, 72].map((h) => h * HOUR));
});

Deno.test('database refusals and their status', () => {
  const raised = (message: string, details: string | null = null) => {
    const r = dbRefusal({ code: 'P0001', message, details });
    return [r, statusOf(r)];
  };
  same(raised('needs_lead_time', '{"item_id":"x","lead_hours":48}'), [{ item_id: 'x', lead_hours: 48, error: 'needs_lead_time' }, 409]);
  same(raised('day_full', '{"error":"ok"}'), [{ error: 'day_full' }, 409], 'a detail never renames the refusal');
  same(raised('bad_request', 'new row for relation "catering_quotes" violates a check'), [{ error: 'bad_request' }, 400]);
  same(raised('auth_required'), [{ error: 'not_signed_in' }, 401]);
  same(raised('feature_off'), [{ error: 'feature_not_entitled', feature: 'catering' }, 403]);
  same(raised('feature_not_entitled:delivery'), [{ error: 'feature_not_entitled', feature: 'delivery' }, 403]);
  for (const [code, status] of Object.entries({ bad_tip: 400, forbidden: 403, not_found: 404, too_many_requests: 429, too_many_links: 429, quote_expired: 409, version_changed: 409, not_open: 409, event_too_soon: 409, payment_unavailable: 409, nothing_due: 409 })) {
    same(raised(code), [{ error: code }, status], code);
  }
  same(dbRefusal({ code: 'PGRST301', message: 'JWT expired' }), { error: 'not_signed_in' });
  same(dbRefusal({ code: '42501', message: 'permission denied for function catering_request_context' }), { error: 'not_signed_in' });
  same(dbRefusal({ code: '23505', message: 'duplicate key' }), { error: 'server_error' });
});

// ---------------------------------------------------------------------------------------------
// The handler, for what only index.ts decides: what an accept sends to the database.

type Json = Record<string, unknown>;
type Reply = { data: unknown } | { raise: string; details?: string };
/** Each test runs an accept against these answers; a call with none fails it. */
async function acceptWith(body: Json, answers: Record<string, Reply>) {
  const calls: Record<string, Json> = {};
  const { fetch, console: { error } } = globalThis;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const name = new URL(req.url).pathname.replace('/rest/v1/rpc/', '');
    calls[name] = { as: req.headers.get('authorization'), ...(await req.json()) };
    const a = answers[name];
    if (!a) throw new Error(`unexpected call ${name}`);
    const [status, out] = 'raise' in a ? [400, { code: 'P0001', message: a.raise, details: a.details ?? null, hint: null }] : [200, a.data];
    return new Response(JSON.stringify(out), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  console.error = () => {};
  try {
    const res = await (await handler())(new Request('http://fake.localhost/catering', {
      method: 'POST', headers: { authorization: 'Bearer a.b.c' }, body: JSON.stringify({ action: 'accept', quote_id: id(40), version: 2, ...body }),
    }));
    return { answer: [res.status, await res.json()], calls };
  } finally {
    globalThis.fetch = fetch;
    console.error = error;
  }
}
let served: ((req: Request) => Promise<Response>) | undefined;
async function handler() {
  if (!served) {
    Object.defineProperty(Deno, 'serve', { value: (h: typeof served) => void (served = h) });
    Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
    Deno.env.set('SUPABASE_ANON_KEY', 'anon-key');
    Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
    await import('./index.ts');
  }
  return served!;
}
const BILL_TO = { account_id: id(60) };
const COMPANY = { account: { id: id(60), name: 'Acme' }, member: { id: id(62) }, department: { id: id(61) }, credit_left: 1 };
const BOOKED = { data: { order_id: id(70), order_number: '1042', installment_id: null } };
const atEvent = { data: { ...ACCEPT, card_ready: false } };

Deno.test('accept without bill_to: the same request as before companies', async () => {
  const { answer, calls } = await acceptWith({ tip: 5 }, { catering_accept_context: atEvent, catering_accept: BOOKED });
  same(answer, [200, { order_number: '1042', pay_path: null }]);
  same(Object.keys(calls), ['catering_accept_context', 'catering_accept']);
  has(calls.catering_accept!, { as: 'Bearer service-key', p_quote_id: id(40), p_user: id(3), p_tip: 5, p_head: { version: 2 }, p_lines: null, p_installments: [] });
});

Deno.test('accept with bill_to: the company the database confirmed is billed, for the day of the food', async () => {
  // A branch that takes cards: without the company this quote would ask for a deposit.
  const { answer, calls } = await acceptWith({ tip: 5, bill_to: BILL_TO }, {
    catering_accept_context: { data: { ...ACCEPT, cash_allowed: false } }, corporate_order_context: { data: COMPANY }, catering_accept: BOOKED,
  });
  same(answer, [200, { order_number: '1042', pay_path: null }]);
  same(calls.catering_accept_context!.as, 'Bearer a.b.c');
  same(calls.corporate_order_context, {
    as: 'Bearer service-key', p_user_id: id(3), p_branch_id: BRANCH, p_account_id: id(60), p_kind: 'catering', p_department_id: null, p_office_id: null,
    p_service_at: ACCEPT.ready_at,
  });
  has(calls.catering_accept!, {
    p_tip: 5, p_head: { version: 2, corporate: { account_id: id(60), department_id: id(61), member_id: id(62) } }, p_installments: [],
  });
});

Deno.test('accept with bill_to: refused by the company, nothing is booked or charged another way', async () => {
  const context = { catering_accept_context: { data: ACCEPT } };
  for (const error of ['corporate_off', 'corporate_not_member', 'corporate_role', 'account_blocked', 'department_not_found']) {
    const { answer, calls } = await acceptWith({ bill_to: BILL_TO }, { ...context, corporate_order_context: { data: { error } } });
    same([answer, 'catering_accept' in calls], [[409, { error }], false]);
  }
  const over = await acceptWith({ bill_to: BILL_TO }, {
    ...context, corporate_order_context: { data: COMPANY }, catering_accept: { raise: 'corporate_credit_limit', details: '{"left": 200}' },
  });
  same(over.answer, [409, { left: 200, error: 'corporate_credit_limit' }]);
  const bad = await acceptWith({ bill_to: { account_id: 'x' }, agree: true }, {});
  same([bad.answer, bad.calls], [[400, { error: 'bad_request', field: 'bill_to' }], {}]);
});
