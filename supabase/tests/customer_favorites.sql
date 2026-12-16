begin;

-- Customer favorites (20261218100000_customer_favorites, docs/phase2/wave1-favorites-links-units.md
-- §2.1, §5). A rolled-back script, not a migration. Pins: RLS and grants on customer_favorites (anon
-- reads nothing, a diner reads only their own rows, no direct writes); set_my_favorite (on, off,
-- already on, item_not_found, favorites_limit at 201 per branch, branch_id copied from the dish);
-- add_my_favorites (drops other-branch, hidden and unknown ids, 50 ids in, 200 in all, idempotent);
-- get_my_menu_shortcuts (usuals equal get_my_top_items in its order, favorites newest first, the
-- merge); get_my_favorites.needs_choices; get_item_favorite_counts (who may read it, no user ids);
-- and the cascade when a dish is deleted. Section 0 checks what the migration left behind.
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/customer_favorites.sql
-- The stack needs public.get_my_top_items, which is live-only (not in git): create it from its live
-- body first (pg_get_functiondef on 122) when the baseline lacks it.
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;".
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads).
--   pg_temp.as_(uid, app_metadata, sqls[])  as `authenticated` with uid's JWT, rolled back;
--                                           'ok <last value>' or 'ERR <sqlstate> <message>'.
--   pg_temp.anon_(sqls[])                   as `anon` with no JWT subject, rolled back.
--   pg_temp.try_sql(sqls[])                 the script's role with no JWT, rolled back.
--
-- People: pa (platform admin), mgr (manager at A), cook (kitchen at A), rv (admin at A whose token
-- denies menu.manage: reports.view only), mm (admin at A whose token denies reports.view), none
-- (admin at A whose token denies both), d1 (a diner with orders and six favorites at A), d2 (a diner
-- with two favorites at A), d3 (200 favorites at B), d5 (190 favorites at B).
-- Restaurant R, branches A and B. Dishes at A: req (a required group), min (min_select 1), def (an
-- active default option), inact (only an inactive default), opt (optional, no default), plain (no
-- groups), new, del, and hidden (is_active false). At B: ib and 200 numbered dishes bx[1..200].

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
  values (v, 'cf-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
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

create or replace function pg_temp.dish(p_branch uuid, p_name text, p_active boolean default true)
returns uuid
language sql
as $$
  insert into public.menu_items (branch_id, name, price, is_active) values (p_branch, p_name, 10, p_active) returning id;
$$;

-- A group on one dish. p_default: null = no default option, true = an active default, false = an
-- inactive default (beside an active plain option).
create or replace function pg_temp.group_on(p_dish uuid, p_required boolean, p_min integer, p_default boolean)
returns void
language plpgsql
as $$
declare
  v_branch uuid := (select branch_id from public.menu_items where id = p_dish);
  v_group uuid;
begin
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select)
  values (v_branch, 'G', case when p_min > 1 then 'multiple' else 'single' end, p_required, p_min, greatest(p_min, 1))
  returning id into v_group;
  insert into public.modifier_options (group_id, name, price_delta, is_default, is_active)
  values (v_group, 'Plain', 0, false, true);
  if p_default is not null then
    insert into public.modifier_options (group_id, name, price_delta, is_default, is_active)
    values (v_group, 'Default', 0, true, p_default);
  end if;
  insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order) values (p_dish, v_group, 0);
end $$;

do $test$
declare
  c_plain constant jsonb := '{"is_platform_admin": false}';
  c_admin constant jsonb := '{"is_platform_admin": true}';
  c_no_menu constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["menu.manage"]}';
  c_no_reports constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["reports.view"]}';
  c_no_both constant jsonb := '{"is_platform_admin": false, "denied_capabilities": ["menu.manage", "reports.view"]}';
  -- In the function's own order.
  c_counts constant text := 'select string_agg(c.name || '':'' || c.favorites, '','' order by c.n) from public.get_item_favorite_counts(%L::uuid) with ordinality c(menu_item_id, name, favorites, n)';
  v_pa   uuid := pg_temp.new_user('pa', c_admin);
  v_own  uuid := pg_temp.new_user('owner', c_plain);
  v_mgr  uuid := pg_temp.new_user('mgr', c_plain);
  v_cook uuid := pg_temp.new_user('cook', c_plain);
  v_rv   uuid := pg_temp.new_user('rv', c_no_menu);
  v_mm   uuid := pg_temp.new_user('mm', c_no_reports);
  v_none uuid := pg_temp.new_user('none', c_no_both);
  v_d1   uuid := pg_temp.new_user('d1', c_plain);
  v_d2   uuid := pg_temp.new_user('d2', c_plain);
  v_d3   uuid := pg_temp.new_user('d3', c_plain);
  v_d5   uuid := pg_temp.new_user('d5', c_plain);
  v_sfx  text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_unknown uuid := gen_random_uuid();
  v_r uuid; v_a uuid; v_b uuid; v_cust uuid; v_o uuid;
  i_req uuid; i_min uuid; i_def uuid; i_inact uuid; i_opt uuid; i_plain uuid; i_new uuid; i_del uuid; i_hidden uuid;
  i_b uuid; v_bx uuid[];
  v_labels text;
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  perform pg_temp.expect('table: RLS on, one select policy, no write policy', 'true 1 0',
    (select c.relrowsecurity::text || ' '
            || (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = 'customer_favorites' and p.cmd = 'SELECT')::text || ' '
            || (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = 'customer_favorites' and p.cmd <> 'SELECT')::text
       from pg_class c where c.oid = 'public.customer_favorites'::regclass));
  perform pg_temp.expect('table grants: anon nothing; authenticated select only',
    'anon=false authenticated select=true insert=false update=false delete=false',
    'anon=' || has_table_privilege('anon', 'public.customer_favorites', 'select,insert,update,delete')::text
      || ' authenticated select=' || has_table_privilege('authenticated', 'public.customer_favorites', 'select')::text
      || ' insert=' || has_table_privilege('authenticated', 'public.customer_favorites', 'insert')::text
      || ' update=' || has_table_privilege('authenticated', 'public.customer_favorites', 'update')::text
      || ' delete=' || has_table_privilege('authenticated', 'public.customer_favorites', 'delete')::text);
  perform pg_temp.expect('the merchant-count index', '1',
    (select count(*)::text from pg_indexes where schemaname = 'public' and indexname = 'customer_favorites_branch_item_idx'));
  perform pg_temp.expect('shapes: owner, definer, volatility, search_path, returns',
    'postgres true v search_path=public, pg_temp boolean|postgres true v search_path=public, pg_temp integer|'
      || 'postgres false v search_path=public, pg_temp jsonb|postgres true s search_path=public, pg_temp record|'
      || 'postgres true s search_path=public, pg_temp record',
    pg_temp.shape('public.set_my_favorite(uuid,boolean)') || '|' || pg_temp.shape('public.add_my_favorites(uuid,uuid[])') || '|'
      || pg_temp.shape('public.get_my_menu_shortcuts(uuid,integer,uuid[])') || '|' || pg_temp.shape('public.get_my_favorites(uuid)') || '|'
      || pg_temp.shape('public.get_item_favorite_counts(uuid)'));
  perform pg_temp.expect('grants: authenticated only, for all five',
    'PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=true|'
      || 'PUBLIC=false anon=false authenticated=true|PUBLIC=false anon=false authenticated=true',
    pg_temp.grants('public.set_my_favorite(uuid,boolean)') || '|' || pg_temp.grants('public.add_my_favorites(uuid,uuid[])') || '|'
      || pg_temp.grants('public.get_my_menu_shortcuts(uuid,integer,uuid[])') || '|' || pg_temp.grants('public.get_my_favorites(uuid)') || '|'
      || pg_temp.grants('public.get_item_favorite_counts(uuid)'));
  perform pg_temp.expect('counts return no user id', 'TABLE(menu_item_id uuid, name text, favorites integer)',
    pg_get_function_result('public.get_item_favorite_counts(uuid)'::regprocedure));

  -- Fixture, written with no JWT (only triggers and constraints apply).
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_own, 'zz-cf-' || v_sfx, 'ZZ Favorites') returning id into v_r;
  perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'one', 'ZZ CF A') returning id into v_a;
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'two', 'ZZ CF B') returning id into v_b;
  perform pg_temp.staff_row(v_mgr, v_r, v_a, 'manager');
  perform pg_temp.staff_row(v_cook, v_r, v_a, 'kitchen');
  perform pg_temp.staff_row(v_rv, v_r, v_a, 'admin');
  perform pg_temp.staff_row(v_mm, v_r, v_a, 'admin');
  perform pg_temp.staff_row(v_none, v_r, v_a, 'admin');

  i_req    := pg_temp.dish(v_a, 'ZZ Required');
  i_min    := pg_temp.dish(v_a, 'ZZ Min');
  i_def    := pg_temp.dish(v_a, 'ZZ Default');
  i_inact  := pg_temp.dish(v_a, 'ZZ Inactive default');
  i_opt    := pg_temp.dish(v_a, 'ZZ Optional');
  i_plain  := pg_temp.dish(v_a, 'ZZ Plain');
  i_new    := pg_temp.dish(v_a, 'ZZ New');
  i_del    := pg_temp.dish(v_a, 'ZZ Deleted');
  i_hidden := pg_temp.dish(v_a, 'ZZ Hidden', false);
  i_b      := pg_temp.dish(v_b, 'ZZ B');
  select array_agg(pg_temp.dish(v_b, 'ZZ B ' || lpad(n::text, 3, '0')) order by n) into v_bx from generate_series(1, 200) n;
  perform pg_temp.group_on(i_req, true, 1, null);
  perform pg_temp.group_on(i_min, false, 1, null);
  perform pg_temp.group_on(i_def, false, 0, true);
  perform pg_temp.group_on(i_inact, false, 0, false);
  perform pg_temp.group_on(i_opt, false, 0, null);

  -- d1: orders for "Your usuals" (opt in 3, plain in 2, def in 1) and six favorites, def newest.
  insert into public.customers (branch_id, restaurant_id, user_id) values (v_a, v_r, v_d1) returning id into v_cust;
  for n in 1..3 loop
    insert into public.orders (order_number, branch_id, channel, status, subtotal, discount_amount, total,
                               customer_id, status_history, created_at)
    values ('T-CF-' || n || '-' || v_sfx, v_a, 'pickup', 'completed', 10, 0, 10, v_cust, '[]', now() - n * interval '1 day')
    returning id into v_o;
    insert into public.order_items (order_id, menu_item_id, item_name, unit_price, quantity, subtotal)
    select v_o, d.id, 'x', 10, 1, 10
      from (values (i_opt, 3), (i_plain, 2), (i_def, 1)) d(id, upto)
     where n <= d.upto;
  end loop;
  insert into public.customer_favorites (user_id, menu_item_id, branch_id, created_at)
  values (v_d1, i_def,   v_a, now() - interval '1 minute'),
         (v_d1, i_min,   v_a, now() - interval '2 minutes'),
         (v_d1, i_req,   v_a, now() - interval '3 minutes'),
         (v_d1, i_inact, v_a, now() - interval '4 minutes'),
         (v_d1, i_opt,   v_a, now() - interval '5 minutes'),
         (v_d1, i_plain, v_a, now() - interval '6 minutes'),
         (v_d2, i_def,   v_a, now()),
         (v_d2, i_del,   v_a, now());
  insert into public.customer_favorites (user_id, menu_item_id, branch_id)
  select v_d3, x, v_b from unnest(v_bx) x;
  insert into public.customer_favorites (user_id, menu_item_id, branch_id)
  select v_d5, x, v_b from unnest(v_bx[1:190]) x;

  v_labels := format('(values (%L::uuid, ''req''), (%L::uuid, ''min''), (%L::uuid, ''def''), (%L::uuid, ''inact''), (%L::uuid, ''opt''), (%L::uuid, ''plain''), (%L::uuid, ''new''))',
                     i_req, i_min, i_def, i_inact, i_opt, i_plain, i_new);

  -- 1. RLS and grants on the table ---------------------------------------------------------------
  begin
    perform pg_temp.expect('anon cannot read the table', 'ERR 42501 permission denied for table customer_favorites',
      pg_temp.anon_(array['select count(*)::text from public.customer_favorites']));
    perform pg_temp.expect('a diner reads only their own rows (d1 6, d2 2)', 'ok 6|ok 2',
      pg_temp.as_(v_d1, c_plain, array['select count(*)::text from public.customer_favorites'])
        || '|' || pg_temp.as_(v_d2, c_plain, array['select count(*)::text from public.customer_favorites']));
    perform pg_temp.expect('no direct insert, update or delete',
      'ERR 42501 permission denied for table customer_favorites|ERR 42501 permission denied for table customer_favorites|ERR 42501 permission denied for table customer_favorites',
      pg_temp.as_(v_d2, c_plain, array[format('insert into public.customer_favorites (user_id, menu_item_id, branch_id) values (%L, %L, %L) returning 1', v_d2, i_plain, v_a)])
        || '|' || pg_temp.as_(v_d2, c_plain, array['update public.customer_favorites set created_at = now() returning 1'])
        || '|' || pg_temp.as_(v_d2, c_plain, array['delete from public.customer_favorites returning 1']));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. set_my_favorite -----------------------------------------------------------------------------
  begin
    perform pg_temp.expect('on: true, and branch_id is copied from the dish', 'ok ' || v_a,
      pg_temp.as_(v_d2, c_plain, array[
        format('select public.set_my_favorite(%L, true)::text', i_plain),
        format('select branch_id::text from public.customer_favorites where menu_item_id = %L', i_plain)]));
    perform pg_temp.expect('on again: true, still one row', 'ok 1',
      pg_temp.as_(v_d2, c_plain, array[
        format('select public.set_my_favorite(%L, true)::text', i_plain),
        format('select public.set_my_favorite(%L, true)::text', i_plain),
        format('select count(*)::text from public.customer_favorites where menu_item_id = %L', i_plain)]));
    perform pg_temp.expect('off: false and the row is gone; null is off', 'ok false|ok 0',
      pg_temp.as_(v_d2, c_plain, array[format('select public.set_my_favorite(%L, false)::text', i_def)])
        || '|' || pg_temp.as_(v_d2, c_plain, array[
             format('select public.set_my_favorite(%L, null)::text', i_def),
             format('select count(*)::text from public.customer_favorites where menu_item_id = %L', i_def)]));
    perform pg_temp.expect('a hidden or unknown dish: item_not_found', 'ERR P0001 item_not_found|ERR P0001 item_not_found',
      pg_temp.as_(v_d2, c_plain, array[format('select public.set_my_favorite(%L, true)::text', i_hidden)])
        || '|' || pg_temp.as_(v_d2, c_plain, array[format('select public.set_my_favorite(%L, true)::text', v_unknown)]));
    perform pg_temp.expect('signed out: sign_in_required; anon has no grant',
      'ERR 42501 sign_in_required|ERR 42501 permission denied for function set_my_favorite',
      pg_temp.as_(null, c_plain, array[format('select public.set_my_favorite(%L, true)::text', i_plain)])
        || '|' || pg_temp.anon_(array[format('select public.set_my_favorite(%L, true)::text', i_plain)]));
    perform pg_temp.expect('200 at B: the 201st is favorites_limit, a saved one is still true, A is its own count',
      'ERR P0001 favorites_limit|ok true|ok true',
      pg_temp.as_(v_d3, c_plain, array[format('select public.set_my_favorite(%L, true)::text', i_b)])
        || '|' || pg_temp.as_(v_d3, c_plain, array[format('select public.set_my_favorite(%L, true)::text', v_bx[1])])
        || '|' || pg_temp.as_(v_d3, c_plain, array[format('select public.set_my_favorite(%L, true)::text', i_plain)]));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. add_my_favorites ----------------------------------------------------------------------------
  begin
    perform pg_temp.expect('drops other-branch, hidden and unknown ids and repeats; a second run adds nothing', 'ok 2|ok 0',
      pg_temp.as_(v_d2, c_plain, array[
        format('select public.add_my_favorites(%L, array[%L, %L, %L, %L, %L, %L]::uuid[])::text', v_a, i_new, i_plain, i_hidden, i_b, v_unknown, i_new)])
        || '|' || pg_temp.as_(v_d2, c_plain, array[
        format('select public.add_my_favorites(%L, array[%L, %L]::uuid[])::text', v_a, i_new, i_plain),
        format('select public.add_my_favorites(%L, array[%L, %L]::uuid[])::text', v_a, i_new, i_plain)]));
    perform pg_temp.expect('only the first 50 ids are read', 'ok 50',
      pg_temp.as_(v_d2, c_plain, array[format('select public.add_my_favorites(%L, %L::uuid[])::text', v_b, v_bx[1:60])]));
    perform pg_temp.expect('190 saved: room for 10 (saved ids do not use it), 200 after, and the device order wins (no ib)',
      'ok 10|ok 200|ok false',
      pg_temp.as_(v_d5, c_plain, array[
        format('select public.add_my_favorites(%L, %L::uuid[])::text', v_b, v_bx[1:5] || v_bx[191:200] || array[i_b])])
        || '|' || pg_temp.as_(v_d5, c_plain, array[
        format('select public.add_my_favorites(%L, %L::uuid[])::text', v_b, v_bx[1:5] || v_bx[191:200] || array[i_b]),
        format('select count(*)::text from public.customer_favorites where branch_id = %L', v_b)])
        || '|' || pg_temp.as_(v_d5, c_plain, array[
        format('select public.add_my_favorites(%L, %L::uuid[])::text', v_b, v_bx[1:5] || v_bx[191:200] || array[i_b]),
        format('select exists (select 1 from public.customer_favorites where menu_item_id = %L)::text', i_b)]));
    perform pg_temp.expect('200 saved: 0; null ids: 0; signed out: 0', 'ok 0|ok 0|ok 0',
      pg_temp.as_(v_d3, c_plain, array[format('select public.add_my_favorites(%L, array[%L]::uuid[])::text', v_b, i_b)])
        || '|' || pg_temp.as_(v_d2, c_plain, array[format('select public.add_my_favorites(%L, null)::text', v_a)])
        || '|' || pg_temp.as_(null, c_plain, array[format('select public.add_my_favorites(%L, array[%L]::uuid[])::text', v_a, i_new)]));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. get_my_menu_shortcuts -----------------------------------------------------------------------
  begin
    perform pg_temp.expect('usuals equal get_my_top_items in its order (opt, plain, def)', 'ok opt,plain,def|opt,plain,def',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select (select string_agg(m.column2, '','' order by u.n) from jsonb_array_elements(public.get_my_menu_shortcuts(%L) -> ''usuals'') with ordinality u(v, n) join %s m on m.column1 = (u.v ->> ''menu_item_id'')::uuid)
           || ''|'' || (select string_agg(m.column2, '','' order by t.n) from public.get_my_top_items(%L, 6) with ordinality t(menu_item_id, order_count, last_ordered, n) join %s m on m.column1 = t.menu_item_id)',
        v_a, v_labels, v_a, v_labels)]));
    perform pg_temp.expect('a usual carries menu_item_id, order_count and last_ordered, no ordinality', 'ok last_ordered,menu_item_id,order_count',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select string_agg(k, '','' order by k) from jsonb_object_keys(public.get_my_menu_shortcuts(%L) -> ''usuals'' -> 0) k', v_a)]));
    perform pg_temp.expect('favorites newest first', 'ok def,min,req,inact,opt,plain',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select string_agg(m.column2, '','' order by u.n) from jsonb_array_elements_text(public.get_my_menu_shortcuts(%L) -> ''favorites'') with ordinality u(v, n) join %s m on m.column1 = u.v::uuid',
        v_a, v_labels)]));
    perform pg_temp.expect('the merge adds the valid new id first and drops the rest', 'ok new,def,min,req,inact,opt,plain|7',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select string_agg(m.column2, '','' order by u.n) || ''|'' || count(*) from jsonb_array_elements_text(public.get_my_menu_shortcuts(%L, 6, array[%L, %L, %L, %L, %L]::uuid[]) -> ''favorites'') with ordinality u(v, n) left join %s m on m.column1 = u.v::uuid',
        v_a, i_new, i_hidden, i_b, v_unknown, i_opt, v_labels)]));
    perform pg_temp.expect('signed out: empty lists; anon has no grant',
      'ok {"usuals": [], "favorites": []}|ERR 42501 permission denied for function get_my_menu_shortcuts',
      pg_temp.as_(null, c_plain, array[format('select public.get_my_menu_shortcuts(%L)::text', v_a)])
        || '|' || pg_temp.anon_(array[format('select public.get_my_menu_shortcuts(%L)::text', v_a)]));
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. get_my_favorites.needs_choices --------------------------------------------------------------
  begin
    perform pg_temp.expect('required, min_select and an active default need choices; an inactive default, optional-only and no groups do not',
      'ok def=true,inact=false,min=true,opt=false,plain=false,req=true',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select string_agg(m.column2 || ''='' || f.needs_choices, '','' order by m.column2) from public.get_my_favorites(%L) f join %s m on m.column1 = f.menu_item_id',
        v_a, v_labels)]));
    perform pg_temp.expect('newest first', 'ok def,min,req,inact,opt,plain',
      pg_temp.as_(v_d1, c_plain, array[format(
        'select string_agg(m.column2, '','' order by f.n) from public.get_my_favorites(%L) with ordinality f(menu_item_id, favorited_at, needs_choices, n) join %s m on m.column1 = f.menu_item_id',
        v_a, v_labels)]));
    perform pg_temp.expect('own rows only (d2 has 2)', 'ok 2',
      pg_temp.as_(v_d2, c_plain, array[format('select count(*)::text from public.get_my_favorites(%L)', v_a)]));
    perform pg_temp.expect('signed out: nothing; anon has no grant', 'ok 0|ERR 42501 permission denied for function get_my_favorites',
      pg_temp.as_(null, c_plain, array[format('select count(*)::text from public.get_my_favorites(%L)', v_a)])
        || '|' || pg_temp.anon_(array[format('select count(*)::text from public.get_my_favorites(%L)', v_a)]));
  exception when others then
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. get_item_favorite_counts --------------------------------------------------------------------
  begin
    perform pg_temp.expect('a manager: counts, most first, then by name',
      'ok ZZ Default:2,ZZ Deleted:1,ZZ Inactive default:1,ZZ Min:1,ZZ Optional:1,ZZ Plain:1,ZZ Required:1',
      pg_temp.as_(v_mgr, c_plain, array[format(c_counts, v_a)]));
    perform pg_temp.expect('reports.view alone and menu.manage alone may read; the platform admin may',
      'ok 7|ok 7|ok 7',
      pg_temp.as_(v_rv, c_no_menu, array[format('select count(*)::text from public.get_item_favorite_counts(%L)', v_a)])
        || '|' || pg_temp.as_(v_mm, c_no_reports, array[format('select count(*)::text from public.get_item_favorite_counts(%L)', v_a)])
        || '|' || pg_temp.as_(v_pa, c_admin, array[format('select count(*)::text from public.get_item_favorite_counts(%L)', v_a)]));
    perform pg_temp.expect('a cook, an admin denied both, and a diner: 42501; anon has no grant',
      'ERR 42501 not authorized to read favorites for this branch|ERR 42501 not authorized to read favorites for this branch|'
        || 'ERR 42501 not authorized to read favorites for this branch|ERR 42501 permission denied for function get_item_favorite_counts',
      pg_temp.as_(v_cook, c_plain, array[format(c_counts, v_a)])
        || '|' || pg_temp.as_(v_none, c_no_both, array[format(c_counts, v_a)])
        || '|' || pg_temp.as_(v_d1, c_plain, array[format(c_counts, v_a)])
        || '|' || pg_temp.anon_(array[format(c_counts, v_a)]));
  exception when others then
    perform pg_temp.expect('section 6 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. Cascades ------------------------------------------------------------------------------------
  begin
    perform pg_temp.expect('deleting a dish removes its favorites', 'ok 0',
      pg_temp.try_sql(array[
        format('delete from public.menu_items where id = %L returning 1', i_del),
        format('select count(*)::text from public.customer_favorites where menu_item_id = %L', i_del)]));
    perform pg_temp.expect('deleting the account removes its favorites', 'ok 0',
      pg_temp.try_sql(array[
        format('delete from auth.users where id = %L returning 1', v_d2),
        format('select count(*)::text from public.customer_favorites where user_id = %L', v_d2)]));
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
