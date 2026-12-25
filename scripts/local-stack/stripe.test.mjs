// node --test scripts/local-stack/stripe.test.mjs
// The fake Stripe against Stripe's own Node package (18.5.0 is made for the API version the functions pin), the functions'
// own request builders, and the installed @stripe/stripe-js and @stripe/react-stripe-js.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Stripe from 'stripe';
import { STRIPE_ACCOUNTS, STRIPE_ENV, URLS } from './config.mjs';
import { startStripe } from './stripe.mjs';

const THAI = { stripeAccount: STRIPE_ACCOUNTS.thai };
const HAMBURGER = { stripeAccount: STRIPE_ACCOUNTS.hamburger };
const shared = async (file) => import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(readFileSync(new URL(`../../supabase/functions/_shared/${file}`, import.meta.url), 'utf8'), { mode: 'transform' }))}`);
const connect = await shared('stripe-connect.ts');
const plans = await shared('stripe-billing.ts');

const got = []; // the webhooks that arrived: {path, event, header, body}
let answer = () => 200;
const receiver = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) body += chunk;
  const hit = { path: req.url, event: JSON.parse(body), header: req.headers['stripe-signature'], body };
  got.push(hit);
  res.writeHead(answer(hit)).end();
});
let fake, stripe;
const realFetch = globalThis.fetch;
before(async () => {
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const to = `http://127.0.0.1:${receiver.address().port}`;
  fake = await startStripe({ port: 0, webhooks: { platform: `${to}/platform`, connect: `${to}/connect` }, retrySeconds: [0.05, 0.05] });
  stripe = new Stripe(STRIPE_ENV.STRIPE_SECRET_KEY, { host: '127.0.0.1', port: new URL(fake.url).port, protocol: 'http', maxNetworkRetries: 0, telemetry: false });
  // The functions' helpers call api.stripe.com; functions-host.ts sends that to the fake, and so does this.
  globalThis.fetch = (url, init) => {
    const u = String(url).replace('https://api.stripe.com', fake.url);
    assert.ok(u.startsWith('http://127.0.0.1:'), `left this PC: ${u}`);
    return realFetch(u, init);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  await fake.close();
  receiver.closeAllConnections();
  await new Promise((r) => receiver.close(r));
});
beforeEach(async () => {
  await control('reset');
  await sleep(20);
  got.length = 0;
  answer = () => 200;
});
const control = async (name, body = {}) => {
  const res = await realFetch(`${fake.url}/_test/${name}`, { method: 'POST', body: JSON.stringify(body) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
};
const state = async (type = '') => (await realFetch(`${fake.url}/_test/objects?type=${type}`)).json();
const types = () => got.map((g) => g.event.type);
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail(`never happened: ${what}; got ${types().join(', ')}`);
}
const fails = (promise, want) => assert.rejects(promise, (e) => {
  for (const [k, v] of Object.entries(want)) assert.deepEqual(e[k], v, `${k}: ${e.message}`);
  return true;
});
const intent = (more = {}, opts = THAI) => stripe.paymentIntents.create({ amount: 2500, currency: 'usd', payment_method_types: ['card'], ...more }, opts);
const pay = (more = {}, opts = THAI) => intent({ confirm: true, payment_method: 'pm_card_visa', ...more }, opts);

test('the Stripe package speaks the version the functions pin', () => {
  assert.equal(stripe.getApiField('version'), connect.STRIPE_API_VERSION);
});

test('a payment: states, totals, and a webhook the functions accept', async () => {
  const pi = await intent({ metadata: { payment_id: 'p1' } });
  assert.equal(pi.status, 'requires_payment_method');
  assert.match(pi.client_secret, new RegExp(`^${pi.id}_secret_`));
  const paid = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', expand: ['latest_charge'] }, THAI);
  assert.equal(paid.status, 'succeeded');
  assert.equal(paid.amount_received, 2500);
  assert.equal(paid.latest_charge.amount_captured, 2500);
  assert.equal(paid.latest_charge.payment_method_details.card.last4, '4242');
  await fails(stripe.paymentIntents.confirm(pi.id, {}, THAI), { statusCode: 400, code: 'payment_intent_unexpected_state' });
  await fails(stripe.paymentIntents.cancel(pi.id, {}, THAI), { statusCode: 400, code: 'payment_intent_unexpected_state' });
  await fails(stripe.paymentIntents.update(pi.id, { amount: 900 }, THAI), { statusCode: 400, code: 'payment_intent_unexpected_state' });

  await until(() => got.length === 1, 'the webhook');
  const { path, event, header, body } = got[0];
  assert.equal(path, '/connect');
  assert.equal(event.type, 'payment_intent.succeeded');
  assert.equal(event.account, STRIPE_ACCOUNTS.thai);
  assert.equal(event.livemode, false);
  assert.equal(event.data.object.metadata.payment_id, 'p1');
  assert.equal(await connect.verifyStripeSignature(body, header, STRIPE_ENV.STRIPE_CONNECT_WEBHOOK_SECRET), true);
  assert.equal(await connect.verifyStripeSignature(body, header, STRIPE_ENV.STRIPE_WEBHOOK_SECRET), false);
  assert.equal(stripe.webhooks.constructEvent(body, header, STRIPE_ENV.STRIPE_CONNECT_WEBHOOK_SECRET).id, event.id);
});

test('what Stripe refuses: other accounts, wrong keys, bad and unknown parameters', async () => {
  const pi = await intent();
  await fails(stripe.paymentIntents.retrieve(pi.id, {}, HAMBURGER), { statusCode: 404, code: 'resource_missing' });
  await fails(stripe.paymentIntents.retrieve(pi.id), { statusCode: 404, code: 'resource_missing' });
  await fails(intent({}, { stripeAccount: 'acct_nobody' }), { statusCode: 403, code: 'account_invalid' });
  await fails(intent({ amount: 49 }), { statusCode: 400, code: 'amount_too_small' });
  await fails(intent({ amount: 12.5 }), { statusCode: 400, code: 'parameter_invalid_integer' });
  await fails(intent({ amout: 1 }), { statusCode: 400, code: 'parameter_unknown' });
  await fails(intent({ metadata: { note: 'x'.repeat(501) } }), { statusCode: 400, param: 'metadata' });
  await fails(intent({ customer: 'cus_no' }), { statusCode: 404, code: 'resource_missing' });
  await fails(new Stripe('sk_live_real', { host: '127.0.0.1', port: new URL(fake.url).port, protocol: 'http', maxNetworkRetries: 0 }).balance.retrieve(), { statusCode: 401 });
  await fails(stripe.payouts.list(), { statusCode: 404 });
  await control('account', { account: STRIPE_ACCOUNTS.thai, charges_enabled: false });
  await fails(intent(), { statusCode: 400, code: 'account_invalid' });
  await until(() => types().includes('account.updated'), 'account.updated');
  await control('account', { account: STRIPE_ACCOUNTS.thai, deauthorized: true });
  await fails(intent(), { statusCode: 403, code: 'account_invalid' });
});

test('idempotency keys: the same answer again, per account, and an error for another body', async () => {
  const key = (idempotencyKey, opts = THAI) => ({ ...opts, idempotencyKey });
  const [a, b] = [await pay({}, key('k1')), await pay({}, key('k1'))];
  assert.equal(a.id, b.id);
  assert.equal(b.lastResponse.headers['idempotent-replayed'], 'true');
  await fails(pay({ amount: 2600 }, key('k1')), { statusCode: 400, type: 'StripeIdempotencyError' });
  assert.notEqual((await pay({}, key('k1', HAMBURGER))).id, a.id);
  // A decline is remembered, a request with bad parameters is not.
  const no = { payment_method: 'pm_card_chargeDeclined' };
  const first = await pay(no, key('k2')).catch((e) => e);
  const again = await pay(no, key('k2')).catch((e) => e);
  assert.equal(first.payment_intent.id, again.payment_intent.id);
  await fails(intent({ amount: 1 }, key('k3')), { code: 'amount_too_small' });
  assert.equal((await intent({ amount: 100 }, key('k3'))).amount, 100);
  assert.equal((await state('payment_intent')).objects.length, 4);
});

test('a hold: captured in part, let go, expired', async () => {
  const hold = await pay({ capture_method: 'manual', expand: ['latest_charge'] });
  assert.equal(hold.status, 'requires_capture');
  assert.equal(hold.amount_capturable, 2500);
  assert.equal(hold.latest_charge.captured, false);
  const days = (hold.latest_charge.payment_method_details.card.capture_before - hold.created) / 86400;
  assert.ok(days > 6.9 && days < 7.1);
  await fails(stripe.refunds.create({ payment_intent: hold.id }, THAI), { statusCode: 400 });
  await fails(stripe.paymentIntents.capture(hold.id, { amount_to_capture: 2501 }, THAI), { statusCode: 400, code: 'amount_too_large' });
  const taken = await stripe.paymentIntents.capture(hold.id, { amount_to_capture: 1800, expand: ['latest_charge'] }, THAI);
  assert.deepEqual([taken.status, taken.amount, taken.amount_received, taken.amount_capturable], ['succeeded', 2500, 1800, 0]);
  assert.deepEqual([taken.latest_charge.amount_captured, taken.latest_charge.amount_refunded, taken.latest_charge.refunded], [1800, 0, false]);
  await fails(stripe.paymentIntents.capture(hold.id, {}, THAI), { statusCode: 400, code: 'payment_intent_unexpected_state' });

  const other = await pay({ capture_method: 'manual' });
  assert.equal((await stripe.paymentIntents.cancel(other.id, {}, THAI)).status, 'canceled');
  const old = await pay({ capture_method: 'manual' });
  await control('expire_hold', { payment_intent: old.id });
  await fails(stripe.paymentIntents.capture(old.id, {}, THAI), { statusCode: 400, code: 'charge_expired_for_capture' });
  const gone = await stripe.paymentIntents.retrieve(old.id, { expand: ['latest_charge'] }, THAI); // no refund: Stripe stopped making one in 2025-03-31
  assert.deepEqual([gone.status, gone.cancellation_reason, gone.latest_charge.amount_refunded, gone.latest_charge.refunded], ['canceled', 'expired', 0, false]);
  await until(() => got.length === 6, 'six webhooks');
  assert.deepEqual(types().sort(), ['payment_intent.amount_capturable_updated', 'payment_intent.amount_capturable_updated', 'payment_intent.amount_capturable_updated', 'payment_intent.canceled', 'payment_intent.canceled', 'payment_intent.succeeded']);
});

test('test cards decline with their own codes, and the intent takes another card', async () => {
  for (const [card, code, decline_code] of [
    ['pm_card_chargeDeclined', 'card_declined', 'generic_decline'],
    ['pm_card_visa_chargeDeclinedInsufficientFunds', 'card_declined', 'insufficient_funds'],
    ['pm_card_chargeDeclinedExpiredCard', 'expired_card', 'expired_card'],
  ]) await fails(pay({ payment_method: card }), { statusCode: 402, type: 'StripeCardError', code, decline_code });
  const pi = await intent();
  const error = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_chargeDeclined' }, THAI).catch((e) => e);
  assert.equal(error.payment_intent.status, 'requires_payment_method');
  assert.equal(error.payment_intent.last_payment_error.code, 'card_declined');
  assert.equal((await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa' }, THAI)).status, 'succeeded');
});

test('a saved card: 3-D Secure once, then charged off session; a card that later asks again or declines', async () => {
  const customer = await stripe.customers.create({ name: 'Local Test', metadata: { favornoms_user_id: 'u1' } }, THAI);
  const pi = await intent({ customer: customer.id, setup_future_usage: 'off_session' });
  const asked = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_authenticationRequiredOnSetup' }, THAI);
  assert.equal(asked.status, 'requires_action');
  const done = await realFetch(`${fake.url}/v1/3ds2/authenticate`, { method: 'POST', body: new URLSearchParams({ intent: pi.id, client_secret: pi.client_secret, result: 'succeed' }), headers: { authorization: `Bearer ${STRIPE_ENV.STRIPE_PUBLISHABLE_KEY}`, 'stripe-account': STRIPE_ACCOUNTS.thai } }).then((r) => r.json());
  assert.equal(done.status, 'succeeded');
  assert.equal(done.customer, undefined, 'a browser never sees the customer');
  const [card] = (await stripe.paymentMethods.list({ customer: customer.id, type: 'card' }, THAI)).data;
  assert.equal(card.customer, customer.id);
  const later = { customer: customer.id, payment_method: card.id, confirm: true, off_session: true };
  assert.equal((await intent(later)).status, 'succeeded');
  await fails(intent({ ...later, customer: undefined }), { statusCode: 400 });
  await fails(intent({ ...later, setup_future_usage: 'off_session' }), { statusCode: 400 });
  await control('card', { payment_method: card.id, card: 'pm_card_authenticationRequired' });
  const refused = await intent(later).catch((e) => e);
  assert.deepEqual([refused.statusCode, refused.code, refused.payment_intent.status], [402, 'authentication_required', 'requires_payment_method']);
  await control('card', { payment_method: card.id, card: 'pm_card_chargeDeclinedInsufficientFunds' });
  await fails(intent(later), { statusCode: 402, decline_code: 'insufficient_funds' });

  const session = await stripe.customerSessions.create({ customer: customer.id, components: { payment_element: { enabled: true, features: { payment_method_redisplay: 'enabled', payment_method_allow_redisplay_filters: ['always', 'unspecified'] } } } }, THAI);
  assert.ok(session.client_secret);
  await stripe.paymentMethods.detach(card.id, {}, THAI);
  await fails(stripe.paymentMethods.detach(card.id, {}, THAI), { statusCode: 400 });
  await fails(stripe.paymentMethods.attach(card.id, { customer: customer.id }, THAI), { statusCode: 400 });
  await until(() => types().includes('payment_method.detached'), 'payment_method.detached');

  const setup = await stripe.setupIntents.create({ customer: customer.id, payment_method: 'pm_card_visa', confirm: true, payment_method_types: ['card'] }, THAI);
  assert.equal(setup.status, 'succeeded');
  await fails(stripe.setupIntents.create({ payment_method: 'pm_card_chargeDeclined', confirm: true }, THAI), { statusCode: 402, code: 'card_declined' });
});

test('updating an intent: the save consent comes and goes, the customer can not be swapped', async () => {
  const [one, two] = [await stripe.customers.create({}, THAI), await stripe.customers.create({}, THAI)];
  const pi = await intent({ metadata: { order: '1', save_consent: 'v1' } });
  const on = await stripe.paymentIntents.update(pi.id, { customer: one.id, setup_future_usage: 'off_session' }, THAI);
  assert.deepEqual([on.customer, on.setup_future_usage], [one.id, 'off_session']);
  const off = await stripe.paymentIntents.update(pi.id, { setup_future_usage: '', metadata: { save_consent: '' } }, THAI);
  assert.deepEqual([off.setup_future_usage, off.metadata], [null, { order: '1' }]);
  await fails(stripe.paymentIntents.update(pi.id, { customer: two.id }, THAI), { statusCode: 400 });
});

test('refunds: in parts, never more than is left, later failing, and with the fee and the transfer', async () => {
  const pi = await pay({ application_fee_amount: 200 });
  const refund = (more, opts = THAI) => stripe.refunds.create({ payment_intent: pi.id, ...more }, opts);
  const one = await refund({ amount: 1000, reason: 'requested_by_customer', metadata: { payment_id: 'p1' }, refund_application_fee: true });
  assert.deepEqual([one.status, one.amount, one.charge], ['succeeded', 1000, pi.latest_charge]);
  await fails(refund({ amount: 1501 }), { statusCode: 400, param: 'amount' });
  await fails(refund({ reverse_transfer: true }), { statusCode: 400 });
  await refund();
  await fails(refund(), { statusCode: 400, code: 'charge_already_refunded' });
  const charge = await stripe.charges.retrieve(pi.latest_charge, {}, THAI);
  assert.deepEqual([charge.amount_refunded, charge.refunded], [2500, true]);
  assert.equal((await state('application_fee')).objects[0].amount_refunded, 80);
  const listed = await stripe.refunds.list({ charge: charge.id, limit: 1 }, THAI);
  assert.deepEqual([listed.data.length, listed.has_more], [1, true]);
  await control('refund', { refund: one.id, status: 'failed' });
  assert.equal((await stripe.charges.retrieve(charge.id, {}, THAI)).amount_refunded, 1500);
  await until(() => ['refund.created', 'charge.refunded', 'refund.updated', 'refund.failed'].every((t) => types().includes(t)), 'the refund webhooks');

  const moved = await stripe.paymentIntents.create({ amount: 1000, currency: 'usd', confirm: true, payment_method: 'pm_card_visa', application_fee_amount: 100, transfer_data: { destination: STRIPE_ACCOUNTS.thai } });
  await stripe.refunds.create({ payment_intent: moved.id, amount: 500, reverse_transfer: true });
  assert.deepEqual((await state('transfer')).objects.map((t) => [t.amount, t.amount_reversed]), [[900, 450]]);
  await fails(intent({ application_fee_amount: 2501 }), { statusCode: 400, param: 'application_fee_amount' });
});

test('a dispute stops refunds', async () => {
  const pi = await pay();
  await control('dispute', { payment_intent: pi.id });
  await fails(stripe.refunds.create({ payment_intent: pi.id }, THAI), { statusCode: 400, code: 'charge_disputed' });
  await control('dispute', { payment_intent: pi.id, status: 'lost' });
  await until(() => ['charge.dispute.created', 'charge.dispute.funds_withdrawn', 'charge.dispute.closed'].every((t) => types().includes(t)), 'the dispute webhooks');
});

test('webhooks: late, out of order, lost, twice, and tried again', async () => {
  await control('webhooks', { action: 'pause' });
  const [a, b] = [await pay(), await pay()];
  await sleep(120);
  assert.equal(got.length, 0);
  await control('webhooks', { action: 'resume', reverse: true });
  await until(() => got.length === 2, 'the late webhooks');
  assert.deepEqual(got.map((g) => g.event.data.object.id), [b.id, a.id]);
  await control('webhooks', { action: 'replay' });
  await until(() => got.length === 3, 'the duplicate');
  assert.equal(got[2].event.id, got[0].event.id);

  await control('webhooks', { action: 'pause' });
  await pay();
  await control('webhooks', { action: 'resume', drop: true });
  await sleep(120);
  assert.equal(got.length, 3, 'a lost webhook never comes');

  got.length = 0;
  answer = () => (got.length < 3 ? 500 : 200);
  await pay();
  await until(() => got.length === 3, 'the retries');
  assert.equal(new Set(got.map((g) => g.event.id)).size, 1);
  await until(async () => (await state()).webhooks.events.at(-1).status === 'delivered', 'delivered');
  assert.deepEqual((await state()).webhooks.events.at(-1).attempts.map((x) => x.status), [500, 500, 200]);
});

test('connecting an account, with the functions\' own requests', async () => {
  const key = STRIPE_ENV.STRIPE_SECRET_KEY;
  const input = { branchId: 'b1', restaurantId: 'r1', restaurantName: 'Local', branchName: 'Test', contactEmail: 'owner@example.com' };
  const made = await connect.createConnectedAccount(key, input, 'connect:1');
  assert.ok(made.ok, JSON.stringify(made));
  assert.equal(made.data.state.charges_enabled, false);
  assert.equal((await connect.createConnectedAccount(key, input, 'connect:1')).data.id, made.data.id);
  const link = await connect.createOnboardingLink(key, made.data.id, connect.onboardingUrls('https://localhost:3004', 'b1'));
  assert.ok(link.ok, JSON.stringify(link));
  const before = await connect.readAccountState(key, made.data.id);
  assert.equal(before.data.charges_enabled, false);
  assert.ok(before.data.requirements_due.length);
  await page(link.data.url, { do: 'finish' }, 'http://localhost:3004/b/b1/branch?stripe=return');
  await page(link.data.url, { do: 'finish' }, null);
  const ready = await connect.readAccountState(key, made.data.id);
  assert.deepEqual(ready.data, { charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements_due: [], disabled_reason: null });
  await until(() => types().includes('account.updated'), 'account.updated');
});
/** Sends the form of a hosted page, as the browser would, and checks where it goes next. */
async function page(url, form, goes) {
  const u = new URL(url);
  assert.equal(u.protocol, 'https:');
  assert.ok(u.hostname.split('.')[0].length > 63, 'a name no DNS server can be asked for');
  const text = await realFetch(fake.url + u.pathname + u.search, { method: 'POST', body: new URLSearchParams(form) }).then((r) => r.text());
  const to = /id="continue" href="([^"]+)"/.exec(text)?.[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)) ?? null;
  assert.equal(to, goes);
  return text;
}

const REQUEST = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const context = (lines, charges = [], requestId = REQUEST) => ({
  request: { id: requestId, status: 'pending', rail: 'stripe', stripe_checkout_session_id: null, stripe_invoice_id: null },
  restaurant: { id: RESTAURANT_ID, name: 'Local Test', slug: 'local', stripe_customer_id: null, owner_email: 'owner@example.com' },
  charges, monthly_lines: lines, subscription: null, stripe_managed: false,
});
const api = async (method, path, params, idempotencyKey) => {
  const r = await connect.stripeRequest(STRIPE_ENV.STRIPE_SECRET_KEY, method, path, { params, idempotencyKey });
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(r.error)}`);
  return r.data;
};
/** A restaurant on the base plan with a setup fee, bought through Checkout with the functions' own parameters. */
async function subscribe(card = 'pm_card_visa', trialEnd = null) {
  for (const code of plans.MONTHLY_CODES) for (const id of [plans.monthlyProductId(code), plans.setupProductId(code)]) await api('POST', '/v1/products', plans.productParams(id));
  const prices = {};
  for (const [code, cents] of [['base', 9900], ['extra_branch', 4900]]) {
    const price = await api('POST', '/v1/prices', plans.priceParams(code, cents));
    assert.ok(plans.priceMatches(price, code, cents), JSON.stringify(price));
    prices[code] = price.id;
  }
  const ctx = context([{ code: 'base', quantity: 1, unit_amount_cents: 9900 }], [{ id: '33333333-3333-4333-8333-333333333333', code: 'base', branch_id: null, net_cents: 10000, list_cents: 20000, discount_code: 'HALF' }]);
  const customer = await api('POST', '/v1/customers', plans.customerParams(ctx.restaurant));
  const session = await api('POST', '/v1/checkout/sessions', plans.checkoutSessionParams(ctx, customer.id, prices, plans.checkoutUrls('https://localhost:3004', 'b1'), trialEnd));
  assert.equal(session.status, 'open');
  assert.match(await page(session.url, { card: 'pm_card_chargeDeclined' }, null), /was declined/);
  await page(session.url, { card }, plans.checkoutUrls('http://localhost:3004', 'b1').success_url.replace('{CHECKOUT_SESSION_ID}', session.id));
  const done = await api('GET', `/v1/checkout/sessions/${session.id}`, { expand: ['subscription', 'subscription.default_payment_method'] });
  assert.ok(plans.sessionIsPaid(done), JSON.stringify(done));
  return { ctx, customer, prices, sub: done.subscription, session: done };
}

test('billing: Checkout, an upgrade, a declined upgrade paid later, a downgrade, renewals and the end', async () => {
  const { customer, prices, sub, session } = await subscribe();
  assert.equal(session.amount_total, 19900);
  assert.equal(plans.cardOf(sub).last4, '4242');
  assert.equal(plans.subscriptionMonthlyAmount(sub), 99);
  const first = await api('GET', `/v1/invoices/${session.invoice}`);
  assert.deepEqual([first.status, first.amount_paid, first.billing_reason, plans.invoiceSubscriptionId(first)], ['paid', 19900, 'subscription_create', sub.id]);
  assert.equal(plans.invoicePaidThrough(first, sub), plans.subscriptionPaidThrough(sub));
  await until(() => ['customer.subscription.created', 'invoice.paid', 'checkout.session.completed'].every((t) => types().includes(t)), 'the Checkout webhooks');
  assert.ok(got.every((g) => g.path === '/platform' && g.event.account === undefined));

  const read = () => api('GET', `/v1/subscriptions/${sub.id}`, { expand: ['latest_invoice', 'default_payment_method', 'customer.invoice_settings.default_payment_method'] });
  assert.equal(plans.subscriptionOwner(await read()), RESTAURANT_ID);
  const change = async (branches, requestId) => {
    const current = plans.subscriptionItemsByCode(await read());
    assert.ok(current.ok, JSON.stringify(current));
    const ctx = context([{ code: 'base', quantity: 1, unit_amount_cents: 9900 }, { code: 'extra_branch', quantity: branches, unit_amount_cents: 4900 }], [], requestId);
    return api('POST', `/v1/subscriptions/${sub.id}`, plans.subscriptionUpdateParams(ctx, current.items, prices), plans.changeIdempotencyKey(requestId));
  };
  const up = await change(1, REQUEST);
  assert.equal(up.pending_update, null);
  assert.deepEqual([up.latest_invoice.status, up.latest_invoice.amount_paid, up.latest_invoice.billing_reason], ['paid', 4900, 'subscription_update']);
  assert.equal((await change(1, REQUEST).catch((e) => e)).message.includes('idempotency_error'), true, 'the item has an id now: another body under the same key');

  // The card starts to decline: the change waits on its invoice, and paying it on Stripe's page applies it.
  await control('card', { payment_method: up.default_payment_method, card: 'pm_card_chargeDeclined' });
  const waits = await change(2, '44444444-4444-4444-8444-444444444444');
  assert.ok(waits.pending_update);
  assert.equal(waits.latest_invoice.status, 'open');
  assert.equal(plans.changeInvoiceState(waits.latest_invoice, Date.now()), 'open');
  assert.equal((await read()).items.data.find((i) => i.price.id === prices.extra_branch).quantity, 1);
  assert.match(new URL(waits.latest_invoice.hosted_invoice_url).hostname, /\.stripe\.com$/);
  await page(waits.latest_invoice.hosted_invoice_url, { card: 'pm_card_visa' }, null);
  const applied = await read();
  assert.deepEqual([applied.pending_update, applied.latest_invoice.status, applied.items.data.find((i) => i.price.id === prices.extra_branch).quantity], [null, 'paid', 2]);
  const { data: [paidBy] } = await api('GET', '/v1/invoice_payments', { invoice: applied.latest_invoice.id, status: 'paid', limit: 10 });
  const back = await api('POST', '/v1/refunds', plans.refundParams({ payment_intent: paidBy.payment.payment_intent }));
  assert.equal(back.amount, 4900);

  // An unpaid change that is voided leaves everything as it was.
  const dropped = await change(3, '55555555-5555-4555-8555-555555555555');
  await api('POST', `/v1/invoices/${dropped.latest_invoice.id}/void`);
  assert.deepEqual([(await read()).pending_update, (await read()).items.data.length], [null, 2]);

  // A downgrade is a credit, used by the next month.
  const down = await change(0, '66666666-6666-4666-8666-666666666666');
  assert.equal(down.latest_invoice.status, 'paid');
  assert.equal(plans.invoiceBalanceMovement(down.latest_invoice), -9800);
  assert.equal((await api('GET', `/v1/customers/${customer.id}`)).balance, -9800);
  const undo = plans.balanceUndoParams(REQUEST, down.latest_invoice.id, -9800);
  await api('POST', `/v1/customers/${customer.id}/balance_transactions`, undo);
  assert.equal((await api('GET', `/v1/customers/${customer.id}`)).balance, 0);

  const until1 = plans.subscriptionPaidThrough(await read());
  await control('renew', { subscription: sub.id });
  const late = await read();
  assert.deepEqual([late.status, late.latest_invoice.billing_reason, late.latest_invoice.status, late.latest_invoice.amount_due], ['past_due', 'subscription_cycle', 'open', 9900]);
  assert.ok(plans.subscriptionPaidThrough(late) > until1);
  await until(() => types().includes('invoice.payment_failed'), 'invoice.payment_failed');

  // The merchant gives another card in the portal, and Stripe tells us.
  const config = await api('POST', '/v1/billing_portal/configurations', plans.portalConfigurationParams());
  assert.ok(plans.isUsablePortalConfiguration(await api('GET', `/v1/billing_portal/configurations/${config.id}`)));
  const portal = await api('POST', '/v1/billing_portal/sessions', { customer: customer.id, return_url: 'https://localhost:3004/plan', configuration: config.id });
  await page(portal.url, { do: 'card', card: 'pm_card_mastercard' }, null);
  await until(() => types().includes('customer.updated'), 'customer.updated');
  assert.ok('invoice_settings' in got.find((g) => g.event.type === 'customer.updated').event.data.previous_attributes);
  const withCard = await read();
  const newCard = withCard.customer.invoice_settings.default_payment_method.id;
  assert.ok(plans.subscriptionCardNeedsSync(withCard, newCard));
  await api('POST', `/v1/subscriptions/${sub.id}`, { default_payment_method: newCard });
  await api('POST', `/v1/invoices/${late.latest_invoice.id}/pay`);
  assert.equal((await read()).status, 'active');
  await page(portal.url, { do: 'cancel' }, null);
  assert.equal(plans.nextChargeAt(await read()), null);
  await control('renew', { subscription: sub.id });
  assert.equal((await read()).status, 'canceled');
  assert.equal((await api('GET', '/v1/subscriptions', { customer: customer.id })).data.length, 0);
  await until(() => types().includes('customer.subscription.deleted'), 'customer.subscription.deleted');
});

test('billing: a trial charges the fee only, and a fee invoice of its own', async () => {
  const trialEnd = Math.floor(Date.now() / 1000) + 10 * 86400;
  const { ctx, customer, prices, sub, session } = await subscribe('pm_card_visa', trialEnd);
  assert.deepEqual([sub.status, session.amount_total, plans.subscriptionPaidThrough(sub)], ['trialing', 10000, trialEnd]);
  // During a trial the update makes no invoice: its fee waits, is taken away, and goes on an invoice of its own.
  const current = plans.subscriptionItemsByCode(sub);
  const next = context([{ code: 'base', quantity: 1, unit_amount_cents: 9900 }, { code: 'extra_branch', quantity: 1, unit_amount_cents: 4900 }], ctx.charges);
  const updated = await api('POST', `/v1/subscriptions/${sub.id}`, plans.subscriptionUpdateParams(next, current.items, prices), 'change');
  assert.equal(updated.latest_invoice.id, session.invoice);
  const { pendingIds } = plans.requestInvoiceItems(await api('GET', '/v1/invoiceitems', { customer: customer.id, limit: 100 }), REQUEST);
  assert.equal(pendingIds.length, 1);
  await api('DELETE', `/v1/invoiceitems/${pendingIds[0]}`);
  const draft = await api('POST', '/v1/invoices', plans.feeInvoiceParams(next, customer.id, sub.id));
  assert.equal(draft.status, 'draft');
  for (const p of plans.feeInvoiceItemParams(next, customer.id, draft.id)) await api('POST', '/v1/invoiceitems', p);
  await api('POST', `/v1/invoices/${draft.id}/finalize`, { auto_advance: 'false' });
  const paid = await api('POST', `/v1/invoices/${draft.id}/pay`);
  assert.deepEqual([paid.status, paid.amount_paid, plans.invoiceRequestId(paid), plans.invoiceTiedToRequest(paid, REQUEST)], ['paid', 10000, REQUEST, true]);
  await fails(stripe.subscriptions.update(sub.id, { metadata: { a: '1' }, payment_behavior: 'pending_if_incomplete' }), { statusCode: 400 });
  await control('renew', { subscription: sub.id });
  assert.equal((await api('GET', `/v1/subscriptions/${sub.id}`)).status, 'active');
});
