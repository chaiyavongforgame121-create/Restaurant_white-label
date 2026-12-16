begin;

-- Tracked links (20261218110000_link_tracking, docs/phase2/wave1-favorites-links-units.md §3.1, §5).
-- A rolled-back script, not a migration. Pins: the code check and the auto code; RLS and column
-- privileges on marketing_links (promos.manage writes label, channel and archived_at only; reports.view
-- reads; a cashier and anon see nothing); record_link_click (unknown, feature off, archived, not
-- countable, counted, the 30-minute dedupe, the flood guard); confirm_link_click (once, 2-hour window,
-- anon may call it); rollup_link_clicks (folds whole local days older than 31, drops unconfirmed rows
-- older than a day, a second run is a no-op); get_branch_links_report (42501, enabled:false, raw plus
-- daily sums, cancelled orders out, the new-customer rule, the default range, range_too_wide); and
-- orders.marketing_link_id going null with its link. Section 0 checks what the migration left behind.
-- Not covered: the global 400k row cap (it reads pg_class.reltuples).
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/link_tracking.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;".
--
-- Everything happens inside one transaction that ends in ROLLBACK, on restaurants this script
-- creates for itself (section 0 only reads).
--   pg_temp.as_(uid, app_metadata, sqls[])  as `authenticated` with uid's JWT, rolled back;
--                                           'ok <last value>' or 'ERR <sqlstate> <message>'.
--   pg_temp.anon_(sqls[])                   as `anon` with no JWT subject, rolled back.
--   pg_temp.try_sql(sqls[])                 the script's role with no JWT, rolled back.
--
-- People: pa (platform admin), owner (restaurant R), owner2 (restaurant R2), mgr (manager at A),
-- cashier (cashier at A), rv (admin at A whose token denies promos.manage: reports.view only), cust
-- (a diner with a customer row at A).
-- R has link_tracking forced on, branches A (America/Los_Angeles) and B. R2 has no link_tracking,
-- branch C.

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
  values (v, 'lt-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', p_app, '{}'::jsonb, now(), now(), now());
  return v;
end $$;

create or replace function pg_temp.staff_row(p_user uuid, p_restaurant uuid, p_branch uuid, p_role text)
returns void
language sql
as $$
  insert into public.staff_members (user_id, restaurant_id, branch_id, role, status, invited_email, accepted_at)
  values (p_user, p_restaurant, p_branch, p_role::public.staff_role, 'active'::public.staff_status,
          (select lower(u.email) from auth.users u where u.id = p_user), now());
$$;

-- Who may EXECUTE a function: PUBLIC (an explicit ACL entry), anon, authenticated.
create or replace function pg_temp.grants(p_fn regprocedure)
returns text
language sql
stable
as $$
  select 'PUBLIC=' || (exists (select 1 from pg_proc p
                                cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                where p.oid = p_fn and a.grantee = 0 and a.privilege_type = 'EXECUTE'))::text
      || ' anon=' || has_function_privilege('anon', p_fn::oid, 'execute')::text
      || ' authenticated=' || has_function_privilege('authenticated', p_fn::oid, 'execute')::text;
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

-- A random 16-byte visitor hash for rows written straight into link_clicks.
create or replace function pg_temp.hash16()
returns bytea language sql volatile as $$ select decode(md5(random()::text), 'hex') $$;

do $test$
declare
  c_plain     constant jsonb := '{"is_platform_admin": false}';
  c_admin     constant jsonb := '{"is_platform_admin": true}';
  c_no_promos constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["promos.manage"]}';
  c_tz        constant text := 'America/Los_Angeles';
  v_pa      uuid := pg_temp.new_user('pa', c_admin);
  v_owner   uuid := pg_temp.new_user('owner', c_plain);
  v_owner2  uuid := pg_temp.new_user('owner2', c_plain);
  v_mgr     uuid := pg_temp.new_user('mgr', c_plain);
  v_cashier uuid := pg_temp.new_user('cashier', c_plain);
  v_rv      uuid := pg_temp.new_user('rv', c_no_promos);
  v_cust    uuid := pg_temp.new_user('cust', c_plain);
  v_sfx text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_today date := (now() at time zone 'America/Los_Angeles')::date;
  v_r uuid; v_r2 uuid; v_a uuid; v_b uuid; v_c uuid; v_cust_row uuid;
  v_l1 uuid; v_l2 uuid; v_off uuid; v_flood uuid; v_roll uuid;
  v_o1 uuid; v_o3 uuid;
  r1 jsonb; r2 jsonb; r3 jsonb; r jsonb;
  v_old uuid;
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    perform pg_temp.expect('functions: owner, SECURITY DEFINER, volatility, search_path, return type',
      'record_link_click postgres true v search_path=public, pg_temp jsonb|'
      || 'confirm_link_click postgres true v search_path=public, pg_temp void|'
      || 'get_branch_links_report postgres true s search_path=public, pg_temp jsonb|'
      || 'rollup_link_clicks postgres true v search_path=public, pg_temp void',
      (select string_agg(f.n || ' ' || coalesce(pg_temp.shape(to_regprocedure(f.sig)), '<missing>'), '|' order by f.i)
         from (values (1, 'record_link_click', 'public.record_link_click(text,text,text,boolean)'),
                      (2, 'confirm_link_click', 'public.confirm_link_click(uuid)'),
                      (3, 'get_branch_links_report', 'public.get_branch_links_report(uuid,date,date)'),
                      (4, 'rollup_link_clicks', 'private.rollup_link_clicks()')) f(i, n, sig)));
    perform pg_temp.expect('grants: record and confirm for anon and authenticated; the report for authenticated; the rollup for nobody',
      'PUBLIC=false anon=true authenticated=true|PUBLIC=false anon=true authenticated=true|'
      || 'PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=false',
      (select string_agg(pg_temp.grants(to_regprocedure(f.sig)), '|' order by f.i)
         from (values (1, 'public.record_link_click(text,text,text,boolean)'), (2, 'public.confirm_link_click(uuid)'),
                      (3, 'public.get_branch_links_report(uuid,date,date)'), (4, 'private.rollup_link_clicks()')) f(i, sig)));
    perform pg_temp.expect('table privileges: links read by authenticated only; clicks, days and the secret by no API role',
      'false|true|false|false|false|false|false|false|false|false',
      has_table_privilege('anon', 'public.marketing_links', 'select')::text || '|'
        || has_table_privilege('authenticated', 'public.marketing_links', 'select')::text || '|'
        || has_table_privilege('authenticated', 'public.marketing_links', 'delete')::text || '|'
        || has_table_privilege('anon', 'public.link_clicks', 'select')::text || '|'
        || has_table_privilege('authenticated', 'public.link_clicks', 'select')::text || '|'
        || has_table_privilege('authenticated', 'public.link_clicks', 'insert')::text || '|'
        || has_table_privilege('anon', 'public.link_click_daily', 'select')::text || '|'
        || has_table_privilege('authenticated', 'public.link_click_daily', 'select')::text || '|'
        || has_table_privilege('anon', 'private.link_tracking_secret', 'select')::text || '|'
        || has_table_privilege('authenticated', 'private.link_tracking_secret', 'select')::text);
    perform pg_temp.expect('column privileges: insert branch_id, code, channel, label; update label, channel, archived_at only',
      'insert:branch_id,channel,code,label|update:archived_at,channel,label',
      'insert:' || (select string_agg(c, ',' order by c) from unnest(array['id','branch_id','code','channel','label','created_by','created_at','archived_at']) c
                     where has_column_privilege('authenticated', 'public.marketing_links', c, 'insert'))
      || '|update:' || (select string_agg(c, ',' order by c) from unnest(array['id','branch_id','code','channel','label','created_by','created_at','archived_at']) c
                     where has_column_privilege('authenticated', 'public.marketing_links', c, 'update')));
    perform pg_temp.expect('orders.marketing_link_id: uuid, nullable, no default, ON DELETE SET NULL, partial index',
      'uuid YES - n 1',
      (select c.data_type || ' ' || c.is_nullable || ' ' || coalesce(c.column_default, '-')
         from information_schema.columns c
        where c.table_schema = 'public' and c.table_name = 'orders' and c.column_name = 'marketing_link_id')
      || ' ' || (select confdeltype::text from pg_constraint
                  where conrelid = 'public.orders'::regclass and confrelid = 'public.marketing_links'::regclass)
      || ' ' || (select count(*)::text from pg_indexes where indexname = 'orders_marketing_link_idx'));
    perform pg_temp.expect('RLS on the three tables; one 64-char secret',
      'true|true|true|1|64',
      (select string_agg(relrowsecurity::text, '|' order by relname) from pg_class
        where oid in ('public.marketing_links'::regclass, 'public.link_clicks'::regclass, 'public.link_click_daily'::regclass))
      || '|' || (select count(*)::text || '|' || max(char_length(secret))::text from private.link_tracking_secret));
    perform pg_temp.expect('cron: one rollup job, daily at 09:27 UTC',
      '1|27 9 * * *|select private.rollup_link_clicks()',
      (select count(*)::text || '|' || max(schedule) || '|' || max(command) from cron.job where jobname = 'link-clicks-rollup'));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture, written with no JWT (only triggers and constraints apply).
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-lt-' || v_sfx, 'ZZ Link Tracking') returning id into v_r;
  perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner2, 'zz-lt2-' || v_sfx, 'ZZ Link Tracking Off') returning id into v_r2;
  perform private.billing_apply_selection(v_r2, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'one', 'ZZ LT A') returning id into v_a;
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'two', 'ZZ LT B') returning id into v_b;
  insert into public.branches (restaurant_id, slug, name) values (v_r2, 'one', 'ZZ LT C') returning id into v_c;
  update public.branches set timezone = c_tz where id = v_a;
  update public.restaurants set feature_overrides = '{"link_tracking": true}' where id = v_r;
  perform pg_temp.staff_row(v_mgr, v_r, v_a, 'manager');
  perform pg_temp.staff_row(v_cashier, v_r, v_a, 'cashier');
  perform pg_temp.staff_row(v_rv, v_r, v_a, 'admin');
  insert into public.customers (branch_id, restaurant_id, user_id) values (v_a, v_r, v_cust) returning id into v_cust_row;
  insert into public.marketing_links (branch_id, code, channel, label)
  values (v_a, 'lt' || v_sfx || 'a', 'instagram', 'Insta bio') returning id into v_l1;
  insert into public.marketing_links (branch_id, code, channel, label, archived_at)
  values (v_a, 'lt' || v_sfx || 'b', 'print', 'Flyer', now()) returning id into v_l2;
  insert into public.marketing_links (branch_id, code, channel, label)
  values (v_a, 'lt' || v_sfx || 'f', 'other', 'Flood') returning id into v_flood;
  insert into public.marketing_links (branch_id, code, channel, label)
  values (v_a, 'lt' || v_sfx || 'r', 'email', 'Newsletter') returning id into v_roll;
  insert into public.marketing_links (branch_id, code, channel, label)
  values (v_c, 'lt' || v_sfx || 'c', 'facebook', 'Off') returning id into v_off;

  perform pg_temp.expect('fixture: link_tracking on at A, off at C',
    'true|false',
    private.branch_feature_on(v_a, 'link_tracking')::text || '|' || private.branch_feature_on(v_c, 'link_tracking')::text);

  -- 1. The code check and the auto code -------------------------------------------------------
  begin
    -- Each insert is rolled back, so the codes never meet each other.
    perform pg_temp.expect('code check: 3-32 of a-z, 0-9 and dashes, not starting or ending with a dash',
      'ok|ok|ok|ok|23514|23514|23514|23514|23514|23514|23514|23514',
      (select string_agg(case when x.res like 'ok%' then 'ok' else split_part(x.res, ' ', 2) end, '|' order by x.i)
         from (select u.i, pg_temp.try_sql(array[format(
                 'insert into public.marketing_links (branch_id, code, channel, label) values (%L::uuid, %L, ''other'', ''x'') returning code',
                 v_a, u.c)]) as res
                 from unnest(array['zz-insta-bio', 'zz1', 'z1z', repeat('z', 32),
                                   'zz', '-zz', 'zz-', 'z_z', 'ZZZ', repeat('z', 33), 'zäz', 'z z']) with ordinality u(c, i)) x));
    perform pg_temp.expect('auto code: 7 lower-case hex characters',
      'ok true',
      pg_temp.try_sql(array[format('with x as (insert into public.marketing_links (branch_id, channel, label) values (%L::uuid, ''sms'', ''Text'') returning code) select (code ~ ''^[0-9a-f]{7}$'')::text from x', v_a)]));
    perform pg_temp.expect('channel and label checks',
      'ERR 23514|ERR 23514|ERR 23514',
      (select string_agg(split_part(x.res, ' ', 1) || ' ' || split_part(x.res, ' ', 2), '|' order by x.i)
         from (select u.i, pg_temp.try_sql(array[format(
                 'insert into public.marketing_links (branch_id, channel, label) values (%L::uuid, %L, %L) returning id', v_a, u.ch, u.lb)]) as res
                 from (values (1, 'myspace', 'x'), (2, 'other', '   '), (3, 'other', repeat('x', 81))) u(i, ch, lb)) x));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. Who may read and write links -------------------------------------------------------------
  begin
    perform pg_temp.expect('promos.manage (manager at A) inserts; created_by is the caller',
      'ok ' || v_mgr::text,
      pg_temp.as_(v_mgr, c_plain, array[format(
        'insert into public.marketing_links (branch_id, code, channel, label) values (%L::uuid, %L, ''instagram'', ''Mine'') returning created_by::text',
        v_a, 'lt' || v_sfx || 'm')]));
    perform pg_temp.expect('promos.manage renames, changes the channel and archives',
      'ok Story|tiktok|true',
      pg_temp.as_(v_mgr, c_plain, array[format(
        'update public.marketing_links set label = ''Story'', channel = ''tiktok'', archived_at = now() where id = %L::uuid returning label || ''|'' || channel || ''|'' || (archived_at is not null)::text', v_l1)]));
    perform pg_temp.expect('code and branch_id cannot change; nothing can be deleted',
      'ERR 42501 permission denied for table marketing_links|ERR 42501 permission denied for table marketing_links|ERR 42501 permission denied for table marketing_links',
      pg_temp.as_(v_mgr, c_plain, array[format('update public.marketing_links set code = ''new-code'' where id = %L::uuid returning id', v_l1)])
      || '|' || pg_temp.as_(v_mgr, c_plain, array[format('update public.marketing_links set branch_id = %L::uuid where id = %L::uuid returning id', v_b, v_l1)])
      || '|' || pg_temp.as_(v_mgr, c_plain, array[format('delete from public.marketing_links where id = %L::uuid returning id', v_l1)]));
    perform pg_temp.expect('a manager at A cannot add a link at B',
      'ERR 42501 new row violates row-level security policy%',
      pg_temp.as_(v_mgr, c_plain, array[format(
        'insert into public.marketing_links (branch_id, channel, label) values (%L::uuid, ''other'', ''B'') returning id', v_b)]));
    perform pg_temp.expect('a cashier sees no link and cannot add one',
      'ok 0|ERR 42501 new row violates row-level security policy%',
      pg_temp.as_(v_cashier, c_plain, array[format('select count(*)::text from public.marketing_links where branch_id = %L::uuid', v_a)])
      || '|' || pg_temp.as_(v_cashier, c_plain, array[format(
        'insert into public.marketing_links (branch_id, channel, label) values (%L::uuid, ''other'', ''C'') returning id', v_a)]));
    perform pg_temp.expect('reports.view only: reads every link at A, changes none, adds none',
      'ok 4|ok 0|ERR 42501 new row violates row-level security policy%',
      pg_temp.as_(v_rv, c_no_promos, array[format('select count(*)::text from public.marketing_links where branch_id = %L::uuid', v_a)])
      || '|' || pg_temp.as_(v_rv, c_no_promos, array[format(
        'with u as (update public.marketing_links set label = ''Nope'' where id = %L::uuid returning 1) select count(*)::text from u', v_l1)])
      || '|' || pg_temp.as_(v_rv, c_no_promos, array[format(
        'insert into public.marketing_links (branch_id, channel, label) values (%L::uuid, ''other'', ''R'') returning id', v_a)]));
    perform pg_temp.expect('anon reads no link; no API role reads clicks',
      'ERR 42501 permission denied for table marketing_links|ERR 42501 permission denied for table link_clicks',
      pg_temp.anon_(array['select count(*)::text from public.marketing_links'])
      || '|' || pg_temp.as_(v_mgr, c_plain, array['select count(*)::text from public.link_clicks']));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. record_link_click --------------------------------------------------------------------------
  begin
    perform pg_temp.expect('an unknown code',
      '{"status": "unknown"}',
      public.record_link_click('lt' || v_sfx || 'zz', '203.0.113.7', 'UA-1', true)::text);
    r := public.record_link_click('lt' || v_sfx || 'c', '203.0.113.7', 'UA-1', true);
    perform pg_temp.expect('feature off: not_counted, with the target, no row',
      'not_counted|zz-lt2-' || v_sfx || '|one|<null>|false|0',
      (r ->> 'status') || '|' || (r ->> 'restaurant_slug') || '|' || (r ->> 'branch_slug') || '|'
        || coalesce(r ->> 'public_slug', '<null>') || '|' || (r ? 'click_id')::text || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_off));
    perform pg_temp.expect('archived: not_counted, no row',
      'not_counted|0',
      (public.record_link_click('lt' || v_sfx || 'b', '203.0.113.7', 'UA-1', true) ->> 'status') || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_l2));
    perform pg_temp.expect('not countable (false or null): not_counted, no row',
      'not_counted|not_counted|0',
      (public.record_link_click('lt' || v_sfx || 'a', '203.0.113.7', 'UA-1', false) ->> 'status') || '|'
        || (public.record_link_click('lt' || v_sfx || 'a', '203.0.113.7', 'UA-1', null) ->> 'status') || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_l1));

    r1 := public.record_link_click('lt' || v_sfx || 'a', '203.0.113.7', 'UA-1', true);
    perform pg_temp.expect('countable: counted, a click id, the target, one 16-byte unconfirmed row',
      'counted|true|zz-lt-' || v_sfx || '|one|1|16|true',
      (r1 ->> 'status') || '|' || ((r1 ->> 'click_id')::uuid is not null)::text || '|'
        || (r1 ->> 'restaurant_slug') || '|' || (r1 ->> 'branch_slug') || '|'
        || (select count(*)::text || '|' || max(octet_length(visitor_hash))::text || '|' || bool_and(confirmed_at is null)::text
              from public.link_clicks where link_id = v_l1));
    perform pg_temp.expect('the same IP and UA within 30 minutes (code in other case, padded): the same click, no new row',
      'true|1',
      ((public.record_link_click(' ' || upper('lt' || v_sfx || 'a') || ' ', '203.0.113.7', 'UA-1', true) ->> 'click_id')
        = (r1 ->> 'click_id'))::text || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_l1));
    r2 := public.record_link_click('lt' || v_sfx || 'a', '203.0.113.7', 'UA-2', true);
    perform pg_temp.expect('another UA: a new click and row',
      'counted|true|2',
      (r2 ->> 'status') || '|' || ((r2 ->> 'click_id') <> (r1 ->> 'click_id'))::text || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_l1));
    -- An old click from the same visitor is outside the dedupe window.
    update public.link_clicks set clicked_at = now() - interval '31 minutes' where id = (r2 ->> 'click_id')::uuid;
    r3 := public.record_link_click('lt' || v_sfx || 'a', '203.0.113.7', 'UA-2', true);
    perform pg_temp.expect('the same visitor after 30 minutes: a new click',
      'true|3',
      ((r3 ->> 'click_id') <> (r2 ->> 'click_id'))::text || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_l1));
    delete from public.link_clicks where id = (r3 ->> 'click_id')::uuid;

    insert into public.link_clicks (link_id, visitor_hash) select v_flood, pg_temp.hash16() from generate_series(1, 299);
    perform pg_temp.expect('flood guard: the 300th row in 10 minutes is written, the 301st is not',
      'counted|not_counted|300',
      (public.record_link_click('lt' || v_sfx || 'f', '198.51.100.1', 'UA-1', true) ->> 'status') || '|'
        || (public.record_link_click('lt' || v_sfx || 'f', '198.51.100.2', 'UA-1', true) ->> 'status') || '|'
        || (select count(*)::text from public.link_clicks where link_id = v_flood));
    perform pg_temp.expect('anon may call it',
      'ok counted',
      pg_temp.anon_(array[format('select public.record_link_click(%L, ''192.0.2.9'', ''UA-9'', true) ->> ''status''', 'lt' || v_sfx || 'a')]));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. confirm_link_click --------------------------------------------------------------------------
  begin
    perform public.confirm_link_click((r1 ->> 'click_id')::uuid);
    perform pg_temp.expect('confirms an unconfirmed click',
      'true',
      (select (confirmed_at = now())::text from public.link_clicks where id = (r1 ->> 'click_id')::uuid));
    update public.link_clicks set confirmed_at = now() - interval '1 hour' where id = (r1 ->> 'click_id')::uuid;
    perform public.confirm_link_click((r1 ->> 'click_id')::uuid);
    perform pg_temp.expect('once: a confirmed click keeps its time',
      'true',
      (select (confirmed_at = now() - interval '1 hour')::text from public.link_clicks where id = (r1 ->> 'click_id')::uuid));
    insert into public.link_clicks (link_id, visitor_hash, clicked_at)
    values (v_l1, pg_temp.hash16(), now() - interval '3 hours') returning id into v_old;
    perform public.confirm_link_click(v_old);
    perform pg_temp.expect('not after 2 hours',
      '<null>',
      (select confirmed_at::text from public.link_clicks where id = v_old));
    perform pg_temp.expect('anon may call it',
      'ok',
      pg_temp.anon_(array[format('select public.confirm_link_click(%L::uuid)::text', r2 ->> 'click_id')]));
    perform public.confirm_link_click((r2 ->> 'click_id')::uuid);
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. rollup_link_clicks --------------------------------------------------------------------------
  begin
    -- Three confirmed clicks 40 days ago (two visitors), a day row already there for that day, an
    -- unconfirmed one 2 days ago (goes), an unconfirmed one 2 hours ago and a confirmed one 5 days
    -- ago (both stay).
    insert into public.link_clicks (link_id, visitor_hash, clicked_at, confirmed_at)
    values (v_roll, '\x00000000000000000000000000000001', now() - interval '40 days', now() - interval '40 days'),
           (v_roll, '\x00000000000000000000000000000001', now() - interval '40 days', now() - interval '40 days'),
           (v_roll, '\x00000000000000000000000000000002', now() - interval '40 days', now() - interval '40 days'),
           (v_roll, pg_temp.hash16(), now() - interval '2 days', null),
           (v_roll, pg_temp.hash16(), now() - interval '2 hours', null),
           (v_roll, pg_temp.hash16(), now() - interval '5 days', now() - interval '5 days');
    insert into public.link_click_daily (link_id, day, clicks, unique_visitors)
    values (v_roll, ((now() - interval '40 days') at time zone c_tz)::date, 1, 1);
    perform private.rollup_link_clicks();
    perform pg_temp.expect('folds whole local days older than 31 into the day row; drops old unconfirmed rows; keeps the rest',
      '4|3|2|1',
      (select clicks::text || '|' || unique_visitors::text from public.link_click_daily
        where link_id = v_roll and day = ((now() - interval '40 days') at time zone c_tz)::date)
      || '|' || (select count(*)::text from public.link_clicks where link_id = v_roll)
      || '|' || (select count(*)::text from public.link_clicks where link_id = v_roll and confirmed_at is null));
    perform private.rollup_link_clicks();
    perform pg_temp.expect('a second run changes nothing',
      '4|3|2|1',
      (select string_agg(clicks::text || '|' || unique_visitors::text, ',') from public.link_click_daily where link_id = v_roll)
      || '|' || (select count(*)::text from public.link_clicks where link_id = v_roll)
      || '|' || (select count(*)::text from public.link_clicks where link_id = v_roll and confirmed_at is null));
    perform pg_temp.expect('recent rows of other links are untouched (l1: r1, r2, the old unconfirmed one, anon''s rolled back)',
      '3',
      (select count(*)::text from public.link_clicks where link_id = v_l1));
  exception when others then
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. get_branch_links_report -------------------------------------------------------------------
  begin
    -- l1: two confirmed raw clicks in range (r1, r2) plus a day row in range (5 clicks, 4 visitors)
    -- and one outside it. l2 (archived): a day row in range. Orders at A: o2 cancelled, then o1 (the
    -- diner's first: new) and o3 (not new), both credited to l1; one uncredited order.
    insert into public.link_click_daily (link_id, day, clicks, unique_visitors)
    values (v_l1, v_today - 10, 5, 4), (v_l1, v_today - 40, 100, 90), (v_l2, v_today - 5, 3, 3);
    insert into public.orders (order_number, branch_id, channel, status, subtotal, discount_amount, total,
                               customer_id, status_history, created_at, marketing_link_id)
    values ('T-LT-2-' || v_sfx, v_a, 'pickup', 'cancelled', 50, 0, 50, v_cust_row, '[]', now() - interval '3 hours', v_l1);
    insert into public.orders (order_number, branch_id, channel, status, subtotal, discount_amount, total,
                               customer_id, status_history, created_at, marketing_link_id)
    values ('T-LT-1-' || v_sfx, v_a, 'pickup', 'completed', 20, 2, 18, v_cust_row, '[]', now() - interval '2 hours', v_l1)
    returning id into v_o1;
    insert into public.orders (order_number, branch_id, channel, status, subtotal, discount_amount, total,
                               customer_id, status_history, created_at, marketing_link_id)
    values ('T-LT-3-' || v_sfx, v_a, 'pickup', 'completed', 10, 0, 10, v_cust_row, '[]', now() - interval '1 hour', v_l1)
    returning id into v_o3;
    insert into public.orders (order_number, branch_id, channel, status, subtotal, total, status_history)
    values ('T-LT-4-' || v_sfx, v_a, 'pickup', 'completed', 99, 99, '[]');

    perform pg_temp.expect('a cashier: 42501; anon: no grant',
      'ERR 42501 not authorized to read reports for this branch|ERR 42501 permission denied for function get_branch_links_report',
      pg_temp.as_(v_cashier, c_plain, array[format('select public.get_branch_links_report(%L::uuid)::text', v_a)])
      || '|' || pg_temp.anon_(array[format('select public.get_branch_links_report(%L::uuid)::text', v_a)]));
    perform pg_temp.expect('feature off: enabled false only',
      'ok {"enabled": false}',
      pg_temp.as_(v_pa, c_admin, array[format('select public.get_branch_links_report(%L::uuid)::text', v_c)]));
    perform pg_temp.expect('null range: the last 30 local days; reports.view without promos.manage may read',
      'ok ' || (v_today - 29)::text || '|' || v_today::text || '|' || c_tz,
      pg_temp.as_(v_rv, c_no_promos, array[format(
        'select (r ->> ''from'') || ''|'' || (r ->> ''to'') || ''|'' || (r ->> ''timezone'') from public.get_branch_links_report(%L::uuid) r', v_a)]));
    perform pg_temp.expect('more than 366 days: range_too_wide; dates in either order',
      'ERR P0001 range_too_wide|ok ' || (v_today - 3)::text,
      pg_temp.as_(v_mgr, c_plain, array[format('select public.get_branch_links_report(%L::uuid, %L::date, %L::date)::text', v_a, v_today - 400, v_today)])
      || '|' || pg_temp.as_(v_mgr, c_plain, array[format('select public.get_branch_links_report(%L::uuid, %L::date, %L::date) ->> ''from''', v_a, v_today, v_today - 3)]));
  exception when others then
    perform pg_temp.expect('section 6 ran (part 1)', 'ok', 'ERR ' || sqlerrm);
  end;
  begin
    perform pg_temp.expect('totals: raw + day rows, cancelled out, net sales, one new customer',
      'ok ' || '{"clicks": 11, "orders": 2, "sales": 28.00, "new_customers": 1, "conversion_pct": 18.2, "unique_visitors": 10}'::jsonb::text,
      pg_temp.as_(v_mgr, c_plain, array[format('select (public.get_branch_links_report(%L::uuid) -> ''totals'')::text', v_a)]));
    perform pg_temp.expect('by_link: orders, then clicks; the archived link only because it had clicks',
      'ok ' || v_l1::text || ' 7 6 2 28.00 1 false|' || v_l2::text || ' 3 3 0 0 0 true|'
            || v_roll::text || ' 1 1 0 0 0 false|' || v_flood::text || ' 0 0 0 0 0 false',
      pg_temp.as_(v_mgr, c_plain, array[format(
        'select string_agg(concat_ws('' '', e ->> ''link_id'', e ->> ''clicks'', e ->> ''unique_visitors'', e ->> ''orders'', e ->> ''sales'', e ->> ''new_customers'', e ->> ''archived''), ''|'' order by n) from jsonb_array_elements(public.get_branch_links_report(%L::uuid) -> ''by_link'') with ordinality x(e, n)', v_a)]));
    perform pg_temp.expect('by_channel: one row per channel in use',
      'ok instagram 1 7 2|print 1 3 0|email 1 1 0|other 1 0 0',
      pg_temp.as_(v_mgr, c_plain, array[format(
        'select string_agg(concat_ws('' '', e ->> ''channel'', e ->> ''links'', e ->> ''clicks'', e ->> ''orders''), ''|'' order by n) from jsonb_array_elements(public.get_branch_links_report(%L::uuid) -> ''by_channel'') with ordinality x(e, n)', v_a)]));
  exception when others then
    perform pg_temp.expect('section 6 ran (part 2)', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. A link row that goes takes its clicks and leaves its orders unattributed -----------------
  begin
    perform pg_temp.expect('deleting a link: clicks and day rows cascade, orders keep existing with a null link',
      'ok 0|0|2',
      pg_temp.try_sql(array[format('delete from public.marketing_links where id = %L::uuid returning id', v_l1),
        format('select (select count(*) from public.link_clicks where link_id = %L::uuid)::text || ''|'' || (select count(*) from public.link_click_daily where link_id = %L::uuid)::text || ''|'' || (select count(*) from public.orders where id in (%L::uuid, %L::uuid) and marketing_link_id is null)::text',
               v_l1, v_l1, v_o1, v_o3)]));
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
