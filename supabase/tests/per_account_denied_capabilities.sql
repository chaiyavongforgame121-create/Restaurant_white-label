begin;

-- One account's capability taken away (20261123100000_per_account_denied_capabilities, the owner's
-- request of 2026-11-23: admin@favornoms.com, a demo login, must not open the Staff page). A
-- rolled-back script, not a migration. Pins: an account whose auth app metadata lists
-- denied_capabilities ["staff.manage"] keeps every other admin capability; my_capabilities leaves
-- staff.manage out at once (read from auth.users); staff_has_capability leaves it out for a token
-- that names it (and, by design, not yet for a token minted before the list was set); the roster
-- stays readable through staff.timelog (the Time log page); set_staff_status, set_staff_role,
-- set_staff_branch_scope, cancel_staff_invite and delete_removed_staff_member all refuse it, a
-- stale token included, because the staff_members trigger reads the account itself; its own row
-- may still change (a PIN); a write with no session (invite-staff's service role) is not judged;
-- an admin without the list is exactly as before. Section 0 checks what the migration left behind.
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/per_account_denied_capabilities.sql
-- Before the migration is applied, run the migration and this file in one transaction instead.
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads).
--   pg_temp.as_(uid, app_metadata, sqls[])  as `authenticated` with uid's JWT carrying that
--                                           app_metadata, rolled back; 'ok <last>' or 'ERR ...'.
--   pg_temp.claims_(uid, app_metadata, sqls[]) the same JWT, the script's own role (RLS bypassed,
--                                           triggers still run), rolled back.
--
-- People: owner (restaurants.owner_user_id), demo (admin of every branch, account lists
-- denied_capabilities ["staff.manage"]), admin (admin of every branch, no list), and the rows they
-- act on at branch one: active (cashier), pending (an invitation), removed (a removed cashier).

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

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

-- Statements with p_uid's JWT (app_metadata p_app), as p_role; always rolled back.
create or replace function pg_temp.run_(p_role text, p_uid uuid, p_app jsonb, p_sqls text[])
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
      json_build_object('sub', p_uid, 'role', 'authenticated', 'app_metadata', p_app)::text, true);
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
returns text language sql as $$ select pg_temp.run_('authenticated', p_uid, p_app, p_sqls) $$;

create or replace function pg_temp.claims_(p_uid uuid, p_app jsonb, p_sqls text[])
returns text language sql as $$ select pg_temp.run_(null, p_uid, p_app, p_sqls) $$;

create or replace function pg_temp.new_user(p_label text, p_app jsonb)
returns uuid
language plpgsql
as $$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                          email_confirmed_at)
  values (v, 'denied-caps-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', p_app, '{}'::jsonb, now(), now(), now());
  return v;
end $$;

create or replace function pg_temp.staff_row(p_user uuid, p_restaurant uuid, p_branch uuid, p_role text, p_status text)
returns uuid
language plpgsql
as $$
declare v uuid;
begin
  insert into public.staff_members (user_id, restaurant_id, branch_id, role, status, invited_email, accepted_at)
  values (p_user, p_restaurant, p_branch, p_role::public.staff_role, p_status::public.staff_status,
          (select lower(u.email) from auth.users u where u.id = p_user), now())
  returning id into v;
  return v;
end $$;

do $test$
declare
  c_plain  constant jsonb := '{"is_platform_admin": false}';
  c_denied constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["staff.manage"]}';
  -- Not an array: ignored everywhere, as invite-staff ignores it.
  c_string constant jsonb := '{"is_platform_admin": false, "denied_capabilities": "staff.manage"}';
  v_owner  uuid := pg_temp.new_user('owner', c_plain);
  v_demo   uuid := pg_temp.new_user('demo', c_denied);
  v_admin  uuid := pg_temp.new_user('admin', c_plain);
  v_target uuid := pg_temp.new_user('target', c_plain);
  v_gone   uuid := pg_temp.new_user('gone', c_plain);
  v_typo   uuid := pg_temp.new_user('typo', c_string);
  v_sfx text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_ra uuid; v_a1 uuid;
  r_demo uuid; r_admin uuid; r_active uuid; r_pending uuid; r_removed uuid; r_typo uuid;
  v_admin_caps int;
  v_rows int;
  c_no constant text := 'ERR 42501 not_authorized';
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    perform pg_temp.expect('my_capabilities: authenticated and service_role may call it, anon and PUBLIC may not',
      'true true false false',
      (select has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
              || has_function_privilege('service_role', p.oid, 'execute')::text || ' '
              || has_function_privilege('anon', p.oid, 'execute')::text || ' '
              || (exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           where a.grantee = 0 and a.privilege_type = 'EXECUTE'))::text
         from pg_proc p where p.oid = 'public.my_capabilities(uuid)'::regprocedure));
    perform pg_temp.expect('staff_has_capability: authenticated may call it, anon and PUBLIC may not; still SECURITY DEFINER and STABLE',
      'true false false true s',
      (select has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
              || has_function_privilege('anon', p.oid, 'execute')::text || ' '
              || (exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           where a.grantee = 0 and a.privilege_type = 'EXECUTE'))::text || ' '
              || p.prosecdef::text || ' ' || p.provolatile::text
         from pg_proc p where p.oid = 'private.staff_has_capability(uuid,text)'::regprocedure));
    perform pg_temp.expect('user_capability_denied: no API role may call it (only SECURITY DEFINER code reads it)',
      'false false false',
      has_function_privilege('anon', 'private.user_capability_denied(uuid,text)', 'execute')::text || ' '
        || has_function_privilege('authenticated', 'private.user_capability_denied(uuid,text)', 'execute')::text || ' '
        || (select exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                            where a.grantee = 0 and a.privilege_type = 'EXECUTE')::text
              from pg_proc p where p.oid = 'private.user_capability_denied(uuid,text)'::regprocedure));
    perform pg_temp.expect('the trigger: BEFORE INSERT OR UPDATE OR DELETE, for each row, on staff_members',
      'staff_members_capability_denied BEFORE INSERT OR DELETE OR UPDATE ON public.staff_members FOR EACH ROW%',
      (select t.tgname || ' ' || substring(pg_get_triggerdef(t.oid) from 'BEFORE .*')
         from pg_trigger t where t.tgrelid = 'public.staff_members'::regclass
          and t.tgname = 'staff_members_capability_denied'));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture, written with no JWT (only triggers and constraints apply).
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-denied-caps-' || v_sfx, 'ZZ Denied Caps') returning id into v_ra;
  perform private.billing_apply_selection(v_ra, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.branches (restaurant_id, slug, name) values (v_ra, 'one', 'One') returning id into v_a1;
  r_demo   := pg_temp.staff_row(v_demo, v_ra, null, 'admin', 'active');
  r_admin  := pg_temp.staff_row(v_admin, v_ra, null, 'admin', 'active');
  r_typo   := pg_temp.staff_row(v_typo, v_ra, null, 'admin', 'active');
  r_active := pg_temp.staff_row(v_target, v_ra, v_a1, 'cashier', 'active');
  r_removed := pg_temp.staff_row(v_gone, v_ra, v_a1, 'cashier', 'removed');
  insert into public.staff_members (restaurant_id, branch_id, invited_email, role, status)
  values (v_ra, v_a1, 'denied-caps-pending-' || v_sfx || '@favornoms.test', 'cashier', 'pending')
  returning id into r_pending;
  select count(*) into v_admin_caps from public.role_capabilities where role = 'admin';
  select count(*) into v_rows from public.staff_members where restaurant_id = v_ra;

  -- 1. Capabilities -----------------------------------------------------------------------------
  begin
    perform pg_temp.expect('my_capabilities: the demo admin has every admin capability but staff.manage',
      'ok ' || (v_admin_caps - 1) || '|false|true|true',
      pg_temp.as_(v_demo, c_denied, array[format(
        'select (select count(*) from public.my_capabilities(%L))::text || ''|'' || '
        || '(''staff.manage'' in (select public.my_capabilities(%L)))::text || ''|'' || '
        || '(''menu.manage'' in (select public.my_capabilities(%L)))::text || ''|'' || '
        || '(''orders.refund'' in (select public.my_capabilities(%L)))::text', v_a1, v_a1, v_a1, v_a1)]));
    perform pg_temp.expect('my_capabilities reads the account, not the token: a token minted before the list leaves staff.manage out too',
      'ok false',
      pg_temp.as_(v_demo, c_plain, array[format(
        'select (''staff.manage'' in (select public.my_capabilities(%L)))::text', v_a1)]));
    perform pg_temp.expect('my_capabilities: an admin without the list keeps staff.manage and all',
      'ok ' || v_admin_caps || '|true',
      pg_temp.as_(v_admin, c_plain, array[format(
        'select (select count(*) from public.my_capabilities(%L))::text || ''|'' || '
        || '(''staff.manage'' in (select public.my_capabilities(%L)))::text', v_a1, v_a1)]));
    perform pg_temp.expect('staff_has_capability: false for staff.manage, true for menu.manage, for a token naming the list',
      'ok false|true',
      pg_temp.as_(v_demo, c_denied, array[format(
        'select private.staff_has_capability(%L, ''staff.manage'')::text || ''|'' || private.staff_has_capability(%L, ''menu.manage'')::text',
        v_a1, v_a1)]));
    perform pg_temp.expect('staff_has_capability reads the token: one minted before the list still says true (refreshed within the hour)',
      'ok true',
      pg_temp.as_(v_demo, c_plain, array[format(
        'select private.staff_has_capability(%L, ''staff.manage'')::text', v_a1)]));
    perform pg_temp.expect('a list that is not an array is ignored by both readers',
      'ok true|ok true',
      pg_temp.as_(v_typo, c_string, array[format('select (''staff.manage'' in (select public.my_capabilities(%L)))::text', v_a1)])
        || '|' || pg_temp.as_(v_typo, c_string, array[format('select private.staff_has_capability(%L, ''staff.manage'')::text', v_a1)]));
    perform pg_temp.expect('staff_has_capability: the admin without the list and the owner keep staff.manage',
      'ok true|ok true',
      pg_temp.as_(v_admin, c_plain, array[format('select private.staff_has_capability(%L, ''staff.manage'')::text', v_a1)])
        || '|' || pg_temp.as_(v_owner, c_plain, array[format('select private.staff_has_capability(%L, ''staff.manage'')::text', v_a1)]));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. The roster ----------------------------------------------------------------------------
  begin
    perform pg_temp.expect('roster: still readable by both through staff.timelog (the Time log page names who clocked in); only staff.manage is taken away',
      'ok ' || v_rows || '|ok ' || v_rows,
      pg_temp.as_(v_demo, c_denied, array[format('select count(*)::text from public.staff_members where restaurant_id = %L', v_ra)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select count(*)::text from public.staff_members where restaurant_id = %L', v_ra)]));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. Every staff RPC refuses the demo admin, with either token ------------------------------
  begin
    perform pg_temp.expect('set_staff_status: refused (current token, stale token); allowed for the admin without the list',
      c_no || '|' || c_no || '|ok%',
      pg_temp.as_(v_demo, c_denied, array[format('select public.set_staff_status(%L, ''suspended'')::text', r_active)])
        || '|' || pg_temp.as_(v_demo, c_plain, array[format('select public.set_staff_status(%L, ''suspended'')::text', r_active)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select public.set_staff_status(%L, ''suspended'')::text', r_active)]));
    perform pg_temp.expect('set_staff_role: refused (current token, stale token); allowed for the admin without the list',
      c_no || '|' || c_no || '|ok%',
      pg_temp.as_(v_demo, c_denied, array[format('select public.set_staff_role(%L, ''kitchen'')::text', r_active)])
        || '|' || pg_temp.as_(v_demo, c_plain, array[format('select public.set_staff_role(%L, ''kitchen'')::text', r_active)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select public.set_staff_role(%L, ''kitchen'')::text', r_active)]));
    perform pg_temp.expect('set_staff_branch_scope to every branch: refused (stale token); allowed for the admin without the list',
      c_no || '|ok%',
      pg_temp.as_(v_demo, c_plain, array[format('select public.set_staff_branch_scope(%L, null)::text', r_active)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select public.set_staff_branch_scope(%L, null)::text', r_active)]));
    perform pg_temp.expect('cancel_staff_invite: refused (stale token); allowed for the admin without the list',
      c_no || '|ok%',
      pg_temp.as_(v_demo, c_plain, array[format('select public.cancel_staff_invite(%L)::text', r_pending)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select public.cancel_staff_invite(%L)::text', r_pending)]));
    perform pg_temp.expect('delete_removed_staff_member: refused (stale token); allowed for the admin without the list',
      c_no || '|ok%',
      pg_temp.as_(v_demo, c_plain, array[format('select public.delete_removed_staff_member(%L)::text', r_removed)])
        || '|' || pg_temp.as_(v_admin, c_plain, array[format('select public.delete_removed_staff_member(%L)::text', r_removed)]));
    perform pg_temp.expect('nothing the demo admin tried was kept: active, pending, removed as written',
      'active|pending|removed',
      (select string_agg(status::text, '|' order by array_position(array[r_active, r_pending, r_removed], id))
         from public.staff_members where id in (r_active, r_pending, r_removed)));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. Direct writes (RLS bypassed: the trigger alone) -----------------------------------------
  begin
    perform pg_temp.expect('a direct insert, update or delete by the demo admin is refused',
      c_no || '|' || c_no || '|' || c_no,
      pg_temp.claims_(v_demo, c_denied, array[format(
        'insert into public.staff_members (restaurant_id, branch_id, invited_email, role, status) values (%L, %L, %L, ''cashier'', ''pending'') returning id::text',
        v_ra, v_a1, 'denied-caps-new-' || v_sfx || '@favornoms.test')])
        || '|' || pg_temp.claims_(v_demo, c_denied, array[format('update public.staff_members set status = ''suspended'' where id = %L returning id::text', r_active)])
        || '|' || pg_temp.claims_(v_demo, c_denied, array[format('delete from public.staff_members where id = %L returning id::text', r_removed)]));
    perform pg_temp.expect('its own row may still change (a PIN)',
      'ok%',
      pg_temp.claims_(v_demo, c_denied, array[format('update public.staff_members set pin_hash = ''x'' where id = %L returning id::text', r_demo)]));
    perform pg_temp.expect('but not who it is or what it may do: its address, permissions or restaurant',
      c_no || '|' || c_no || '|' || c_no,
      pg_temp.claims_(v_demo, c_denied, array[format('update public.staff_members set invited_email = ''x@favornoms.test'' where id = %L returning id::text', r_demo)])
        || '|' || pg_temp.claims_(v_demo, c_denied, array[format('update public.staff_members set permissions = array[''x''] where id = %L returning id::text', r_demo)])
        || '|' || pg_temp.claims_(v_demo, c_denied, array[format('update public.staff_members set restaurant_id = %L where id = %L returning id::text', gen_random_uuid(), r_demo)]));
    perform pg_temp.expect('no session (invite-staff''s service role, the SQL editor) is not judged here',
      'ok%',
      pg_temp.claims_(null, '{}'::jsonb, array[format(
        'insert into public.staff_members (restaurant_id, branch_id, invited_email, role, status) values (%L, %L, %L, ''cashier'', ''pending'') returning id::text',
        v_ra, v_a1, 'denied-caps-svc-' || v_sfx || '@favornoms.test')]));
    perform pg_temp.expect('the admin without the list writes as before',
      'ok%',
      pg_temp.claims_(v_admin, c_plain, array[format('update public.staff_members set status = ''suspended'' where id = %L returning id::text', r_active)]));
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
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
