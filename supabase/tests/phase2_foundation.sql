begin;

-- Phase 2 foundation (20261217100000_phase2_foundation, docs/phase2/wave0-foundation.md §13). A
-- rolled-back script, not a migration. Pins: the feature registry (platform_set_feature_override
-- takes the 16 keys and still refuses others; branch_switch_on's table; branch_feature_on false
-- until the branch opts in, false again once the restaurant lapses; branch_features_on equal to
-- branch_feature_on key by key; storefront_status's new 'features'); the branch settings lock
-- (branches_settings_valid refuses a non-USD currency, a bad unit, a non-boolean switch, a bad
-- courier mode, and staff saves still pass it); set_my_language and set_my_distance_unit (every row
-- of the caller, through both staff guards, refusals); the purge heartbeat and platform_health.
-- Section 0 checks what the migration left behind.
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/phase2_foundation.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;".
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads).
--   pg_temp.as_(uid, app_metadata, sqls[])     as `authenticated` with uid's JWT, rolled back;
--                                              'ok <last value>' or 'ERR <sqlstate> <message>'.
--   pg_temp.claims_(uid, app_metadata, sqls[]) the same JWT, the script's own role (RLS bypassed,
--                                              triggers still run), rolled back.
--   pg_temp.anon_(sqls[])                      as `anon` with no JWT subject, rolled back.
--   pg_temp.try_sql(sqls[])                    the script's role with no JWT (a migration, the SQL
--                                              editor), rolled back.
--
-- People: pa (platform admin), owner (restaurants.owner_user_id), staff (admin at branches A and B:
-- two rows, branch.settings, not the owner), kitchen (kitchen at A), demo (admin at A whose account
-- denies staff.manage), cust (a diner with a row at A and at B), drv1 and drv2 (drivers).
-- Restaurant zz-p2f-<s> on its trial, with catering and group_ordering forced on.

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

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

-- Statements with JWT claims (sub p_uid, role p_claim_role, app_metadata p_app), as database role
-- p_role (null: the script's own). Always rolled back; 'ok <last value>' or 'ERR <sqlstate> <msg>'.
create or replace function pg_temp.run_(p_role text, p_claim_role text, p_uid uuid, p_app jsonb, p_sqls text[])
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
    if p_claim_role is null then
      perform set_config('request.jwt.claims', '', true);
    else
      perform set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', p_claim_role, 'app_metadata', p_app)::text, true);
    end if;
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    if p_role is not null then perform set_config('role', p_role, true); end if;
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'RUN_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'RUN_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

create or replace function pg_temp.as_(p_uid uuid, p_app jsonb, p_sqls text[])
returns text language sql as $$ select pg_temp.run_('authenticated', 'authenticated', p_uid, p_app, p_sqls) $$;

create or replace function pg_temp.claims_(p_uid uuid, p_app jsonb, p_sqls text[])
returns text language sql as $$ select pg_temp.run_(null, 'authenticated', p_uid, p_app, p_sqls) $$;

create or replace function pg_temp.anon_(p_sqls text[])
returns text language sql as $$ select pg_temp.run_('anon', 'anon', null, '{}'::jsonb, p_sqls) $$;

create or replace function pg_temp.try_sql(p_sqls text[])
returns text language sql as $$ select pg_temp.run_(null, null, null, null, p_sqls) $$;

create or replace function pg_temp.new_user(p_label text, p_app jsonb)
returns uuid
language plpgsql
as $$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                          email_confirmed_at)
  values (v, 'p2f-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', p_app, '{}'::jsonb, now(), now(), now());
  return v;
end $$;

create or replace function pg_temp.staff_row(p_user uuid, p_restaurant uuid, p_branch uuid, p_role text)
returns uuid
language plpgsql
as $$
declare v uuid;
begin
  insert into public.staff_members (user_id, restaurant_id, branch_id, role, status, invited_email, accepted_at)
  values (p_user, p_restaurant, p_branch, p_role::public.staff_role, 'active'::public.staff_status,
          (select lower(u.email) from auth.users u where u.id = p_user), now())
  returning id into v;
  return v;
end $$;

-- A function body with carriage returns and comments dropped and every run of white space made one
-- space (the same as delivery_hours_outside_opening.sql).
create or replace function pg_temp.norm(p_src text)
returns text
language sql
immutable
as $$
  select btrim(regexp_replace(
           regexp_replace(replace(p_src, chr(13), ''), '--[^' || chr(10) || ']*', '', 'g'),
           '[[:space:]]+', ' ', 'g'));
$$;

-- Who may EXECUTE a function: PUBLIC (an explicit ACL entry), anon, authenticated, service_role.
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
  c_plain  constant jsonb := '{"is_platform_admin": false}';
  c_admin  constant jsonb := '{"is_platform_admin": true}';
  c_denied constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["staff.manage"]}';
  v_pa      uuid := pg_temp.new_user('pa', c_admin);
  v_owner   uuid := pg_temp.new_user('owner', c_plain);
  v_staff   uuid := pg_temp.new_user('staff', c_plain);
  v_kitchen uuid := pg_temp.new_user('kitchen', c_plain);
  v_demo    uuid := pg_temp.new_user('demo', c_denied);
  v_cust    uuid := pg_temp.new_user('cust', c_plain);
  v_drv1    uuid := pg_temp.new_user('drv1', c_plain);
  v_drv2    uuid := pg_temp.new_user('drv2', c_plain);
  v_sfx text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r uuid; v_a uuid; v_b uuid;
  s_a jsonb; s_x jsonb;
  -- FEATURE_KEYS (packages/shared/src/utils/entitlements.ts), in order.
  c_all_keys constant text[] := array['card_payment','ai_menu_import','delivery','ai_suite','digital_signage',
    'ai_voice','group_ordering','catering','meal_plans','corporate','saved_cards','courier_delivery',
    'ai_analyst','customer_map','link_tracking','pos_integration'];
  -- The 12 keys private.branch_features_on reports.
  c_preview constant text[] := array['group_ordering','catering','meal_plans','corporate','saved_cards',
    'courier_delivery','ai_analyst','customer_map','link_tracking','pos_integration','digital_signage',
    'ai_menu_import'];
  c_preview_sorted constant text := 'ai_analyst,ai_menu_import,catering,corporate,courier_delivery,customer_map,digital_signage,group_ordering,link_tracking,meal_plans,pos_integration,saved_cards';
  c_status_keys constant text := 'card_payment,card_ready,delivery,delivery_available,delivery_entitled,delivery_hours_on,delivery_mode,delivery_open_now,delivery_windows,entitled,features,opening_hours,pickup_hours_on,pickup_open_now,pickup_windows,schedule_max_days,schedule_min_lead_min,schedule_slot_minutes,scheduling_enabled,timezone';
  c_health_keys constant text := 'cron_failed,cron_inactive,db_bytes,db_limit_bytes,email_day_limit,email_sent_today,http_failed_24h,largest,outbox_gave_up_24h,outbox_top_errors,purge_last_run';
  -- md5 of pg_temp.norm of the live bodies read on 2026-12-16, before this migration.
  c_md5_status   constant text := '58b83a951d435585a9b118c5495ab41f';
  c_md5_override constant text := '3bccbd025367948b1fd4d07ce04e1ff4';
  c_old_list constant text := 'array[''card_payment'',''ai_menu_import'',''delivery'',''ai_suite'',''digital_signage'',''ai_voice'']';
  c_new_list constant text := 'array[''card_payment'',''ai_menu_import'',''delivery'',''ai_suite'',''digital_signage'',''ai_voice'', '
    || '''group_ordering'',''catering'',''meal_plans'',''corporate'',''saved_cards'',''courier_delivery'', '
    || '''ai_analyst'',''customer_map'',''link_tracking'',''pos_integration'']';
  c_set   constant text := 'update public.branches set settings = settings || %L::jsonb where id = %L::uuid returning id';
  c_force constant text := 'update public.restaurants set feature_overrides = %L::jsonb where id = %L::uuid returning id';
  c_lapse constant text := 'update public.subscriptions set status = ''expired'' where restaurant_id = %L::uuid returning id';
  -- branch_features_on(b) = {k: branch_feature_on(b, k)} over the 12 keys | how many are on.
  c_same  constant text := 'select (private.branch_features_on(%L::uuid) = (select jsonb_object_agg(k, private.branch_feature_on(%L::uuid, k)) from unnest(%L::text[]) k))::text || '','' || (select count(*) from jsonb_each(private.branch_features_on(%L::uuid)) e where e.value = ''true''::jsonb)::text';
  c_check constant text := 'ERR 23514 %branches_settings_valid%';
  v_all_on jsonb;
begin
  select jsonb_object_agg(k, true) into v_all_on from unnest(c_preview) k;

  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    perform pg_temp.expect('new functions: owner, SECURITY DEFINER, volatility, search_path, return type',
      'branch_switch_on postgres false i search_path=pg_catalog, pg_temp boolean|'
      || 'branch_feature_on postgres true s search_path=public, pg_temp boolean|'
      || 'branch_features_on postgres true s search_path=public, pg_temp jsonb|'
      || 'restaurant_has_feature postgres true s search_path=public, pg_temp boolean|'
      || 'set_my_language postgres true v search_path=public, pg_temp integer|'
      || 'set_my_distance_unit postgres true v search_path=public, pg_temp integer|'
      || 'branch_settings_valid postgres false i search_path=pg_catalog, pg_temp boolean|'
      || 'purge_run_logs postgres true v search_path=pg_catalog, pg_temp void|'
      || 'platform_health postgres true s search_path=public, pg_temp jsonb',
      (select string_agg(f.n || ' ' || coalesce(pg_temp.shape(to_regprocedure(f.sig)), '<missing>'), '|' order by f.i)
         from (values (1, 'branch_switch_on', 'private.branch_switch_on(jsonb,text)'),
                      (2, 'branch_feature_on', 'private.branch_feature_on(uuid,text)'),
                      (3, 'branch_features_on', 'private.branch_features_on(uuid)'),
                      (4, 'restaurant_has_feature', 'private.restaurant_has_feature(uuid,text)'),
                      (5, 'set_my_language', 'public.set_my_language(text,text)'),
                      (6, 'set_my_distance_unit', 'public.set_my_distance_unit(text)'),
                      (7, 'branch_settings_valid', 'private.branch_settings_valid(jsonb)'),
                      (8, 'purge_run_logs', 'private.purge_run_logs()'),
                      (9, 'platform_health', 'public.platform_health()')) f(i, n, sig)));
    perform pg_temp.expect('resolvers and the purge: no API role may call them (only SECURITY DEFINER code and cron)',
      'PUBLIC=false anon=false authenticated=false|PUBLIC=false anon=false authenticated=false|'
      || 'PUBLIC=false anon=false authenticated=false|PUBLIC=false anon=false authenticated=false|'
      || 'PUBLIC=false anon=false authenticated=false',
      (select string_agg(left(pg_temp.grants(to_regprocedure(f.sig)), strpos(pg_temp.grants(to_regprocedure(f.sig)), ' service_role') - 1), '|' order by f.i)
         from (values (1, 'private.branch_switch_on(jsonb,text)'), (2, 'private.branch_feature_on(uuid,text)'),
                      (3, 'private.branch_features_on(uuid)'), (4, 'private.restaurant_has_feature(uuid,text)'),
                      (5, 'private.purge_run_logs()')) f(i, sig)));
    perform pg_temp.expect('the CHECK''s function: every writer may call it (a CHECK runs with the writer''s rights)',
      'anon=true authenticated=true service_role=true',
      substr(pg_temp.grants('private.branch_settings_valid(jsonb)'), strpos(pg_temp.grants('private.branch_settings_valid(jsonb)'), 'anon=')));
    perform pg_temp.expect('set_my_language, set_my_distance_unit, platform_health: authenticated only (not anon, not PUBLIC)',
      'PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=true',
      (select string_agg(left(pg_temp.grants(to_regprocedure(f.sig)), strpos(pg_temp.grants(to_regprocedure(f.sig)), ' service_role') - 1), '|' order by f.i)
         from (values (1, 'public.set_my_language(text,text)'), (2, 'public.set_my_distance_unit(text)'),
                      (3, 'public.platform_health()')) f(i, sig)));
    perform pg_temp.expect('storefront_status and platform_set_feature_override: shape and grants as live',
      'postgres true s search_path=public, pg_temp jsonb PUBLIC=false anon=true authenticated=true service_role=true|'
      || 'postgres true v search_path=public, pg_temp jsonb PUBLIC=false anon=true authenticated=true service_role=true',
      pg_temp.shape('public.storefront_status(uuid)') || ' ' || pg_temp.grants('public.storefront_status(uuid)') || '|'
        || pg_temp.shape('public.platform_set_feature_override(uuid,text,text)') || ' '
        || pg_temp.grants('public.platform_set_feature_override(uuid,text,text)'));
    perform pg_temp.expect('storefront_status: the live body with only features added (answer and fallback); platform_set_feature_override: the live body with only the allow-list grown (comments and layout aside)',
      c_md5_status || '|' || c_md5_override,
      md5(replace(replace(pg_temp.norm((select p.prosrc from pg_proc p where p.oid = 'public.storefront_status(uuid)'::regprocedure)),
                          ', ''features'', private.branch_features_on(b.id)', ''), ', ''features'', ''{}''::jsonb', '')) || '|'
        || md5(replace(pg_temp.norm((select p.prosrc from pg_proc p where p.oid = 'public.platform_set_feature_override(uuid,text,text)'::regprocedure)),
                       c_new_list, c_old_list)));
    perform pg_temp.expect('columns: staff_members.preferred_language, drivers.preferred_language, drivers.distance_unit (text, nullable, no default)',
      'drivers.distance_unit text YES -|drivers.preferred_language text YES -|staff_members.preferred_language text YES -',
      (select string_agg(c.table_name || '.' || c.column_name || ' ' || c.data_type || ' ' || c.is_nullable || ' ' || coalesce(c.column_default, '-'),
                         '|' order by c.table_name, c.column_name)
         from information_schema.columns c
        where c.table_schema = 'public'
          and ((c.table_name = 'staff_members' and c.column_name = 'preferred_language')
               or (c.table_name = 'drivers' and c.column_name in ('preferred_language', 'distance_unit')))));
    perform pg_temp.expect('constraints: the five CHECKs exist and are validated',
      'branches_settings_valid true|customers_preferred_language_check true|drivers_distance_unit_check true|'
      || 'drivers_preferred_language_check true|staff_members_preferred_language_check true',
      (select string_agg(conname || ' ' || convalidated::text, '|' order by conname)
         from pg_constraint
        where contype = 'c'
          and conname in ('branches_settings_valid', 'customers_preferred_language_check', 'drivers_distance_unit_check',
                          'drivers_preferred_language_check', 'staff_members_preferred_language_check')));
    perform pg_temp.expect('cron: one purge job, daily at 09:17 UTC, calling private.purge_run_logs()',
      '1|17 9 * * *|select private.purge_run_logs()',
      (select count(*)::text || '|' || max(schedule) || '|' || max(command)
         from cron.job where jobname = 'purge-cron-and-net-logs'));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture, written with no JWT (only triggers and constraints apply).
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-p2f-' || v_sfx, 'ZZ Phase 2 Foundation') returning id into v_r;
  perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'one', 'ZZ P2F A') returning id into v_a;
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'two', 'ZZ P2F B') returning id into v_b;
  update public.restaurants set feature_overrides = '{"catering": true, "group_ordering": true}' where id = v_r;
  perform pg_temp.staff_row(v_staff, v_r, v_a, 'admin');
  perform pg_temp.staff_row(v_staff, v_r, v_b, 'admin');
  perform pg_temp.staff_row(v_kitchen, v_r, v_a, 'kitchen');
  perform pg_temp.staff_row(v_demo, v_r, v_a, 'admin');
  insert into public.customers (branch_id, restaurant_id, user_id) values (v_a, v_r, v_cust), (v_b, v_r, v_cust);
  insert into public.drivers (user_id, full_name, phone, vehicle_type) values
    (v_drv1, 'ZZ P2F Rider 1', '+1555' || lpad((floor(random() * 9000000) + 1000000)::text, 7, '0'), 'motorcycle'),
    (v_drv2, 'ZZ P2F Rider 2', '+1556' || lpad((floor(random() * 9000000) + 1000000)::text, 7, '0'), 'car');

  perform pg_temp.expect('fixture: on the trial, entitled, catering and group_ordering granted, both branches valid',
    'true|true|true|2',
    private.restaurant_entitled(v_r)::text || '|'
      || ((select features from public.billing_entitlements where restaurant_id = v_r) -> 'catering')::text || '|'
      || ((select features from public.billing_entitlements where restaurant_id = v_r) -> 'group_ordering')::text || '|'
      || (select count(*) from public.branches where restaurant_id = v_r and private.branch_settings_valid(settings))::text);

  -- 1. platform_set_feature_override ---------------------------------------------------------------
  begin
    perform pg_temp.expect('a platform admin switches each of the 16 keys on (then 16 overrides)',
      'ok 16',
      pg_temp.as_(v_pa, c_admin,
        array(select format('select public.platform_set_feature_override(%L::uuid, %L, ''on'') ->> ''ok''', v_r, k)
                from unnest(c_all_keys) k)
        || format('select (select count(*) from jsonb_object_keys(public.platform_set_feature_override(%L::uuid, %L, ''on'') -> ''feature_overrides''))::text', v_r, 'pos_integration')));
    perform pg_temp.expect('an unknown key is refused: unknown_feature:nope',
      'ERR P0001 unknown_feature:nope',
      pg_temp.as_(v_pa, c_admin, array[format('select public.platform_set_feature_override(%L::uuid, ''nope'', ''on'')::text', v_r)]));
    perform pg_temp.expect('the restaurant''s owner is not a platform admin: forbidden',
      'ERR P0001 forbidden',
      pg_temp.as_(v_owner, c_plain, array[format('select public.platform_set_feature_override(%L::uuid, ''catering'', ''off'')::text', v_r)]));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. Switches and branch_feature_on ----------------------------------------------------------------
  begin
    perform pg_temp.expect('branch_switch_on: group ordering opt-out, the setup features opt-in, courier_mode, no switch, null settings',
      'true,false,true,false,true,false,true,true,true,true,false,false,true,false,true,false,true,false,false',
      (select string_agg(private.branch_switch_on(v.s::jsonb, v.k)::text, ',' order by v.i)
         from (values (1, '{}', 'group_ordering'), (2, '{"group_orders_enabled": false}', 'group_ordering'),
                      (3, '{"group_orders_enabled": true}', 'group_ordering'), (4, '{}', 'catering'),
                      (5, '{"catering_enabled": true}', 'catering'), (6, '{"catering_enabled": false}', 'catering'),
                      (7, '{"meal_plans_enabled": true}', 'meal_plans'), (8, '{"corporate_enabled": true}', 'corporate'),
                      (9, '{"pos_integration_enabled": true}', 'pos_integration'), (10, '{"signage_enabled": true}', 'digital_signage'),
                      (11, '{}', 'courier_delivery'), (12, '{"courier_mode": "off"}', 'courier_delivery'),
                      (13, '{"courier_mode": "own_first"}', 'courier_delivery'), (14, '{"courier_mode": null}', 'courier_delivery'),
                      (15, '{}', 'saved_cards'), (16, null, 'catering'), (17, null, 'group_ordering'),
                      (18, '{"meal_plans_enabled": true}', 'catering'), (19, '{}', 'digital_signage')) v(i, s, k)));
    perform pg_temp.expect('branch_feature_on at A, nothing switched: catering off (opt-in), group_ordering on (opt-out), meal_plans off (not granted); restaurant_has_feature catering on; an unknown branch false, not null',
      'false|true|false|true|false',
      private.branch_feature_on(v_a, 'catering')::text || '|' || private.branch_feature_on(v_a, 'group_ordering')::text || '|'
        || private.branch_feature_on(v_a, 'meal_plans')::text || '|' || private.restaurant_has_feature(v_r, 'catering')::text || '|'
        || coalesce(private.branch_feature_on(gen_random_uuid(), 'saved_cards')::text, '<null>'));
    perform pg_temp.expect('catering_enabled true at A: catering on at A, still off at B',
      'ok true,false',
      pg_temp.try_sql(array[format(c_set, '{"catering_enabled": true}', v_a),
        format('select private.branch_feature_on(%L::uuid, ''catering'')::text || '','' || private.branch_feature_on(%L::uuid, ''catering'')::text', v_a, v_b)]));
    perform pg_temp.expect('group_orders_enabled false at A: group_ordering off there',
      'ok false',
      pg_temp.try_sql(array[format(c_set, '{"group_orders_enabled": false}', v_a),
        format('select private.branch_feature_on(%L::uuid, ''group_ordering'')::text', v_a)]));
    perform pg_temp.expect('meal_plans_enabled true at A, key not granted: still off',
      'ok false',
      pg_temp.try_sql(array[format(c_set, '{"meal_plans_enabled": true}', v_a),
        format('select private.branch_feature_on(%L::uuid, ''meal_plans'')::text', v_a)]));
    perform pg_temp.expect('the subscription lapses: catering (switched on), group_ordering and restaurant_has_feature all off',
      'ok false,false,false',
      pg_temp.try_sql(array[format(c_set, '{"catering_enabled": true}', v_a), format(c_lapse, v_r),
        format('select private.branch_feature_on(%L::uuid, ''catering'')::text || '','' || private.branch_feature_on(%L::uuid, ''group_ordering'')::text || '','' || private.restaurant_has_feature(%L::uuid, ''catering'')::text', v_a, v_a, v_r)]));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. storefront_status.features ----------------------------------------------------------------
  begin
    s_a := public.storefront_status(v_a);
    s_x := public.storefront_status(gen_random_uuid());
    perform pg_temp.expect('storefront_status: 20 keys at a branch and in the fallback',
      c_status_keys || '|' || c_status_keys,
      (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_a) k) || '|'
        || (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_x) k));
    perform pg_temp.expect('features: the 12 preview keys at a branch, {} for an unknown branch',
      c_preview_sorted || '|{}',
      (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(s_a -> 'features') k) || '|'
        || (s_x -> 'features')::text);
    perform pg_temp.expect('features at A: group_ordering true, catering false (not switched on), saved_cards false (not granted)',
      'true|false|false',
      (s_a #>> '{features,group_ordering}') || '|' || (s_a #>> '{features,catering}') || '|' || (s_a #>> '{features,saved_cards}'));
    perform pg_temp.expect('features at A after catering_enabled true: catering true',
      'ok true',
      pg_temp.try_sql(array[format(c_set, '{"catering_enabled": true}', v_a),
        format('select public.storefront_status(%L::uuid) #>> ''{features,catering}''', v_a)]));
    perform pg_temp.expect('a diner who is not signed in (anon) reads it, features included',
      'ok 12',
      pg_temp.anon_(array[format('select (select count(*) from jsonb_object_keys(public.storefront_status(%L::uuid) -> ''features''))::text', v_a)]));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. branches_settings_valid -------------------------------------------------------------------
  begin
    perform pg_temp.expect('refused (23514): currency EUR, distance_unit miles, catering_enabled "yes", courier_mode fast, party_orders_enabled 1, signage_enabled null',
      c_check || '|' || c_check || '|' || c_check || '|' || c_check || '|' || c_check || '|' || c_check,
      pg_temp.try_sql(array[format(c_set, '{"currency": "EUR"}', v_a)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"distance_unit": "miles"}', v_a)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"catering_enabled": "yes"}', v_a)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"courier_mode": "fast"}', v_a)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"party_orders_enabled": 1}', v_a)]) || '|'
        || pg_temp.try_sql(array[format(c_set, '{"signage_enabled": null}', v_a)]));
    perform pg_temp.expect('accepted: km, courier_mode manual, the switches as booleans, currency USD; settings {}',
      'ok km|ok {}',
      pg_temp.try_sql(array[format(c_set, '{"distance_unit": "km", "courier_mode": "manual", "currency": "USD", "group_orders_enabled": false, "party_orders_enabled": true, "catering_enabled": true, "meal_plans_enabled": false, "corporate_enabled": true, "pos_integration_enabled": false, "signage_enabled": true}', v_a),
                            format('select settings ->> ''distance_unit'' from public.branches where id = %L::uuid', v_a)]) || '|'
        || pg_temp.try_sql(array[format('update public.branches set settings = ''{}''::jsonb where id = %L::uuid returning settings::text', v_a)]));
    perform pg_temp.expect('the function itself: null, an array, {} and the default settings',
      'false|false|true|true',
      private.branch_settings_valid(null)::text || '|' || private.branch_settings_valid('[]')::text || '|'
        || private.branch_settings_valid('{}')::text || '|'
        || private.branch_settings_valid((select settings from public.branches where id = v_b))::text);
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. Staff saves still pass the CHECK (its function runs with the writer's rights) ------------------
  begin
    perform pg_temp.expect('an admin with branch.settings (not the owner): a direct update of the timezone',
      'ok America/Denver',
      pg_temp.as_(v_staff, c_plain, array[format('update public.branches set timezone = ''America/Denver'' where id = %L::uuid returning timezone', v_a)]));
    perform pg_temp.expect('the same admin: patch_branch_settings distance_unit km; currency EUR refused by the CHECK',
      'ok km|' || c_check,
      pg_temp.as_(v_staff, c_plain, array[format('select public.patch_branch_settings(%L::uuid, ''{"distance_unit": "km"}''::jsonb) ->> ''distance_unit''', v_a)]) || '|'
        || pg_temp.as_(v_staff, c_plain, array[format('select public.patch_branch_settings(%L::uuid, ''{"currency": "EUR"}''::jsonb)::text', v_a)]));
    perform pg_temp.expect('the kitchen (kitchen.access only) pauses orders',
      'ok true',
      pg_temp.as_(v_kitchen, c_plain, array[format('select public.patch_branch_settings(%L::uuid, ''{"orders_paused": true}''::jsonb) ->> ''orders_paused''', v_a)]));
  exception when others then
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. branch_features_on equals branch_feature_on key by key ------------------------------------------
  begin
    perform pg_temp.expect('entitled, nothing switched: equal, 1 on (group_ordering)',
      'ok true,1',
      pg_temp.try_sql(array[format(c_same, v_a, v_a, c_preview, v_a)]));
    perform pg_temp.expect('switches set (catering on, group ordering off, courier own_first, signage on): equal, 1 on (catering)',
      'ok true,1',
      pg_temp.try_sql(array[format(c_set, '{"catering_enabled": true, "group_orders_enabled": false, "courier_mode": "own_first", "signage_enabled": true}', v_a),
                            format(c_same, v_a, v_a, c_preview, v_a)]));
    perform pg_temp.expect('all 12 forced on, catering/courier/signage switched on: equal, 9 on',
      'ok true,9',
      pg_temp.try_sql(array[format(c_force, v_all_on, v_r),
                            format(c_set, '{"catering_enabled": true, "courier_mode": "own_first", "signage_enabled": true}', v_a),
                            format(c_same, v_a, v_a, c_preview, v_a)]));
    perform pg_temp.expect('the same, lapsed: equal, 0 on',
      'ok true,0',
      pg_temp.try_sql(array[format(c_force, v_all_on, v_r),
                            format(c_set, '{"catering_enabled": true, "courier_mode": "own_first", "signage_enabled": true}', v_a),
                            format(c_lapse, v_r),
                            format(c_same, v_a, v_a, c_preview, v_a)]));
  exception when others then
    perform pg_temp.expect('section 6 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. set_my_language --------------------------------------------------------------------------------
  begin
    perform pg_temp.expect('a diner with rows at A and B: 2 changed; again 0; both rows th',
      'ok 2|ok 0|ok th,th',
      pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''customer'', ''th'')::text']) || '|'
        || pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''customer'', ''th'')::text',
                                              'select public.set_my_language(''customer'', ''th'')::text']) || '|'
        || pg_temp.claims_(v_cust, c_plain, array['select public.set_my_language(''customer'', ''th'')::text',
             format('select string_agg(preferred_language, '','') from public.customers where user_id = %L::uuid', v_cust)]));
    perform pg_temp.expect('refusals: fr and null invalid_language, boss invalid_scope, no session not_authenticated, anon may not call it',
      'ERR 22023 invalid_language|ERR 22023 invalid_language|ERR 22023 invalid_scope|ERR 42501 not_authenticated|ERR 42501 permission denied for function set_my_language',
      pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''customer'', ''fr'')::text']) || '|'
        || pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''customer'', null)::text']) || '|'
        || pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''boss'', ''th'')::text']) || '|'
        || pg_temp.try_sql(array['select public.set_my_language(''customer'', ''th'')::text']) || '|'
        || pg_temp.anon_(array['select public.set_my_language(''customer'', ''th'')::text']));
    perform pg_temp.expect('staff: an admin with two rows passes both staff guards (2), a demo login denied staff.manage still changes its own row (1), the kitchen''s row reads th',
      'ok 2|ok 1|ok th',
      pg_temp.as_(v_staff, c_plain, array['select public.set_my_language(''staff'', ''vi'')::text']) || '|'
        || pg_temp.as_(v_demo, c_denied, array['select public.set_my_language(''staff'', ''es'')::text']) || '|'
        || pg_temp.claims_(v_kitchen, c_plain, array['select public.set_my_language(''staff'', ''th'')::text',
             format('select preferred_language from public.staff_members where user_id = %L::uuid', v_kitchen)]));
    perform pg_temp.expect('a platform admin with no staff row: 0; a driver: 1; a diner as a driver (no driver row): 0',
      'ok 0|ok 1|ok 0',
      pg_temp.as_(v_pa, c_admin, array['select public.set_my_language(''staff'', ''th'')::text']) || '|'
        || pg_temp.as_(v_drv1, c_plain, array['select public.set_my_language(''driver'', ''es'')::text']) || '|'
        || pg_temp.as_(v_cust, c_plain, array['select public.set_my_language(''driver'', ''es'')::text']));
  exception when others then
    perform pg_temp.expect('section 7 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 8. set_my_distance_unit and the column CHECKs --------------------------------------------------------
  begin
    perform pg_temp.expect('a driver sets km: 1, again 0; only the caller''s row changes',
      'ok 1|ok 0|ok km,<null>',
      pg_temp.as_(v_drv1, c_plain, array['select public.set_my_distance_unit(''km'')::text']) || '|'
        || pg_temp.as_(v_drv1, c_plain, array['select public.set_my_distance_unit(''km'')::text',
                                              'select public.set_my_distance_unit(''km'')::text']) || '|'
        || pg_temp.claims_(v_drv1, c_plain, array['select public.set_my_distance_unit(''km'')::text',
             format('select string_agg(coalesce(distance_unit, ''<null>''), '','' order by user_id = %L::uuid desc) from public.drivers where user_id in (%L::uuid, %L::uuid)', v_drv1, v_drv1, v_drv2)]));
    perform pg_temp.expect('refusals: yards invalid_unit, anon may not call it; a diner with no driver row: 0',
      'ERR 22023 invalid_unit|ERR 42501 permission denied for function set_my_distance_unit|ok 0',
      pg_temp.as_(v_drv1, c_plain, array['select public.set_my_distance_unit(''yards'')::text']) || '|'
        || pg_temp.anon_(array['select public.set_my_distance_unit(''km'')::text']) || '|'
        || pg_temp.as_(v_cust, c_plain, array['select public.set_my_distance_unit(''km'')::text']));
    perform pg_temp.expect('column CHECKs refuse a direct write of miles, fr, fr (drivers, staff_members, customers)',
      'ERR 23514 %drivers_distance_unit_check%|ERR 23514 %staff_members_preferred_language_check%|ERR 23514 %customers_preferred_language_check%',
      pg_temp.try_sql(array[format('update public.drivers set distance_unit = ''miles'' where user_id = %L::uuid returning id', v_drv1)]) || '|'
        || pg_temp.try_sql(array[format('update public.staff_members set preferred_language = ''fr'' where user_id = %L::uuid returning id', v_kitchen)]) || '|'
        || pg_temp.try_sql(array[format('update public.customers set preferred_language = ''fr'' where user_id = %L::uuid returning id', v_cust)]));
  exception when others then
    perform pg_temp.expect('section 8 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 9. The purge heartbeat and platform_health -------------------------------------------------------
  begin
    perform pg_temp.expect('purge_run_logs: writes purge_run_logs_last_run (value and updated_at now)',
      'ok true true',
      pg_temp.try_sql(array['select pg_typeof(private.purge_run_logs())::text',
        'select (updated_at = now())::text || '' '' || (value::timestamptz = now())::text from private.app_settings where key = ''purge_run_logs_last_run''']));
    perform pg_temp.expect('platform_health for a platform admin: every key, largest is 5 tables, limit 500 MB',
      'ok ' || c_health_keys || '|array 5 524288000',
      pg_temp.as_(v_pa, c_admin, array['select (select string_agg(k, '','' order by k collate "C") from jsonb_object_keys(public.platform_health()) k) || ''|'' || (select jsonb_typeof(h -> ''largest'') || '' '' || jsonb_array_length(h -> ''largest'') || '' '' || (h ->> ''db_limit_bytes'') from (select public.platform_health() h) x)']));
    perform pg_temp.expect('platform_health after a purge: purge_last_run is the purge time; no cron failure or outgoing call left to count',
      'ok true|0|0',
      pg_temp.claims_(v_pa, c_admin, array['select pg_typeof(private.purge_run_logs())::text',
        'select ((public.platform_health() ->> ''purge_last_run'')::timestamptz = now())::text || ''|'' || jsonb_array_length(public.platform_health() -> ''cron_failed'') || ''|'' || (public.platform_health() ->> ''http_failed_24h'')']));
    perform pg_temp.expect('platform_health refuses anyone else: forbidden for the owner; anon may not call it',
      'ERR 42501 forbidden|ERR 42501 permission denied for function platform_health',
      pg_temp.as_(v_owner, c_plain, array['select public.platform_health()::text']) || '|'
        || pg_temp.anon_(array['select public.platform_health()::text']));
  exception when others then
    perform pg_temp.expect('section 9 ran', 'ok', 'ERR ' || sqlerrm);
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
