// node --test scripts/local-stack/stripe-js.test.mjs
// stripe-js.js in a real (headless) browser, under the storefront's own card form and the installed Stripe packages.
// Uses the Playwright and esbuild that pnpm install already put in this repo.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import { STRIPE_ACCOUNTS, STRIPE_ENV } from './config.mjs';
import { routeStripe, startStripe } from './stripe.mjs';

const repo = createRequire(new URL('../../node_modules/.pnpm/node_modules/', import.meta.url));
const { chromium } = repo('playwright-core');
const THAI = { stripeAccount: STRIPE_ACCOUNTS.thai };
const pk = STRIPE_ENV.STRIPE_PUBLISHABLE_KEY;

/** A page with only the storefront's StripeCardForm on it; window.show(props) draws it and window.card is its api. */
async function bundle() {
  const stub = { 'next-intl': 'export const useTranslations = () => (key) => key;', '@favornoms/ui': "export const useTheme = () => ({ mode: 'light' });" };
  const { outputFiles } = await repo('esbuild').build({
    stdin: {
      loader: 'tsx', resolveDir: fileURLToPath(new URL('../../apps/web/src', import.meta.url)), sourcefile: 'local-stack-test.tsx',
      contents: `import * as React from 'react';
        import { createRoot } from 'react-dom/client';
        import { StripeCardForm } from './components/card-payment/stripe-card-form';
        const root = createRoot(document.getElementById('root'));
        let n = 0;
        window.show = (props) => new Promise((done) => root.render(<StripeCardForm key={++n} publishableKey="${pk}" stripeAccount="${THAI.stripeAccount}" locale="en" {...props}
          onApi={(api) => { window.card = api; }} onStateChange={(s) => { if (s !== 'loading') done(s); }} />));`,
    },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' }, logLevel: 'error',
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /^(next-intl|@favornoms\/ui)$/ }, ({ path }) => ({ path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: stub[path], loader: 'js' }));
    } }],
  });
  await repo('esbuild').stop();
  return outputFiles[0].text;
}

let fake, stripe, site, origin, browser, page;
const said = [];
before(async () => {
  const script = await bundle();
  site = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/' ? `<!doctype html><title>form</title><div id="root"></div><script>${script.replaceAll('</script', '<\\/script')}</script>` : '<!doctype html><title>back</title>'));
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${site.address().port}`;
  // Nobody listens for webhooks here.
  fake = await startStripe({ port: 0, webhooks: { platform: 'http://127.0.0.1:9/', connect: 'http://127.0.0.1:9/' }, retrySeconds: [] });
  stripe = new Stripe(STRIPE_ENV.STRIPE_SECRET_KEY, { host: '127.0.0.1', port: new URL(fake.url).port, protocol: 'http', maxNetworkRetries: 0, telemetry: false });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await routeStripe(context, fake.url);
  page = await context.newPage();
  page.on('console', (m) => ['warning', 'error'].includes(m.type()) && said.push(m.text()));
  page.on('pageerror', (e) => said.push(String(e)));
});
after(async () => {
  await browser?.close();
  await fake?.close();
  site?.closeAllConnections();
  site?.close();
});
beforeEach(async () => {
  await page.goto(origin);
  said.length = 0;
});
const intent = (more = {}) => stripe.paymentIntents.create({ amount: 2500, currency: 'usd', payment_method_types: ['card'], ...more }, THAI);
const show = (props = { amountCents: 2500 }) => page.evaluate((p) => window.show(p), props);
const choose = (card) => page.selectOption('[data-stripe-card]', card);
/** The checkout's order of things: submit, then confirm the intent the server made. */
const confirm = (secret, back = `${origin}/back`) => page.evaluate(async ([s, b]) => {
  const { error } = s ? await window.card.submit() : {};
  return error ? { error } : JSON.parse(JSON.stringify(await window.card.confirm(s, b)));
}, [secret, back]);

test('checkout: the form is made before the intent, then paid', async () => {
  assert.equal(await show(), 'ready');
  const pi = await intent();
  assert.equal((await confirm(pi.client_secret)).error.code, 'incomplete_number');
  assert.equal(await page.locator('[data-stripe-card] >> xpath=../..').getByRole('alert').textContent(), 'Your card number is incomplete.');
  await choose('pm_card_visa');
  const { paymentIntent } = await confirm(pi.client_secret);
  assert.deepEqual([paymentIntent.id, paymentIntent.status], [pi.id, 'succeeded']);
  assert.equal(paymentIntent.customer, undefined);
  assert.deepEqual(said, [], 'the installed Stripe packages accept the stand-in without a warning');
});

test('checkout: a form made for another amount, capture or saving is refused, and nothing is charged', async () => {
  await show();
  await choose('pm_card_visa');
  for (const more of [{ amount: 2600 }, { capture_method: 'manual' }, { setup_future_usage: 'off_session' }]) {
    const pi = await intent(more);
    assert.equal((await confirm(pi.client_secret)).error.type, 'invalid_request_error');
    assert.equal((await stripe.paymentIntents.retrieve(pi.id, {}, THAI)).status, 'requires_payment_method');
  }
  await show({ amountCents: 2600, captureMethod: 'manual' });
  await choose('pm_card_visa');
  assert.equal((await confirm((await intent({ amount: 2600, capture_method: 'manual' })).client_secret)).paymentIntent.status, 'requires_capture');
});

test('checkout: a declined card, then 3-D Secure failed and passed on the same intent', async () => {
  await show();
  const pi = await intent();
  await choose('pm_card_chargeDeclinedInsufficientFunds');
  const { error } = await confirm(pi.client_secret);
  assert.deepEqual([error.type, error.code, error.decline_code, error.payment_intent.status], ['card_error', 'card_declined', 'insufficient_funds', 'requires_payment_method']);
  await choose('pm_card_authenticationRequired');
  for (const [press, want] of [['Fail', undefined], ['Complete', 'succeeded']]) {
    const result = confirm(pi.client_secret);
    await page.getByRole('dialog', { name: '3-D Secure' }).getByRole('button', { name: press }).click();
    const r = await result;
    assert.equal(r.paymentIntent?.status, want);
    if (!want) assert.deepEqual([r.error.type, r.error.code], ['invalid_request_error', 'payment_intent_authentication_failure']);
  }
});

test('the save-this-card box, and the saved card offered first the next time', async () => {
  const customer = await stripe.customers.create({}, THAI);
  await show({ amountCents: 2500, saveOption: { storefront: 'Local' } });
  await page.getByRole('checkbox').check();
  await choose('pm_card_visa');
  assert.equal((await confirm((await intent({ customer: customer.id, setup_future_usage: 'off_session' })).client_secret)).paymentIntent.status, 'succeeded');
  const session = await stripe.customerSessions.create({ customer: customer.id, components: { payment_element: { enabled: true, features: { payment_method_redisplay: 'enabled', payment_method_allow_redisplay_filters: ['always', 'unspecified'] } } } }, THAI);
  await show({ amountCents: 900, customerSessionClientSecret: session.client_secret });
  const [saved] = (await stripe.paymentMethods.list({ customer: customer.id }, THAI)).data;
  assert.equal(await page.inputValue('[data-stripe-card]'), saved.id);
  assert.equal((await confirm((await intent({ amount: 900, customer: customer.id })).client_secret)).paymentIntent.payment_method, saved.id);
});

test('the order page: the form of an intent, through the page of the bank and back', async () => {
  for (const [press, want] of [['Fail', 'failed'], ['Complete', 'succeeded']]) {
    const pi = await intent();
    await page.goto(origin);
    assert.equal(await show({ clientSecret: pi.client_secret }), 'ready');
    await choose('redirect:pm_card_authenticationRequired');
    void confirm(null, `${origin}/orders/7?a=1`).catch(() => {});
    await page.getByRole('button', { name: press }).click();
    await page.waitForURL(`${origin}/orders/7?**`);
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { a: '1', payment_intent: pi.id, payment_intent_client_secret: pi.client_secret, redirect_status: want });
  }
  await page.goto(origin);
  const done = await intent({ confirm: true, payment_method: 'pm_card_visa' });
  assert.equal(await show({ clientSecret: done.client_secret }), 'failed', 'a paid intent has no form');
});

test('what the app does not use yet: confirmSetup, handleNextAction, retrievePaymentIntent', async () => {
  await show();
  const customer = await stripe.customers.create({}, THAI);
  const si = await stripe.setupIntents.create({ customer: customer.id, payment_method_types: ['card'] }, THAI);
  const pi = await intent({ confirm: true, payment_method: 'pm_card_authenticationRequired' });
  assert.equal(pi.status, 'requires_action');
  const next = page.evaluate(async ([key, account, secret]) => {
    const s = window.Stripe(key, { stripeAccount: account });
    const seen = await s.retrievePaymentIntent(secret);
    return [seen.paymentIntent.status, (await s.handleNextAction({ clientSecret: secret })).paymentIntent.status, (await s.handleNextAction({ clientSecret: secret })).error.code];
  }, [pk, THAI.stripeAccount, pi.client_secret]);
  await page.getByRole('button', { name: 'Complete' }).click();
  assert.deepEqual(await next, ['requires_action', 'succeeded', 'payment_intent_unexpected_state']);
  await page.evaluate(([key, account, secret, back]) => {
    const s = window.Stripe(key, { stripeAccount: account });
    const elements = s.elements({ clientSecret: secret });
    const node = document.body.appendChild(document.createElement('div'));
    elements.create('payment').on('ready', () => {
      node.querySelector('select').value = 'pm_card_visa';
      node.querySelector('select').dispatchEvent(new Event('change'));
      void s.confirmSetup({ elements, confirmParams: { return_url: back } });
    }).mount(node);
  }, [pk, THAI.stripeAccount, si.client_secret, `${origin}/saved`]);
  await page.waitForURL(`${origin}/saved?**`);
  assert.equal(new URL(page.url()).searchParams.get('setup_intent'), si.id);
  assert.equal((await stripe.setupIntents.retrieve(si.id, {}, THAI)).status, 'succeeded');
});

test('Checkout opens in the browser, and nothing else of Stripe does', async () => {
  const product = await stripe.products.create({ name: 'Base plan' });
  const price = await stripe.prices.create({ product: product.id, currency: 'usd', unit_amount: 9900, recurring: { interval: 'month' } });
  const customer = await stripe.customers.create({});
  const session = await stripe.checkout.sessions.create({ mode: 'subscription', customer: customer.id, line_items: [{ price: price.id, quantity: 1 }], success_url: `${origin.replace('http:', 'https:')}/plan?session_id={CHECKOUT_SESSION_ID}` });
  await page.goto(session.url);
  await page.getByLabel('Card').selectOption('pm_card_chargeDeclined');
  await page.getByRole('button', { name: 'Subscribe' }).click();
  assert.equal(await page.getByRole('alert').textContent(), 'Your card was declined.');
  await page.getByLabel('Card').selectOption('pm_card_visa');
  await page.getByRole('button', { name: 'Subscribe' }).click();
  await page.waitForURL(`${origin}/plan?session_id=${session.id}`);
  assert.equal((await stripe.checkout.sessions.retrieve(session.id)).status, 'complete');
  for (const url of ['https://api.stripe.com/v1/payment_intents', 'https://m.stripe.network/inner.html', 'https://dashboard.stripe.com/'])
    assert.equal(await page.evaluate((u) => fetch(u, { mode: 'no-cors' }).then(() => 'reached', () => 'blocked'), url), 'blocked');
});
