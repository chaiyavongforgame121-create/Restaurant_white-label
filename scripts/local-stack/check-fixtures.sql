-- What older suites in supabase/tests look up on live and the seed does not have: open orders, a refund, a payout, a shared rider.
-- check.mjs loads this into its own copy only, so the local site does not start with a kitchen full of open orders.

-- As on live: no payments, courier or POS worker, and no realtime stand-in triggers.
delete from private.app_settings where key !~ '^notify';
do $$ declare t regclass; begin
  for t in select tgrelid::regclass from pg_trigger where tgname = 'zz_local_realtime' loop execute format('drop trigger zz_local_realtime on %s', t); end loop; end $$;

do $$
declare
  c_ham constant uuid := '44444444-4444-4444-4444-444444444444';
  c_ftt constant uuid := 'd0b26b93-4539-4065-8b16-bcfa1e5b8083';
  c_rest constant uuid := '33333333-3333-3333-3333-333333333333';
  c_bobby constant uuid := '1e74fba1-cebf-46b1-a963-fb4915bd899d';
  v_driver uuid := (select id from public.drivers where user_id = 'a4444444-4444-4444-4444-444444444444');
  r record;
  v_shared uuid;
begin
  for r in select * from (values
      ('3b920582-92ff-4d36-9e54-7c33fde6ffa9'::uuid, c_ftt, c_bobby, 'pickup', 'completed'),
      ('0a63506f-f5fd-4d3b-8e0e-cf22acacd2c3', c_ftt, c_bobby, 'pickup', 'completed'),
      ('6594c863-c3cc-4b8b-ac70-8564ef549caf', c_ftt, '00000000-0000-4000-8000-000000000105', 'pickup', 'completed'),
      (gen_random_uuid(), c_ham, c_bobby, 'pickup', 'refunded'),
      (gen_random_uuid(), c_ham, c_bobby, 'pickup', 'ready'),
      (gen_random_uuid(), c_ham, c_bobby, 'pickup', 'confirmed'),
      (gen_random_uuid(), c_ham, c_bobby, 'delivery', 'confirmed')) x(id, branch, person, channel, status) loop
    insert into public.orders (id, order_number, branch_id, customer_id, customer_name, channel, status, subtotal, total)
    values (r.id, 'T-' || left(r.id::text, 8), r.branch, (select id from public.customers where user_id = r.person and branch_id = r.branch limit 1), 'Test', r.channel::public.order_channel, 'pending', 10, 10);
    insert into public.order_items (order_id, menu_item_id, item_name, unit_price, quantity, subtotal)
    select r.id, m.id, m.name, 10, 1, 10 from public.menu_items m where m.branch_id = r.branch and m.is_active and not m.out_of_stock order by m.display_order, m.id limit 1;
    if r.channel = 'delivery' then insert into public.deliveries (order_id, branch_id, status) values (r.id, r.branch, 'pending') on conflict do nothing; end if;
    update public.orders set status = r.status::public.order_status where id = r.id;
  end loop;

  insert into public.driver_schedules (driver_id, branch_id, start_at, end_at) values (v_driver, c_ham, now() + interval '1 day', now() + interval '1 day 4 hours');
  insert into public.driver_branch_availability (driver_id, branch_id, is_online) values (v_driver, c_ham, false);
  insert into public.driver_withdrawals (driver_id, branch_id, amount, bank_name, account_number, account_name) values (v_driver, c_ham, 5, 'Test Bank', '000', 'Test');
  insert into storage.objects (bucket_id, name) select 'driver-payout-slips', id::text || '/slip.jpg' from public.driver_withdrawals where exists (select 1 from storage.buckets where id = 'driver-payout-slips');
  insert into storage.objects (bucket_id, name) select 'driver-kyc', id::text || '/licence.jpg' from public.drivers;

  update auth.users set email = 'customer@local.test' where id = 'a1111111-1111-1111-1111-111111111111';
  -- A second owner of the demo, the platform admin as staff there too, and a rider who also works for the other restaurant.
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at) values
    ('00000000-0000-4000-8000-000000000201', 'owner2@local.test', 'authenticated', 'authenticated', '{}', '{}', now()),
    ('00000000-0000-4000-8000-000000000202', 'rider3@local.test', 'authenticated', 'authenticated', '{}', '{"signup_type": "driver", "full_name": "Test Rider", "phone": "+15550200003"}', now());
  insert into public.staff_members (user_id, restaurant_id, role, status) values
    ('00000000-0000-4000-8000-000000000201', c_rest, 'owner', 'active'), ('a0000000-0000-0000-0000-000000000001', c_rest, 'admin', 'active');
  select id into v_shared from public.drivers where user_id = '00000000-0000-4000-8000-000000000202';
  insert into public.driver_approvals (driver_id, branch_id, status) values (v_shared, c_ham, 'approved'), (v_shared, '22222222-2222-2222-2222-222222222222', 'approved');
end $$;
