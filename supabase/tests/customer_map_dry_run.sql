-- Customer map (20261223100000_customer_map, docs/phase2/wave4-insights.md §7, §12.2).
-- A rolled-back dry run, not a migration. Run it ONCE on live in the same transaction as the
-- migration body, with the database under 500 MB:
--   begin; <the migration without its own "begin;" and "commit;"> <this file>
-- It always ends in an exception ('DRYRUN {"fail": n, "failed": [...], ...}'), so nothing persists;
-- then confirm with a read-only query that to_regprocedure('private.hex_axial(double precision,
-- double precision, double precision)') is null and role_capabilities has no 'customers.map'.
--
-- Pins: grants and function shape; hex_axial at the six points hex.test.ts also asserts; then, for
-- made-up diners around a demo 3333 store in February 2001 (before any real order), the totals,
-- cells, zones and ZIP codes, where each location comes from, the local-day edges of the window,
-- every filter, the zone list, the consent-only export, the audit rows, "too few", a store without
-- a location, and who is refused (manager export, cashier, anon, feature off). Last, the busiest
-- real demo branch: no group under 3, totals add up, no coordinates, each zone's list is its count.
--
-- The made-up diners live in empty copies of the five tables (schema cm_dry), and the three
-- functions read those copies until the last section puts their own bodies back: no trigger runs
-- and no order or customer row is written. (The CLI's role may not set session_replication_role.)
--
-- Writes (all rolled back): schema cm_dry, 5 role_capabilities rows, 2 audit_logs rows.

create function pg_temp.ck(p_acc jsonb, p_name text, p_ok boolean, p_got text default null) returns jsonb
language sql as $$
  select p_acc || jsonb_build_array(jsonb_build_object('n', p_name, 'ok', coalesce(p_ok, false), 'got', left(p_got, 400)));
$$;

-- The JWT a request would carry; null = no user.
create function pg_temp.as_(p_uid uuid, p_platform boolean default false) returns void
language sql as $$
  select set_config('request.jwt.claims',
                    case when p_uid is null then ''
                         else json_build_object('sub', p_uid, 'role', 'authenticated',
                                'app_metadata', json_build_object('is_platform_admin', p_platform))::text end, true),
         set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
$$;

-- One statement as database role p_role with the current JWT, always rolled back:
-- 'ok <value>' or 'ERR <sqlstate> <message>'.
create function pg_temp.try_(p_role text, p_sql text) returns text
language plpgsql as $$
declare
  v_last  text;
  v_msg   text;
  v_det   text;
  v_state text;
begin
  begin
    perform set_config('role', p_role, true);
    execute p_sql into v_last;
    raise exception using message = 'TRY_OK', detail = coalesce(v_last, '<null>');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'TRY_OK' then return 'ok ' || v_det; end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

-- get_customer_map / get_customer_zone calls over the made-up month, as text for try_.
create function pg_temp.map_(p_branch uuid, p_rest text default '') returns text
language sql as $$
  select format('select public.get_customer_map(%L, ''2001-02-01'', ''2001-02-28''%s)', p_branch, p_rest);
$$;
create function pg_temp.zone_(p_branch uuid, p_rest text) returns text
language sql as $$
  select format('select public.get_customer_zone(%L, ''2001-02-01'', ''2001-02-28'', 1, 0, ''all'', %s)', p_branch, p_rest);
$$;
create function pg_temp.j(p_txt text) returns jsonb
language sql as $$
  select case when left(p_txt, 3) = 'ok ' then substr(p_txt, 4)::jsonb else jsonb_build_object('error', p_txt) end;
$$;

do $dry$
declare
  c_demo    constant uuid := '33333333-3333-3333-3333-333333333333';
  c_keys    constant text[] := array['id','name','orders','spend','last_order_at','is_new','marketing_consent'];
  v_me      text := current_user;
  v_branch  uuid;
  v_busy    uuid;
  v_off     uuid;
  v_tz      text;
  v_lat0    double precision;
  v_lng0    double precision;
  v_owner   uuid;
  v_manager uuid;
  v_cashier uuid;
  v_far     integer[];
  v_defs    text[];
  v_def     text;
  v_res     jsonb;
  v_res2    jsonb;
  v_txt     text;
  v_n       integer;
  v_t       timestamptz;
  v_ms      numeric;
  z         jsonb;
  v_stats   jsonb := '{}';
  v_out     jsonb := '[]';
begin
  -- ------------------------------------------------------------------------------------------
  -- Catalog and hexagons
  -- ------------------------------------------------------------------------------------------
  begin
    select string_agg(role || ':' || capability, ' ' order by role, capability) into v_txt
      from public.role_capabilities where capability in ('customers.map', 'customers.export');
    v_out := pg_temp.ck(v_out, 'capabilities per role',
      v_txt = 'admin:customers.export admin:customers.map manager:customers.map owner:customers.export owner:customers.map', v_txt);

    select string_agg(p.proname || ' ' || r.rolname, ', ' order by p.proname, r.rolname) into v_txt
      from pg_proc p cross join pg_roles r
     where p.proname in ('hex_axial', 'customer_map_points', 'get_customer_map', 'get_customer_zone')
       and r.rolname in ('anon', 'authenticated')
       and has_function_privilege(r.oid, p.oid, 'EXECUTE');
    v_out := pg_temp.ck(v_out, 'execute grants',
      v_txt = 'get_customer_map authenticated, get_customer_zone authenticated', v_txt);
    select string_agg(p.proname || ' ' || p.prosecdef || ' ' || p.provolatile::text, ', ' order by p.proname) into v_txt
      from pg_proc p
     where p.proname in ('hex_axial', 'customer_map_points', 'get_customer_map', 'get_customer_zone')
       and p.proconfig::text like '%search_path%';
    v_out := pg_temp.ck(v_out, 'definer, volatility, search_path',
      v_txt = 'customer_map_points false s, get_customer_map true s, get_customer_zone true v, hex_axial false i', v_txt);

    select string_agg(array_to_string(private.hex_axial(x, y, s), ','), ' ' order by i) into v_txt
      from (values (1, 0.2, 0.1, 0.35), (2, 1.3, -0.9, 0.35), (3, -3.1, -3.8, 0.35), (4, 5.15, 2.9, 0.35),
                   (5, -1.5, -0.5, 1.4), (6, 4.85, -5.25, 1.4)) f(i, x, y, s);
    v_out := pg_temp.ck(v_out, 'hex_axial equals hex.ts at six points', v_txt = '0,0 3,-2 -2,-7 6,5 -1,0 3,-2', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'catalog section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- People and made-up diners
  -- ------------------------------------------------------------------------------------------
  begin
    select b.id, b.timezone, b.geo_lat, b.geo_lng into v_branch, v_tz, v_lat0, v_lng0
      from public.branches b
     where b.restaurant_id = c_demo and b.geo_lat is not null and private.branch_feature_on(b.id, 'customer_map')
     order by (select count(*) from public.orders o where o.branch_id = b.id), b.id limit 1;
    select b.id into v_busy
      from public.branches b
     where b.restaurant_id = c_demo and b.geo_lat is not null and private.branch_feature_on(b.id, 'customer_map')
     order by (select count(*) from public.orders o where o.branch_id = b.id) desc, b.id limit 1;
    select sm.user_id into v_owner from public.staff_members sm
     where sm.restaurant_id = c_demo and sm.status = 'active' and sm.role = 'owner' and sm.user_id is not null limit 1;
    select sm.user_id into v_manager from public.staff_members sm
     where sm.restaurant_id = c_demo and sm.status = 'active' and sm.role = 'manager' and sm.branch_id is null limit 1;
    select sm.user_id into v_cashier from public.staff_members sm
     where sm.restaurant_id = c_demo and sm.status = 'active' and sm.role = 'cashier' and sm.branch_id is null limit 1;
    select b.id into v_off
      from public.branches b join public.restaurants r on r.id = b.restaurant_id
     where r.id <> c_demo and not private.branch_feature_on(b.id, 'customer_map')
       and r.owner_user_id is distinct from v_owner
       and not exists (select 1 from public.staff_members sm where sm.restaurant_id = r.id and sm.user_id = v_owner)
     order by b.id limit 1;
    v_out := pg_temp.ck(v_out, 'fixtures: branch, other branch, owner, manager, cashier',
      num_nulls(v_branch, v_busy, v_off, v_owner, v_manager, v_cashier) = 0,
      concat_ws(' ', v_branch, v_busy, v_off, v_owner is not null, v_manager is not null, v_cashier is not null));

    create schema cm_dry;
    foreach v_txt in array array['branches', 'orders', 'deliveries', 'customers', 'customer_addresses'] loop
      execute format('create table cm_dry.%I (like public.%I including defaults including generated)', v_txt, v_txt);
    end loop;
    select array_agg(pg_get_functiondef(p.oid)) into v_defs
      from pg_proc p where p.proname in ('customer_map_points', 'get_customer_map', 'get_customer_zone');
    foreach v_def in array v_defs loop
      execute regexp_replace(v_def, 'public\.(branches|orders|deliveries|customers|customer_addresses)\M', 'cm_dry.\1', 'g');
    end loop;
    insert into cm_dry.branches (id, restaurant_id, slug, name, timezone, geo_location)
    select b.id, b.restaurant_id, b.slug, b.name, b.timezone, b.geo_location from public.branches b where b.id = v_branch;

    create temp table t_c (k text primary key, id uuid default gen_random_uuid(), x float8, y float8) on commit drop;
    insert into t_c (k, x, y) values
      ('ann', 0.05, 0.05), ('walk', 0.10, 0), ('cam', 0, 0.10), ('dee', -0.05, -0.05),
      ('eve', 1.10, 0.10), ('fay', 1.12, 0.12),
      ('far1', 0, 200), ('far2', 0, 200), ('far3', 0, 200),
      ('zero', null, null), ('dine', null, null), ('cancelled', 0, 0), ('late', 0, 0);

    insert into cm_dry.customers (id, branch_id, restaurant_id, full_name, phone, email, marketing_consent)
    select c.id, v_branch, c_demo, case c.k when 'walk' then 'Walk-in' else initcap(c.k) end,
           '+1999555' || lpad(row_number() over (order by c.k)::text, 4, '0'),
           case c.k when 'walk' then 'c19995550000@customer.favornoms.local' else c.k || '@example.com' end,
           c.k in ('ann', 'walk', 'far1')
      from t_c c;

    -- ll(x, y): the point's coordinates, by the inverse of the projection in the migration.
    insert into cm_dry.orders (order_number, branch_id, customer_id, channel, status, subtotal, discount_amount,
                               total, created_at, delivery_address)
    select 'CMDRY-' || o.i, v_branch, c.id, o.ch::order_channel, o.st::order_status, o.sub, o.disc, o.sub - o.disc,
           o.at at time zone v_tz, o.addr
      from (values
        ( 1, 'ann',  'delivery', 'completed', 20, 5, timestamp '2001-02-10 12:00',
             jsonb_build_object('line1', 'x', 'postal_code', '90012', 'lat', v_lat0 + 1, 'lng', v_lng0)),
        ( 2, 'ann',  'pickup',   'completed', 10, 0, '2001-02-12 12:00', null),
        ( 3, 'ann',  'pickup',   'completed', 99, 0, '2001-01-31 23:59', null),
        ( 4, 'walk', 'delivery', 'completed', 30, 0, '2001-02-01 00:00',
             jsonb_build_object('line1', 'x', 'postal_code', '90012-1234', 'lat', v_lat0,
                                'lng', v_lng0 + 0.10 / (111.320 * cos(radians(v_lat0))))),
        ( 5, 'cam',  'delivery', 'pending',   12, 0, '2001-02-11 12:00',
             jsonb_build_object('line1', 'x', 'postal_code', ' 90012 ', 'lat', '34.1', 'lng', '-118.2')),
        ( 6, 'dee',  'pickup',   'completed',  8, 0, '2001-02-28 23:59', null),
        ( 7, 'eve',  'delivery', 'completed', 40, 0, '2001-02-11 12:00', '{"line1":"x","postal_code":"90013"}'),
        ( 8, 'fay',  'delivery', 'completed',  5, 0, '2001-02-11 12:00', '{"line1":"x","postal_code":"90013"}'),
        ( 9, 'far1', 'pickup',   'completed',  1, 0, '2001-02-11 12:00', null),
        (10, 'far2', 'delivery', 'completed',  1, 0, '2001-02-11 12:00',
             jsonb_build_object('line1', 'x', 'lat', v_lat0 + 200 / 110.574, 'lng', v_lng0)),
        (11, 'far3', 'delivery', 'completed',  1, 0, '2001-02-11 12:00',
             jsonb_build_object('line1', 'x', 'lat', v_lat0 + 200 / 110.574, 'lng', v_lng0)),
        (12, 'zero', 'delivery', 'completed',  1, 0, '2001-02-11 12:00', '{"line1":"x","lat":0,"lng":0}'),
        (13, 'dine', 'dine_in',  'completed',  1, 0, '2001-02-11 12:00', null),
        (14, 'cancelled', 'pickup', 'cancelled', 50, 0, '2001-02-11 12:00', null),
        (15, 'late', 'pickup',   'completed', 50, 0, '2001-03-01 00:00', null)
      ) o(i, k, ch, st, sub, disc, at, addr)
      join t_c c on c.k = o.k;

    insert into cm_dry.deliveries (order_id, branch_id, dropoff_lat, dropoff_lng)
    select o.id, v_branch, v_lat0 + c.y / 110.574, v_lng0 + c.x / (111.320 * cos(radians(v_lat0)))
      from t_c c join cm_dry.orders o on o.customer_id = c.id and o.channel = 'delivery'
     where c.k in ('ann', 'eve', 'fay');

    -- cam's default address beats a newer one 200 km away.
    insert into cm_dry.customer_addresses (customer_id, address_line1, postal_code, is_default, created_at, geo_location)
    select c.id, 'x', a.zip, a.def, a.at,
           extensions.st_setsrid(extensions.st_makepoint(v_lng0 + c.x / (111.320 * cos(radians(v_lat0))),
                                                         v_lat0 + (c.y + a.dy) / 110.574), 4326)::extensions.geography
      from (values ('cam', '90099', true, 0, timestamptz '2001-01-01'), ('cam', '90098', false, 200, '2001-01-02'),
                   ('dee', '90012', false, 0, '2001-01-01'), ('far1', null, false, 0, '2001-01-01')) a(k, zip, def, dy, at)
      join t_c c on c.k = a.k;

    v_out := pg_temp.ck(v_out, 'fixtures: rows written, the functions read them',
      array_length(v_defs, 1) = 3 and (select count(*) from cm_dry.orders) = 15);
  exception when others then
    v_out := pg_temp.ck(v_out, 'fixtures section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The map
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_owner);
    v_res := pg_temp.j(pg_temp.try_('authenticated', pg_temp.map_(v_branch)));
    v_out := pg_temp.ck(v_out, 'map: header', v_res @> jsonb_build_object('enabled', true, 'from', '2001-02-01',
      'to', '2001-02-28', 'timezone', v_tz, 'fine_km', 0.35, 'zone_km', 1.4, 'min_group', 3), left(v_res::text, 300));
    v_out := pg_temp.ck(v_out, 'map: totals (day edges, cancelled, (0,0), text coordinates)', v_res -> 'totals'
      = '{"customers": 11, "located": 9, "no_location": 2, "far": 3, "hidden": 2}', coalesce(v_res ->> 'totals', v_res::text));
    v_out := pg_temp.ck(v_out, 'map: cells', v_res -> 'cells' = '[{"q": 0, "r": 0, "n": 4}]', v_res ->> 'cells');
    v_out := pg_temp.ck(v_out, 'map: zones', v_res -> 'zones' = '[{"q": 0, "r": 0, "n": 6, "orders": 7, "spend": 120}]', v_res ->> 'zones');
    v_out := pg_temp.ck(v_out, 'map: ZIP codes, 90013 with two people left out',
      v_res -> 'zips' = '[{"zip": "90012", "n": 4, "orders": 5, "spend": 75}]', v_res ->> 'zips');
    v_out := pg_temp.ck(v_out, 'map: only the origin has coordinates',
      not jsonb_path_exists(v_res - 'origin', '$.**.lat') and not jsonb_path_exists(v_res - 'origin', '$.**.lng')
      and v_res #> '{origin,lat}' = to_jsonb(v_lat0) and v_res #> '{origin,lng}' = to_jsonb(v_lng0));

    select string_agg(coalesce(pg_temp.j(pg_temp.try_('authenticated', pg_temp.map_(v_branch, f.rest))) #>> '{totals,customers}', 'null'),
                      ' ' order by f.i) into v_txt
      from (values (1, ', 0'), (2, ', 2'), (3, ', 1000'), (4, ', 1, 25'), (5, ', 1, 0, ''returning'''),
                   (6, ', 1, 0, ''new'''), (7, ', null, null, null')) f(i, rest);
    v_out := pg_temp.ck(v_out, 'map: filters (orders 0, 2, 1000; spend 25; returning; new; nulls)',
      v_txt = '11 1 0 3 1 10 11', v_txt);

    select string_agg(pg_temp.try_('authenticated', q), ' | ' order by i) into v_txt
      from (values
        (1, format('select public.get_customer_map(%L, null, ''2001-02-28'')', v_branch)),
        (2, format('select public.get_customer_map(%L, ''2001-01-01'', ''2002-01-03'')', v_branch)),
        (3, pg_temp.map_(v_branch, ', 1, 0, ''vip'''))) f(i, q);
    v_out := pg_temp.ck(v_out, 'map: refused arguments',
      v_txt = 'ERR P0001 range_required | ERR P0001 range_too_wide | ERR P0001 bad_segment', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'map section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The people of a zone, the export, the audit
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_manager);
    perform set_config('role', 'authenticated', true);
    v_res := public.get_customer_zone(v_branch, '2001-02-01', '2001-02-28', 0, -5, 'all', 0, 0);
    perform set_config('role', v_me, true);
    select string_agg(coalesce(c ->> 'name', '-'), ' ' order by o) into v_txt
      from jsonb_array_elements(v_res -> 'customers') with ordinality e(c, o);
    v_out := pg_temp.ck(v_out, 'zone: a manager sees its six people, highest spend first, no placeholder name',
      v_res ->> 'count' = '6' and v_txt = 'Eve - Ann Cam Dee Fay', v_txt);
    v_out := pg_temp.ck(v_out, 'zone: a view has no phone, email or coordinates', not exists (
      select 1 from jsonb_array_elements(v_res -> 'customers') c, jsonb_object_keys(c) k where k <> all (c_keys)));
    v_out := pg_temp.ck(v_out, 'zone: is_new is false only for the regular', (
      select string_agg(c ->> 'name', ' ') from jsonb_array_elements(v_res -> 'customers') c where c ->> 'is_new' = 'false') = 'Ann');
    select to_jsonb(a) into v_res2 from public.audit_logs a
     where a.branch_id = v_branch and a.action = 'customer_zone_view' and a.actor_id = v_manager and a.created_at = now();
    v_out := pg_temp.ck(v_out, 'zone: the view is logged', v_res2 @> jsonb_build_object(
      'restaurant_id', c_demo, 'actor_type', 'staff', 'entity_type', 'branch', 'entity_id', v_branch)
      and v_res2 -> 'metadata' = '{"zone": {"q": 0, "r": 0}, "from": "2001-02-01", "to": "2001-02-28", "min_orders": 1,
                                   "min_spend": 0, "segment": "all", "rows": 6}', v_res2 ->> 'metadata');

    v_txt := pg_temp.try_('authenticated', pg_temp.zone_(v_branch, '0, 0, null, true'));
    v_out := pg_temp.ck(v_out, 'export: a manager is refused', v_txt = 'ERR 42501 not_authorized', v_txt);

    perform pg_temp.as_(v_owner);
    perform set_config('role', 'authenticated', true);
    v_res := public.get_customer_zone(v_branch, '2001-02-01', '2001-02-28', 1, 0, 'all', p_zip => '90012', p_export => true);
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'export: only people who agreed, with phone and a real email',
      jsonb_array_length(v_res -> 'customers') = 2
      and (v_res #> '{customers,0}') @> '{"name": null, "email": null, "spend": 30, "marketing_consent": true}'
      and (v_res #> '{customers,1}') @> '{"name": "Ann", "email": "ann@example.com", "spend": 25, "orders": 2, "marketing_consent": true}'
      and not exists (select 1 from jsonb_array_elements(v_res -> 'customers') c where c ->> 'phone' not like '+1999555%'
                                                                                    or c ->> 'phone' is null), v_res::text);
    select a.metadata into v_res2 from public.audit_logs a
     where a.branch_id = v_branch and a.action = 'customer_zone_export' and a.actor_id = v_owner and a.created_at = now();
    v_out := pg_temp.ck(v_out, 'export: logged with its ZIP code and row count',
      v_res2 @> '{"zip": "90012", "rows": 2}' and not v_res2 ? 'zone', v_res2::text);

    v_far := private.hex_axial(0, 200, 1.4);
    select string_agg(pg_temp.try_('authenticated', pg_temp.zone_(v_branch, r)), ' | ' order by i) into v_txt
      from (values (1, 'null, null, ''90013'''), (2, '1, 0'), (3, format('%s, %s', v_far[1], v_far[2])),
                   (4, 'null, null, ''90013'', true')) f(i, r);
    v_out := pg_temp.ck(v_out, 'zone: too few (two people, nobody, three but 200 km away, export)',
      v_txt = 'ERR P0001 too_few | ERR P0001 too_few | ERR P0001 too_few | ERR P0001 too_few', v_txt);
    select string_agg(pg_temp.try_('authenticated', pg_temp.zone_(v_branch, r)), ' | ' order by i) into v_txt
      from (values (1, 'null, null, null'), (2, '0, null'), (3, '0, 0, ''90012'''), (4, '0, null, ''90012''')) f(i, r);
    v_out := pg_temp.ck(v_out, 'zone: exactly one of a zone or a ZIP code',
      v_txt = 'ERR P0001 bad_zone | ERR P0001 bad_zone | ERR P0001 bad_zone | ERR P0001 bad_zone', v_txt);
  exception when others then
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'zone section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Who is refused, the feature off, a store without a location
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_cashier);
    v_txt := pg_temp.try_('authenticated', pg_temp.map_(v_branch)) || ' | '
          || pg_temp.try_('authenticated', pg_temp.zone_(v_branch, '0, 0'));
    v_out := pg_temp.ck(v_out, 'a cashier is refused', v_txt = 'ERR 42501 not_authorized | ERR 42501 not_authorized', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', pg_temp.map_(v_off)) || ' | '
          || pg_temp.try_('authenticated', pg_temp.zone_(v_off, '0, 0'));
    v_out := pg_temp.ck(v_out, 'another restaurant''s owner is refused',
      v_txt = 'ERR 42501 not_authorized | ERR 42501 not_authorized', v_txt);
    perform pg_temp.as_(null);
    v_txt := pg_temp.try_('anon', pg_temp.map_(v_branch)) || ' | ' || pg_temp.try_('anon', pg_temp.zone_(v_branch, '0, 0'));
    v_out := pg_temp.ck(v_out, 'anon cannot call either', v_txt = 'ERR 42501 permission denied for function get_customer_map'
      || ' | ERR 42501 permission denied for function get_customer_zone', v_txt);

    perform pg_temp.as_(gen_random_uuid(), true);
    v_txt := pg_temp.try_('authenticated', pg_temp.map_(v_off)) || ' | '
          || pg_temp.try_('authenticated', pg_temp.zone_(v_off, '0, 0'));
    v_out := pg_temp.ck(v_out, 'feature off, even for a platform admin',
      v_txt = 'ok {"enabled": false} | ERR P0001 feature_off', v_txt);

    update cm_dry.branches set geo_location = null;
    perform pg_temp.as_(v_owner);
    v_res := pg_temp.j(pg_temp.try_('authenticated', pg_temp.map_(v_branch)));
    v_txt := (v_res ->> 'cells') || ' ' || (v_res ->> 'zones') || ' ' || coalesce(v_res ->> 'origin', 'null') || ' '
          || (v_res #>> '{zips,0,n}') || ' ' || (v_res ->> 'totals') || ' '
          || pg_temp.try_('authenticated', pg_temp.zone_(v_branch, '0, 0')) || ' '
          || (pg_temp.j(pg_temp.try_('authenticated', pg_temp.zone_(v_branch, 'null, null, ''90012'''))) ->> 'count');
    v_out := pg_temp.ck(v_out, 'a store without a location: ZIP codes only', v_txt
      = '[] [] null 4 {"far": 0, "hidden": 0, "located": 9, "customers": 11, "no_location": 2} ERR P0001 no_origin 4', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'refusals section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The busiest real demo branch, last 366 days, with the functions as the migration wrote them
  -- ------------------------------------------------------------------------------------------
  begin
    foreach v_def in array v_defs loop execute v_def; end loop;
    perform pg_temp.as_(v_owner);
    v_t := clock_timestamp();
    v_res := pg_temp.j(pg_temp.try_('authenticated', format('select public.get_customer_map(%L, %L, %L)',
                                                            v_busy, current_date - 366, current_date)));
    v_ms := round(extract(epoch from clock_timestamp() - v_t) * 1000, 1);
    v_out := pg_temp.ck(v_out, 'demo: enabled, totals add up',
      (v_res ->> 'enabled')::boolean
      and (v_res #>> '{totals,located}')::int + (v_res #>> '{totals,no_location}')::int = (v_res #>> '{totals,customers}')::int,
      coalesce(v_res ->> 'totals', v_res::text));
    v_out := pg_temp.ck(v_out, 'demo: no group under 3', not exists (
      select 1 from jsonb_array_elements((v_res -> 'cells') || (v_res -> 'zones') || (v_res -> 'zips')) g where (g ->> 'n')::int < 3));
    v_out := pg_temp.ck(v_out, 'demo: only the origin has coordinates',
      not jsonb_path_exists(v_res - 'origin', '$.**.lat') and not jsonb_path_exists(v_res - 'origin', '$.**.lng'));
    v_n := 0;
    for z in select * from jsonb_array_elements((v_res -> 'zones') || (v_res -> 'zips')) loop
      v_res2 := pg_temp.j(pg_temp.try_('authenticated', format(
        'select public.get_customer_zone(%L, %L, %L, 1, 0, ''all'', %L, %L, %L)',
        v_busy, current_date - 366, current_date, z ->> 'q', z ->> 'r', z ->> 'zip')));
      if (v_res2 ->> 'count') is distinct from (z ->> 'n') then v_n := v_n + 1; end if;
    end loop;
    v_out := pg_temp.ck(v_out, 'demo: every zone and ZIP list matches its count', v_n = 0, v_n::text);
    v_stats := jsonb_build_object('ms', v_ms, 'totals', v_res -> 'totals', 'cells', jsonb_array_length(v_res -> 'cells'),
      'zones', jsonb_array_length(v_res -> 'zones'), 'zips', jsonb_array_length(v_res -> 'zips'));
  exception when others then
    v_out := pg_temp.ck(v_out, 'demo section', false, sqlerrm);
  end;

  perform pg_temp.as_(null);
  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'pass', count(*) filter (where (x ->> 'ok')::boolean),
      'fail', count(*) filter (where not (x ->> 'ok')::boolean),
      'failed', coalesce(jsonb_agg(x - 'ok' order by o) filter (where not (x ->> 'ok')::boolean), '[]'),
      'passed', coalesce(jsonb_agg(x ->> 'n' order by o) filter (where (x ->> 'ok')::boolean), '[]'),
      'demo', v_stats, 'role', current_user)
      from jsonb_array_elements(v_out) with ordinality as e(x, o));
end $dry$;
