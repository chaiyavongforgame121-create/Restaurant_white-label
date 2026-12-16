-- Tracked links (docs/phase2/wave1-favorites-links-units.md §3.1). Additive and idempotent.
--
-- WHY: a merchant gives each place they post (Instagram bio, a flyer, an email) its own link
-- app.favornoms.com/l/<code> or its QR code, and sees which ones bring clicks and orders.
--
-- THE RULES:
--  - A link always redirects (printed QR codes never die). It counts only when the restaurant has
--    link_tracking (private.branch_feature_on, from 20261217100000), the link is not archived, the
--    hit looked human to the /l/ route (p_countable), and the global row cap is not reached.
--  - A click counts only once the storefront page's JavaScript confirms it (confirm_link_click):
--    link previewers and most bots run no JS. Unconfirmed rows are deleted after a day.
--  - No IP address is stored. A visitor is the first 16 bytes of
--    sha256(ip | user agent | branch-local date | private secret), so it cannot be followed across
--    days, and the hash rotates by date with no rotation job.
--  - The 500 MB Free plan: raw clicks are kept 31 branch-local days, then rolled up into one row per
--    link per day (private.rollup_link_clicks, daily cron), and inserts stop above ~400k raw rows.
--    ~170 B a raw row: 100k clicks a month is ~19 MB steady state, the cap bounds it at ~70 MB.
--  - orders gains marketing_link_id only (nullable, no default: a metadata-only change). The
--    attribution itself is place-order v12.1's (last confirmed click, 30 days, same branch).
--
-- Tests: supabase/tests/link_tracking.sql (local stack only).
--
-- Rollback: select cron.unschedule('link-clicks-rollup'); drop the four functions; drop index
-- orders_marketing_link_idx; alter table public.orders drop column marketing_link_id; drop tables
-- public.link_click_daily, public.link_clicks, public.marketing_links, private.link_tracking_secret.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on orders
-- would block every order read until it got the lock.
set local lock_timeout = '5s';

-- 1. Links. The code is immutable (printed QR codes) and unique across the platform.
create table if not exists public.marketing_links (
  id          uuid        primary key default gen_random_uuid(),
  branch_id   uuid        not null references public.branches(id) on delete cascade,
  -- Auto code: 7 hex chars from a uuid (no pgcrypto). A clash is a 23505 the admin page retries.
  code        text        not null default substr(replace(gen_random_uuid()::text, '-', ''), 1, 7),
  channel     text        not null,
  label       text        not null,
  created_by  uuid        default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  archived_at timestamptz,
  constraint marketing_links_code_key unique (code),
  constraint marketing_links_code_check check (code ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'),
  constraint marketing_links_channel_check check (channel in
    ('instagram','facebook','tiktok','google','youtube','x','email','sms','print','other')),
  constraint marketing_links_label_check check (char_length(btrim(label)) between 1 and 80)
);
create index if not exists marketing_links_branch_idx on public.marketing_links (branch_id, created_at desc);

alter table public.marketing_links enable row level security;
drop policy if exists marketing_links_staff_read on public.marketing_links;
create policy marketing_links_staff_read on public.marketing_links for select to authenticated
  using (private.staff_has_capability(branch_id, 'promos.manage')
         or private.staff_has_capability(branch_id, 'reports.view'));
drop policy if exists marketing_links_staff_insert on public.marketing_links;
create policy marketing_links_staff_insert on public.marketing_links for insert to authenticated
  with check (private.staff_has_capability(branch_id, 'promos.manage'));
drop policy if exists marketing_links_staff_update on public.marketing_links;
create policy marketing_links_staff_update on public.marketing_links for update to authenticated
  using (private.staff_has_capability(branch_id, 'promos.manage'))
  with check (private.staff_has_capability(branch_id, 'promos.manage'));
-- Column grants: code, branch_id and created_by cannot change after insert; no delete (archive).
-- The insert policy does not check link_tracking (branch_feature_on is not callable by
-- authenticated): a link made while the feature is off counts nothing, and the admin page is locked.
revoke all on public.marketing_links from anon;
revoke insert, update, delete, truncate on public.marketing_links from authenticated;
grant select on public.marketing_links to authenticated;
grant insert (branch_id, code, channel, label) on public.marketing_links to authenticated;
grant update (label, channel, archived_at) on public.marketing_links to authenticated;

-- 2. Raw clicks: one row per visitor per link per 30 minutes. RPC-only.
create table if not exists public.link_clicks (
  id           uuid        primary key default gen_random_uuid(),
  link_id      uuid        not null references public.marketing_links(id) on delete cascade,
  clicked_at   timestamptz not null default now(),
  visitor_hash bytea       not null,  -- 16 bytes, see record_link_click
  confirmed_at timestamptz            -- set by the storefront page's JS; null = not a human yet
);
create index if not exists link_clicks_link_time_idx on public.link_clicks (link_id, clicked_at);
alter table public.link_clicks enable row level security;
revoke all on public.link_clicks from anon, authenticated;

-- 3. Rolled-up days: only days whose raw rows were purged, so the two never overlap.
create table if not exists public.link_click_daily (
  link_id         uuid    not null references public.marketing_links(id) on delete cascade,
  day             date    not null,            -- branch-local
  clicks          integer not null default 0,  -- confirmed clicks
  unique_visitors integer not null default 0,  -- distinct visitor hashes that day
  primary key (link_id, day)
);
alter table public.link_click_daily enable row level security;
revoke all on public.link_click_daily from anon, authenticated;

-- 4. Attribution on the order (metadata-only: nullable, no default).
alter table public.orders
  add column if not exists marketing_link_id uuid references public.marketing_links(id) on delete set null;
create index if not exists orders_marketing_link_idx on public.orders (marketing_link_id)
  where marketing_link_id is not null;

-- 5. The visitor-hash secret. Private schema, no grants; read only by record_link_click.
create table if not exists private.link_tracking_secret (
  id     boolean primary key default true check (id),
  secret text    not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
insert into private.link_tracking_secret default values on conflict do nothing;
revoke all on private.link_tracking_secret from public, anon, authenticated;

-- 6. The /l/<code> route's one call. Anyone may call it: made-up IPs can only inflate a link's own
-- counts, within the flood guard. The IP never leaves this function.
create or replace function public.record_link_click(p_code text, p_ip text, p_ua text, p_countable boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_link   record;
  v_target jsonb;
  v_secret text;
  v_hash   bytea;
  v_click  uuid;
begin
  select l.id, l.branch_id, l.archived_at, r.slug as restaurant_slug, b.slug as branch_slug,
         b.public_slug, coalesce(nullif(b.timezone, ''), 'UTC') as tz
    into v_link
    from public.marketing_links l
    join public.branches b on b.id = l.branch_id
    join public.restaurants r on r.id = b.restaurant_id
   where l.code = lower(btrim(p_code));
  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;

  v_target := jsonb_build_object('restaurant_slug', v_link.restaurant_slug,
                                 'branch_slug', v_link.branch_slug,
                                 'public_slug', v_link.public_slug);
  select s.secret into v_secret from private.link_tracking_secret s;

  if not coalesce(p_countable, false)
     or v_link.archived_at is not null
     or v_secret is null
     or not private.branch_feature_on(v_link.branch_id, 'link_tracking')
     -- Global cap (the planner's estimate: no count(*) on the hot path).
     or (select c.reltuples from pg_catalog.pg_class c where c.oid = 'public.link_clicks'::regclass) > 400000 then
    return v_target || jsonb_build_object('status', 'not_counted');
  end if;

  v_hash := substring(sha256(convert_to(
              coalesce(p_ip, '') || '|' || left(coalesce(p_ua, ''), 512) || '|'
              || ((now() at time zone v_link.tz)::date)::text || '|' || v_secret, 'UTF8')) from 1 for 16);

  -- The same visitor within 30 minutes is the same click.
  select c.id into v_click
    from public.link_clicks c
   where c.link_id = v_link.id
     and c.clicked_at > now() - interval '30 minutes'
     and c.visitor_hash = v_hash
   order by c.clicked_at desc
   limit 1;

  if v_click is null then
    -- Flood guard: at most 300 new rows per link per 10 minutes.
    if (select count(*) from (select 1 from public.link_clicks c
                               where c.link_id = v_link.id
                                 and c.clicked_at > now() - interval '10 minutes'
                               limit 300) x) >= 300 then
      return v_target || jsonb_build_object('status', 'not_counted');
    end if;
    insert into public.link_clicks (link_id, visitor_hash) values (v_link.id, v_hash)
    returning id into v_click;
  end if;

  return v_target || jsonb_build_object('status', 'counted', 'click_id', v_click);
end;
$$;

revoke all on function public.record_link_click(text, text, text, boolean) from public;
grant execute on function public.record_link_click(text, text, text, boolean) to anon, authenticated;

-- 7. The storefront page's confirm. Closes after 2 hours, so an unconfirmed row older than that
-- can never count.
create or replace function public.confirm_link_click(p_click_id uuid)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $$
  update public.link_clicks
     set confirmed_at = now()
   where id = p_click_id
     and confirmed_at is null
     and clicked_at > now() - interval '2 hours';
$$;

revoke all on function public.confirm_link_click(uuid) from public;
grant execute on function public.confirm_link_click(uuid) to anon, authenticated;

-- 8. The Links report. The contract of 20260908100000's report RPCs: reports.view (or a platform
-- admin), branch-local dates, inclusive end, range_too_wide above 366 days. Null dates are the last
-- 30 local days. Sales are net of discounts, before refunds; cancelled orders are left out.
create or replace function public.get_branch_links_report(p_branch_id uuid, p_from date default null, p_to date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_tz     text;
  d_from   date;
  d_to     date;
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if not (private.user_is_platform_admin()
          or private.staff_has_capability(p_branch_id, 'reports.view')) then
    raise exception 'not authorized to read reports for this branch'
      using errcode = '42501';
  end if;

  if not private.branch_feature_on(p_branch_id, 'link_tracking') then
    return jsonb_build_object('enabled', false);
  end if;

  select coalesce(nullif(b.timezone, ''), 'UTC') into v_tz from public.branches b where b.id = p_branch_id;
  if v_tz is null then v_tz := 'UTC'; end if;

  -- Either order, like the other report RPCs.
  d_to   := coalesce(p_to, (now() at time zone v_tz)::date);
  d_from := least(coalesce(p_from, d_to - 29), d_to);
  d_to   := greatest(coalesce(p_from, d_to - 29), d_to);
  if d_to - d_from > 366 then
    raise exception 'range_too_wide' using errcode = 'P0001';
  end if;

  -- Half-open in UTC, inclusive of the caller's last local day.
  v_from := (d_from::timestamp) at time zone v_tz;
  v_to   := ((d_to + 1)::timestamp) at time zone v_tz;

  with links as (
    select l.id, l.code, l.label, l.channel, l.archived_at
      from public.marketing_links l
     where l.branch_id = p_branch_id
  ),
  raw as (
    -- The hash carries the local date, so distinct over the range is distinct per day, summed.
    select c.link_id, count(*) as clicks, count(distinct c.visitor_hash) as unique_visitors
      from public.link_clicks c
      join links l on l.id = c.link_id
     where c.confirmed_at is not null
       and c.clicked_at >= v_from and c.clicked_at < v_to
     group by c.link_id
  ),
  rolled as (
    select dd.link_id, sum(dd.clicks) as clicks, sum(dd.unique_visitors) as unique_visitors
      from public.link_click_daily dd
      join links l on l.id = dd.link_id
     where dd.day between d_from and d_to
     group by dd.link_id
  ),
  ords as (
    select o.marketing_link_id as link_id,
           count(*) as order_count,
           round(sum(o.subtotal - coalesce(o.discount_amount, 0)), 2) as sales,
           count(*) filter (where o.customer_id is not null and not exists (
             select 1 from public.orders p
              where p.customer_id = o.customer_id
                and p.branch_id = o.branch_id
                and p.status <> 'cancelled'
                and p.created_at < o.created_at)) as new_customers
      from public.orders o
     where o.branch_id = p_branch_id
       and o.created_at >= v_from and o.created_at < v_to
       and o.marketing_link_id is not null
       and o.status <> 'cancelled'
     group by o.marketing_link_id
  ),
  per_link as (
    select l.id, l.code, l.label, l.channel, l.archived_at is not null as archived,
           coalesce(r.clicks, 0) + coalesce(rd.clicks, 0) as clicks,
           coalesce(r.unique_visitors, 0) + coalesce(rd.unique_visitors, 0) as unique_visitors,
           coalesce(od.order_count, 0) as order_count,
           coalesce(od.sales, 0) as sales,
           coalesce(od.new_customers, 0) as new_customers
      from links l
      left join raw r on r.link_id = l.id
      left join rolled rd on rd.link_id = l.id
      left join ords od on od.link_id = l.id
     -- Archived links only when they had activity in the range.
     where l.archived_at is null or r.link_id is not null or rd.link_id is not null or od.link_id is not null
  )
  select jsonb_build_object(
    'enabled', true,
    'from', d_from,
    'to', d_to,
    'timezone', v_tz,
    'totals', (select jsonb_build_object(
                 'clicks', coalesce(sum(pl.clicks), 0),
                 'unique_visitors', coalesce(sum(pl.unique_visitors), 0),
                 'orders', coalesce(sum(pl.order_count), 0),
                 'sales', round(coalesce(sum(pl.sales), 0), 2),
                 'new_customers', coalesce(sum(pl.new_customers), 0),
                 'conversion_pct', case when coalesce(sum(pl.clicks), 0) > 0
                                        then round(sum(pl.order_count) * 100.0 / sum(pl.clicks), 1) end)
                 from per_link pl),
    'by_channel', coalesce((select jsonb_agg(jsonb_build_object(
                     'channel', ch.channel, 'links', ch.links, 'clicks', ch.clicks,
                     'unique_visitors', ch.unique_visitors, 'orders', ch.order_count,
                     'sales', ch.sales, 'new_customers', ch.new_customers)
                     order by ch.order_count desc, ch.clicks desc, ch.channel)
                   from (select pl.channel, count(*) as links, sum(pl.clicks) as clicks,
                                sum(pl.unique_visitors) as unique_visitors, sum(pl.order_count) as order_count,
                                round(sum(pl.sales), 2) as sales, sum(pl.new_customers) as new_customers
                           from per_link pl
                          group by pl.channel) ch), '[]'::jsonb),
    'by_link', coalesce((select jsonb_agg(jsonb_build_object(
                  'link_id', pl.id, 'code', pl.code, 'label', pl.label, 'channel', pl.channel,
                  'archived', pl.archived, 'clicks', pl.clicks, 'unique_visitors', pl.unique_visitors,
                  'orders', pl.order_count, 'sales', pl.sales, 'new_customers', pl.new_customers)
                  order by pl.order_count desc, pl.clicks desc, pl.label)
                from per_link pl), '[]'::jsonb))
    into v_result;

  return v_result;
end;
$$;

revoke execute on function public.get_branch_links_report(uuid, date, date) from public, anon;
grant  execute on function public.get_branch_links_report(uuid, date, date) to authenticated;

-- 9. Nightly fold: unconfirmed rows older than a day go; confirmed rows of whole branch-local days
-- older than 31 days become one link_click_daily row per link per day. A second run finds nothing.
create or replace function private.rollup_link_clicks()
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  delete from public.link_clicks c
   where c.confirmed_at is null
     and c.clicked_at < now() - interval '1 day';

  with aged as (
    select c.id, c.link_id, c.visitor_hash,
           (c.clicked_at at time zone coalesce(nullif(b.timezone, ''), 'UTC'))::date as local_day
      from public.link_clicks c
      join public.marketing_links l on l.id = c.link_id
      join public.branches b on b.id = l.branch_id
     where c.confirmed_at is not null
       -- Sargable prefilter, a day looser than the rule below so a DST shift never splits a day.
       and c.clicked_at < now() - interval '30 days'
       and (c.clicked_at at time zone coalesce(nullif(b.timezone, ''), 'UTC'))::date
           < (now() at time zone coalesce(nullif(b.timezone, ''), 'UTC'))::date - 31
  ),
  folded as (
    insert into public.link_click_daily as d (link_id, day, clicks, unique_visitors)
    select a.link_id, a.local_day, count(*), count(distinct a.visitor_hash)
      from aged a
     group by a.link_id, a.local_day
    on conflict (link_id, day) do update
      set clicks = d.clicks + excluded.clicks,
          unique_visitors = d.unique_visitors + excluded.unique_visitors
  )
  delete from public.link_clicks c
   using aged a
   where c.id = a.id;
end;
$$;

revoke all on function private.rollup_link_clicks() from public, anon, authenticated;

-- 10 minutes after purge-cron-and-net-logs (09:17 UTC, 4 am Eastern). An existing name is replaced.
select cron.schedule('link-clicks-rollup', '27 9 * * *', $$select private.rollup_link_clicks()$$);

commit;
