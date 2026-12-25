// The local stack through the real supabase-js: node up.mjs, then node --test scripts/local-stack/server.test.mjs.
// It writes to the local database and restores the pristine one at the end, so not while somebody else is testing.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { BRANCHES, KEYS, PASSWORD, RESTAURANT, URLS, USERS } from './config.mjs';
import { isDue } from './cron.mjs';

const { createClient } = createRequire(new URL('../../packages/database/package.json', import.meta.url))('@supabase/supabase-js');
const client = (key = KEYS.publishable) => createClient(URLS.api, key, { auth: { persistSession: false, autoRefreshToken: false } });
const B = BRANCHES.hamburger, admin = client(KEYS.secret), anon = client(), people = {};
const ok = ({ data, error, ...rest }) => { assert.equal(error, null, JSON.stringify(error)); return rest.count == null ? data : { data, count: rest.count }; };
const local = async (path, body) => (await fetch(`${URLS.api}/local/${path}`, body === undefined ? {} : { method: 'POST', headers: { apikey: KEYS.secret }, body: JSON.stringify(body) })).json();
const sql = async (text, params) => { const r = await local('sql', { sql: text, params }); assert.ok(r.rows, r.message); return r.rows; };
async function as(name) { // a signed-in client, once per person
  if (!people[name]) { const c = client(); ok(await c.auth.signInWithPassword({ email: `${name}@local.test`, password: PASSWORD })); people[name] = c; }
  return people[name];
}
const until = async (what, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = await what(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } assert.fail('waited in vain'); };
const picture = (type = 'image/png') => new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type });

before(async () => { const h = await local('health').catch(() => null); assert.ok(h?.functions, 'start it first: node scripts/local-stack/up.mjs'); });
after(async () => { for (const c of [admin, anon, ...Object.values(people)]) await c.removeAllChannels(); });

test('a cron expression is due when pg_cron says so', () => {
  const at = new Date('2026-12-25T09:23:00Z'); // a Friday
  for (const s of ['* * * * *', '23 9 * * *', '*/23 * * * *', '20-25 9 25 12 5', '1,23 * * * *', '30 seconds']) assert.ok(isDue(s, at), s);
  for (const s of ['*/5 * * * *', '23 8 * * *', '23 9 * * 0']) assert.ok(!isDue(s, at), s);
  assert.ok(isDue('30 seconds', new Date('2026-12-25T09:23:30Z')) && !isDue('* * * * *', new Date('2026-12-25T09:23:30Z')));
});

test('every local person signs in, and the token says who', async () => {
  for (const name of ['owner', 'manager', 'platform', 'other-owner', 'admin', 'cashier', 'cashier2', 'kitchen', 'kitchen2', 'driver']) {
    const { user } = ok(await (await as(name)).auth.getUser());
    assert.equal(user.email, `${name}@local.test`);
  }
  assert.equal(ok(await people.owner.auth.getUser()).user.id, USERS.owner);
  const diner = people.diner = client();
  const { data } = await diner.functions.invoke('customer-auth', { body: { mode: 'login', phone: '+15550100001', password: PASSWORD, branch_id: B } });
  assert.equal(data?.status, 'login', data?.error);
  assert.equal(ok(await diner.auth.setSession(data)).user.id, USERS.customers[0]);
  const bad = await client().auth.signInWithPassword({ email: 'owner@local.test', password: 'wrong' });
  assert.deepEqual([bad.error.status, bad.error.code], [400, 'invalid_credentials']);
});

test('refresh, sign out, and a new password', async () => {
  const c = client(), first = ok(await c.auth.signInWithPassword({ email: 'kitchen2@local.test', password: PASSWORD })).session;
  const second = ok(await c.auth.refreshSession()).session;
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal((await c.auth.updateUser({ password: PASSWORD })).error.code, 'same_password');
  assert.equal((await c.auth.updateUser({ password: 'x' })).error.code, 'weak_password');
  ok(await c.auth.updateUser({ password: 'another-local-1', data: { full_name: 'Kay' } }));
  assert.equal(ok(await client().auth.signInWithPassword({ email: 'kitchen2@local.test', password: 'another-local-1' })).user.user_metadata.full_name, 'Kay');
  assert.equal((await c.auth.signOut()).error, null);
  assert.equal((await client().auth.getUser(second.access_token)).error.name, 'AuthSessionMissingError');
  assert.equal((await client().auth.refreshSession({ refresh_token: second.refresh_token })).error.code, 'refresh_token_not_found');
});

test('sign up by e-mail: nothing works before the link, the link works once', async () => {
  const c = client(), email = 'new-owner@local.test';
  const made = ok(await c.auth.signUp({ email, password: PASSWORD, options: { data: { full_name: 'New' }, emailRedirectTo: 'http://localhost:3004/onboarding' } }));
  assert.equal(made.session, null);
  assert.equal((await c.auth.signInWithPassword({ email, password: PASSWORD })).error.code, 'email_not_confirmed');
  assert.equal((await c.auth.resend({ type: 'signup', email })).error.code, 'over_email_send_rate_limit');
  const mail = (await local('outbox')).mail.find((m) => m.data.to === email), link = new URL(mail.data.link);
  assert.equal(link.pathname, '/auth/confirm');
  assert.equal(link.searchParams.get('next'), 'http://localhost:3004/onboarding');
  const use = { token_hash: link.searchParams.get('token_hash'), type: link.searchParams.get('type') };
  assert.equal(ok(await c.auth.verifyOtp(use)).user.email, email);
  assert.equal((await client().auth.verifyOtp(use)).error.code, 'otp_expired');
  assert.deepEqual(ok(await client().auth.signUp({ email, password: PASSWORD })).user.identities, []); // an address in use is not given away
});

test('a guest reads the menu and nothing that is private', async () => {
  const items = ok(await anon.from('menu_items').select('id,name,price,category:menu_categories(name),menu_item_modifiers(modifier_groups(name,modifier_options(name,price_delta)))').eq('branch_id', B).limit(5));
  assert.equal(items.length, 5);
  assert.ok(items[0].category.name);
  assert.deepEqual(ok(await anon.from('orders').select('id')), []);
  const refused = await anon.from('orders').update({ status: 'cancelled' }).eq('branch_id', B).select();
  assert.ok(refused.error ? refused.status === 401 && refused.error.code === '42501' : refused.data.length === 0);
});

test('RLS and grants: other people\'s rows stay out of reach', async () => {
  const other = await as('other-owner'), cashier = await as('cashier');
  assert.deepEqual(ok(await other.from('orders').select('id').eq('branch_id', B)), []);
  assert.ok(ok(await cashier.from('orders').select('id').eq('branch_id', B)).length > 0);
  assert.deepEqual(ok(await cashier.from('orders').select('id').eq('branch_id', BRANCHES.thai)), []);
  const insert = await other.from('menu_items').insert({ branch_id: B, name: 'x', price: 1 });
  assert.deepEqual([insert.status, insert.error.code], [403, '42501']);
  assert.equal(ok(await admin.from('orders').select('id', { count: 'exact' }).limit(1)).count, (await sql('select count(*)::int as n from orders'))[0].n);
});

test('embeds of every shape', async () => {
  const c = await as('owner');
  const order = ok(await c.from('orders').select('id,table:tables(table_number),deliveries(id,status,driver:drivers(full_name)),payments(id,method),order_items!inner(id,item_name)').eq('channel', 'delivery').order('created_at', { ascending: false }).order('item_name', { referencedTable: 'order_items' }).limit(1).single());
  assert.equal(order.table, null); // many to one, empty
  assert.ok(order.deliveries.status && Array.isArray(order.payments)); // one to one is an object, one to many a list
  const page = ok(await c.from('customers').select('id,recent:orders(id,created_at)', { count: 'exact' }).eq('branch_id', B).order('created_at', { referencedTable: 'recent', ascending: false }).limit(2, { referencedTable: 'recent' }).or('full_name.ilike.%local%,phone.ilike."%0100%"').order('id').range(0, 1));
  assert.ok(page.data.length === 2 && page.count > 2 && page.data.every((r) => r.recent.length <= 2));
  assert.ok(ok(await c.from('order_items').select('item_name,orders!inner(status)').eq('orders.status', 'completed').limit(3)).every((r) => r.orders.status === 'completed'));
  assert.equal(ok(await c.from('branches').select('wait:settings->prep_time_min').eq('id', B).single()).wait, 15);
});

test('insert, update, upsert, delete give back what was asked', async () => {
  const c = await as('manager');
  const [made] = ok(await c.from('menu_categories').insert([{ branch_id: B, name: 'Local test' }]).select('id,name'));
  assert.deepEqual(Object.keys(made), ['id', 'name']);
  assert.equal(ok(await c.from('menu_categories').update({ name: "it's; -- \"quoted\"" }).eq('id', made.id).select('name').single()).name, "it's; -- \"quoted\"");
  assert.equal(ok(await c.from('menu_categories').upsert({ id: made.id, branch_id: B, name: 'Again' }).select().single()).name, 'Again');
  assert.equal((await c.from('menu_categories').delete().eq('id', made.id)).error.code, '42501'); // live gives nobody that grant
  assert.equal(ok(await admin.from('menu_categories').delete({ count: 'exact' }).eq('id', made.id).select('id')).count, 1);
});

test('errors have PostgREST\'s codes', async () => {
  const none = await anon.from('branches').select('id').eq('id', USERS.owner).single();
  assert.deepEqual([none.status, none.error.code], [406, 'PGRST116']);
  assert.equal(ok(await anon.from('branches').select('id').eq('id', USERS.owner).maybeSingle()), null);
  const missing = await anon.rpc('no_such_function', { a: 1 });
  assert.deepEqual([missing.status, missing.error.code], [404, 'PGRST202']);
  const raised = await (await as('cashier')).rpc('upsert_customer_address', { p_customer_id: USERS.owner, p_label: '', p_line1: '', p_line2: '', p_city: '', p_state: '', p_postal_code: '', p_lat: 1, p_lng: 1 });
  assert.deepEqual([raised.status, raised.error.code, raised.error.message], [400, 'P0001', 'forbidden']);
  assert.equal((await fetch(`${URLS.api}/rest/v1/branches`, { headers: { apikey: 'nope' } })).status, 401);
  assert.equal((await fetch(`${URLS.api}/rest/v1/branches`, { headers: { apikey: KEYS.publishable, authorization: 'Bearer a.b.c' } })).status, 401);
  assert.equal((await fetch(`${URLS.api}/rest/v1/branches`, { headers: { apikey: KEYS.publishable, origin: 'https://example.com' } })).status, 403); // another site in the browser
});

test('a realtime change reaches who may read it, and nobody else', async () => {
  const seen = { cashier: [], other: [], filtered: [] };
  const [order] = ok(await admin.from('orders').select('id,customer_notes').eq('branch_id', B).limit(1));
  const listen = async (name, key, filter) => {
    const c = await as(name);
    await c.realtime.setAuth();
    await new Promise((done, fail) => c.channel(`t-${key}`).on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter }, (p) => seen[key].push(p)).subscribe((s, e) => (s === 'SUBSCRIBED' ? done() : s === 'CHANNEL_ERROR' && fail(e))));
  };
  await listen('cashier', 'cashier', `branch_id=eq.${B}`);
  await listen('other-owner', 'other');
  await listen('manager', 'filtered', `branch_id=eq.${BRANCHES.thai}`);
  ok(await admin.from('orders').update({ customer_notes: 'realtime' }).eq('id', order.id));
  const [change] = await until(() => seen.cashier.length && seen.cashier);
  assert.deepEqual([change.eventType, change.new.id, change.new.customer_notes, change.old], ['UPDATE', order.id, 'realtime', { id: order.id }]);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([seen.other, seen.filtered], [[], []]);
});

test('storage follows the policies and the bucket\'s limits', async () => {
  const c = await as('manager'), name = `menu/${B}/a b.png`;
  ok(await c.storage.from('branch-assets').upload(name, picture()));
  assert.equal((await c.storage.from('branch-assets').upload(name, picture())).error.message, 'The resource already exists');
  ok(await c.storage.from('branch-assets').upload(name, picture(), { upsert: true }));
  const res = await fetch(c.storage.from('branch-assets').getPublicUrl(name).data.publicUrl);
  assert.deepEqual([res.status, res.headers.get('content-type'), (await res.arrayBuffer()).byteLength], [200, 'image/png', 8]);
  assert.equal(ok(await c.storage.from('branch-assets').list(`menu/${B}`))[0].name, 'a b.png');
  assert.match((await (await as('other-owner')).storage.from('branch-assets').upload(`menu/${B}/b.png`, picture())).error.message, /row-level security/);
  assert.match((await c.storage.from('branch-assets').upload(`menu/${B}/c.txt`, picture('text/plain'))).error.message, /mime type/);
  ok(await admin.storage.from('receipts').upload('x/r.png', picture()));
  const { signedUrl } = ok(await admin.storage.from('receipts').createSignedUrl('x/r.png', 60));
  assert.equal((await fetch(signedUrl)).status, 200);
  assert.equal((await fetch(signedUrl.slice(0, -2))).status, 400);
  assert.equal((await fetch(admin.storage.from('receipts').getPublicUrl('x/r.png').data.publicUrl)).status, 400);
  assert.equal(ok(await c.storage.from('branch-assets').remove([name])).length, 1);
});

test('a pay-at-store pickup order, then the notify worker sends its messages nowhere', async () => {
  const items = ok(await anon.from('menu_items').select('id,name,menu_item_modifiers(modifier_group_id)').eq('branch_id', B).eq('is_active', true).eq('out_of_stock', false).order('price'));
  const plain = items.find((i) => !i.menu_item_modifiers.length) ?? assert.fail('no dish without options');
  const { data, error } = await people.diner.functions.invoke('place-order', { body: { branch_id: B, channel: 'pickup', payment_method: 'cash', customer_name: 'Ava Local', customer_phone: '+15550100001', items: [{ menu_item_id: plain.id, quantity: 2 }] } });
  assert.equal(error, null, error && `${error.context.status} ${await error.context.text()}`);
  const [order] = await sql('select id, status, channel, total from orders order by created_at desc limit 1');
  assert.ok(JSON.stringify(data).includes(order.id), JSON.stringify(data));
  assert.equal(order.channel, 'pickup');
  const manager = await as('manager'); // the diner is told when the food is ready
  for (const status of ['confirmed', 'preparing', 'ready']) assert.equal(ok(await manager.from('orders').update({ status }).eq('id', order.id).select('status').single()).status, status);
  const messages = () => sql(`select template, status, last_error from notifications_outbox where variables->>'order_id' = $1`, [order.id]);
  assert.deepEqual((await messages()).map((m) => m.template), ['order_ready_pickup']);
  const { ran, http } = await local('tick?job=notify-worker-tick', {});
  assert.equal(ran[0].status, 'succeeded', ran[0].message);
  assert.ok(http.length && http.every((h) => h.status === 200), JSON.stringify(http));
  const [done] = await messages();
  assert.ok(!['pending', 'sending', 'sent'].includes(done.status), JSON.stringify(done));
});

test('an invitation by e-mail, and the token live wants for it', async () => {
  const email = 'invited@local.test', body = { email, role: 'cashier', restaurant_id: RESTAURANT, branch_id: B, delivery: 'email' };
  assert.equal((await anon.functions.invoke('invite-staff', { body })).error.context.status, 401);
  const { error } = await (await as('owner')).functions.invoke('invite-staff', { body });
  assert.equal(error, null, error && await error.context.text());
  const link = new URL((await local('outbox')).mail.find((m) => m.data.to === email && m.data.mail === 'invite').data.link);
  const { user } = ok(await client().auth.verifyOtp({ token_hash: link.searchParams.get('token_hash'), type: 'invite' }));
  assert.equal(user.email, email);
});

test('functions of the shapes nobody uses today answer as PostgREST does', async () => {
  await sql(`create function public.local_one_column() returns table (n int) language sql as 'select generate_series(1, 2)'`);
  await sql(`create function public.local_many() returns setof int language sql as 'select generate_series(1, 1500)'`);
  await sql('grant execute on function public.local_one_column(), public.local_many() to anon');
  await local('schema', {});
  assert.deepEqual(ok(await anon.rpc('local_one_column')), [{ n: 1 }, { n: 2 }]);
  assert.equal(ok(await anon.rpc('local_many')).length, 1000);
});

test('the made-up past is in the past', async () => {
  const [seeded] = await sql(`select count(*) filter (where completed_at > created_at + interval '2 hours')::int as late,
    (select count(*)::int from order_ratings where created_at > now()) as future from orders where created_at < now() - interval '1 day'`);
  assert.deepEqual(seeded, { late: 0, future: 0 });
});

test('a call to the outside is refused by the queue, and a reset brings the pristine database back', async () => {
  await sql(`select net.http_post('https://example.com/never', '{}')`);
  const [refused] = await until(() => sql(`select error_msg from net._http_response where error_msg is not null order by id desc limit 1`).then((r) => r.length && r));
  assert.match(refused.error_msg, /outside this PC/);
  const resets = await Promise.all([local('reset', {}), local('reset', {})]); // two at once took the server down
  assert.ok(resets.every((r) => r.ok), JSON.stringify(resets));
  assert.equal((await sql(`select count(*)::int as n from auth.users where email = 'new-owner@local.test'`))[0].n, 0);
});
