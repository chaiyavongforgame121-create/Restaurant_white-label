begin;

-- Pickup hours (20261212170000_pickup_hours, the owner's request of 2026-12-12,
-- docs/PICKUP-HOURS-2026-12-12.md). A rolled-back script, not a migration. Pins, at a shop open
-- 09:00-17:30 tomorrow whose pickup windows are 08:00-09:00 and 18:00-19:00 (America/Chicago):
-- is_branch_open_for judging a diner's pickup by the pickup windows alone while "Set pickup hours"
-- is on (08:30 and 18:30 open, 12:00 and 19:30 closed), by opening hours while it is off or missing
-- (and for any value but JSON true or "true"); an overnight pickup window; a closure, a pause, a
-- hidden branch and an empty week closing pickup, an unknown branch false; delivery, dine-in and QR
-- unchanged; the owner's switch (patch_branch_settings); storefront_status's pickup_hours_on,
-- pickup_windows and pickup_open_now; the BEFORE INSERT gates taking a diner's pickup booked inside
-- the windows and refusing one at noon, the till (counter, POS) judged by opening hours, an ASAP
-- pickup not judged there; set_branch_pickup_hours and the table's policies answering exactly as
-- set_branch_delivery_hours and branch_delivery_hours do; copy_branch_setup carrying the switch
-- and its windows with the settings. Section 0 checks what the migration left behind: the table,
-- the two new functions and their grants against their delivery twins, and every re-created body
-- against the one before it (with the pickup parts taken out, layout and comments aside).
--
-- Small on purpose (it may be run once on live): two auth users, one restaurant, two branches, two
-- opening-hour rows and four pickup windows, plus single rows inside subtransactions that are
-- always rolled back. Run it on a LOCAL stack where you can (rolled-back suites still bloat live
-- indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/pickup_hours.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;". Section 0's "before" bodies are the ones read live on 2026-12-12 (the
-- md5 of is_branch_open_for's live body was pinned by pickup_bookings_follow_opening_hours.sql) and
-- in the migrations named; they are compared as md5s of the normalised text.
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads). now() is the transaction's start for the whole script.
-- The times under test are tomorrow's, in the branch's zone, so they never depend on the hour the
-- script runs; the "right now" checks of section 4 first move the hours so the answer is known.
--   pg_temp.try_as(role, uid, sqls[])  as `anon` (uid null) or `authenticated`, in a subtransaction
--                                      that is always rolled back; reports 'ok <last value>' or
--                                      'ERR <sqlstate> <message>'.
--   pg_temp.try_sql(sqls[])            the same as the script itself with no JWT (a migration, the
--                                      SQL editor): only triggers and constraints apply.
--   pg_temp.try_uid(uid, sqls[])       the same with uid's JWT claims, the database role staying the
--                                      script's (auth.uid() is uid; RLS does not apply).
--
-- People (auth.users rows made here):
--   owner     restaurants.owner_user_id of the test restaurant (branch.settings everywhere)
--   stranger  signed in, staff nowhere
--
-- Restaurant zz-puh-<s>, on its trial, two branches in America/Chicago, each open 09:00-17:30
-- tomorrow only, with pickup windows 08:00-09:00 and 18:00-19:00 tomorrow; delivery hours, booking
-- windows and the pause off:
--   on    pickup_hours_enabled true   ("Set pickup hours" chosen)
--   off   no pickup_hours_enabled key (as every branch at deploy), its windows saved but inert
--
-- Each section after the fixtures runs in its own block: one that breaks reports a FAIL row and
-- the others still run. Nothing a section writes is kept. The result is one row per check with
-- PASS/FAIL, then a summary row.

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

-- Run statements as p_role (p_uid's JWT when given) and report 'ok <last value>' or
-- 'ERR <sqlstate> <message>'. Always rolled back.
create or replace function pg_temp.try_as(p_role text, p_uid uuid, p_sqls text[])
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
    perform set_config('request.jwt.claims',
      json_build_object('sub', p_uid, 'role', p_role,
                        'app_metadata', json_build_object('is_platform_admin', false))::text, true);
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    perform set_config('role', p_role, true);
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

-- Run statements as the script's own database role, with p_uid's JWT claims when given (none when
-- null). Reports like try_as. Always rolled back.
create or replace function pg_temp.try_uid(p_uid uuid, p_sqls text[])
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
    if p_uid is null then
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.jwt.claim.sub', '', true);
    else
      perform set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', 'authenticated',
                          'app_metadata', json_build_object('is_platform_admin', false))::text, true);
      perform set_config('request.jwt.claim.sub', p_uid::text, true);
    end if;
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

create or replace function pg_temp.try_sql(p_sqls text[])
returns text
language sql
as $$ select pg_temp.try_uid(null, p_sqls); $$;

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
  values (v, 'pickup-hours-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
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

-- The normalised body of a function, or null when it does not exist.
create or replace function pg_temp.body(p_fn text)
returns text
language sql
stable
as $$
  select pg_temp.norm(p.prosrc) from pg_proc p where p.oid = to_regprocedure(p_fn);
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

-- A table described so its delivery twin's description equals it once the names are swapped:
-- columns, constraints, indexes, RLS, policies, grants and triggers, one part per argument.
create or replace function pg_temp.table_part(p_table text, p_part text)
returns text
language sql
stable
as $$
  select case p_part
    when 'columns' then
      (select string_agg(c.column_name || ' ' || c.data_type || ' ' || c.is_nullable || ' ' || coalesce(c.column_default, '-'),
                         ', ' order by c.ordinal_position)
         from information_schema.columns c
        where c.table_schema = 'public' and c.table_name = p_table)
    when 'constraints' then
      (select string_agg(replace(k.conname, p_table, 'T') || ' ' || k.contype::text || ' ' || pg_get_constraintdef(k.oid),
                         ', ' order by replace(k.conname, p_table, 'T'))
         from pg_constraint k
        where k.conrelid = to_regclass('public.' || p_table))
    when 'indexes' then
      (select string_agg(replace(i.indexdef, p_table, 'T'), ', ' order by replace(i.indexname, p_table, 'T'))
         from pg_indexes i
        where i.schemaname = 'public' and i.tablename = p_table)
    when 'rls' then
      (select c.relrowsecurity::text || ' ' || c.relforcerowsecurity::text
         from pg_class c where c.oid = to_regclass('public.' || p_table))
    when 'policies' then
      (select string_agg(replace(p.policyname, p_table, 'T') || ' ' || p.permissive || ' ' || p.roles::text || ' '
                         || p.cmd || ' using(' || coalesce(p.qual, '-') || ') check(' || coalesce(p.with_check, '-') || ')',
                         ', ' order by replace(p.policyname, p_table, 'T'))
         from pg_policies p
        where p.schemaname = 'public' and p.tablename = p_table)
    when 'grants' then
      (select string_agg(case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end
                         || ':' || a.privilege_type, ', '
                         order by case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end,
                                  a.privilege_type)
         from pg_class c
        cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
        where c.oid = to_regclass('public.' || p_table)
          and a.grantee <> c.relowner)
    when 'triggers' then
      (select string_agg(t.tgname::text || ' ' || t.tgtype::text || ' ' || t.tgfoid::regproc::text || ' ' || t.tgenabled::text,
                         ', ' order by t.tgname::text)
         from pg_trigger t
        where t.tgrelid = to_regclass('public.' || p_table) and not t.tgisinternal)
  end;
$$;

do $test$
declare
  v_owner    uuid := pg_temp.new_user('owner');
  v_stranger uuid := pg_temp.new_user('stranger');
  v_sfx   text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r uuid; v_on uuid; v_off uuid;
  -- Tomorrow in the branch's zone, its weekday, and today's weekday there.
  v_day   date := (now() at time zone 'America/Chicago')::date + 1;
  v_dow_t int  := extract(dow from ((now() at time zone 'America/Chicago')::date + 1))::int;
  v_dow   int  := extract(dow from (now() at time zone 'America/Chicago'))::int;
  t_0830  timestamptz := (v_day + time '08:30') at time zone 'America/Chicago';
  t_1200  timestamptz := (v_day + time '12:00') at time zone 'America/Chicago';
  t_1830  timestamptz := (v_day + time '18:30') at time zone 'America/Chicago';
  t_1930  timestamptz := (v_day + time '19:30') at time zone 'America/Chicago';
  t_2300  timestamptz := (v_day + time '23:00') at time zone 'America/Chicago';
  t_0100n timestamptz := (v_day + 1 + time '01:00') at time zone 'America/Chicago';
  t_0230n timestamptz := (v_day + 1 + time '02:30') at time zone 'America/Chicago';
  v_times timestamptz[];
  s_on jsonb; s_off jsonb; s_x jsonb;
  v_have text;
  v_back text;
  part text;
  -- is_branch_open_for (or is_branch_open, is_pickup_available) at each time, in order.
  c_open  constant text := 'select string_agg(coalesce(public.is_branch_open_for(%L::uuid, %L, u.t)::text, ''<null>''), '','' order by u.i) from unnest(%L::timestamptz[]) with ordinality as u(t, i)';
  c_old   constant text := 'select string_agg(coalesce(public.is_branch_open(%L::uuid, u.t)::text, ''<null>''), '','' order by u.i) from unnest(%L::timestamptz[]) with ordinality as u(t, i)';
  c_avail constant text := 'select string_agg(coalesce(public.is_pickup_available(%L::uuid, u.t)::text, ''<null>''), '','' order by u.i) from unnest(%L::timestamptz[]) with ordinality as u(t, i)';
  -- An order as the BEFORE INSERT triggers see it: number, branch, channel, source, booked time.
  c_order constant text := 'insert into public.orders (order_number, branch_id, channel, source, status, subtotal, total, status_history, scheduled_for) values (%L, %L::uuid, %L::public.order_channel, %L, ''pending'', 10, 10, ''[]''::jsonb, %L::timestamptz) returning ''inserted''::text';
  c_set     constant text := 'update public.branches set settings = coalesce(settings, ''{}''::jsonb) || %L::jsonb where id = %L::uuid returning id';
  c_closure constant text := 'insert into public.branch_closures (branch_id, starts_at, ends_at, reason) values (%L::uuid, %L::timestamptz, %L::timestamptz, ''ZZ test closure'') returning id';
  c_no_pickup_hours  constant text := 'delete from public.branch_pickup_hours where branch_id = %L::uuid returning id';
  c_no_opening_hours constant text := 'delete from public.branch_hours where branch_id = %L::uuid returning id';
  -- One window covering the whole of today (00:00-00:00 crosses midnight: from 00:00 on its day).
  c_all_today_pickup constant text := 'insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, %s, time ''00:00'', time ''00:00'') returning id';
  -- pickup_open_now | is_branch_open now, of one branch.
  c_now constant text := 'select concat_ws(''|'', public.storefront_status(%L::uuid) ->> ''pickup_open_now'', public.is_branch_open(%L::uuid)::text)';
  -- The switch and the windows of one branch: '<pickup_hours_enabled or -> <HH:MI-HH:MI,...>'.
  c_pickup_state constant text := 'select coalesce((select b.settings -> ''pickup_hours_enabled'' from public.branches b where b.id = %1$L::uuid)::text, ''-'') || '' '' || coalesce((select string_agg(to_char(h.opens_at, ''HH24:MI'') || ''-'' || to_char(h.closes_at, ''HH24:MI''), '','' order by h.opens_at) from public.branch_pickup_hours h where h.branch_id = %1$L::uuid), ''none'')';
  c_closed_at constant text := 'ERR P0001 branch_closed_at_scheduled_time';
  c_keys constant text := 'card_payment,card_ready,delivery,delivery_available,delivery_entitled,delivery_hours_on,delivery_mode,delivery_open_now,delivery_windows,entitled,features,opening_hours,pickup_hours_on,pickup_open_now,pickup_windows,schedule_max_days,schedule_min_lead_min,schedule_slot_minutes,scheduling_enabled,timezone';
  -- What the migration adds to each body it re-creates, normalised (pg_temp.norm), and the md5 of
  -- the normalised body before it: is_branch_open_for and storefront_status as 20261116100000 left
  -- them (is_branch_open_for's live body had that file's md5, 7182ea80..., on 2026-12-12),
  -- tg_enforce_scheduled_time as 20261212110000 left it, copy_branch_setup as 20261030100000 did.
  c_ibof_decl  constant text := 'v_pickup_hours boolean;';
  c_ibof_block constant text := 'if p_channel = ''pickup'' then select coalesce(b.settings->>''pickup_hours_enabled'' = ''true'', false) into v_pickup_hours from public.branches b where b.id = p_branch_id; if v_pickup_hours then return exists (select 1 from public.branches b where b.id = p_branch_id and b.is_active and not coalesce((b.settings->>''orders_paused'')::boolean, false)) and not exists (select 1 from public.branch_closures where branch_id = p_branch_id and p_at between starts_at and ends_at) and public.is_pickup_available(p_branch_id, p_at); end if; end if;';
  c_ibof_before constant text := '7ff867e8200ce7e10ae49203e5337d6c';
  c_tg_new constant text := 'if not (case when new.channel::text = ''pickup'' and coalesce(new.source, ''web'') in (''counter'', ''pos'') then public.is_branch_open(new.branch_id, new.scheduled_for) else public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) end) then';
  c_tg_old constant text := 'if not public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) then';
  c_tg_before constant text := '386ad0ad0d1c34c220524e294beb3ea6';
  c_ss_answer constant text := '''pickup_hours_on'', coalesce(b.settings->>''pickup_hours_enabled'' = ''true'', false), ''pickup_windows'', coalesce(( select jsonb_agg(jsonb_build_object( ''day_of_week'', h.day_of_week, ''opens_at'', to_char(h.opens_at,''HH24:MI''), ''closes_at'', to_char(h.closes_at,''HH24:MI'')) order by h.day_of_week, h.opens_at) from public.branch_pickup_hours h where h.branch_id = b.id ), ''[]''::jsonb), ''pickup_open_now'', coalesce(public.is_branch_open_for(b.id, ''pickup'', now()), false),';
  c_ss_fallback constant text := '''pickup_hours_on'', false, ''pickup_windows'', ''[]''::jsonb, ''pickup_open_now'', false,';
  c_ss_before constant text := '895e7a229942d1494a593b64917017f8';
  -- 20261217100000 added the features key to the answer and the fallback; section 0 takes it out again.
  c_ss_features_answer   constant text := ', ''features'', private.branch_features_on(b.id)';
  c_ss_features_fallback constant text := ', ''features'', ''{}''::jsonb';
  c_cb_flag constant text := 'v_settings := v_settings || jsonb_build_object(''pickup_hours_enabled'', coalesce(v_source.settings ->> ''pickup_hours_enabled'' = ''true'', false));';
  c_cb_windows constant text := 'delete from public.branch_pickup_hours where branch_id = p_target_branch_id; insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) select p_target_branch_id, h.day_of_week, h.opens_at, h.closes_at from public.branch_pickup_hours h where h.branch_id = p_source_branch_id;';
  c_cb_before constant text := '76d52b28ce275d30ee2417871c19463c';
begin
  v_times := array[t_0830, t_1200, t_1830, t_1930];

  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    -- The table, part by part, against branch_delivery_hours with the names swapped.
    foreach part in array array['columns', 'constraints', 'indexes', 'rls', 'policies', 'grants', 'triggers'] loop
      perform pg_temp.expect('branch_pickup_hours: ' || part || ' exactly branch_delivery_hours''s (names swapped)',
        coalesce(pg_temp.table_part('branch_delivery_hours', part), '<none>'),
        coalesce(pg_temp.table_part('branch_pickup_hours', part), '<none>'));
    end loop;
    perform pg_temp.expect('branch_pickup_hours: RLS on, two policies, the storefront-version trigger, a comment',
      'true false|branch_pickup_hours_manage,branch_pickup_hours_public_read|trg_bump_storefront_version>bump_storefront_version|true',
      pg_temp.table_part('branch_pickup_hours', 'rls') || '|'
        || (select string_agg(policyname::text, ',' order by policyname) from pg_policies
             where schemaname = 'public' and tablename = 'branch_pickup_hours') || '|'
        || (select string_agg(t.tgname::text || '>' || p.proname::text, ',') from pg_trigger t join pg_proc p on p.oid = t.tgfoid
             where t.tgrelid = 'public.branch_pickup_hours'::regclass and not t.tgisinternal) || '|'
        || (obj_description('public.branch_pickup_hours'::regclass, 'pg_class') is not null)::text);

    -- The two new functions against their delivery twins.
    perform pg_temp.expect('set_branch_pickup_hours: set_branch_delivery_hours''s owner, settings, grants and arguments',
      pg_temp.shape('public.set_branch_delivery_hours(uuid,jsonb)') || '|' || pg_temp.grants('public.set_branch_delivery_hours(uuid,jsonb)')
        || '|' || pg_get_function_arguments('public.set_branch_delivery_hours(uuid,jsonb)'::regprocedure),
      coalesce(pg_temp.shape(to_regprocedure('public.set_branch_pickup_hours(uuid,jsonb)')) || '|'
        || pg_temp.grants(to_regprocedure('public.set_branch_pickup_hours(uuid,jsonb)')) || '|'
        || pg_get_function_arguments(to_regprocedure('public.set_branch_pickup_hours(uuid,jsonb)')), '<missing>'));
    -- The two new bodies as the migration wrote them: 20260827203125's delivery bodies with the
    -- table renamed (and the switch read as = 'true'), checked offline against that file. Not
    -- compared with the live delivery bodies here: is_delivery_available's live text (md5
    -- aef6c18f..., below) is not that file's, so a text comparison would say nothing about
    -- behaviour. Section 1 compares the answers instead, and section 6 the permissions.
    perform pg_temp.expect('set_branch_pickup_hours: the migration''s body (layout and comments aside)',
      '064b081cdf1757f1c5a7029b25f4503d',
      coalesce(md5(pg_temp.body('public.set_branch_pickup_hours(uuid,jsonb)')), '<missing>'));
    perform pg_temp.expect('is_pickup_available: is_delivery_available''s owner, settings, grants and arguments',
      pg_temp.shape('public.is_delivery_available(uuid,timestamptz)') || '|' || pg_temp.grants('public.is_delivery_available(uuid,timestamptz)')
        || '|' || pg_get_function_arguments('public.is_delivery_available(uuid,timestamptz)'::regprocedure),
      coalesce(pg_temp.shape(to_regprocedure('public.is_pickup_available(uuid,timestamptz)')) || '|'
        || pg_temp.grants(to_regprocedure('public.is_pickup_available(uuid,timestamptz)')) || '|'
        || pg_get_function_arguments(to_regprocedure('public.is_pickup_available(uuid,timestamptz)')), '<missing>'));
    perform pg_temp.expect('is_pickup_available: the migration''s body (layout and comments aside)',
      '4073d5ed239cf6a043904672c231fe2a',
      coalesce(md5(pg_temp.body('public.is_pickup_available(uuid,timestamptz)')), '<missing>'));

    -- Every re-created body, with what the migration added taken out, is the body before it.
    v_have := pg_temp.body('public.is_branch_open_for(uuid,text,timestamptz)');
    v_back := replace(replace(v_have, ' ' || c_ibof_decl, ''), ' ' || c_ibof_block, '');
    perform pg_temp.expect('is_branch_open_for: the 20261116100000 body with the pickup variable and block added, nothing else (layout and comments aside)',
      'added true true, before ' || c_ibof_before,
      'added ' || (strpos(v_have, c_ibof_decl) > 0)::text || ' ' || (strpos(v_have, c_ibof_block) > 0)::text || ', before ' || md5(v_back));
    perform pg_temp.expect('is_branch_open_for: still postgres, SECURITY DEFINER, STABLE, search_path pinned, boolean; exactly is_branch_open''s grants; one signature',
      'postgres true s search_path=public, pg_temp boolean|' || pg_temp.grants('public.is_branch_open(uuid,timestamptz)')
        || '|p_branch_id uuid, p_channel text, p_at timestamp with time zone DEFAULT now()',
      pg_temp.shape('public.is_branch_open_for(uuid,text,timestamptz)') || '|' || pg_temp.grants('public.is_branch_open_for(uuid,text,timestamptz)')
        || '|' || (select string_agg(pg_get_function_arguments(p.oid), '|') from pg_proc p
                    where p.pronamespace = 'public'::regnamespace and p.proname = 'is_branch_open_for'));

    v_have := pg_temp.body('public.tg_enforce_scheduled_time()');
    v_back := replace(v_have, c_tg_new, c_tg_old);
    perform pg_temp.expect('tg_enforce_scheduled_time: the 20261212110000 body with only the open check changed (a till pickup asks is_branch_open)',
      'changed true, before ' || c_tg_before,
      'changed ' || (strpos(v_have, c_tg_new) > 0)::text || ', before ' || md5(v_back));
    perform pg_temp.expect('tg_enforce_scheduled_time: still postgres, SECURITY DEFINER, search_path pinned, a trigger; PUBLIC, anon and authenticated may not call it, service_role may (as live)',
      'postgres true v search_path=public, pg_temp trigger|PUBLIC=false anon=false authenticated=false service_role=true',
      pg_temp.shape('public.tg_enforce_scheduled_time()') || '|' || pg_temp.grants('public.tg_enforce_scheduled_time()'));

    v_have := pg_temp.body('public.storefront_status(uuid)');
    v_back := replace(replace(replace(replace(v_have, ' ' || c_ss_answer, ''), ' ' || c_ss_fallback, ''),
                      c_ss_features_answer, ''), c_ss_features_fallback, '');
    perform pg_temp.expect('storefront_status: the 20261116100000 body with the three pickup keys added to the answer and the fallback, nothing else (layout and comments aside)',
      'added true true, before ' || c_ss_before,
      'added ' || (strpos(v_have, c_ss_answer) > 0)::text || ' ' || (strpos(v_have, c_ss_fallback) > 0)::text || ', before ' || md5(v_back));
    perform pg_temp.expect('storefront_status: still postgres, SECURITY DEFINER, STABLE, search_path pinned, jsonb; anon, authenticated and service_role may call it, PUBLIC may not',
      'postgres true s search_path=public, pg_temp jsonb|PUBLIC=false anon=true authenticated=true service_role=true',
      pg_temp.shape('public.storefront_status(uuid)') || '|' || pg_temp.grants('public.storefront_status(uuid)'));

    v_have := pg_temp.body('public.copy_branch_setup(uuid,uuid,boolean,boolean,boolean,boolean,boolean)');
    v_back := replace(replace(v_have, ' ' || c_cb_flag, ''), ' ' || c_cb_windows, '');
    perform pg_temp.expect('copy_branch_setup: the 20261030100000 body with the pickup switch and windows added to the settings copy, nothing else (layout and comments aside)',
      'added true true, before ' || c_cb_before,
      'added ' || (strpos(v_have, c_cb_flag) > 0)::text || ' ' || (strpos(v_have, c_cb_windows) > 0)::text || ', before ' || md5(v_back));
    perform pg_temp.expect('copy_branch_setup: still postgres, SECURITY DEFINER, search_path pinned, jsonb; authenticated and service_role only',
      'postgres true v search_path=public, pg_temp jsonb|PUBLIC=false anon=false authenticated=true service_role=true',
      pg_temp.shape('public.copy_branch_setup(uuid,uuid,boolean,boolean,boolean,boolean,boolean)') || '|'
        || pg_temp.grants('public.copy_branch_setup(uuid,uuid,boolean,boolean,boolean,boolean,boolean)'));

    perform pg_temp.expect('left as they were live (md5 of the body read on 2026-12-12): is_branch_open, is_delivery_available, is_schedule_window_open, tg_enforce_delivery_hours, release_scheduled_orders',
      'is_branch_open 47b37b1a4563c639e061b0de6e1d4876|is_delivery_available aef6c18f6197170c766bc3f43ef1593d|'
      || 'is_schedule_window_open 1f2013e2be8e11bb5094cb7619323ee4|tg_enforce_delivery_hours d2add7226c1d5d4a0d948e34517c78d9|'
      || 'release_scheduled_orders d549ed5cb35ba595b975852c3cf3c369',
      'is_branch_open ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_branch_open(uuid,timestamptz)')), '<missing>')
      || '|is_delivery_available ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_delivery_available(uuid,timestamptz)')), '<missing>')
      || '|is_schedule_window_open ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.is_schedule_window_open(uuid,timestamptz)')), '<missing>')
      || '|tg_enforce_delivery_hours ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.tg_enforce_delivery_hours()')), '<missing>')
      || '|release_scheduled_orders ' || coalesce((select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('private.release_scheduled_orders()')), '<missing>'));
    perform pg_temp.expect('orders: no trigger function reads the pickup windows or is_pickup_available itself (no pickup gate was added)',
      '0',
      (select count(*)::text from pg_trigger t join pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.orders'::regclass and not t.tgisinternal
          and (p.prosrc like '%is_pickup_available%' or p.prosrc like '%branch_pickup_hours%')));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture: the restaurant on its trial and the two branches, written as the script's role with no
  -- JWT, so only triggers and constraints apply. Any rows a branch was born with are replaced.
  begin
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    insert into public.restaurants (owner_user_id, slug, name)
    values (v_owner, 'zz-puh-' || v_sfx, 'ZZ Pickup Hours') returning id into v_r;
    perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
    insert into public.branches (restaurant_id, slug, name, timezone)
    values (v_r, 'on', 'ZZ Pickup Hours On', 'America/Chicago') returning id into v_on;
    insert into public.branches (restaurant_id, slug, name, timezone)
    values (v_r, 'off', 'ZZ Pickup Hours Off', 'America/Chicago') returning id into v_off;
    update public.branches
       set settings = (coalesce(settings, '{}'::jsonb) - 'pickup_hours_enabled')
                      || jsonb_build_object('delivery_hours_enabled', false, 'schedule_hours_enabled', false,
                                            'scheduling_enabled', true, 'orders_paused', false)
                      || case when id = v_on then jsonb_build_object('pickup_hours_enabled', true) else '{}'::jsonb end
     where id in (v_on, v_off);

    delete from public.branch_hours where branch_id in (v_on, v_off);
    delete from public.branch_delivery_hours where branch_id in (v_on, v_off);
    delete from public.branch_pickup_hours where branch_id in (v_on, v_off);
    delete from public.branch_schedule_hours where branch_id in (v_on, v_off);
    insert into public.branch_hours (branch_id, day_of_week, opens_at, closes_at)
    select b.id, v_dow_t, time '09:00', time '17:30' from unnest(array[v_on, v_off]) as b(id);
    insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at)
    select b.id, v_dow_t, w.o, w.c
      from unnest(array[v_on, v_off]) as b(id),
           (values (time '08:00', time '09:00'), (time '18:00', time '19:00')) as w(o, c);
  exception when others then
    perform pg_temp.expect('fixture ran', 'ok', 'ERR ' || sqlerrm);
    return;
  end;

  perform pg_temp.expect('fixture: both in America/Chicago, active; pickup_hours_enabled true at on and missing at off; delivery hours, booking windows and the pause off',
    'America/Chicago true true false false false|America/Chicago true - false false false',
    (select string_agg(b.timezone || ' ' || b.is_active::text || ' ' || coalesce(b.settings ->> 'pickup_hours_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'delivery_hours_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'schedule_hours_enabled', '-') || ' '
                       || coalesce(b.settings ->> 'orders_paused', '-'), '|' order by b.slug = 'off')
       from public.branches b where b.id in (v_on, v_off)));
  perform pg_temp.expect('fixture: 1 opening-hour row, 2 pickup windows, no delivery window and no closure at each branch; the times are tomorrow 08:30, 12:00, 18:30, 19:30',
    '1 2 0 0|1 2 0 0|08:30 12:00 18:30 19:30',
    (select string_agg((select count(*) from public.branch_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_pickup_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_delivery_hours h where h.branch_id = b.id)::text || ' '
                       || (select count(*) from public.branch_closures c where c.branch_id = b.id)::text,
                       '|' order by b.slug = 'off')
       from public.branches b where b.id in (v_on, v_off))
    || '|' || (select string_agg(to_char(u.t at time zone 'America/Chicago', 'HH24:MI'), ' ' order by u.i)
                 from unnest(v_times) with ordinality as u(t, i)));

  -- 1. is_branch_open_for by channel and time. Starts: the fixture. ------------------------------
  begin
    perform pg_temp.expect('pickup, pickup hours on: 08:30 open, 12:00 closed, 18:30 open, 19:30 closed (the windows, before opening and after closing)',
      'ok true,false,true,false', pg_temp.try_sql(array[format(c_open, v_on, 'pickup', v_times)]));
    perform pg_temp.expect('pickup, no key: opening hours decide (12:00 only), the saved windows ignored',
      'ok false,true,false,false', pg_temp.try_sql(array[format(c_open, v_off, 'pickup', v_times)]));
    perform pg_temp.expect('pickup at off with the switch false, "yes", 1 and {}: opening hours; with the string "true": the windows',
      'ok false,true,false,false|ok false,true,false,false|ok false,true,false,false|ok false,true,false,false|ok true,false,true,false',
      pg_temp.try_sql(array[format(c_set, '{"pickup_hours_enabled": false}', v_off), format(c_open, v_off, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"pickup_hours_enabled": "yes"}', v_off), format(c_open, v_off, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"pickup_hours_enabled": 1}', v_off), format(c_open, v_off, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"pickup_hours_enabled": {}}', v_off), format(c_open, v_off, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"pickup_hours_enabled": "true"}', v_off), format(c_open, v_off, 'pickup', v_times)]));
    perform pg_temp.expect('is_pickup_available: the windows at on, always true at off, false for an unknown branch; is_branch_open unchanged (12:00 only)',
      'ok true,false,true,false|ok true,true,true,true|ok false|ok false,true,false,false',
      pg_temp.try_sql(array[format(c_avail, v_on, v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_avail, v_off, v_times)]) || '|'
        || pg_temp.try_sql(array[format('select public.is_pickup_available(%L::uuid, %L::timestamptz)::text', gen_random_uuid(), t_0830)]) || '|'
        || pg_temp.try_sql(array[format(c_old, v_on, v_times)]));
    -- Its delivery twin, given the same windows, answers alike at every time (edges and an
    -- overnight window included): the behaviour is compared, whatever the live text of
    -- is_delivery_available.
    perform pg_temp.expect('is_pickup_available answers as is_delivery_available on the same windows (on, both switches on, 22:00-02:00 added; 08:00 08:30 09:00 12:00 18:30 19:00 19:30 23:00 01:00 02:30), and both are true with the switch off and false for an unknown branch',
      'ok true,true,false,false,true,false,false,true,true,false|same|true true|false false',
      pg_temp.try_sql(array[
        format(c_set, '{"delivery_hours_enabled": true}', v_on),
        format('insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, %s, time ''22:00'', time ''02:00'') returning id', v_on, v_dow_t),
        format('insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at) select h.branch_id, h.day_of_week, h.opens_at, h.closes_at from public.branch_pickup_hours h where h.branch_id = %L::uuid returning id', v_on),
        format('select string_agg(public.is_pickup_available(%1$L::uuid, u.t)::text, '','' order by u.i) || ''|'' || case when bool_and(public.is_pickup_available(%1$L::uuid, u.t) = public.is_delivery_available(%1$L::uuid, u.t)) then ''same'' else ''differ'' end from unnest(%2$L::timestamptz[]) with ordinality as u(t, i)',
               v_on, array[t_0830 - interval '30 minutes', t_0830, t_0830 + interval '30 minutes', t_1200, t_1830,
                           t_1830 + interval '30 minutes', t_1930, t_2300, t_0100n, t_0230n])])
      || '|' || public.is_pickup_available(v_off, t_1200)::text || ' ' || public.is_delivery_available(v_off, t_1200)::text
      || '|' || public.is_pickup_available(gen_random_uuid(), t_1200)::text || ' ' || public.is_delivery_available(gen_random_uuid(), t_1200)::text);
    perform pg_temp.expect('dine-in, QR and delivery at on follow opening hours: the pickup windows are pickup''s only',
      'ok false,true,false,false|ok false,true,false,false|ok false,true,false,false',
      pg_temp.try_sql(array[format(c_open, v_on, 'dine_in', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_open, v_on, 'qr_ordering', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_open, v_on, 'delivery', v_times)]));
    perform pg_temp.expect('delivery hours on at on (one window 19:00-20:00, rolled back): delivery 19:30 only, pickup unchanged',
      'ok false,false,false,true|true,false,true,false',
      pg_temp.try_sql(array[
        format(c_set, '{"delivery_hours_enabled": true}', v_on),
        format('insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, %s, time ''19:00'', time ''20:00'') returning id', v_on, v_dow_t),
        format('select (%s) || ''|'' || (%s)', format(c_open, v_on, 'delivery', v_times), format(c_open, v_on, 'pickup', v_times))]));
    perform pg_temp.expect('an overnight pickup window 22:00-02:00 tomorrow (rolled back): 23:00 and 01:00 open, 02:30 closed, the shop shut throughout',
      'ok true,true,false|false,false,false',
      pg_temp.try_sql(array[
        format('insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, %s, time ''22:00'', time ''02:00'') returning id', v_on, v_dow_t),
        format(c_open, v_on, 'pickup', array[t_2300, t_0100n, t_0230n])])
      || '|' || (select string_agg(public.is_branch_open(v_on, u.t)::text, ',' order by u.i)
                   from unnest(array[t_2300, t_0100n, t_0230n]) with ordinality as u(t, i)));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. What still closes pickup with its own hours, each rolled back. Starts: the fixture. --------
  begin
    perform pg_temp.expect('a closure 08:00-09:00 tomorrow closes pickup at 08:30 and not at 18:30',
      'ok false,true',
      pg_temp.try_sql(array[
        format(c_closure, v_on, t_0830 - interval '30 minutes', t_0830 + interval '30 minutes'),
        format(c_open, v_on, 'pickup', array[t_0830, t_1830])]));
    perform pg_temp.expect('paused, hidden (is_active false), or no window left: no pickup at any time, though the shop is open at 12:00',
      'ok false,false,false,false|ok false,false,false,false|ok false,false,false,false',
      pg_temp.try_sql(array[format(c_set, '{"orders_paused": true}', v_on), format(c_open, v_on, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format('update public.branches set is_active = false where id = %L::uuid returning id', v_on),
                                 format(c_open, v_on, 'pickup', v_times)]) || '|'
        || pg_temp.try_sql(array[format(c_no_pickup_hours, v_on), format(c_open, v_on, 'pickup', v_times)]));
    perform pg_temp.expect('an unknown branch is false for pickup',
      'ok false,false,false,false', pg_temp.try_sql(array[format(c_open, gen_random_uuid(), 'pickup', v_times)]));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. The owner's switch, as the admin saves it (patch_branch_settings), rolled back. ------------
  begin
    perform pg_temp.expect('owner chooses "Set pickup hours" at off: pickup follows its windows (08:30 and 18:30)',
      'ok true,false,true,false',
      pg_temp.try_as('authenticated', v_owner, array[
        format('select public.patch_branch_settings(%L::uuid, ''{"pickup_hours_enabled": true}''::jsonb) ->> ''pickup_hours_enabled''', v_off),
        format(c_open, v_off, 'pickup', v_times)]));
    perform pg_temp.expect('owner chooses "Same as opening hours" at on: pickup follows opening hours again (12:00 only)',
      'ok false,true,false,false',
      pg_temp.try_as('authenticated', v_owner, array[
        format('select public.patch_branch_settings(%L::uuid, ''{"pickup_hours_enabled": false}''::jsonb) ->> ''pickup_hours_enabled''', v_on),
        format(c_open, v_on, 'pickup', v_times)]));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. storefront_status. Starts: the fixture. -----------------------------------------------------
  begin
    s_on := public.storefront_status(v_on);
    s_off := public.storefront_status(v_off);
    s_x := public.storefront_status(gen_random_uuid());
    perform pg_temp.expect('storefront_status: 20 keys, every old one, the three pickup keys and 20261217100000''s features (on, off, an unknown branch''s fallback)',
      c_keys || '|' || c_keys || '|' || c_keys,
      (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_on) k) || '|'
        || (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_off) k) || '|'
        || (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_x) k));
    perform pg_temp.expect('storefront_status: pickup_hours_on true at on, false at off and for an unknown branch; pickup_open_now a boolean, false for an unknown branch',
      'true|false|false|boolean|boolean|false',
      (s_on ->> 'pickup_hours_on') || '|' || (s_off ->> 'pickup_hours_on') || '|' || (s_x ->> 'pickup_hours_on') || '|'
        || jsonb_typeof(s_on -> 'pickup_open_now') || '|' || jsonb_typeof(s_off -> 'pickup_open_now') || '|' || (s_x ->> 'pickup_open_now'));
    perform pg_temp.expect('storefront_status: pickup_windows in delivery_windows'' shape, by day and opening (on; off lists its saved windows too); [] for an unknown branch',
      'true|true|[]',
      ((s_on -> 'pickup_windows') = jsonb_build_array(
         jsonb_build_object('day_of_week', v_dow_t, 'opens_at', '08:00', 'closes_at', '09:00'),
         jsonb_build_object('day_of_week', v_dow_t, 'opens_at', '18:00', 'closes_at', '19:00')))::text || '|'
        || ((s_off -> 'pickup_windows') = (s_on -> 'pickup_windows'))::text || '|' || (s_x -> 'pickup_windows')::text);
    perform pg_temp.expect('storefront_status: pickup_open_now is is_branch_open_for(branch, pickup, now) (on, off)',
      'true|true',
      ((s_on ->> 'pickup_open_now') = public.is_branch_open_for(v_on, 'pickup', now())::text)::text || '|'
        || ((s_off ->> 'pickup_open_now') = public.is_branch_open_for(v_off, 'pickup', now())::text)::text);
    perform pg_temp.expect('right now at on (shut today), a pickup window covering today: pickup_open_now true | is_branch_open false; paused: false',
      'ok true|false|ok false|false',
      pg_temp.try_sql(array[format(c_all_today_pickup, v_on, v_dow), format(c_now, v_on, v_on)]) || '|'
        || pg_temp.try_sql(array[format(c_all_today_pickup, v_on, v_dow), format(c_set, '{"orders_paused": true}', v_on),
                                 format(c_now, v_on, v_on)]));
    perform pg_temp.expect('right now at off (no switch), no opening hours (always open): true | true; with a closure covering now: false | false',
      'ok true|true|ok false|false',
      pg_temp.try_sql(array[format(c_no_opening_hours, v_off), format(c_now, v_off, v_off)]) || '|'
        || pg_temp.try_sql(array[format(c_no_opening_hours, v_off),
                                 format(c_closure, v_off, now() - interval '1 hour', now() + interval '1 hour'),
                                 format(c_now, v_off, v_off)]));
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. Orders through the BEFORE INSERT gates, each rolled back. Starts: the fixture. -------------
  begin
    perform pg_temp.expect('a diner''s pickup booked for 08:30 or 18:30 at on (inside the windows, the shop shut) is inserted',
      'ok inserted|ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PUH-A-' || v_sfx, v_on, 'pickup', 'web', t_0830)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PUH-B-' || v_sfx, v_on, 'pickup', 'web', t_1830)]));
    perform pg_temp.expect('a diner''s pickup booked for 12:00 at on (the shop open, outside the windows) is refused branch_closed_at_scheduled_time',
      c_closed_at,
      pg_temp.try_sql(array[format(c_order, 'T-PUH-C-' || v_sfx, v_on, 'pickup', 'web', t_1200)]));
    perform pg_temp.expect('the till at on follows opening hours: counter and POS pickups for 12:00 inserted, a counter pickup for 08:30 refused',
      'ok inserted|ok inserted|' || c_closed_at,
      pg_temp.try_sql(array[format(c_order, 'T-PUH-D-' || v_sfx, v_on, 'pickup', 'counter', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PUH-E-' || v_sfx, v_on, 'pickup', 'pos', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PUH-F-' || v_sfx, v_on, 'pickup', 'counter', t_0830)]));
    perform pg_temp.expect('at off (no switch) a diner''s pickup follows opening hours: 08:30 refused, 12:00 inserted',
      c_closed_at || '|ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PUH-G-' || v_sfx, v_off, 'pickup', 'web', t_0830)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PUH-H-' || v_sfx, v_off, 'pickup', 'web', t_1200)]));
    perform pg_temp.expect('a diner''s delivery at on follows opening hours, not the pickup windows: 12:00 inserted, 08:30 refused',
      'ok inserted|' || c_closed_at,
      pg_temp.try_sql(array[format(c_order, 'T-PUH-I-' || v_sfx, v_on, 'delivery', 'web', t_1200)]) || '|'
        || pg_temp.try_sql(array[format(c_order, 'T-PUH-J-' || v_sfx, v_on, 'delivery', 'web', t_0830)]));
    perform pg_temp.expect('a diner''s pickup for 08:30 at on at a closure, or while paused, is refused branch_closed_at_scheduled_time',
      c_closed_at || '|' || c_closed_at,
      pg_temp.try_sql(array[format(c_closure, v_on, t_0830 - interval '30 minutes', t_0830 + interval '30 minutes'),
                            format(c_order, 'T-PUH-K-' || v_sfx, v_on, 'pickup', 'web', t_0830)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"orders_paused": true}', v_on),
                                 format(c_order, 'T-PUH-L-' || v_sfx, v_on, 'pickup', 'web', t_0830)]));
    perform pg_temp.expect('an ASAP pickup (no scheduled_for) is not judged at insert (place-order judges it), the shop shut and no window now',
      'ok inserted',
      pg_temp.try_sql(array[format(c_order, 'T-PUH-M-' || v_sfx, v_on, 'pickup', 'web', null)]));
    perform pg_temp.expect('(nothing of that was kept: no test order at either branch)',
      '0', (select count(*)::text from public.orders where branch_id in (v_on, v_off)));
  exception when others then
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. set_branch_pickup_hours and the table's policies answer as their delivery twins do, each
  --    rolled back. Starts: the fixture. ----------------------------------------------------------
  begin
    perform pg_temp.expect('owner saves two windows at off: the week is replaced (pickup | delivery)',
      'ok 2 10:00-11:00,15:00-16:00|ok 2 10:00-11:00,15:00-16:00',
      pg_temp.try_as('authenticated', v_owner, array[
        format('select ''saved'' from public.set_branch_pickup_hours(%L::uuid, %L::jsonb)', v_off,
               jsonb_build_array(jsonb_build_object('day_of_week', 1, 'opens_at', '15:00', 'closes_at', '16:00'),
                                 jsonb_build_object('day_of_week', 1, 'opens_at', '10:00', 'closes_at', '11:00'))),
        format('select count(*)::text || '' '' || string_agg(to_char(opens_at, ''HH24:MI'') || ''-'' || to_char(closes_at, ''HH24:MI''), '','' order by opens_at) from public.branch_pickup_hours where branch_id = %L::uuid', v_off)]) || '|'
      || pg_temp.try_as('authenticated', v_owner, array[
        format('select ''saved'' from public.set_branch_delivery_hours(%L::uuid, %L::jsonb)', v_off,
               jsonb_build_array(jsonb_build_object('day_of_week', 1, 'opens_at', '15:00', 'closes_at', '16:00'),
                                 jsonb_build_object('day_of_week', 1, 'opens_at', '10:00', 'closes_at', '11:00'))),
        format('select count(*)::text || '' '' || string_agg(to_char(opens_at, ''HH24:MI'') || ''-'' || to_char(closes_at, ''HH24:MI''), '','' order by opens_at) from public.branch_delivery_hours where branch_id = %L::uuid', v_off)]));
    perform pg_temp.expect('a signed-in stranger is forbidden; anon may not call either; a day 7 breaks the check (pickup | delivery)',
      'ERR P0001 forbidden|ERR P0001 forbidden|ERR 42501 permission denied for function set_branch_pickup_hours|ERR 42501 permission denied for function set_branch_delivery_hours|ERR 23514|ERR 23514',
      pg_temp.try_as('authenticated', v_stranger, array[format('select ''saved'' from public.set_branch_pickup_hours(%L::uuid, ''[]''::jsonb)', v_on)]) || '|'
        || pg_temp.try_as('authenticated', v_stranger, array[format('select ''saved'' from public.set_branch_delivery_hours(%L::uuid, ''[]''::jsonb)', v_on)]) || '|'
        || pg_temp.try_as('anon', null, array[format('select ''saved'' from public.set_branch_pickup_hours(%L::uuid, ''[]''::jsonb)', v_on)]) || '|'
        || pg_temp.try_as('anon', null, array[format('select ''saved'' from public.set_branch_delivery_hours(%L::uuid, ''[]''::jsonb)', v_on)]) || '|'
        || left(pg_temp.try_as('authenticated', v_owner, array[format('select ''saved'' from public.set_branch_pickup_hours(%L::uuid, ''[{"day_of_week": 7, "opens_at": "08:00", "closes_at": "09:00"}]''::jsonb)', v_on)]), 9) || '|'
        || left(pg_temp.try_as('authenticated', v_owner, array[format('select ''saved'' from public.set_branch_delivery_hours(%L::uuid, ''[{"day_of_week": 7, "opens_at": "08:00", "closes_at": "09:00"}]''::jsonb)', v_on)]), 9));
    perform pg_temp.expect('the table: anon reads the windows; a stranger may not write a row, the owner may (pickup, then delivery)',
      'ok 2|ok 0|ERR 42501|ERR 42501|ok inserted|ok inserted',
      pg_temp.try_as('anon', null, array[format('select count(*)::text from public.branch_pickup_hours where branch_id = %L::uuid', v_on)]) || '|'
        || pg_temp.try_as('anon', null, array[format('select count(*)::text from public.branch_delivery_hours where branch_id = %L::uuid', v_on)]) || '|'
        || left(pg_temp.try_as('authenticated', v_stranger, array[format('insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, 1, time ''08:00'', time ''09:00'') returning ''inserted''::text', v_on)]), 9) || '|'
        || left(pg_temp.try_as('authenticated', v_stranger, array[format('insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, 1, time ''08:00'', time ''09:00'') returning ''inserted''::text', v_on)]), 9) || '|'
        || pg_temp.try_as('authenticated', v_owner, array[format('insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, 1, time ''08:00'', time ''09:00'') returning ''inserted''::text', v_on)]) || '|'
        || pg_temp.try_as('authenticated', v_owner, array[format('insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, 1, time ''08:00'', time ''09:00'') returning ''inserted''::text', v_on)]));
  exception when others then
    perform pg_temp.expect('section 6 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. copy_branch_setup as the owner, each rolled back. Starts: the fixture. ---------------------
  begin
    perform pg_temp.expect('settings copied from on onto off (its own windows first changed to 10:00-11:00): the switch true and on''s two windows',
      'ok true 08:00-09:00,18:00-19:00',
      pg_temp.try_uid(v_owner, array[
        format(c_no_pickup_hours, v_off),
        format('insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at) values (%L::uuid, %s, time ''10:00'', time ''11:00'') returning id', v_off, v_dow_t),
        format('select public.copy_branch_setup(%L::uuid, %L::uuid, false, false, true, false, false)::text', v_on, v_off),
        format(c_pickup_state, v_off)]));
    perform pg_temp.expect('settings copied from a source without the key (off, its windows cleared) onto on: an explicit false, no window, pickup back on opening hours',
      'ok false none|false,true,false,false',
      pg_temp.try_uid(v_owner, array[
        format(c_no_pickup_hours, v_off),
        format('select public.copy_branch_setup(%L::uuid, %L::uuid, false, false, true, false, false)::text', v_off, v_on),
        format('select (%s) || ''|'' || (%s)', format(c_pickup_state, v_on), format(c_open, v_on, 'pickup', v_times))]));
    perform pg_temp.expect('hours only (opening hours, settings not ticked) copied from on onto off: the pickup switch and windows untouched',
      'ok - 08:00-09:00,18:00-19:00',
      pg_temp.try_uid(v_owner, array[
        format('select public.copy_branch_setup(%L::uuid, %L::uuid, false, true, false, false, false)::text', v_on, v_off),
        format(c_pickup_state, v_off)]));
  exception when others then
    perform pg_temp.expect('section 7 ran', 'ok', 'ERR ' || sqlerrm);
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
