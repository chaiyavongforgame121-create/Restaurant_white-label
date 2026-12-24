-- Customer map (docs/phase2/wave4-insights.md §7, owner decision Q19). Additive and idempotent: no
-- table, no trigger, no change to an existing function.
--
-- WHY: an owner wants to see where the diners live, to choose where to advertise or deliver.
--
-- THE RULES (Q19):
--  - A diner's coordinates never leave the database. The browser gets hexagon indexes on a flat
--    plane around the store, and counts. Only the store's own location is sent.
--  - Nothing is returned for a cell, zone or ZIP code with fewer than 3 customers.
--  - A list of people exists only for a zone of about 5 km² or a ZIP code. Every list view and
--    every export writes an audit_logs row (customer_zone_view, customer_zone_export).
--  - An export holds only customers who agreed to marketing.
--  - customers.map: owner, admin, manager. customers.export: owner, admin.
--  - Works only where private.branch_feature_on(branch, 'customer_map'). Nothing here grants the
--    key: 20261217100100 did, for 3333 only.
--
-- Orders follow the report RPCs: branch-local dates, inclusive end, cancelled orders left out.
-- apps/admin/src/app/b/[branchId]/customer-map/_lib/hex.ts repeats the hexagon math; the two are
-- held together by the six points both hex.test.ts and the dry run assert.
--
-- Needs 20261217100000 (branch_feature_on).
-- Dry run: supabase/tests/customer_map_dry_run.sql (once on live, rolled back).
--
-- Rollback: drop functions public.get_customer_zone, public.get_customer_map,
-- private.customer_map_points, private.hex_axial; delete from public.role_capabilities
-- where capability in ('customers.map', 'customers.export').

begin;

set local lock_timeout = '5s';

insert into public.role_capabilities (role, capability) values
  ('owner', 'customers.map'), ('admin', 'customers.map'), ('manager', 'customers.map'),
  ('owner', 'customers.export'), ('admin', 'customers.export')
on conflict do nothing;

-- ---------------------------------------------------------------------------------------------
-- 1. The pointy-top hexagon (axial q, r) that holds a point given in km from the store.
-- ---------------------------------------------------------------------------------------------
create or replace function private.hex_axial(p_x double precision, p_y double precision, p_size double precision)
returns integer[]
language plpgsql
immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  q  double precision := (sqrt(3.0) / 3 * p_x - p_y / 3) / p_size;
  r  double precision := (2.0 / 3 * p_y) / p_size;
  s  double precision := -q - r;
  rq double precision := round(q);
  rr double precision := round(r);
  rs double precision := round(s);
begin
  if abs(rq - q) > abs(rr - r) and abs(rq - q) > abs(rs - s) then
    rq := -rr - rs;
  elsif abs(rr - r) > abs(rs - s) then
    rr := -rq - rs;
  end if;
  return array[rq::integer, rr::integer];
end $$;

-- ---------------------------------------------------------------------------------------------
-- 2. One row per customer who ordered in the window, with where they live when it is known.
--    Raw coordinates: only the two functions below may read this.
-- ---------------------------------------------------------------------------------------------
create or replace function private.customer_map_points(
  p_branch uuid, p_from date, p_to date, p_min_orders integer, p_min_spend numeric, p_segment text)
returns table (customer_id uuid, orders integer, spend numeric, last_order_at timestamptz, is_new boolean,
               lat double precision, lng double precision, zip text)
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  with bounds as (
    select p_from::timestamp at time zone z.tz as t0, (p_to + 1)::timestamp at time zone z.tz as t1
      from (select coalesce(nullif(b.timezone, ''), 'UTC') as tz from public.branches b where b.id = p_branch) z
  ),
  win as (
    select o.id, o.customer_id, o.channel, o.created_at, o.delivery_address,
           o.subtotal - o.discount_amount as net
      from public.orders o
     where o.branch_id = p_branch
       and o.created_at >= (select t0 from bounds) and o.created_at < (select t1 from bounds)
       and o.status <> 'cancelled'
       and o.customer_id is not null
  ),
  agg as (
    select w.customer_id, count(*)::integer as orders, round(sum(w.net), 2) as spend,
           max(w.created_at) as last_order_at
      from win w
     group by w.customer_id
    having count(*) >= greatest(p_min_orders, 1)
       and (coalesce(p_min_spend, 0) <= 0 or sum(w.net) >= p_min_spend)
  ),
  seg as (
    select a.*, not exists (
             select 1 from public.orders o
              where o.customer_id = a.customer_id and o.branch_id = p_branch
                and o.status <> 'cancelled' and o.created_at < (select t0 from bounds)) as is_new
      from agg a
  ),
  last_delivery as (
    select distinct on (w.customer_id) w.customer_id, w.delivery_address as addr, d.dropoff_lat, d.dropoff_lng
      from win w
      left join public.deliveries d on d.order_id = w.id
     where w.channel = 'delivery'
     order by w.customer_id, w.created_at desc, w.id
  )
  select s.customer_id, s.orders, s.spend, s.last_order_at, s.is_new, pt.lat, pt.lng,
         coalesce(substring(btrim(ld.addr ->> 'postal_code') from '^\d{5}'), pt.zip)
    from seg s
    left join last_delivery ld on ld.customer_id = s.customer_id
    -- The first usable pair: the rider's drop-off point, the order's address, a saved address.
    left join lateral (
      select c.lat, c.lng, c.zip
        from (
          select 1 as pref, ld.dropoff_lat as lat, ld.dropoff_lng as lng, null::text as zip,
                 null::boolean as is_default, null::timestamptz as created_at
          union all
          select 2, case when jsonb_typeof(ld.addr -> 'lat') = 'number' then (ld.addr ->> 'lat')::double precision end,
                 case when jsonb_typeof(ld.addr -> 'lng') = 'number' then (ld.addr ->> 'lng')::double precision end,
                 null, null, null
          union all
          select 3, ca.lat, ca.lng, substring(btrim(ca.postal_code) from '^\d{5}'), ca.is_default, ca.created_at
            from public.customer_addresses ca
           where ca.customer_id = s.customer_id
        ) c
       where c.lat between -90 and 90 and c.lng between -180 and 180
         and not (c.lat = 0 and c.lng = 0)
       order by c.pref, c.is_default desc, c.created_at desc
       limit 1
    ) pt on true
   where case p_segment when 'new' then s.is_new when 'returning' then not s.is_new else true end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. The map: counts only.
-- ---------------------------------------------------------------------------------------------
create or replace function public.get_customer_map(
  p_branch_id uuid, p_from date, p_to date, p_min_orders integer default 1, p_min_spend numeric default 0,
  p_segment text default 'all')
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  c_fine_km   constant double precision := 0.35;
  c_zone_km   constant double precision := 1.4;
  c_far_km    constant double precision := 80;
  c_min_group constant integer := 3;
  v_segment   text := coalesce(p_segment, 'all');
  v_tz        text;
  v_lat0      double precision;
  v_lng0      double precision;
  v_result    jsonb;
begin
  if not (private.user_is_platform_admin()
          or private.staff_has_capability(p_branch_id, 'customers.map')) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not private.branch_feature_on(p_branch_id, 'customer_map') then
    return jsonb_build_object('enabled', false);
  end if;
  if p_from is null or p_to is null then raise exception 'range_required'; end if;
  if p_to - p_from > 366 then raise exception 'range_too_wide'; end if;
  if v_segment not in ('all', 'new', 'returning') then raise exception 'bad_segment'; end if;

  select coalesce(nullif(b.timezone, ''), 'UTC'), b.geo_lat, b.geo_lng
    into v_tz, v_lat0, v_lng0
    from public.branches b where b.id = p_branch_id;

  -- x and y are null without a store location or a customer location, so near leaves those out.
  with pts as materialized (
    select p.orders, p.spend, p.zip, p.lat is not null as located,
           (p.lng - v_lng0) * 111.320 * cos(radians(v_lat0)) as x,
           (p.lat - v_lat0) * 110.574 as y
      from private.customer_map_points(p_branch_id, p_from, p_to,
             least(greatest(coalesce(p_min_orders, 1), 1), 100), p_min_spend, v_segment) p
  ),
  near as (
    select t.orders, t.spend, private.hex_axial(t.x, t.y, c_fine_km) as fine,
           private.hex_axial(t.x, t.y, c_zone_km) as zone
      from pts t
     where sqrt(t.x * t.x + t.y * t.y) <= c_far_km
  ),
  cells as (
    select n.fine[1] as q, n.fine[2] as r, count(*) as n from near n group by n.fine
  ),
  zones as (
    select n.zone[1] as q, n.zone[2] as r, count(*) as n, sum(n.orders) as orders, sum(n.spend) as spend
      from near n
     group by n.zone
    having count(*) >= c_min_group
     order by count(*) desc, sum(n.spend) desc, 1, 2
     limit 50
  ),
  zips as (
    select t.zip, count(*) as n, sum(t.orders) as orders, sum(t.spend) as spend
      from pts t
     where t.zip is not null
     group by t.zip
    having count(*) >= c_min_group
     order by count(*) desc, sum(t.spend) desc, t.zip
     limit 10
  )
  select jsonb_build_object(
    'enabled', true, 'from', p_from, 'to', p_to, 'timezone', v_tz,
    'origin', case when v_lat0 is not null and v_lng0 is not null
                   then jsonb_build_object('lat', v_lat0, 'lng', v_lng0) end,
    'fine_km', c_fine_km, 'zone_km', c_zone_km, 'min_group', c_min_group,
    'totals', (
      select jsonb_build_object(
        'customers', count(*),
        'located', count(*) filter (where t.located),
        'no_location', count(*) filter (where not t.located),
        'far', count(*) filter (where sqrt(t.x * t.x + t.y * t.y) > c_far_km),
        'hidden', (select coalesce(sum(c.n), 0) from cells c where c.n < c_min_group))
        from pts t),
    'cells', coalesce((select jsonb_agg(jsonb_build_object('q', c.q, 'r', c.r, 'n', c.n) order by c.q, c.r)
                         from cells c where c.n >= c_min_group), '[]'::jsonb),
    'zones', coalesce((select jsonb_agg(jsonb_build_object('q', z.q, 'r', z.r, 'n', z.n, 'orders', z.orders,
                                                           'spend', z.spend) order by z.n desc, z.spend desc, z.q, z.r)
                         from zones z), '[]'::jsonb),
    'zips', coalesce((select jsonb_agg(jsonb_build_object('zip', z.zip, 'n', z.n, 'orders', z.orders,
                                                          'spend', z.spend) order by z.n desc, z.spend desc, z.zip)
                        from zips z), '[]'::jsonb))
    into v_result;
  return v_result;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. The people of one zone or ZIP code. Volatile: it writes the audit row.
-- ---------------------------------------------------------------------------------------------
create or replace function public.get_customer_zone(
  p_branch_id uuid, p_from date, p_to date, p_min_orders integer, p_min_spend numeric, p_segment text,
  p_zone_q integer default null, p_zone_r integer default null, p_zip text default null,
  p_export boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  c_zone_km    constant double precision := 1.4;
  c_far_km     constant double precision := 80;
  c_min_group  constant integer := 3;
  v_segment    text := coalesce(p_segment, 'all');
  v_export     boolean := coalesce(p_export, false);
  v_min_orders integer := least(greatest(coalesce(p_min_orders, 1), 1), 100);
  v_restaurant uuid;
  v_lat0       double precision;
  v_lng0       double precision;
  v_count      integer;
  v_rows       jsonb;
begin
  if not (private.user_is_platform_admin()
          or private.staff_has_capability(p_branch_id, 'customers.map')) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not private.branch_feature_on(p_branch_id, 'customer_map') then raise exception 'feature_off'; end if;
  if p_from is null or p_to is null then raise exception 'range_required'; end if;
  if p_to - p_from > 366 then raise exception 'range_too_wide'; end if;
  if v_segment not in ('all', 'new', 'returning') then raise exception 'bad_segment'; end if;

  -- Both halves of a zone or a ZIP code, never both kinds.
  if (p_zone_q is null) <> (p_zone_r is null) or (p_zone_q is null) = (p_zip is null) then
    raise exception 'bad_zone';
  end if;
  if v_export and not (private.user_is_platform_admin()
                       or private.staff_has_capability(p_branch_id, 'customers.export')) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  select b.restaurant_id, b.geo_lat, b.geo_lng
    into v_restaurant, v_lat0, v_lng0
    from public.branches b where b.id = p_branch_id;
  if p_zip is null and (v_lat0 is null or v_lng0 is null) then raise exception 'no_origin'; end if;

  with pts as (
    select p.*, (p.lng - v_lng0) * 111.320 * cos(radians(v_lat0)) as x, (p.lat - v_lat0) * 110.574 as y
      from private.customer_map_points(p_branch_id, p_from, p_to, v_min_orders, p_min_spend, v_segment) p
  ),
  members as materialized (
    select t.*
      from pts t
     where case when p_zip is not null then t.zip = p_zip
                else sqrt(t.x * t.x + t.y * t.y) <= c_far_km
                     and private.hex_axial(t.x, t.y, c_zone_km) = array[p_zone_q, p_zone_r] end
  ),
  picked as (
    select m.spend, m.last_order_at, m.customer_id,
           jsonb_build_object(
             'id', m.customer_id,
             'name', case when private.is_placeholder_customer_name(c.full_name) then null else c.full_name end,
             'orders', m.orders, 'spend', m.spend, 'last_order_at', m.last_order_at, 'is_new', m.is_new,
             'marketing_consent', c.marketing_consent)
           || case when v_export then jsonb_build_object(
                'phone', nullif(c.phone, '+10000000000'),
                'email', case when private.is_synthetic_email(c.email) then null else c.email end)
              else '{}'::jsonb end as j
      from members m
      join public.customers c on c.id = m.customer_id
     where not v_export or c.marketing_consent
     order by m.spend desc, m.last_order_at desc, m.customer_id
     limit case when v_export then 2000 else 200 end
  )
  select (select count(*) from members),
         coalesce((select jsonb_agg(k.j order by k.spend desc, k.last_order_at desc, k.customer_id) from picked k),
                  '[]'::jsonb)
    into v_count, v_rows;

  if v_count < c_min_group then raise exception 'too_few'; end if;

  insert into public.audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
  values (v_restaurant, p_branch_id, auth.uid(), 'staff',
          case when v_export then 'customer_zone_export' else 'customer_zone_view' end,
          'branch', p_branch_id,
          case when p_zip is null
               then jsonb_build_object('zone', jsonb_build_object('q', p_zone_q, 'r', p_zone_r))
               else jsonb_build_object('zip', p_zip) end
          || jsonb_build_object('from', p_from, 'to', p_to, 'min_orders', v_min_orders,
                                'min_spend', greatest(coalesce(p_min_spend, 0), 0), 'segment', v_segment,
                                'rows', jsonb_array_length(v_rows)));

  return jsonb_build_object('count', v_count, 'customers', v_rows);
end $$;

revoke all on function private.hex_axial(double precision, double precision, double precision),
  private.customer_map_points(uuid, date, date, integer, numeric, text) from public, anon, authenticated;
revoke all on function public.get_customer_map(uuid, date, date, integer, numeric, text),
  public.get_customer_zone(uuid, date, date, integer, numeric, text, integer, integer, text, boolean)
  from public, anon;
grant execute on function public.get_customer_map(uuid, date, date, integer, numeric, text),
  public.get_customer_zone(uuid, date, date, integer, numeric, text, integer, integer, text, boolean)
  to authenticated;

commit;
