// The main flows of the product in the real apps: node up.mjs --apps, then node --test scripts/local-stack/flows.test.mjs.
// It starts by restoring the pristine database, so not while somebody else is testing. Screenshots: .data/shots/flow-*.png.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { BRANCHES, URLS } from './config.mjs';
import { closeAll, open, reset, sql, STORE } from './pw.mjs';

const B = BRANCHES.hamburger;
let cash, card; // order numbers, handed from one test to the next

const order = async (number) => (await sql(`select o.status, o.channel, p.method, p.status as paid, p.gateway_charge_id as intent
  from orders o left join payments p on p.order_id = o.id where o.order_number = $1`, [number]))[0];
/** The database follows the screen: by a webhook, or a moment after the press. */
const until = async (why, what) => { for (const end = Date.now() + 20_000; Date.now() < end;) { const v = await what(); if (v) return v; await new Promise((r) => setTimeout(r, 200)); } assert.fail(why); };
/** No page error, failed request, missing translation, overflow or call to the outside in the whole visit. */
const leave = async (session) => { assert.deepEqual(await session.check(), []); await session.close(); };

/** From the menu to a filled in checkout. */
async function choose({ page, go }, options = []) {
  await page.getByText('Collect it at the restaurant').click();
  await page.getByText('Double Smash Spicy').last().click();
  const dish = page.getByRole('dialog').last();
  for (const name of options) await dish.getByText(name, { exact: true }).click();
  await dish.getByRole('button', { name: /^Add/ }).click();
  await dish.waitFor({ state: 'hidden' });
  await go(`${STORE}/checkout`);
}
async function place({ page }) {
  await page.getByRole('button', { name: /Place order/ }).click();
  await page.waitForURL(/\/orders\/A-/);
  return page.url().match(/A-[\w-]+/)[0];
}

before(reset);
after(closeAll);

test('a new customer orders a dish with options for pickup and pays at the store', async () => {
  const c = await open('guest', { viewport: 'phone' }), { page } = c;
  await c.go(`${STORE}/sign-in`);
  await page.getByRole('button', { name: 'Essential only' }).click();
  await page.getByRole('button', { name: 'Register' }).click();
  await page.getByPlaceholder('Your name').fill('Nina New');
  await page.locator('input[type=tel]').fill('(555) 010-0099');
  await page.locator('input[type=password]').fill('local-only-1234'); // a test value for this PC
  await page.getByRole('button', { name: 'Create account' }).click();
  await choose(c, ['Large', 'Bacon']);
  await page.getByRole('button', { name: /^Cash/ }).click();
  cash = await place(c);
  await c.shot('flow-1-cash', { fullPage: true });
  const { intent, ...o } = await order(cash);
  assert.deepEqual(o, { status: 'confirmed', channel: 'pickup', method: 'cash', paid: 'pending' });
  const [{ options }] = await sql('select modifiers::text as options from order_items i join orders o on o.id = i.order_id where order_number = $1', [cash]);
  assert.match(options, /Large.*Bacon|Bacon.*Large/);
  await leave(c);
});

test('a declined card is refused on the checkout', async () => {
  const c = await open('customer2', { viewport: 'phone' });
  await choose(c);
  await c.page.selectOption('[data-stripe-card]', 'pm_card_chargeDeclined');
  await c.page.getByRole('button', { name: /Place order/ }).click();
  await c.page.getByRole('alert').filter({ hasText: /declined/i }).waitFor();
  await c.shot('flow-2-declined', { fullPage: true });
  assert.match(c.page.url(), /\/checkout/);
  await c.close();
});

test('a customer pays by card, and the webhook of the fake Stripe confirms the order', async () => {
  const c = await open('customer1', { viewport: 'phone' });
  await choose(c);
  await c.page.selectOption('[data-stripe-card]', 'pm_card_visa');
  card = await place(c);
  await c.page.getByText('Paid by card').waitFor();
  await c.shot('flow-3-card', { fullPage: true });
  const o = await order(card);
  assert.deepEqual([o.status, o.method, o.paid], ['confirmed', 'card', 'completed']);
  const { webhooks } = await (await fetch(`${URLS.stripe}/_test/objects?type=event`)).json();
  assert.ok(webhooks.events.some((e) => e.type === 'payment_intent.succeeded' && e.object === o.intent && e.status === 'delivered'), 'the webhook was delivered');
  await leave(c);
});

test('the owner sees both orders, and the kitchen takes them from new to completed', async () => {
  const o = await open('owner'); await o.go(`/b/${B}/orders`);
  for (const number of [cash, card]) await o.page.getByRole('row', { name: new RegExp(`${number}.*Confirmed`, 's') }).waitFor();
  await o.shot('flow-4-orders'); await leave(o);

  const k = await open('kitchen'); await k.go('/');
  for (const number of [cash, card]) await k.page.getByText(`#${number.slice(-4)}`).waitFor(); // a ticket shows the short number
  await k.shot('flow-4-kitchen');
  // One press moves one order on, so both have passed a column before the next column begins.
  for (const [button, next] of [['Start cooking', 'preparing'], ['Mark ready', 'ready'], ['Bump', 'completed']]) {
    for (const count of [1, 2]) {
      await k.page.getByRole('button', { name: button, exact: true }).first().click();
      await until(`${button}: no order became ${next}`, async () => (await sql('select 1 from orders where order_number = any($1) and status = $2', [[cash, card], next])).length === count);
    }
  }
  await leave(k);
});

test('the counter sells a drink for cash', async () => {
  const c = await open('cashier'), { page } = c; await c.go(`/counter/${B}`);
  await page.getByRole('button', { name: /Fresh Lemonade/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Add/ }).click();
  await page.getByText('Pickup', { exact: true }).click();
  await page.getByRole('button', { name: /^Charge/ }).click();
  await page.getByText(/^Cash · /).click();
  await page.getByRole('button', { name: 'Exact' }).click(); // completes the sale
  const [sale] = await until('no paid sale was recorded', async () => { const r = await sql(`select o.status, p.method from orders o join payments p on p.order_id = o.id where o.order_number like 'A-%' and o.source = 'counter' and p.status = 'completed'`); return r.length && r; });
  assert.deepEqual([sale.status, sale.method], ['confirmed', 'cash']);
  await c.shot('flow-5-till'); await leave(c);
});

test('the owner refunds the card order', async () => {
  const o = await open('owner'), { page } = o; await o.go(`/b/${B}/orders`);
  await page.getByRole('row', { name: new RegExp(card) }).getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Issue refund' }).click();
  await page.getByRole('button', { name: 'Custom amount' }).click(); // it starts at the whole amount
  await page.getByRole('button', { name: 'Issue refund' }).last().click();
  await page.getByText(/was refunded to the customer/).waitFor();
  await o.shot('flow-6-refund');
  const { status, paid } = await order(card);
  assert.deepEqual([status, paid], ['refunded', 'refunded']);
  await page.getByRole('button', { name: 'Done' }).click();
  await o.go(`/b/${B}/orders`); // a real fault: about one refresh of this list in four never reaches the screen (Next 15.5.18, README.md)
  await page.getByRole('row', { name: new RegExp(`${card}.*Refunded`, 's') }).waitFor();
  await leave(o);
});

test('the platform admin opens the console, and nobody else can', async () => {
  const p = await open('platform');
  for (const to of ['/platform', '/platform/subscriptions']) assert.equal((await p.go(to)).status(), 200);
  await p.page.getByText('Demo-FavorNoms').first().waitFor();
  await p.shot('flow-7-platform'); await leave(p);
  const o = await open('owner'); await o.go('/platform');
  await o.page.getByText('Platform admin only.').waitFor();
  await o.close();
});
