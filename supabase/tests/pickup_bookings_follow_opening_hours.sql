begin;

-- Booked pickups follow opening hours, not the booking windows
-- (20261212110000_pickup_bookings_follow_opening_hours, decided for the owner on 2026-12-12,
-- docs/PICKUP-SCHEDULING-2026-12-12.md). A rolled-back script, not a migration. Pins, at a shop laid
-- out like the live Hamburger branch (America/Chicago: open 09:00-17:00 every day, booking windows
-- 07:00-08:30 and 18:00-20:30 switched on, delivery hours on with the same windows) and at a twin
-- with delivery hours off: the BEFORE INSERT gates on orders taking a diner's pickup booked for
-- 12:00 (open, outside the windows), still refusing a diner's delivery for 12:00 as
-- outside_scheduling_window, still refusing a pickup outside opening hours (07:30, 19:00, a
-- closure, a pause) as branch_closed_at_scheduled_time, the till (counter, POS) unchanged, a week
-- armed with no window at all leaving pickups bookable and deliveries not, the switch off changing
-- nothing for pickup, and an ASAP pickup not judged here. Section 0 checks what the migration left
-- behind: tg_enforce_scheduled_time changed only as described, its owner, settings and grants as
-- live, the table comment, and the functions it calls as they were live.
--
-- Run it on a LOCAL stack where you can (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/pickup_bookings_follow_opening_hours.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;". Section 0's "as live" checks compare with definitions read live on
-- 2026-12-12 (pg_get_functiondef), so they hold on the real schema.
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads). now() is the transaction's start for the whole script.
-- The times under test are tomorrow's, in the branch's zone, so they never depend on the hour the
-- script runs.
--   pg_temp.try_sql(sqls[])  the statements as the script itself with no JWT (a migration, the SQL
--                            editor): only triggers and constraints apply. In a subtransaction that
--                            is always rolled back; reports 'ok <last value>' or
--                            'ERR <sqlstate> <message>'. Every check that writes runs here, so
--                            nothing leaks into the next one.
--
-- People (auth.users rows made here):
--   owner    restaurants.owner_user_id of the test restaurant
--
-- Restaurant zz-pbo-<s>, on its trial (every branch delivers), two branches in America/Chicago with
-- the same week: opening hours 09:00-17:00, booking windows 07:00-08:30 and 18:00-20:30 (switched
-- on) and delivery windows the same, every day.
--   ham   delivery_hours_enabled true    (the live Hamburger branch)
--   off   delivery_hours_enabled false   (a delivery needs opening hours AND a booking window)
--
-- Each section after the fixtures runs in its own block: one that breaks reports a FAIL row and the
-- others still run. Nothing a section writes is kept. The result is one row per check with
-- PASS/FAIL, then a summary row.

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

-- Run statements as the script's own database role with no JWT claims. Reports 'ok <last value>' or
-- 'ERR <sqlstate> <message>'. Always rolled back.
create or replace function pg_temp.try_sql(p_sqls text[])
returns text
language plpgsql
as $$
declare
  s text;
  v_last text;
  v_msg text;
  v_det text;
  v_state text;
begin
  begin
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'TRY_AS_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'TRY_AS_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

-- p_expected ending in '%' is a LIKE pattern.
create or replace function pg_temp.expect(p_check text, p_expected text, p_actual text)
returns void
language plpgsql
as $$
begin
  insert into t_out (check_name, expected, actual, verdict)
  values (p_check, p_expected, coalesce(p_actual, '<null>'),
          case when coalesce(p_actual, '<null>') = p_expected
                 or (right(p_expected, 1) = '%' and coalesce(p_actual, '<null>') like p_expected)
               then 'PASS' else 'FAIL' end);
end $$;

create or replace function pg_temp.new_user(p_label text)
returns uuid
language plpgsql
as $$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  values (v, 'pickup-bookings-opening-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', jsonb_build_object('is_platform_admin', false), '{}'::jsonb, now(), now());
  return v;
end $$;

-- A function body with carriage returns and comments dropped and every run of white space made one
-- space: two bodies equal under it differ in layout, line endings or comments only.
create or replace function pg_temp.norm(p_src text)
returns text
language sql
immutable
as $$
  select btrim(regexp_replace(
           regexp_replace(replace(p_src, chr(13), ''), '--[^' || chr(10) || ']*', '', 'g'),
           '[[:space:]]+', ' ', 'g'));
$$;

-- Who may EXECUTE a function: PUBLIC (an explicit ACL entry), then the three API roles.
create or replace function pg_temp.grants(p_fn regprocedure)
returns text
language sql
stable
as $$
  select 'PUBLIC=' || (exists (select 1 from pg_proc p
                                cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                where p.oid = p_fn and a.grantee = 0 and a.privilege_type = 'EXECUTE'))::text
      || ' anon=' || has_function_privilege('anon', p_fn::oid, 'execute')::text
      || ' authenticated=' || has_function_privilege('authenticated', p_fn::oid, 'execute')::text
      || ' service_role=' || has_function_privilege('service_role', p_fn::oid, 'execute')::text;
$$;

-- "<owner> <security definer> <volatility> <settings> <returns>" of a function.
create or replace function pg_temp.shape(p_fn regprocedure)
returns text
language sql
stable
as $$
  select pg_get_userbyid(p.proowner)::text || ' ' || p.prosecdef::text || ' ' || p.provolatile::text || ' '
         || coalesce(array_to_string(p.proconfig, ','), '-') || ' ' || format_type(p.prorettype, null)
    from pg_proc p
   where p.oid = p_fn;
$$;

do $test$
declare
  v_owner uuid := pg_temp.new_user('owner');
  v_sfx   text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r uuid; v_ham uuid; v_off uuid;
  -- Tomorrow in the branch's zone.
  v_day   date := (now() at time zone 'America/Chicago')::date + 1;
  t_0730  timestamptz := (v_day + time '07:30') at time zone 'America/Chicago';
  t_1200  timestamptz := (v_day + time '12:00') at time zone 'America/Chicago';
  t_1900  timestamptz := (v_day + time '19:00') at time zone 'America/Chicago';
  t_2200  timestamptz := (v_day + time '22:00') at time zone 'America/Chicago';
  v_times timestamptz[];
  v_want text;
  v_have text;
  -- A function of (branch, time) or (branch, channel, time) at each time, in order.
  c_window constant text := 'select string_agg(coalesce(public.is_schedule_window_open(%L::uuid, u.t)::text, ''<null>''), '','' order by u.i) from unnest(%L::timestamptz[]) with ordinality as u(t, i)';
  c_open   constant text := 'select string_agg(coalesce(public.is_branch_open_for(%L::uuid, %L, u.t)::text, ''<null>''), '','' order by u.i) from unnest(%L::timestamptz[]) with ordinality as u(t, i)';
  -- An order as the BEFORE INSERT triggers see it: number, branch, channel, source, booked time.
  c_order constant text := 'insert into public.orders (order_number, branch_id, channel, source, status, subtotal, total, status_history, scheduled_for) values (%L, %L::uuid, %L::public.order_channel, %L, ''pending'', 10, 10, ''[]''::jsonb, %L::timestamptz) returning ''inserted''::text';
  c_set     constant text := 'update public.branches set settings = coalesce(settings, ''{}''::jsonb) || %L::jsonb where id = %L::uuid returning id';
  c_closure constant text := 'insert into public.branch_closures (branch_id, starts_at, ends_at, reason) values (%L::uuid, %L::timestamptz, %L::timestamptz, ''ZZ test closure'') returning id';
  c_no_windows constant text := 'delete from public.branch_schedule_hours where branch_id = %L::uuid returning id';
  c_closed_at constant text := 'ERR P0001 branch_closed_at_scheduled_time';
  c_outside   constant text := 'ERR P0001 outside_scheduling_window';
  -- The live body (pg_get_functiondef, 2026-12-12) of the function the migration re-creates.
  c_live_trigger constant text := $live$
begin
  if new.scheduled_for is null then return new; end if;

  -- Opening hours; for a delivery while delivery hours are on, its delivery windows instead (a
  -- pause or a closure still closes it).
  if not public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) then
    raise exception 'branch_closed_at_scheduled_time' using errcode = 'P0001';
  end if;

  -- Staff surfaces are exempt from the bookable-window rule ONLY. It is a self-service
  -- policy for diners; a manager taking a phone booking at the till IS the override. They
  -- are not exempt from the open check above, which place-order already enforces for them.
  -- place-order applies the same exemption; if the two diverge, a counter booking passes
  -- there and dies here as an unexplained failure.
  if coalesce(new.source, 'web') in ('counter', 'pos') then return new; end if;

  if not public.is_schedule_window_open(new.branch_id, new.scheduled_for) then
    raise exception 'outside_scheduling_window' using errcode = 'P0001';
  end if;

  return new;
end $live$;
  c_staff_line constant text := $l$if coalesce(new.source, 'web') in ('counter', 'pos') then return new; end if;$l$;
  -- What 20261212170000 (pickup hours) changed in two bodies section 0 pins, normalised
  -- (pg_temp.norm; the same text as pickup_hours.sql section 0, which pins the current bodies).
  -- Section 0 puts it back as it was before comparing, so its checks hold before and after that
  -- migration: the till-pickup open check in tg_enforce_scheduled_time, and the pickup variable and
  -- block in is_branch_open_for.
  c_later_tg_open constant text := 'if not (case when new.channel::text = ''pickup'' and coalesce(new.source, ''web'') in (''counter'', ''pos'') then public.is_branch_open(new.branch_id, new.scheduled_for) else public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) end) then';
  c_own_tg_open   constant text := 'if not public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) then';
  c_later_ibof_decl  constant text := ' v_pickup_hours boolean;';
  c_later_ibof_block constant text := ' if p_channel = ''pickup'' then select coalesce(b.settings->>''pickup_hours_enabled'' = ''true'', false) into v_pickup_hours from public.branches b where b.id = p_branch_id; if v_pickup_hours then return exists (select 1 from public.branches b where b.id = p_branch_id and b.is_active and not coalesce((b.settings->>''orders_paused'')::boolean, false)) and not exists (select 1 from public.branch_closures where branch_id = p_branch_id and p_at between starts_at and ends_at) and public.is_pickup_available(p_branch_id, p_at); end if; end if;';
begin
  v_times := array[t_0730, t_1200, t_1900, t_2200];

  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    v_want := pg_temp.norm(replace(c_live_trigger, c_staff_line,
                                   c_staff_line || ' if new.channel::text = ''pickup'' then return new; end if;'));
    v_have := replace(pg_temp.norm((select p.prosrc from pg_proc p where p.oid = to_regprocedure('public.tg_enforce_scheduled_time()'))),
                      c_later_tg_open, c_own_tg_open);
    perform pg_temp.expect('tg_enforce_scheduled_time: the live body with one line added after the staff exemption, a pickup returning before is_schedule_window_open (layout, comments and 20261212170000''s till-pickup open check aside)',
      'same', case when v_have = v_want then 'same' else coalesce(v_have, '<missing>') end);
    perform pg_temp.expect('tg_enforce_scheduled_time: still postgres, SECURITY DEFINER, search_path pinned, a trigger; PUBLIC, anon and authenticated may not call it, service_role may (as live)',
      'postgres true v search_path=public, pg_temp trigger|PUBLIC=false anon=false authenticated=false service_role=true',
      pg_temp.shape(to_regprocedure('public.tg_enforce_scheduled_time()')) || '|'
        || pg_temp.grants(to_regprocedure('public.tg_enforce_scheduled_time()')));
    perform pg_temp.expect('orders: orders_enforce_scheduled_time is still a BEFORE INSERT row trigger on it, enabled',
      'orders_enforce_scheduled_time>tg_enforce_scheduled_time true',
      (select string_agg(t.tgname::text || '>' || t.tgfoid::regproc::text || ' '
                         || ((t.tgtype & 7) = 7 and t.tgenabled <> 'D')::text, ',')
         from pg_trigger t
        where t.tgrelid = 'public.orders'::regclass and t.tgname = 'orders_enforce_scheduled_time'));
    perform pg_temp.expect('branch_schedule_hours: its comment says the windows are delivery''s and never a pickup''s',
      '%delivery%Never applied to a booked pickup%',
      obj_description('public.branch_schedule_hours'::regclass, 'pg_class'));
    -- is_branch_open_for's live body (raw md5 7182ea80fcf38b2c6405343be82f6934) is compared
    -- normalised, with 20261212170000's pickup variable and block taken out: 7ff867e8... is the md5
    -- of that live body normalised.
    perform pg_temp.expect('left as they were live (md5 of the body read on 2026-12-12): is_branch_open, is_branch_open_for (normalised, 20261212170000''s pickup block aside), is_schedule_window_open, is_delivery_available, tg_enforce_delivery_hours, release_scheduled_orders',
      'is_branch_open 47b37b1a4563c639e061b0de6e1d4876|is_branch_open_for 7ff867e8200ce7e10ae49203e5337d6c|'
      || 'is_schedule_window_open 1f2013e2be8e11bb5094cb7619323ee4|is_delivery_available aef6c18f6197170c766bc3f43ef1593d|'
      || 'tg_enforce_delivery_hours d2add7226c1d5d4a0d948e34517c78d9|release_scheduled_orders d549ed5cb35ba595b975852c3cf3c369',
      'is_branch_open ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_branch_open(uuid,timestamptz)')), '<missing>')
      || '|is_branch_open_for ' || coalesce((select md5(replace(replace(pg_temp.norm(p.prosrc), c_later_ibof_decl, ''), c_later_ibof_block, ''))
                                               from pg_proc p where p.oid = to_regprocedure('public.is_branch_open_for(uuid,text,timestamptz)')), '<missing>')
      || '|is_schedule_window_open ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_schedule_window_open(uuid,timestamptz)')), '<missing>')
      || '|is_delivery_available ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_delivery_available(uuid,timestamptz)')), '<missing>')
      || '|tg_enforce_delivery_hours ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.tg_enforce_delivery_hours()')), '<missing>')
      || '|release_scheduled_orders ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('private.release_scheduled_orders()')), '<missing>'));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture: the restaurant on its trial and the two branches, written as the script's role with no
  -- JWT, so only triggers and constraints apply. Any rows a branch was born with are replaced.
  begin
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    insert into public.restaurants (owner_user_id, slug, name)
    values (v_owner, 'zz-pbo-' || v_sfx, 'ZZ Pickup Bookings Opening Hours') returning id into v_r;
    perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
    insert into public.branches (restaurant_id, slug, name, timezone)
    values (v_r, 'ham', 'ZZ Hamburger-like', 'America/Chicago') returning id into v_ham;
    insert into public.branches (restaurant_id, slug, name, timezone)
    values (v_r, 'off', 'ZZ Delivery Hours Off', 'America/Chicago') returning id into v_off;
    update public.branches
       set settings = coalesce(settings, '{}'::jsonb)
                      || jsonb_build_object('delivery_hours_enabled', id = v_ham, 'schedule_hours_enabled', true,
                                            'scheduling_enabled', true, 'orders_paused', false)
     where id in (v_ham, v_off);

    delete from public.branch_hours where branch_id in (v_ham, v_off);
    delete from public.branch_delivery_hours where branch_id in (v_ham, v_off);
    delete from public.branch_schedule_hours where branch_id in (v_ham, v_off);
    insert into public.branch_hours (branch_id, day_of_week, opens_at, closes_at)
    select b.id, d, time '09:00', time '17:00'
      from unnest(array[v_ham, v_off]) as b(id), generate_series(0, 6) as d;
    insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at)
    select b.id, d, w.o, w.c
      from unnest(array[v_ham, v_off]) as b(id), generate_series(0, 6) as d,
           (values (time '07:00', time '08:30'), (time '18:00', time '20:30')) as w(o, c);
    insert into public.branch_schedule_hours (branch_id, day_of_week, opens_at, closes_at)
    select b.id, d, w.o, w.c
      from unnest(array[v_ham, v_off]) as b(id), generate_series(0, 6) as d,
           (values (time '07:00', time '08:30'), (time '18:00', time '20:30')) as w(o, c);
  exception when others then
    perform pg_temp.expect('fixture ran', 'ok', 'ERR ' || sqlerrm);
    return;
  end;

  perform pg_temp.expect('fixture: both branches in America/Chicago, active, entitled to delivery; delivery hours on at ham, off at off; booking windows and scheduling on at both; not paused',
    'America/Chicago true true true true true false|America/Chicago true true false true true false',
    (select string_agg(b.timezone || ' ' || b.is_active::text || ' ' || private.branch_has_feature(b.id, 'delivery')::text || ' '
                       || coalesce(b.settings ->> 'delivery_hours_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'schedule_hours_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'scheduling_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'orders_paused', '-'), '|' order by b.slug = 'off')
       from public.branches b where b.id in (v_ham, v_off)));
  perform pg_temp.expect('fixture: 7 opening-hour rows, 14 delivery windows and 14 booking windows at each branch, and no closure',
    '7 14 14 0|7 14 14 0',
    (select string_agg((select count(*) from public.branch_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_delivery_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_schedule_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_closures c where c.branch_id = b.id)::text,
                       '|' order by b.slug = 'off')
       from public.branches b where b.id in (v_ham, v_off)));
  perform pg_temp.expect('fixture: the times under test are tomorrow 07:30, 12:00, 19:00 and 22:00 in Chicago',
    '07:30 12:00 19:00 22:00|true',
    (select string_agg(to_char(u.t at time zone 'America/Chicago', 'HH24:MI'), ' ' order by u.i)
       from unnest(v_times) with ordinality as u(t, i))
    || '|' || (select bool_and((u.t at time zone 'America/Chicago')::date = v_day) from unnest(v_times) as u(t))::text);

  -- 1. The two questions the trigger asks, unchanged. Starts: the fixture. ------------------------
  begin
    perform pg_temp.expect('is_schedule_window_open still has no channel: 07:30 in, 12:00 out, 19:00 in, 22:00 out',
      'ok true,false,true,false', pg_temp.try_sql(array[format(c_window, v_ham, v_times)]));
    perform pg_temp.expect('is_branch_open_for pickup is opening hours: only 12:00 open; delivery at ham is its delivery windows: 07:30 and 19:00',
      'ok false,true,false,false|ok true,false,true,false|ok false,true,false,false',
      pg_temp.try_sql(array[format(c_open, v_ham, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_open, v_ham, 'delivery', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_open, v_off, 'delivery', v_times)]));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. A diner's (web) bookings through the BEFORE INSERT gates, each rolled back. Starts: the
  --    fixture. ------------------------------------------------------------------------------------
  begin
    perform pg_temp.expect('the decision: a diner''s pickup booked for 12:00 (open, outside the booking windows) is inserted at both branches',
      'ok inserted|ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PBO-A-' || v_sfx, v_ham, 'pickup', 'web', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PBO-B-' || v_sfx, v_off, 'pickup', 'web', t_1200)]));
    perform pg_temp.expect('unchanged: a diner''s delivery booked for 12:00 (open, outside the booking windows) is refused outside_scheduling_window',
      c_outside,
      pg_temp.try_sql(array[format(c_order, 'T-PBO-C-' || v_sfx, v_off, 'delivery', 'web', t_1200)]));
    perform pg_temp.expect('unchanged: a diner''s delivery booked for 19:00 on its delivery hours, inside a booking window, is inserted',
      'ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PBO-D-' || v_sfx, v_ham, 'delivery', 'web', t_1900)]));
    perform pg_temp.expect('a pickup inside a booking window but outside opening hours (07:30, 19:00) is still refused branch_closed_at_scheduled_time',
      c_closed_at || '|' || c_closed_at,
      pg_temp.try_sql(array[format(c_order, 'T-PBO-E-' || v_sfx, v_ham, 'pickup', 'web', t_0730)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PBO-F-' || v_sfx, v_ham, 'pickup', 'web', t_1900)]));
    perform pg_temp.expect('a pickup for 12:00 at a closure, or while paused, is refused branch_closed_at_scheduled_time',
      c_closed_at || '|' || c_closed_at,
      pg_temp.try_sql(array[format(c_closure, v_ham, t_1200 - interval '30 minutes', t_1200 + interval '30 minutes'),
                            format(c_order, 'T-PBO-G-' || v_sfx, v_ham, 'pickup', 'web', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"orders_paused": true}', v_ham),
                                 format(c_order, 'T-PBO-H-' || v_sfx, v_ham, 'pickup', 'web', t_1200)]));
    perform pg_temp.expect('booking windows armed with none at all: a pickup for 12:00 is still inserted, a delivery for 12:00 is outside_scheduling_window',
      'ok inserted|' || c_outside,
      pg_temp.try_sql(array[format(c_no_windows, v_off),
                            format(c_order, 'T-PBO-I-' || v_sfx, v_off, 'pickup', 'web', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_no_windows, v_off),
                                 format(c_order, 'T-PBO-J-' || v_sfx, v_off, 'delivery', 'web', t_1200)]));
    perform pg_temp.expect('booking windows switched off: the delivery for 12:00 is inserted (unchanged); the pickup for 19:00 is still closed',
      'ok inserted|' || c_closed_at,
      pg_temp.try_sql(array[format(c_set, '{"schedule_hours_enabled": false}', v_off),
                            format(c_order, 'T-PBO-K-' || v_sfx, v_off, 'delivery', 'web', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"schedule_hours_enabled": false}', v_off),
                                 format(c_order, 'T-PBO-L-' || v_sfx, v_off, 'pickup', 'web', t_1900)]));
    perform pg_temp.expect('an ASAP pickup (no scheduled_for) is not judged here, the windows on or off',
      'ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PBO-M-' || v_sfx, v_ham, 'pickup', 'web', null)]));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. The till (counter, POS), each rolled back: unchanged. Starts: the fixture. ------------------
  begin
    perform pg_temp.expect('counter: a pickup and a delivery for 12:00 are inserted (never the booking windows)',
      'ok inserted|ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PBO-N-' || v_sfx, v_off, 'pickup', 'counter', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PBO-O-' || v_sfx, v_off, 'delivery', 'counter', t_1200)]));
    perform pg_temp.expect('POS: a pickup for 19:00 and a delivery for 22:00 are still closed (the open check applies to staff)',
      c_closed_at || '|' || c_closed_at,
      pg_temp.try_sql(array[format(c_order, 'T-PBO-P-' || v_sfx, v_ham, 'pickup', 'pos', t_1900)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PBO-Q-' || v_sfx, v_off, 'delivery', 'pos', t_2200)]));
    perform pg_temp.expect('(nothing of that was kept: no test order at either branch)',
      '0', (select count(*)::text from public.orders where branch_id in (v_ham, v_off)));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;
end
$test$;

select seq, verdict, check_name, expected, actual from t_out
union all
select 999999, (select case when count(*) filter (where verdict = 'FAIL') = 0 then 'ALL PASS' else 'FAILURES' end from t_out),
       format('%s checks, %s failed', count(*), count(*) filter (where verdict = 'FAIL')), null, null
  from t_out
order by 1;

rollback;
