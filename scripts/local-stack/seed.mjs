// The local people, customers and past orders. Everything here is made up. load.mjs runs it once, in one transaction,
// on a database that has the schema and demo.json; the app's own triggers are on, so derived rows are the real thing.
import { BRANCHES, PASSWORD, RESTAURANT, STRIPE_ACCOUNTS, URLS, USERS, WORKERS } from './config.mjs';

const STAFF = [['owner', 'Olivia Owner'], ['admin', 'Adam Admin'], ['manager', 'Manny Manager'], ['cashier', 'Cass Cashier'], ['kitchen', 'Kit Kitchen'],
  ['cashier2', 'Cleo Cashier'], ['kitchen2', 'Kim Kitchen']];
// Three live within 200 m of each other, and so do the other three: the customer map draws a group from three people up.
const CUSTOMERS = [
  ['Ava Local', '101 Test Oak Ln', '77385', 30.1950, -95.4560], ['Ben Local', '103 Test Oak Ln', '77385', 30.1953, -95.4563],
  ['Chloe Local', '107 Test Oak Ln', '77385', 30.1948, -95.4556], ['Dan Local', '12 Test Creek Dr', '77381', 30.1700, -95.4800],
  ['Ella Local', '14 Test Creek Dr', '77381', 30.1703, -95.4803], ['Finn Local', '18 Test Creek Dr', '77381', 30.1698, -95.4797],
];
// Customer 1 never ordered at Food Thai Thai, and customer 3 only at Hamburger: supabase/tests counts on it.
// days ago, hour in Texas, branch, customer (0 = a guest), channel, method, end, tip
const ORDERS = [
  [58, 12, 'hamburger', 1, 'pickup', 'cash', 'completed', 0], [55, 18, 'hamburger', 2, 'delivery', 'card', 'completed', 4],
  [52, 19, 'hamburger', 3, 'delivery', 'card', 'completed', 3], [49, 11, 'thai', 4, 'pickup', 'card', 'completed', 2],
  [46, 13, 'hamburger', 4, 'dine_in', 'cash', 'completed', 5], [43, 17, 'hamburger', 5, 'delivery', 'transfer', 'cancelled', 0],
  [40, 12, 'hamburger', 6, 'delivery', 'card', 'completed', 4], [37, 20, 'thai', 2, 'delivery', 'card', 'completed', 6],
  [34, 12, 'hamburger', 0, 'dine_in', 'cash', 'completed', 0], [31, 18, 'hamburger', 1, 'delivery', 'card', 'completed', 5],
  [28, 10, 'catering', 4, 'pickup', 'card', 'completed', 0], [26, 13, 'hamburger', 2, 'pickup', 'cash', 'completed', 1],
  [24, 19, 'hamburger', 5, 'delivery', 'card', 'completed', 3], [21, 12, 'thai', 2, 'pickup', 'transfer', 'completed', 0],
  [19, 18, 'hamburger', 3, 'delivery', 'card', 'completed', 4], [17, 14, 'hamburger', 0, 'pickup', 'cash', 'cancelled', 0],
  [14, 12, 'hamburger', 4, 'delivery', 'card', 'completed', 2], [12, 19, 'thai', 5, 'delivery', 'card', 'completed', 5],
  [10, 11, 'hamburger', 6, 'pickup', 'card', 'completed', 1], [8, 18, 'hamburger', 1, 'delivery', 'card', 'completed', 4],
  [6, 13, 'hamburger', 2, 'delivery', 'card', 'completed', 3], [5, 12, 'catering', 1, 'delivery', 'card', 'completed', 10],
  [4, 19, 'hamburger', 5, 'dine_in', 'card', 'completed', 6], [3, 18, 'hamburger', 3, 'delivery', 'card', 'cancelled', 0],
  [2, 12, 'thai', 6, 'pickup', 'card', 'completed', 2], [1, 18, 'hamburger', 4, 'delivery', 'card', 'completed', 4],
];

export async function seed(q) {
  // People. handle_new_user makes the customers and drivers rows from the metadata, as on a real sign-up.
  const people = [
    ...STAFF.map(([role, name]) => [USERS[role], `${role}@local.test`, { full_name: name }, {}]),
    [USERS.platform, 'platform@local.test', { full_name: 'Pat Platform' }, { is_platform_admin: true }],
    [USERS.otherOwner, 'other-owner@local.test', { full_name: 'Otto Other' }, {}],
    [USERS.driver, 'driver@local.test', { signup_type: 'driver', full_name: 'Drew Driver', phone: '+15550200001' }, {}],
    // The rider app's own form signs in by phone, through driver-auth, which looks for this kind of address.
    [USERS.driver2, 'd15550200002@driver.favornoms.local', { signup_type: 'driver', full_name: 'Dee Driver', phone: '+15550200002' }, {}],
    // Likewise the storefront: a phone number and a password, through customer-auth.
    ...CUSTOMERS.map(([name], i) => [USERS.customers[i], `c1555010000${i + 1}@customer.favornoms.local`,
      { signup_type: 'customer', branch_id: BRANCHES.hamburger, full_name: name, phone: `+1555010000${i + 1}` }, {}]),
  ];
  const { rows: [{ hash }] } = await q(`select extensions.crypt($1, extensions.gen_salt('bf', 6)) as hash`, [PASSWORD]);
  for (const [id, email, meta, app] of people) {
    await q(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_user_meta_data, raw_app_meta_data,
        confirmation_token, recovery_token, email_change_token_new, email_change, created_at, updated_at)
      values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, $3, now() - interval '70 days', $4::jsonb || '{"email_verified": true}',
        $5::jsonb || '{"provider": "email", "providers": ["email"]}', '', '', '', '', now() - interval '70 days', now())`, [id, email, hash, meta, app]);
    await q(`insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
      values ($1::text, $1::uuid, jsonb_build_object('sub', $1::text, 'email', $2::text, 'email_verified', true), 'email', now(), now(), now())`, [id, email]);
  }
  // admin, cashier and kitchen work at Hamburger only; owner, manager, cashier2 and kitchen2 at every branch.
  for (const [role] of STAFF) {
    await q(`insert into public.staff_members (user_id, restaurant_id, branch_id, role, status, invited_email, accepted_at, created_at)
      values ($1, $2, $3, $4, 'active', $5, now() - interval '70 days', now() - interval '70 days')`,
    [USERS[role], RESTAURANT, ['admin', 'cashier', 'kitchen'].includes(role) ? BRANCHES.hamburger : null, role.replace('2', ''), `${role}@local.test`]);
  }

  // A second, small restaurant on a trial: somebody else's data, which nobody above may see.
  await q(`insert into public.restaurants (id, owner_user_id, slug, name) values ('11111111-1111-1111-1111-111111111111', $1, 'local-other', 'Other Local Place')`, [USERS.otherOwner]);
  await q(`select private.billing_apply_selection('11111111-1111-1111-1111-111111111111', 'trial', '{}'::uuid[], 1, 'trialing', null, null, null)`);
  await q(`insert into public.branches (id, restaurant_id, slug, name, geo_location)
    values ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'main', 'Other Main', extensions.st_setsrid(extensions.st_makepoint(-95.3698, 29.7604), 4326)::extensions.geography)`);

  // Every branch open all day: a branch with no hours rows is always open (is_branch_open), and delivery and pickup follow it.
  await q(`update public.branches set settings = settings || jsonb_build_object('delivery_hours_enabled', false, 'pickup_hours_enabled', false,
      'schedule_hours_enabled', false, 'asap_delivery_enabled', true,
      'payment_methods', '{"asap": {"card": true, "cash": true, "transfer": true}, "scheduled": {"card": true, "cash": true, "transfer": true}}'::jsonb,
      'qr_transfer', jsonb_build_object('account_name', 'Local Test Only', 'image_url', icon_192_url, 'instructions', 'A test. Send no money.'))
    where restaurant_id = $1`, [RESTAURANT]);
  // Photos may come from the project's own public storage only, not from a stock photo site.
  for (const table of ['menu_items', 'combo_sets']) await q(`update public.${table} set image_url = null where image_url !~ '^https://[a-z]+\\.supabase\\.co/'`);
  // The picture on top of a storefront without one comes from such a site too: the demo gets a photo of a dish.
  await q(`update public.restaurants set storefront = coalesce(storefront, '{}') || jsonb_build_object('hero_url',
      (select image_url from public.menu_items where image_url is not null order by display_order, id limit 1)) where id = $1`, [RESTAURANT]);
  // Two codes of the demo end on New Year's Eve 2026.
  await q(`update public.promos set ends_at = null where code in ('WELCOME10', 'FREESHIP')`);
  for (const [branch, account] of Object.entries(STRIPE_ACCOUNTS)) {
    await q(`insert into public.branch_payment_accounts (branch_id, stripe_account_id, charges_enabled, payouts_enabled, details_submitted) values ($1, $2, true, true, true)`, [BRANCHES[branch], account]);
  }

  const fn = `${URLS.api}/functions/v1/`;
  await q(`insert into private.app_settings (key, value) select * from jsonb_each_text($1)`, [{
    notify_worker_url: `${fn}notify-worker`, notify_worker_secret: WORKERS.NOTIFY_WORKER_SECRET,
    payments_worker_url: `${fn}payments-worker`, payments_worker_secret: WORKERS.PAYMENTS_WORKER_SECRET,
    courier_worker_url: `${fn}courier-worker`, courier_worker_secret: WORKERS.COURIER_WORKER_SECRET,
    pos_worker_url: `${fn}integration-sync`, pos_worker_secret: WORKERS.POS_WORKER_SECRET,
  }]);
  await q(`insert into private.link_tracking_secret (secret) values (encode(extensions.digest('local-only', 'sha256'), 'hex'))`);

  // Riders: checked, driver@ approved at every branch of the demo and the other one at Hamburger, parked near the Hamburger branch, not on shift.
  await q(`update public.drivers set kyc_status = 'verified', kyc_verified_at = now(), vehicle_type = 'car', vehicle_plate = 'LOCAL-1',
      current_location = extensions.st_setsrid(extensions.st_makepoint(-95.4520, 30.1880), 4326)::extensions.geography, location_updated_at = now()`);
  await q(`insert into public.driver_approvals (driver_id, branch_id, status, applied_at, reviewed_at, reviewed_by)
    select d.id, b.id, 'approved', now() - interval '65 days', now() - interval '65 days', $1 from public.drivers d join public.branches b
      on b.restaurant_id = $2 and (d.user_id = $3 or b.id = $4)`, [USERS.owner, RESTAURANT, USERS.driver, BRANCHES.hamburger]);
  const { rows: [{ id: driver }] } = await q(`select id from public.drivers where user_id = $1`, [USERS.driver]);

  for (const [i, [name, line1, zip, lat, lng]] of CUSTOMERS.entries()) {
    await q(`update public.customers set marketing_consent = $2, created_at = now() - interval '62 days' where user_id = $1`, [USERS.customers[i], i % 2 === 0]);
    await q(`insert into public.customer_addresses (customer_id, label, address_line1, city, state, postal_code, geo_location, is_default)
      select id, 'Home', $2, 'Shenandoah', 'TX', $3, extensions.st_setsrid(extensions.st_makepoint($5, $4), 4326)::extensions.geography, true from public.customers where user_id = $1`,
    [USERS.customers[i], line1, zip, lat, lng]);
    if (!name) throw new Error('customer without a name');
  }

  // Past orders, each through the steps a real one takes: placed, paid, delivered, completed or cancelled.
  for (const [n, [days, hour, at, who, channel, method, end, tip]] of ORDERS.entries()) {
    const branch = BRANCHES[at], c = CUSTOMERS[who - 1], delivery = channel === 'delivery';
    const { rows: [{ placed }] } = await q(`select (((now() at time zone 'America/Chicago')::date - $1::int + make_time($2, $3, 0)) at time zone 'America/Chicago')::text as placed`, [days, hour, (n * 13) % 60]);
    const { rows: dishes } = await q(`select id, name, price::float8 as price, image_url from public.menu_items
      where branch_id = $1 and is_active and not out_of_stock order by display_order, id offset $2 limit $3`, [branch, n % 5, 1 + (n % 3)]);
    const lines = dishes.map((d, i) => ({ ...d, qty: 1 + ((n + i) % 2) }));
    const round = (x) => Math.round(x * 100) / 100;
    const subtotal = round(lines.reduce((s, l) => s + l.price * l.qty, 0)), tax = round(subtotal * 0.0701), fee = delivery ? 4.99 : 0;
    const total = round(subtotal + tax + fee + tip);
    const address = delivery ? { line1: c[1], city: 'Shenandoah', state: 'TX', postal_code: c[2], lat: c[3], lng: c[4], dropoff_pref: 'leave_at_door' } : null;
    const { rows: [{ id: order }] } = await q(`insert into public.orders (order_number, branch_id, customer_id, customer_name, customer_phone, channel, status, subtotal, tax_amount,
        delivery_fee, tip_amount, total, delivery_address, source, created_at, confirmed_at, status_history)
      values ('L-' || lpad($1::text, 4, '0'), $2, (select id from public.customers where user_id = $3 order by created_at limit 1), $4, $5, $6, 'pending', $7, $8, $9, $10, $11, $12, $13,
        $14::timestamptz, $14::timestamptz + interval '2 minutes', jsonb_build_array(jsonb_build_object('status', 'pending', 'at', $14::text)))
      returning id`, [n + 1, branch, who ? USERS.customers[who - 1] : null, c?.[0] ?? 'Walk-in guest', who ? `+1555010000${who}` : null, channel, subtotal, tax, fee, tip, total,
      address, who ? 'web' : 'counter', placed]);
    for (const l of lines) {
      await q(`insert into public.order_items (order_id, menu_item_id, item_name, item_image_url, unit_price, quantity, subtotal, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [order, l.id, l.name, l.image_url, l.price, l.qty, round(l.price * l.qty), placed]);
    }
    // Card without a gateway is a card taken on the shop's own reader: nothing for the fake Stripe to know about.
    if (end === 'completed') await q(`insert into public.payments (order_id, branch_id, amount, method, status, paid_at, confirmed_at, created_at) values ($1, $2, $3, $4, 'completed', $5, $5, $5)`, [order, branch, total, method, placed]);
    if (delivery && end === 'completed') {
      await q(`insert into public.deliveries (order_id, branch_id, driver_id, status, assigned_at, accepted_at, picked_up_at, delivery_location, distance_km, delivery_fee, driver_earnings, net_tip,
          created_at, dropoff_lat, dropoff_lng)
        values ($1, $2, $3, 'in_transit', $4::timestamptz + interval '15 minutes', $4::timestamptz + interval '16 minutes', $4::timestamptz + interval '25 minutes',
          extensions.st_setsrid(extensions.st_makepoint($6, $5), 4326)::extensions.geography, 3.2, $7, 5.5, $8, $4, $5, $6)`, [order, branch, driver, placed, c[3], c[4], fee, tip]);
      await q(`update public.deliveries set status = 'delivered', delivered_at = $2::timestamptz + interval '40 minutes' where order_id = $1`, [order, placed]);
    }
    if (end === 'completed') await q(`update public.orders set status = 'completed', completed_at = $2::timestamptz + interval '45 minutes', prep_minutes = 15 where id = $1`, [order, placed]);
    else await q(`update public.orders set status = 'cancelled', cancellation_reason = 'Customer changed their mind' where id = $1`, [order]);
    if (end === 'completed') await q(`update public.order_items set prep_status = 'served' where order_id = $1`, [order]);
    if (who && end === 'completed' && n % 4 === 0) {
      await q(`insert into public.order_ratings (order_id, customer_id, branch_id, driver_id, food_stars, delivery_stars, comment, created_at)
        select o.id, o.customer_id, o.branch_id, d.driver_id, $2::int, case when d.id is not null then 5 end, 'Made-up review for local tests.', now()
          from public.orders o left join public.deliveries d on d.order_id = o.id where o.id = $1`, [order, 4 + (n % 2)]);
    }
  }
  // The triggers stamped now(): move the history back to the day it is about.
  await q(`update public.orders set completed_at = created_at + interval '45 minutes' where completed_at is not null`);
  await q(`update public.order_ratings r set created_at = o.completed_at + interval '1 hour' from public.orders o where o.id = r.order_id`);
  await q(`update public.orders o set status_history = (select jsonb_agg(jsonb_build_object('status', h ->> 'status', 'at',
      case h ->> 'status' when 'pending' then o.created_at when 'completed' then o.completed_at else o.confirmed_at end) order by i) from jsonb_array_elements(o.status_history) with ordinality x(h, i))`);
  await q(`update public.loyalty_transactions t set created_at = o.completed_at from public.orders o where o.id = t.reference_id and o.completed_at is not null`);
  await q(`update public.order_tip_splits t set created_at = o.completed_at from public.orders o where o.id = t.order_id`);
  await q(`update public.driver_earnings_ledger l set created_at = l.delivered_at`);
  // Nobody should get mail about orders from last month, and the stock is back to what the menu says.
  await q(`delete from public.notifications_outbox`);
  await q(`delete from net.http_request_queue`);
  await q(`update public.menu_items set stock_quantity = 100 where track_stock`);
}
