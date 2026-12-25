-- Outside couriers (20261224110000_couriers, docs/phase2/wave5-couriers-pos.md 2.1-2.3, 2.9). A rolled-back script, not a
-- migration: run it ONCE per change on live, never in a loop. Small on purpose: a dozen orders, one rider and one courier
-- account on the demo store 3333's "Catering" branch, all created inside the block; the final RAISE rolls back every write,
-- the secrets and the queued worker calls included.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN couriers ok {"checks": 32, "results": [...]}". "DRYRUN couriers FAILED {...}" lists each failing
-- check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 who may call and read what, and nothing is on for any store; 1 secrets; 2 courier accounts; 3 what is due;
-- 4 courier_only from claim to cancel, with the kitchen, the riders and staff in between; 5 a failed booking, one rebook,
-- back to the store's riders; 6 own riders exactly as before, then own_first; 7 delivered, and the report; 8 the tick.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  c_fake   constant uuid := '00000000-0000-4000-8000-00000000c0de';
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_fail   jsonb;
  v_mgr    text; v_diner text;   -- JWT claims
  v_uid    uuid;
  v_conn   uuid; v_quote uuid; v_rider uuid;
  a uuid; b uuid; c uuid; e uuid; f uuid;   -- deliveries
  v_job    uuid;
  v_n      bigint;
  v_j      jsonb;
begin
  -- 0. Shape -------------------------------------------------------------------------------------------------------
  v_r := v_r || jsonb_build_object('check', '0 definer, a search_path, and who may call (anon/signed-in/server)', 'got',
    (select string_agg(concat_ws('/', p.proname, p.prosecdef, p.proconfig is not null, has_function_privilege('anon', p.oid, 'execute'),
                                 has_function_privilege('authenticated', p.oid, 'execute'), has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
       from pg_proc p where p.oid in (
         'public.integration_secret_put(text,text)'::regprocedure, 'public.integration_secret_get(text)'::regprocedure,
         'public.integration_secret_drop(text)'::regprocedure, 'public.courier_claim(uuid,text,integer)'::regprocedure,
         'public.courier_release_to_own(uuid)'::regprocedure, 'public.get_branch_courier_report(uuid,date,date)'::regprocedure,
         'private.courier_due(integer,uuid)'::regprocedure, 'private.courier_tick(text)'::regprocedure,
         'private.tg_deliveries_courier_cancel()'::regprocedure, 'private.tg_deliveries_courier_guard()'::regprocedure,
         'public.orders_after_ready_dispatch()'::regprocedure, 'private.orders_unready_withdraws_dispatch()'::regprocedure)),
    'expect', 'courier_claim/t/t/f/f/t courier_due/t/t/f/f/f courier_release_to_own/t/t/f/f/t courier_tick/t/t/f/f/f '
           || 'get_branch_courier_report/t/t/f/t/t integration_secret_drop/t/t/f/f/t integration_secret_get/t/t/f/f/t integration_secret_put/t/t/f/f/t '
           || 'orders_after_ready_dispatch/t/t/f/f/t orders_unready_withdraws_dispatch/t/t/f/f/f tg_deliveries_courier_cancel/t/t/f/f/f tg_deliveries_courier_guard/f/t/f/f/f');
  v_r := v_r || jsonb_build_object('check', '0 tables: RLS, policies, anon and signed-in rights', 'got',
    (select string_agg(concat_ws('/', c.relname, c.relrowsecurity, (select count(*) from pg_policy where polrelid = c.oid),
                                 has_table_privilege('anon', c.oid, 'select,insert,update,delete'), has_table_privilege('authenticated', c.oid, 'select'),
                                 has_table_privilege('authenticated', c.oid, 'insert,update,delete')), ' ' order by c.relname)
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname like 'courier\_%'),
    'expect', 'courier_connections/t/1/f/t/f courier_events/t/0/f/f/f courier_jobs/t/0/f/f/f courier_quotes/t/0/f/f/f');
  v_r := v_r || jsonb_build_object('check', '0 two crons; no store has couriers on, and no real store may',
    'got', (select string_agg(jobname || ' ' || schedule, ', ' order by jobname) from cron.job where jobname like 'courier-%')
           || ' ' || (select count(*) from public.branches x where private.branch_feature_on(x.id, 'courier_delivery'))
           || ' ' || (select count(*) from public.branches x where x.restaurant_id <> c_store and private.branch_has_feature(x.id, 'courier_delivery')),
    'expect', 'courier-purge 23 9 * * *, courier-tick 30 seconds 0 0');

  begin
    -- What a statement answers as someone (role, JWT claims), or the code it refuses with. Its writes stay.
    execute $f$create function pg_temp.try(q text, p_role text default null, p_claims text default '{"role": "service_role"}') returns text language plpgsql as $t$
      declare v text; begin
        perform set_config('request.jwt.claims', p_claims, true);
        if p_role is not null then perform set_config('role', p_role, true); end if;
        execute q into v;
        perform set_config('role', 'none', true), set_config('request.jwt.claims', '{"role": "service_role"}', true);
        return coalesce(v, 'null');
      exception when others then return sqlerrm; end $t$$f$;
    -- A delivery order, by default confirmed and paid online by card, with its delivery. Fee 8.40, tip 3.00.
    execute $f$create function pg_temp.mk(p_label text, p_method text default 'card', p_status text default 'confirmed', p_at timestamptz default now(), p_quote uuid default null)
      returns uuid language plpgsql as $t$
      declare v_o uuid; v_d uuid; begin
        insert into public.orders (order_number, branch_id, channel, status, source, subtotal, delivery_fee, tip_amount, total, created_at, confirmed_at, prep_minutes,
                                   customer_name, customer_phone, delivery_address, customer_notes)
        values ('ZZ-CR-' || p_label, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 'delivery', p_status::public.order_status, 'web', 20, 8.40, 3, 31.40, p_at, p_at, 25,
                'Dry run', '+15555550100', '{"line1": "1 Test St"}', 'Gate 4') returning id into v_o;
        insert into public.deliveries (order_id, branch_id, status, dropoff_lat, dropoff_lng, distance_km, courier_quote_id)
        values (v_o, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 'pending', 30.17, -95.49, 2, p_quote) returning id into v_d;
        insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id)
        values (v_o, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 31.40, p_method, (case when p_method = 'card' then 'completed' else 'pending' end)::public.payment_status,
                case when p_method = 'card' then 'stripe' end, case when p_method = 'card' then 'pi_zzcr_' || p_label end);
        return v_d; end $t$$f$;
    execute $f$create function pg_temp.mode(p jsonb) returns void language sql as $t$
      update public.branches set settings = settings - array['courier_mode', 'courier_fallback_min', 'courier_pickup_phone', 'courier_provider', 'courier_fee_adjust', 'courier_fee_cap', 'delivery_mode'] || p
       where id = 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac' $t$$f$;
    execute $f$create function pg_temp.kitchen(p uuid, p_status text) returns void language sql as $t$
      update public.orders set status = p_status::public.order_status where id = (select order_id from public.deliveries where id = p) $t$$f$;
    execute $f$create function pg_temp.due() returns text language sql as $t$
      select coalesce(string_agg(replace(o.order_number, 'ZZ-CR-', '') || ':' || c.reason, ' ' order by o.order_number), 'none')
        from private.courier_due(100) c join public.deliveries d on d.id = c.delivery_id join public.orders o on o.id = d.order_id $t$$f$;
    execute $f$create function pg_temp.posts() returns bigint language sql as $t$ select count(*) from net.http_request_queue where url like '%/courier-worker%' $t$$f$;
    -- A delivery in one line: its status, round, rider, and the last job.
    execute $f$create function pg_temp.st(p uuid) returns text language sql as $t$
      select concat_ws(' ', d.status, coalesce(d.dispatch_state, '-'), case when d.dispatch_round_started_at is null then 'no-round' else 'round' end,
                       case when d.driver_id is null then 'no-rider' else 'rider' end, case when d.courier_job_id is null then 'own' else 'courier' end,
                       coalesce(d.courier_name, '-'), o.status,
                       (select j.status || '#' || j.attempt || ':' || j.reason || coalesce('/' || j.cancel_reason, '') from public.courier_jobs j where j.delivery_id = d.id order by j.attempt desc limit 1))
        from public.deliveries d join public.orders o on o.id = d.order_id where d.id = p $t$$f$;

    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    select jsonb_build_object('sub', s.user_id, 'role', 'authenticated')::text into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null limit 1;
    select x.user_id into v_uid from public.customers x
     where x.restaurant_id = c_store and x.user_id is not null and not exists (select 1 from public.staff_members s where s.user_id = x.user_id)
     order by x.created_at, x.id limit 1;
    v_diner := jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text;

    -- 1. Secrets -----------------------------------------------------------------------------------------------------
    -- One statement each: the reader is stable, so it does not see a write of its own statement.
    perform public.integration_secret_put('courier:' || c_fake || ':creds', '{"key":"zz-1"}');
    v_got := public.integration_secret_get('courier:' || c_fake || ':creds') || ' '
             || (select count(*) from vault.secrets where name = 'courier:' || c_fake || ':creds' and secret not like '%zz-1%');
    perform public.integration_secret_put('courier:' || c_fake || ':creds', '{"key":"zz-2"}');
    perform public.integration_secret_put('courier:' || c_fake || ':token', 'zz-t');
    v_got := v_got || ' ' || public.integration_secret_get('courier:' || c_fake || ':creds') || ' ' || public.integration_secret_get('courier:' || c_fake || ':token');
    v_got := v_got || ' ' || public.integration_secret_drop('courier:' || c_fake);
    v_got := v_got || ' ' || coalesce(public.integration_secret_get('courier:' || c_fake || ':creds'), 'gone');
    v_r := v_r || jsonb_build_object('check', '1 stored encrypted, replaced, dropped with its token', 'got', v_got, 'expect', '{"key":"zz-1"} 1 {"key":"zz-2"} zz-t 2 gone');
    v_r := v_r || jsonb_build_object('check', '1 only our names, never an empty one', 'got', concat_ws(' ',
      pg_temp.try($q$select public.integration_secret_put('stripe:key', 'x')$q$), pg_temp.try(format('select public.integration_secret_put(%L, null)', 'pos:' || c_fake || ':token')),
      pg_temp.try($q$select public.integration_secret_drop('courier:%')$q$)), 'expect', 'bad_secret_name empty_secret bad_secret_name');
    v_r := v_r || jsonb_build_object('check', '1 staff and visitors cannot read a secret', 'got', concat_ws(' | ',
      pg_temp.try($q$select public.integration_secret_get('x')$q$, 'authenticated', v_mgr), pg_temp.try($q$select public.integration_secret_get('x')$q$, 'anon', '{"role": "anon"}'),
      pg_temp.try('select count(*) from vault.decrypted_secrets', 'authenticated', v_mgr)),
      'expect', 'permission denied for function integration_secret_get | permission denied for function integration_secret_get | permission denied for schema vault');

    -- 2. Courier accounts --------------------------------------------------------------------------------------------
    v_got := format('insert into public.courier_connections (restaurant_id, provider, account, environment, last_tested_at, terms_accepted_at, terms_accepted_by) values (%L, %%L, %%L, %%L, now(), now(), %L) returning id', c_store, v_uid);
    v_r := v_r || jsonb_build_object('check', '2 DoorDash never live, never on a merchant account', 'got', concat_ws(' ',
      pg_temp.try(format(v_got, 'doordash_drive', 'platform', 'production')) like '%courier_connections_doordash_not_live%',
      pg_temp.try(format(v_got, 'doordash_drive', 'merchant', 'sandbox')) like '%courier_connections_doordash_platform%',
      pg_temp.try(format(v_got, 'uber_direct', 'platform', 'production')) like '%courier_connections_doordash_platform%'), 'expect', 't t t');
    v_conn := pg_temp.try(format(v_got, 'uber_direct', 'merchant', 'stub'))::uuid;
    v_got := pg_temp.try('select count(*) from public.courier_connections', 'authenticated', v_diner);
    insert into public.staff_members (user_id, restaurant_id, role, status) values (v_uid, c_store, 'admin', 'active');
    v_got := v_got || ' | ' || pg_temp.try('select count(*) from public.courier_connections', 'authenticated', v_diner);
    delete from public.staff_members where user_id = v_uid and restaurant_id = c_store;
    v_r := v_r || jsonb_build_object('check', '2 who reads the account: not a diner, an admin yes, not a manager or a visitor; nobody signed in writes, or reads the jobs', 'got', concat_ws(' | ', v_got,
      pg_temp.try('select count(*) from public.courier_connections', 'authenticated', v_mgr),
      pg_temp.try('select count(*) from public.courier_connections', 'anon', '{"role": "anon"}'),
      pg_temp.try('delete from public.courier_connections returning id', 'authenticated', v_mgr),
      pg_temp.try('select count(*) from public.courier_jobs', 'authenticated', v_mgr)),
      'expect', '0 | 1 | 0 | permission denied for table courier_connections | permission denied for table courier_connections | permission denied for table courier_jobs');

    -- 3. What is due -------------------------------------------------------------------------------------------------
    insert into public.courier_quotes (branch_id, connection_id, provider, dropoff_key, pickup_at, fee_cents, customer_fee_cents, expires_at)
    values (c_branch, v_conn, 'uber_direct', 'zz', now(), 840, 840, now() + interval '10 minutes') returning id into v_quote;
    a := pg_temp.mk('A', p_quote => v_quote);
    perform pg_temp.mk('CASH', 'cash'), pg_temp.mk('OLD', p_at => now() - interval '7 hours'), pg_temp.mk('NEW', p_status => 'pending');
    b := pg_temp.mk('DEPOSIT');
    insert into public.payment_schedules (branch_id, subject, feature, order_id) select c_branch, 'order', 'catering', order_id from public.deliveries where id = b returning id into v_job;
    insert into public.payment_installments (schedule_id, branch_id, seq, kind, amount, due_at, next_attempt_at, collect) values (v_job, c_branch, 1, 'balance', 20, now() + interval '1 day', now() + interval '1 day', 'link');
    v_got := pg_temp.due();
    perform pg_temp.mode('{"courier_mode": "manual"}');
    v_got := v_got || ' | ' || pg_temp.due();
    perform pg_temp.mode('{"courier_mode": "own_first"}');
    v_got := v_got || ' | ' || pg_temp.due();
    perform pg_temp.mode('{"courier_mode": "courier_only", "courier_pickup_phone": "+12815550100", "courier_fee_adjust": "-1.255", "courier_provider": "zz"}');
    v_r := v_r || jsonb_build_object('check', '3 off, manual, own_first (not ready), courier_only: not cash, 7 hours old, unconfirmed or with a balance to pay',
      'got', v_got || ' | ' || pg_temp.due(), 'expect', 'none | none | none | A:courier_only');

    -- 4. courier_only ------------------------------------------------------------------------------------------------
    select x into v_j from public.courier_claim() x;
    v_job := (v_j ->> 'job_id')::uuid;
    v_r := v_r || jsonb_build_object('check', '4 the claim: everything the worker needs', 'got', concat_ws(' ', v_j ->> 'delivery_id' = a::text, v_j ->> 'quote_id' = v_quote::text,
        v_j ->> 'reason', v_j ->> 'attempt', v_j ->> 'tip_cents', v_j ->> 'customer_fee_cents', v_j ->> 'scheduled', (v_j ->> 'pickup_ready_at')::timestamptz = now() + interval '25 minutes',
        v_j #>> '{pickup,phone}', v_j #>> '{pickup,name}' is not null, v_j #>> '{dropoff,address,line1}', v_j #>> '{dropoff,phone}', v_j #>> '{dropoff,notes}',
        v_j ->> 'paid_by_card', v_j ->> 'courier_mode', v_j ->> 'courier_provider_pref', v_j ->> 'fee_adjust', coalesce(v_j ->> 'fee_cap', 'no-cap')),
      'expect', 't t courier_only 1 300 840 false t +12815550100 t 1 Test St +15555550100 Gate 4 true courier_only cheapest -1.26 no-cap');
    v_r := v_r || jsonb_build_object('check', '4 booking; not due twice', 'got', pg_temp.st(a) || ' ' || pg_temp.due() || ' ' || (select count(*) from public.courier_claim()),
      'expect', 'dispatching - no-round no-rider courier - confirmed booking#1:courier_only none 0');
    update public.courier_jobs set status = 'searching', external_id = 'zz-ext-1', provider = 'uber_direct' where id = v_job;
    perform pg_temp.kitchen(a, 'ready');
    v_got := pg_temp.st(a);
    perform pg_temp.kitchen(a, 'preparing');
    v_r := v_r || jsonb_build_object('check', '4 ready, then a recall: the delivery is left to the courier', 'got', v_got || ' | ' || pg_temp.st(a),
      'expect', 'dispatching - no-round no-rider courier - ready searching#1:courier_only | dispatching - no-round no-rider courier - preparing searching#1:courier_only');
    perform pg_temp.kitchen(a, 'ready');
    insert into public.drivers (full_name, phone, vehicle_type, kyc_status, kyc_verified_at, current_location, location_updated_at)
    select 'ZZ Rider', '+15555550199', 'car', 'verified', now(), x.geo_location, now() from public.branches x where x.id = c_branch returning id into v_rider;
    insert into public.driver_approvals (driver_id, branch_id, status) values (v_rider, c_branch, 'approved');
    insert into public.driver_branch_availability (driver_id, branch_id, is_online) values (v_rider, c_branch, true);
    v_r := v_r || jsonb_build_object('check', '4 no rider while a courier has it: assign, find rider, a second courier, hand back, a rider or a round by any other way', 'got', concat_ws(' ',
        pg_temp.try(format('select public.staff_assign_driver(%L, %L)', a, v_rider), null, v_mgr), pg_temp.try(format('select public.staff_dispatch_delivery(%L)', a), null, v_mgr),
        pg_temp.try(format('select public.courier_claim(%L, ''staff'')', a)), pg_temp.try(format('select public.courier_release_to_own(%L)', a)),
        pg_temp.try(format('update public.deliveries set driver_id = %L where id = %L returning id', v_rider, a)), pg_temp.try(format('update public.deliveries set dispatch_state = ''searching'' where id = %L returning id', a)), pg_temp.st(a)),
      'expect', 'courier_active courier_active courier_active courier_active courier_active courier_active dispatching - no-round no-rider courier - ready searching#1:courier_only');
    v_r := v_r || jsonb_build_object('check', '4 signed-in staff cannot write the courier columns; the diner sees them', 'got', concat_ws(' | ',
        pg_temp.try(format('update public.deliveries set courier_name = ''x'' where id = %L returning id', a), 'authenticated', v_mgr),
        pg_temp.try(format('insert into public.deliveries (order_id, branch_id, courier_name) values (%L, %L, ''x'') returning id', gen_random_uuid(), c_branch), 'authenticated', v_mgr),
        has_column_privilege('authenticated', 'public.deliveries', 'courier_tracking_url', 'select')),
      'expect', 'permission denied for table deliveries | courier_fields_read_only | t');
    perform pg_temp.kitchen(a, 'cancelled');
    v_got := pg_temp.st(a) || ' ' || (select (next_poll_at <= now() and cancel_requested_at is not null)::text from public.courier_jobs where id = v_job);
    update public.courier_jobs set status = 'cancelled', cancel_fee_cents = 500, finished_at = now() where id = v_job;
    v_r := v_r || jsonb_build_object('check', '4 a cancelled order cancels its courier at the next tick, and stays closed', 'got', concat_ws(' | ', v_got,
        public.courier_release_to_own(a) ->> 'result', pg_temp.try(format('select public.courier_claim(%L, ''staff'')', a))),
      'expect', 'cancelled - no-round no-rider courier - cancelled cancel_requested#1:courier_only/order_cancelled true | not_released | delivery_closed');

    -- 5. A failed booking --------------------------------------------------------------------------------------------
    b := pg_temp.mk('B', p_quote => v_quote);
    perform public.courier_claim();
    update public.courier_jobs set status = 'failed' where delivery_id = b;
    update public.deliveries set courier_name = 'Old', courier_provider = 'nash', driver_lat = 1 where id = b;
    v_got := pg_temp.due();
    select x into v_j from public.courier_claim(b, 'rebook') x;
    v_r := v_r || jsonb_build_object('check', '5 not booked again by itself; the rebook starts clean, without the old quote', 'got',
        concat_ws(' ', v_got, v_j ->> 'attempt', coalesce(v_j ->> 'quote_id', 'no-quote'), pg_temp.st(b), (select num_nonnulls(courier_provider, driver_lat) from public.deliveries where id = b)),
      'expect', 'none 2 no-quote dispatching - no-round no-rider courier - confirmed booking#2:rebook 0');
    update public.courier_jobs set status = 'failed' where delivery_id = b;
    v_got := public.courier_release_to_own(b) ->> 'result' || ' ' || pg_temp.st(b) || ' ' || pg_temp.due();
    perform pg_temp.kitchen(b, 'ready');
    v_r := v_r || jsonb_build_object('check', '5 handed back while cooking: no courier again, a rider when it is ready', 'got', v_got || ' | ' || pg_temp.st(b),
      'expect', 'waiting_for_ready pending - no-round no-rider own - confirmed failed#2:rebook none | assigned searching round rider own - ready failed#2:rebook');
    v_r := v_r || jsonb_build_object('check', '5 staff cannot book over a rider''s offer', 'got', pg_temp.try(format('select public.courier_claim(%L, ''staff'')', b)), 'expect', 'rider_assigned');
    perform pg_temp.kitchen(b, 'cancelled');
    c := pg_temp.mk('C');
    perform pg_temp.kitchen(c, 'ready');
    v_got := pg_temp.st(c);
    select x into v_j from public.courier_claim() x;
    v_r := v_r || jsonb_build_object('check', '5 courier_only: ready before the booking starts no rider round, and the courier may come now', 'got', concat_ws(' ', v_got, (v_j ->> 'pickup_ready_at')::timestamptz = now()),
      'expect', 'pending - no-round no-rider own - ready t');
    update public.courier_jobs set status = 'returned' where delivery_id = c;
    update public.deliveries set status = 'failed', failed_reason = 'zz' where id = c;
    update public.orders set status = 'out_for_delivery' where id = (select order_id from public.deliveries where id = c);
    select x into v_j from public.courier_claim(c, 'staff') x;
    v_got := ((v_j ->> 'pickup_ready_at')::timestamptz = now())::text;
    update public.courier_jobs set status = 'returned' where id = (v_j ->> 'job_id')::uuid;
    v_r := v_r || jsonb_build_object('check', '5 food that came back: another courier may come now, or a rider at once', 'got', v_got || ' ' || (public.courier_release_to_own(c) ->> 'result') || ' ' || pg_temp.st(c),
      'expect', 'true offered assigned searching round rider own - out_for_delivery returned#2:staff');
    perform pg_temp.kitchen(c, 'cancelled');

    -- 6. Own riders --------------------------------------------------------------------------------------------------
    perform pg_temp.mode('{}');
    e := pg_temp.mk('E');
    perform pg_temp.kitchen(e, 'ready');
    v_got := pg_temp.st(e);
    perform pg_temp.kitchen(e, 'preparing');
    v_got := v_got || ' | ' || pg_temp.st(e);
    perform pg_temp.kitchen(e, 'ready');
    v_r := v_r || jsonb_build_object('check', '6 couriers off: ready offers a rider, a recall withdraws him, ready again offers', 'got', v_got || ' | ' || pg_temp.st(e),
      'expect', 'assigned searching round rider own - ready | pending - no-round no-rider own - preparing | assigned searching round rider own - ready');
    v_r := v_r || jsonb_build_object('check', '6 couriers off: staff cannot book one', 'got', pg_temp.try(format('select public.courier_claim(%L, ''staff'')', e)), 'expect', 'feature_not_entitled:courier_delivery');
    perform pg_temp.kitchen(e, 'cancelled');
    perform pg_temp.mode('{"delivery_mode": "self"}');
    e := pg_temp.mk('S');
    perform pg_temp.kitchen(e, 'ready');
    v_got := pg_temp.st(e);
    perform pg_temp.mode('{"delivery_mode": "self", "courier_mode": "manual"}');
    perform public.courier_claim(e, 'staff');
    v_got := v_got || ' | ' || pg_temp.st(e);
    perform pg_temp.kitchen(e, 'preparing'), pg_temp.kitchen(e, 'ready');
    v_got := v_got || ' | ' || pg_temp.st(e);
    update public.courier_jobs set status = 'cancelled', cancel_reason = 'use_own' where delivery_id = e;
    v_r := v_r || jsonb_build_object('check', '6 self-delivery: as before, booked by staff, recalled and ready again, handed back', 'got', v_got || ' | ' || (public.courier_release_to_own(e) ->> 'result') || ' ' || pg_temp.st(e),
      'expect', 'assigned - no-round no-rider own - ready | dispatching - no-round no-rider courier - ready booking#1:staff | dispatching - no-round no-rider courier - ready booking#1:staff | self_delivery assigned - no-round no-rider own - ready cancelled#1:staff/use_own');

    perform pg_temp.mode('{"courier_mode": "own_first", "courier_fallback_min": 10}');
    f := pg_temp.mk('F');
    perform pg_temp.kitchen(f, 'ready');
    v_got := pg_temp.st(f) || ' ' || pg_temp.due();
    update public.driver_branch_availability set is_online = false where driver_id = v_rider;
    update public.deliveries set driver_id = null, status = 'dispatching', offered_at = null, offer_expires_at = null where id = f;
    v_r := v_r || jsonb_build_object('check', '6 own_first: the rider first', 'got', v_got || ' | ' || pg_temp.due(), 'expect', 'assigned searching round rider own - ready none | none');
    update public.deliveries set dispatch_round_started_at = now() - interval '9 minutes' where id = f;
    v_got := pg_temp.due();
    update public.deliveries set dispatch_round_started_at = now() - interval '10 minutes' where id = f;
    v_got := v_got || ' ' || pg_temp.due();
    update public.courier_connections set status = 'failing' where id = v_conn;
    v_got := v_got || ' ' || pg_temp.due();
    update public.courier_connections set status = 'active' where id = v_conn;
    update public.deliveries set dispatch_round_started_at = now(), dispatch_state = 'no_rider_found' where id = f;
    v_r := v_r || jsonb_build_object('check', '6 own_first: a courier after 10 minutes, or when nobody is left, and only with a working account', 'got', v_got || ' ' || pg_temp.due(),
      'expect', 'none F:own_fallback none F:own_fallback');
    -- Stacked with another delivery whose round is open.
    e := pg_temp.mk('G');
    update public.deliveries set status = 'dispatching', dispatch_state = 'searching', dispatch_round_started_at = now() where id = e;
    update public.deliveries set batch_id = c_fake, batch_seq = case when id = e then 1 else 2 end where id in (e, f);
    v_n := (select count(*) from public.courier_claim());
    v_r := v_r || jsonb_build_object('check', '6 the claim ends the round and leaves the stack; the riders'' sweep does not look at it', 'got', concat_ws(' ', v_n, pg_temp.st(f),
        (select count(*) from public.deliveries where batch_id = c_fake), private.dispatch_sweep(c_branch), pg_temp.st(f)),
      'expect', '1 dispatching - no-round no-rider courier - ready booking#1:own_fallback 0 0 dispatching - no-round no-rider courier - ready booking#1:own_fallback');

    -- 7. Delivered, and the report -----------------------------------------------------------------------------------
    update public.courier_jobs set status = 'delivered', provider = 'uber_direct', fee_cents = 975, booked_at = now() - interval '30 minutes', finished_at = now() where delivery_id = f;
    update public.deliveries set status = 'assigned', courier_provider = 'uber_direct', courier_name = 'Sam' where id = f;
    update public.deliveries set status = 'picked_up', picked_up_at = now() where id = f;
    v_got := pg_temp.st(f);
    update public.deliveries set status = 'delivered', delivered_at = now() where id = f;
    v_r := v_r || jsonb_build_object('check', '7 the order follows the courier; no rider earns', 'got', v_got || ' | ' || pg_temp.st(f) || ' ' || (select count(*) from public.driver_earnings_ledger where delivery_id = f),
      'expect', 'picked_up - no-round no-rider courier Sam out_for_delivery delivered#1:own_fallback | delivered - no-round no-rider courier Sam completed delivered#1:own_fallback 0');
    v_got := format('select public.get_branch_courier_report(%L, %%L, %%L)', c_branch);
    v_r := v_r || jsonb_build_object('check', '7 the report adds up', 'got', pg_temp.try(format(v_got, current_date - 1, current_date + 1), 'authenticated', v_mgr)::jsonb::text,
      'expect', jsonb_build_object('totals', '{"deliveries": 5, "delivered": 1, "failed": 4, "cancelled": 2, "customer_paid": 8.40, "courier_cost": 14.75, "cancel_fees": 5.00, "tips": 3.00, "store_net": -6.35}'::jsonb,
                 'by_provider', '[{"provider": "uber_direct", "delivered": 1, "courier_cost": 14.75, "avg_minutes": 30.0}]'::jsonb)::text);
    v_r := v_r || jsonb_build_object('check', '7 the report: an empty window, a range, and who', 'got', concat_ws(' | ',
        pg_temp.try(format(v_got, '2001-01-01', '2001-01-02'), 'authenticated', v_mgr)::jsonb #>> '{totals,store_net}', pg_temp.try(format(v_got, null, '2001-01-02'), 'authenticated', v_mgr),
        pg_temp.try(format(v_got, '2001-01-01', '2002-01-03'), 'authenticated', v_mgr), pg_temp.try(format(v_got, '2001-01-01', '2001-01-02'), 'authenticated', v_diner)),
      'expect', '0.00 | range_required | range_too_wide | not authorized to read reports for this branch');

    -- 8. The tick ----------------------------------------------------------------------------------------------------
    v_n := pg_temp.posts();
    perform pg_temp.mode('{"courier_mode": "courier_only"}');
    v_got := pg_temp.due();
    delete from private.app_settings where key like 'courier\_worker\_%';
    perform private.courier_tick();
    v_got := v_got || ' ' || pg_temp.posts() - v_n;
    insert into private.app_settings (key, value) values ('courier_worker_secret', 'zz-secret');
    perform pg_temp.mode('{}');
    perform private.courier_tick();
    v_got := v_got || ' ' || pg_temp.posts() - v_n;
    perform pg_temp.mode('{"courier_mode": "courier_only"}');
    perform private.courier_tick();
    v_got := v_got || ' ' || pg_temp.posts() - v_n;
    perform pg_temp.mode('{}');
    update public.courier_jobs set status = 'searching', next_poll_at = now() where id = (select id from public.courier_jobs where delivery_id = b and attempt = 2);
    perform private.courier_tick();
    v_r := v_r || jsonb_build_object('check', '8 posts only with its secret and work: no secret, nothing due, a booking due, a poll due', 'got', v_got || ' ' || pg_temp.posts() - v_n,
      'expect', 'G:courier_only 0 0 1 2');
    v_r := v_r || jsonb_build_object('check', '8 to courier-worker, with the secret', 'got', (select concat_ws(' ', regexp_replace(q.url, '^https://[^/]+', ''), q.headers ->> 'x-worker-secret', convert_from(q.body, 'UTF8')::jsonb ->> 'task')
        from net.http_request_queue q where q.url like '%/courier-worker%' order by q.id desc limit 1),
      'expect', regexp_replace(regexp_replace(private.get_setting('notify_worker_url'), '^https://[^/]+', ''), '/notify-worker', '/courier-worker') || ' zz-secret run');
    insert into public.courier_events (provider, event_key, received_at) values ('nash', 'zz-old', now() - interval '31 days'), ('nash', 'zz-new', now());
    insert into public.courier_quotes (branch_id, provider, dropoff_key, pickup_at, fee_cents, customer_fee_cents, expires_at, created_at)
    values (c_branch, 'nash', 'zz-old', now(), 1, 1, now(), now() - interval '25 hours');
    v_n := pg_temp.posts();
    perform private.courier_tick('purge');
    v_r := v_r || jsonb_build_object('check', '8 the purge: old quotes and webhook ids go, and no call without old photos', 'got', concat_ws(' ', (select string_agg(event_key, ' ' order by event_key) from public.courier_events),
        (select string_agg(dropoff_key, ' ' order by dropoff_key) from public.courier_quotes), pg_temp.posts() - v_n), 'expect', 'zz-new zz 0');
  exception when others then
    get stacked diagnostics v_got = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to its end', 'got', sqlerrm || ' @ ' || left(v_got, 600), 'expect', 'ran');
  end;

  select jsonb_agg(x) into v_fail from jsonb_array_elements(v_r) x where x ->> 'got' is distinct from x ->> 'expect';
  if v_fail is not null then
    raise exception 'DRYRUN couriers FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
  end if;
  raise exception 'DRYRUN couriers ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', (select jsonb_agg(x ->> 'check') from jsonb_array_elements(v_r) x));
end $test$;
