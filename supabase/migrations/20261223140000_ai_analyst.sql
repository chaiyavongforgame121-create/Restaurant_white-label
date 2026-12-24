-- AI analyst: reports, suggested actions, usage caps (docs/phase2/wave4-insights.md §2-§3).
-- Additive and idempotent.
--
-- WHY: every Monday at 07:00 and on the 1st (branch-local) a branch with the ai_analyst feature gets a
-- report: its figures next to the previous period and last year, a short text, and up to three
-- suggestions that the next report judges.
--
-- THE RULES:
--  - Every figure is computed here. The AI (edge function insights-report) writes words around
--    placeholders; the page fills them from insight_reports.metrics.
--  - PII boundary: private.insights_metrics is all the AI ever sees. It returns totals, dish names,
--    promo codes and link channels; no customer row, name, phone, email or address.
--  - Same money rules as the report RPCs (20260908100000): cancelled orders are left out, refunded ones
--    stay in gross, refunds come from audit_logs, dates are branch-local with an inclusive end.
--  - Off for every restaurant without ai_analyst (private.branch_feature_on), today all but the demo.
--  - private.insights_tick runs every 5 minutes and writes and calls nothing when nothing is due. Its call
--    to insights-report carries no service key: until NOTIFY_WORKER_SECRET is set anyone may send the same
--    call, and gets nothing back. What bounds the AI is insights_claim: rows are taken with skip locked, a
--    taken report is not taken again for 10 minutes, and three times at most, however often it is called.
--  - Browsers only read (reports.view). Every write goes through the definer functions below, except a
--    person's own insight_mutes row.
--
-- APPLY ORDER: last of wave 4. The tick starts at apply, so notify-worker must already carry
-- notify-catalog-insights.ts. Rows wait queued until insights-report is deployed.
-- Needs 20261217100000 (branch_feature_on, preferred_language), 20261218110000 (link tracking),
-- 20261219130000 (menu_import_*).
--
-- Tests: supabase/tests/ai_analyst_dry_run.sql (this body plus checks, rolled back).
--
-- Rollback: select cron.unschedule('insights-tick'); drop the functions named insights_* in private and
-- public, public.set_insight_action_status, public.draft_insight_action, public.platform_ai_costs; drop
-- tables public.insight_actions, public.insight_reports, public.insight_usage, public.insight_mutes.

begin;

-- Fail fast instead of queueing behind a long transaction: the foreign keys below lock branches,
-- restaurants and auth.users against writes until commit.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------------------------

-- One row per branch, kind and period.
create table if not exists public.insight_reports (
  id             uuid        primary key default gen_random_uuid(),
  branch_id      uuid        not null references public.branches(id) on delete cascade,
  period_kind    text        not null check (period_kind in ('week','month')),
  period_start   date        not null,
  period_end     date        not null,
  status         text        not null default 'queued'
                 check (status in ('queued','generating','ready','numbers_only','failed')),
  attempts       smallint    not null default 0,
  metrics        jsonb,                       -- private.insights_metrics, < 10 KB
  outcomes       jsonb       not null default '[]'::jsonb,  -- earlier actions judged by this report
  ai             jsonb,                       -- validated text with placeholders; null = numbers only
  ai_mode        text        check (ai_mode in ('ai','stub')),
  numbers_reason text        check (numbers_reason in ('thin_data','ai_cap','ai_failed','ai_refused','ai_invalid')),
  model          text,
  tokens_in      integer,
  tokens_out     integer,
  cost_usd       numeric(10,6),
  regen_count    smallint    not null default 0,
  regenerating   boolean     not null default false,
  last_error     text,
  sent_at        timestamptz,                 -- notification queued (never again for a regeneration)
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint insight_reports_period_key unique (branch_id, period_kind, period_start),
  constraint insight_reports_period_order check (period_end >= period_start)
);
create index if not exists insight_reports_work_idx
  on public.insight_reports (status, updated_at) where status in ('queued','generating','failed');

-- Suggested actions and what became of them.
create table if not exists public.insight_actions (
  id          uuid        primary key default gen_random_uuid(),
  report_id   uuid        not null references public.insight_reports(id) on delete cascade,
  branch_id   uuid        not null references public.branches(id) on delete cascade,
  position    smallint    not null,
  kind        text        not null check (kind in ('promo_percent','free_delivery','happy_hour','tracked_link_post',
                                                   'feature_item','price_review','slow_hours_review','reengage_customers')),
  metric      text        not null,            -- a key of metrics.m, the one judged next time
  params      jsonb       not null default '{}'::jsonb,   -- {percent, channel, item}
  text        jsonb       not null default '{}'::jsonb,   -- {title:{lang:…}, why:{lang:…}}
  baseline    numeric,                         -- metrics.m[metric][0] of its report
  status      text        not null default 'suggested'
              check (status in ('suggested','drafted','done','dismissed','expired')),
  draft_ref   jsonb,                           -- {"table":"promos"|"happy_hours"|"marketing_links","id":…,"code"?:…}
  done_at     timestamptz,
  done_by     uuid        references auth.users(id) on delete set null,
  outcome     jsonb,                           -- {report_id, before, after, change_pct, verdict}
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists insight_actions_report_idx on public.insight_actions (report_id);
create index if not exists insight_actions_branch_status_idx on public.insight_actions (branch_id, status);

-- Monthly usage per branch (the caps and the platform cost view).
create table if not exists public.insight_usage (
  branch_id uuid          not null references public.branches(id) on delete cascade,
  month     date          not null,            -- first day of the UTC month
  ai_calls  integer       not null default 0,
  regens    integer       not null default 0,
  cost_usd  numeric(12,6) not null default 0,
  primary key (branch_id, month)
);

-- Who does not want the push and email (the page stays readable).
create table if not exists public.insight_mutes (
  user_id       uuid        not null references auth.users(id) on delete cascade,
  restaurant_id uuid        not null references public.restaurants(id) on delete cascade,
  created_at    timestamptz not null default now(),
  primary key (user_id, restaurant_id)
);

alter table public.insight_reports enable row level security;
alter table public.insight_actions enable row level security;
alter table public.insight_usage   enable row level security;
alter table public.insight_mutes   enable row level security;

drop policy if exists insight_reports_read on public.insight_reports;
create policy insight_reports_read on public.insight_reports for select to authenticated
  using (private.staff_has_capability(branch_id, 'reports.view'));
drop policy if exists insight_actions_read on public.insight_actions;
create policy insight_actions_read on public.insight_actions for select to authenticated
  using (private.staff_has_capability(branch_id, 'reports.view'));
drop policy if exists insight_usage_read on public.insight_usage;
create policy insight_usage_read on public.insight_usage for select to authenticated
  using (private.staff_has_capability(branch_id, 'reports.view'));
drop policy if exists insight_mutes_own on public.insight_mutes;
create policy insight_mutes_own on public.insight_mutes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

revoke all on public.insight_reports, public.insight_actions, public.insight_usage, public.insight_mutes
  from anon, authenticated;
grant select on public.insight_reports, public.insight_actions, public.insight_usage to authenticated;
grant select, insert, delete on public.insight_mutes to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. Pure helpers
-- ---------------------------------------------------------------------------------------------

create or replace function private.insights_pct(p_cur numeric, p_prev numeric)
returns numeric language sql immutable set search_path = public, pg_temp as $$
  select case when p_cur is null or p_prev is null or p_prev = 0 then null
              else round((p_cur - p_prev) / abs(p_prev) * 100, 1) end $$;

create or replace function private.insights_lower_better(p_metric text)
returns boolean language sql immutable set search_path = public, pg_temp as $$
  select p_metric in ('cancelled','cancel_rate','refunds','avg_delivery_min') $$;

-- Under 5 % either way is "about the same". From zero, any move is a change (net sales can go below 0).
create or replace function private.insights_verdict(p_before numeric, p_after numeric, p_lower_better boolean)
returns text language sql immutable set search_path = public, pg_temp as $$
  select case
    when p_before is null or p_after is null then 'unknown'
    when p_before = p_after then 'flat'
    when abs(p_after - p_before) / nullif(abs(p_before), 0) < 0.05 then 'flat'
    when (p_after > p_before) <> coalesce(p_lower_better, false) then 'improved'
    else 'worse' end $$;

-- One metrics.m value: [current, previous, last year, change %, change % vs last year].
create or replace function private.insights_row(p_cur numeric, p_prev numeric, p_ly numeric)
returns jsonb language sql immutable set search_path = public, pg_temp as $$
  select jsonb_build_array(p_cur, p_prev, p_ly,
                           private.insights_pct(p_cur, p_prev), private.insights_pct(p_cur, p_ly)) $$;

-- The insight_actions.kind check, as a list.
create or replace function private.insights_action_kinds()
returns text[] language sql immutable set search_path = public, pg_temp as $$
  select array['promo_percent','free_delivery','happy_hour','tracked_link_post',
               'feature_item','price_review','slow_hours_review','reengage_customers'] $$;

-- An AI title as plain text. Titles carry placeholders ({{item1}}), and a happy hour's name is shown to
-- customers, so names are filled in and a title that still has one falls back to p_default.
create or replace function private.insights_plain(p_text text, p_names jsonb, p_max integer, p_default text)
returns text language plpgsql immutable set search_path = public, pg_temp as $$
declare
  v text := p_text;
  n record;
begin
  for n in select e.key, e.value #>> '{}' as name from jsonb_each(coalesce(p_names, '{}')) e
            where jsonb_typeof(e.value) = 'string' loop
    v := replace(v, '{{' || n.key || '}}', n.name);
  end loop;
  if v like '%{{%' then return p_default; end if;
  return coalesce(nullif(btrim(left(btrim(v), p_max)), ''), p_default);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Figures
-- ---------------------------------------------------------------------------------------------

-- One window, branch-local dates, p_to inclusive. Scalars are figures (null = nothing to average);
-- the object-valued keys are lookups for insights_metrics and are never stored or sent.
create or replace function private.insights_window(p_branch uuid, p_from date, p_to date, p_tz text)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with w as (
    select p_from::timestamp at time zone p_tz as t0, (p_to + 1)::timestamp at time zone p_tz as t1
  ),
  o as materialized (
    select x.*,
           case when x.hr between 6 and 10  then 'morning'
                when x.hr between 11 and 13 then 'lunch'
                when x.hr between 14 and 16 then 'afternoon'
                when x.hr between 17 and 20 then 'dinner'
                else 'late' end as dp
      from (select o.id, o.customer_id, o.channel, coalesce(o.source, 'web') as source, o.status, o.created_at,
                   o.subtotal, o.discount_amount, o.subtotal - o.discount_amount as net, o.total,
                   o.promo_code, o.promo_discount, o.marketing_link_id,
                   extract(hour from o.created_at at time zone p_tz)::int as hr,
                   extract(isodow from o.created_at at time zone p_tz)::int as dow
              from w
              join public.orders o on o.branch_id = p_branch and o.created_at >= w.t0 and o.created_at < w.t1) x
  ),
  sold as materialized (select * from o where status <> 'cancelled'),
  s as (
    select count(*) as orders,
           round(coalesce(sum(subtotal), 0), 2) as gross_sales,
           round(coalesce(sum(discount_amount), 0), 2) as discounts,
           round(avg(total), 2) as avg_order,
           count(distinct customer_id) as customers,
           count(*) filter (where customer_id is null) as guest_orders,
           count(*) filter (where channel = 'delivery') as ch_delivery,
           count(*) filter (where channel = 'pickup') as ch_pickup,
           count(*) filter (where channel in ('dine_in','qr_ordering')) as ch_dine_in,
           count(*) filter (where source not in ('counter','pos')) as src_online,
           count(*) filter (where source in ('counter','pos')) as src_counter,
           round(coalesce(sum(net) filter (where dp = 'morning'), 0), 2) as dp_morning,
           round(coalesce(sum(net) filter (where dp = 'lunch'), 0), 2) as dp_lunch,
           round(coalesce(sum(net) filter (where dp = 'afternoon'), 0), 2) as dp_afternoon,
           round(coalesce(sum(net) filter (where dp = 'dinner'), 0), 2) as dp_dinner,
           round(coalesce(sum(net) filter (where dp = 'late'), 0), 2) as dp_late,
           count(*) filter (where promo_code is not null) as promo_orders,
           round(coalesce(sum(promo_discount) filter (where promo_code is not null), 0), 2) as promo_discount,
           round(coalesce(sum(net) filter (where promo_code is not null), 0), 2) as promo_sales,
           count(*) filter (where marketing_link_id is not null) as link_orders,
           round(coalesce(sum(net) filter (where marketing_link_id is not null), 0), 2) as link_sales
      from sold
  ),
  a as (
    select count(*) as n, count(*) filter (where status = 'cancelled') as cancelled from o
  ),
  rf as (
    select round(coalesce(sum(coalesce(nullif(l.metadata ->> 'amount', '')::numeric, 0)), 0), 2) as refunds
      from w
      join public.audit_logs l on l.branch_id = p_branch and l.created_at >= w.t0 and l.created_at < w.t1
       and l.action = 'refund' and l.entity_type = 'order'
  ),
  nc as (
    select count(*) as new_customers
      from (select distinct customer_id from sold where customer_id is not null) c
     where not exists (select 1 from public.orders p, w
                        where p.customer_id = c.customer_id and p.branch_id = p_branch
                          and p.status <> 'cancelled' and p.created_at < w.t0)
  ),
  dl as (
    select count(*) as deliveries,
           round((avg(extract(epoch from d.delivered_at - sold.created_at)) / 60)::numeric, 1) as avg_delivery_min
      from sold
      join public.deliveries d on d.order_id = sold.id and d.status = 'delivered'
  ),
  -- Raw clicks and rolled-up days never overlap (20261218110000).
  lc as (
    select (select count(*) from public.marketing_links ml
              join public.link_clicks c on c.link_id = ml.id, w
             where ml.branch_id = p_branch and c.confirmed_at is not null
               and c.clicked_at >= w.t0 and c.clicked_at < w.t1)
         + (select coalesce(sum(dd.clicks), 0) from public.marketing_links ml
              join public.link_click_daily dd on dd.link_id = ml.id
             where ml.branch_id = p_branch and dd.day between p_from and p_to) as link_clicks
  )
  select jsonb_build_object(
           'orders', s.orders, 'gross_sales', s.gross_sales, 'discounts', s.discounts, 'refunds', rf.refunds,
           'net_sales', s.gross_sales - s.discounts - rf.refunds, 'avg_order', s.avg_order,
           'cancelled', a.cancelled, 'cancel_rate', round(a.cancelled * 100.0 / nullif(a.n, 0), 1),
           'customers', s.customers, 'new_customers', nc.new_customers,
           'returning_customers', s.customers - nc.new_customers, 'guest_orders', s.guest_orders,
           'ch_delivery', s.ch_delivery, 'ch_pickup', s.ch_pickup, 'ch_dine_in', s.ch_dine_in,
           'src_online', s.src_online, 'src_counter', s.src_counter,
           'dp_morning', s.dp_morning, 'dp_lunch', s.dp_lunch, 'dp_afternoon', s.dp_afternoon,
           'dp_dinner', s.dp_dinner, 'dp_late', s.dp_late,
           'promo_orders', s.promo_orders, 'promo_discount', s.promo_discount, 'promo_sales', s.promo_sales,
           'deliveries', dl.deliveries, 'avg_delivery_min', dl.avg_delivery_min,
           'link_clicks', lc.link_clicks, 'link_orders', s.link_orders, 'link_sales', s.link_sales)
      || jsonb_build_object(
           -- Every dish, not a top list: a dish missing from one window would read as a rise from 0.
           'items', coalesce((select jsonb_object_agg(i.item_name, jsonb_build_object('qty', i.qty, 'sales', i.sales))
                       from (select oi.item_name, sum(oi.quantity) as qty, round(sum(oi.subtotal), 2) as sales
                               from sold join public.order_items oi on oi.order_id = sold.id
                              group by oi.item_name) i), '{}'),
           'promos', coalesce((select jsonb_object_agg(p.promo_code, jsonb_build_object('orders', p.n, 'sales', p.sales))
                       from (select promo_code, count(*) as n, round(sum(net), 2) as sales
                               from sold where promo_code is not null group by promo_code) p), '{}'),
           'dow_sales', coalesce((select jsonb_object_agg(d.dow, d.sales)
                       from (select dow, round(sum(net), 2) as sales from sold group by dow) d), '{}'),
           'hour_orders', coalesce((select jsonb_object_agg(h.hr, h.n)
                       from (select hr, count(*) as n from sold group by hr) h), '{}'),
           'dp_orders', coalesce((select jsonb_object_agg(d.dp, d.n)
                       from (select dp, count(*) as n from sold group by dp) d), '{}'),
           'link_channels', coalesce((select jsonb_object_agg(c.channel, c.n)
                       from (select ml.channel, count(*) as n
                               from sold join public.marketing_links ml on ml.id = sold.marketing_link_id
                              group by ml.channel) c), '{}'))
    from s, a, rf, nc, dl, lc;
$$;

-- What a report stores and the AI reads: {v, kind, from, to, tz, has_ly, m, names}.
create or replace function private.insights_metrics(p_branch uuid, p_kind text, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_tz    text;
  c       jsonb;               -- this period
  p       jsonb;               -- the one before
  l       jsonb;               -- a year ago
  v_ly    boolean;
  v_m     jsonb;
  v_names jsonb := '{}';
  r       record;
begin
  select coalesce(nullif(b.timezone, ''), 'UTC') into v_tz from public.branches b where b.id = p_branch;
  v_tz := coalesce(v_tz, 'UTC');

  c := private.insights_window(p_branch, p_from, p_to, v_tz);
  if p_kind = 'week' then
    p := private.insights_window(p_branch, p_from - 7, p_to - 7, v_tz);
    l := private.insights_window(p_branch, p_from - 364, p_to - 364, v_tz);   -- the same weekdays
  else
    p := private.insights_window(p_branch, (p_from - interval '1 month')::date, p_from - 1, v_tz);
    l := private.insights_window(p_branch, (p_from - interval '1 year')::date,
                                 (p_from - interval '11 months')::date - 1, v_tz);
  end if;
  v_ly := (l ->> 'orders')::int > 0;

  select jsonb_object_agg(k, private.insights_row((c ->> k)::numeric, (p ->> k)::numeric,
                                                  case when v_ly then (l ->> k)::numeric end))
    into v_m
    from jsonb_each(c) as e(k, v)
   where jsonb_typeof(v) <> 'object';

  -- Dishes, matched by the name on the order line. Names are cut so metrics stays under 10 KB.
  for r in
    with i as (
      select coalesce(a.key, b.key) as name,
             coalesce((a.value ->> 'sales')::numeric, 0) as sales, coalesce((a.value ->> 'qty')::numeric, 0) as qty,
             coalesce((b.value ->> 'sales')::numeric, 0) as psales, coalesce((b.value ->> 'qty')::numeric, 0) as pqty
        from jsonb_each(c -> 'items') a
        full join jsonb_each(p -> 'items') b on b.key = a.key
    )
    (select 'item' || row_number() over (order by sales desc, name) as slot, i.* from i
      where qty > 0 order by sales desc, name limit 5)
    union all
    (select 'riser1', i.* from i where greatest(qty, pqty) >= 3 and sales > psales
      order by sales - psales desc, name limit 1)
    union all
    (select 'faller1', i.* from i where greatest(qty, pqty) >= 3 and sales < psales
      order by psales - sales desc, name limit 1)
  loop
    v_names := v_names || jsonb_build_object(r.slot, left(r.name, 80));
    v_m := v_m || jsonb_build_object(r.slot || '_sales', private.insights_row(r.sales, r.psales,
             case when v_ly then coalesce((l -> 'items' -> r.name ->> 'sales')::numeric, 0) end));
    if r.slot like 'item%' then
      v_m := v_m || jsonb_build_object(r.slot || '_qty', private.insights_row(r.qty, r.pqty,
               case when v_ly then coalesce((l -> 'items' -> r.name ->> 'qty')::numeric, 0) end));
    end if;
  end loop;

  for r in
    select 'promo' || row_number() over (order by (e.value ->> 'orders')::int desc, e.key) as slot, e.key as name
      from jsonb_each(c -> 'promos') e
     order by (e.value ->> 'orders')::int desc, e.key
     limit 3
  loop
    v_names := v_names || jsonb_build_object(r.slot, left(r.name, 80));
    v_m := v_m || jsonb_build_object(
      r.slot || '_orders', private.insights_row((c -> 'promos' -> r.name ->> 'orders')::numeric,
        coalesce((p -> 'promos' -> r.name ->> 'orders')::numeric, 0),
        case when v_ly then coalesce((l -> 'promos' -> r.name ->> 'orders')::numeric, 0) end),
      r.slot || '_sales', private.insights_row((c -> 'promos' -> r.name ->> 'sales')::numeric,
        coalesce((p -> 'promos' -> r.name ->> 'sales')::numeric, 0),
        case when v_ly then coalesce((l -> 'promos' -> r.name ->> 'sales')::numeric, 0) end));
  end loop;

  -- A name that does not exist is left out, so the AI cannot refer to it.
  v_names := v_names || jsonb_strip_nulls(jsonb_build_object(
    'best_day', (select e.key::int from jsonb_each_text(c -> 'dow_sales') e
                  order by e.value::numeric desc, e.key::int limit 1),
    'peak_hour', (select e.key::int from jsonb_each_text(c -> 'hour_orders') e
                   order by e.value::int desc, e.key::int limit 1),
    'slow_dp', (select d.k from unnest(array['morning','lunch','afternoon','dinner','late']) with ordinality as d(k, n)
                 where c -> 'dp_orders' ? d.k or p -> 'dp_orders' ? d.k
                 order by (c ->> ('dp_' || d.k))::numeric, d.n limit 1),
    'link_top_channel', (select e.key from jsonb_each_text(c -> 'link_channels') e
                          order by e.value::int desc, e.key limit 1)));

  return jsonb_build_object('v', 1, 'kind', p_kind, 'from', p_from, 'to', p_to, 'tz', v_tz,
                            'has_ly', v_ly, 'm', v_m, 'names', v_names);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Making a report
-- ---------------------------------------------------------------------------------------------

-- Only the latest due week and month, so turning the feature on never back-fills a year. Shifted by
-- 7 hours, the "current" week or month flips at 07:00 branch-local.
create or replace function private.insights_enqueue_due()
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.insight_reports (branch_id, period_kind, period_start, period_end)
  select b.id, k.kind, k.ps, k.pe
    from public.branches b
   cross join lateral (select (now() at time zone coalesce(nullif(b.timezone, ''), 'UTC')) - interval '7 hours' as lt) l
   cross join lateral (values
      ('week',  date_trunc('week', l.lt)::date - 7, date_trunc('week', l.lt)::date - 1),
      ('month', (date_trunc('month', l.lt) - interval '1 month')::date, date_trunc('month', l.lt)::date - 1)
    ) k(kind, ps, pe)
   where b.is_active and private.branch_feature_on(b.id, 'ai_analyst')
  on conflict (branch_id, period_kind, period_start) do nothing;

  delete from public.insight_reports where period_end < current_date - interval '13 months';
$$;

-- Active staff who may see the branch's reports, one row per person.
create or replace function private.insights_recipients(p_branch uuid, p_include_muted boolean)
returns table (staff_id uuid, user_id uuid, lang text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select distinct on (sm.user_id) sm.id, sm.user_id, coalesce(sm.preferred_language, 'en')
    from public.staff_members sm
    join public.branches b on b.id = p_branch and b.restaurant_id = sm.restaurant_id
    join public.role_capabilities rc on rc.role = sm.role::text and rc.capability = 'reports.view'
   where sm.status = 'active' and sm.user_id is not null
     and (sm.role = 'owner' or sm.branch_id is null or sm.branch_id = b.id)
     and not private.user_capability_denied(sm.user_id, 'reports.view')
     and (p_include_muted or not exists (select 1 from public.insight_mutes m
                                          where m.user_id = sm.user_id and m.restaurant_id = sm.restaurant_id))
   order by sm.user_id, (sm.role = 'owner') desc, (sm.branch_id = b.id) desc nulls last;
$$;

-- 20 AI calls a branch and 3,000 on the platform per UTC month.
create or replace function private.insights_ai_allowed(p_branch uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(sum(u.ai_calls) filter (where u.branch_id = p_branch), 0) < 20
     and coalesce(sum(u.ai_calls), 0) < 3000
    from public.insight_usage u
   where u.month = date_trunc('month', now() at time zone 'UTC')::date;
$$;

-- Takes the report into 'generating', judges earlier actions, and returns what insights-report needs.
create or replace function private.insights_payload(p_report_id uuid, p_regen boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r       public.insight_reports;
  v_new   jsonb;
  v_prev  uuid;
begin
  select * into r from public.insight_reports where id = p_report_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  if r.metrics is null or not p_regen then
    r.metrics := private.insights_metrics(r.branch_id, r.period_kind, r.period_start, r.period_end);
  end if;

  -- "Did it work?": actions done before this period ended, each judged once.
  with due as (
    select a.id, a.baseline as before, (r.metrics -> 'm' -> a.metric ->> 0)::numeric as after,
           pr.metrics -> 'names' as names
      from public.insight_actions a
      join public.insight_reports pr on pr.id = a.report_id
     where a.branch_id = r.branch_id and a.status = 'done' and a.outcome is null
       and pr.period_kind = r.period_kind and pr.period_start < r.period_start
       and a.done_at < (r.period_end + 1)::timestamp at time zone (r.metrics ->> 'tz')
       for update of a
  ), judged as (
    update public.insight_actions a
       set outcome = jsonb_build_object(
             'report_id', r.id, 'before', due.before, 'after', due.after,
             'change_pct', private.insights_pct(due.after, due.before),
             'verdict', private.insights_verdict(due.before, due.after, private.insights_lower_better(a.metric))),
           updated_at = now()
      from due
     where a.id = due.id
    returning a.*, due.names
  )
  -- The page fills placeholders from this report, where {{item1}} may be another dish, so a title takes the
  -- names of its own report. One with a figure, day or daypart becomes null: the page shows the kind instead.
  select jsonb_agg(jsonb_build_object('action_id', j.id, 'kind', j.kind, 'metric', j.metric, 'title',
                     (select case when count(t.plain) = count(*) then jsonb_object_agg(t.key, t.plain) end
                        from (select e.key, private.insights_plain(e.value, j.names - array['slow_dp','link_top_channel'],
                                                                   600, null) as plain
                                from jsonb_each_text(j.text -> 'title') e) t))
                   || (j.outcome - 'report_id') order by j.created_at, j.position)
    into v_new
    from judged j;
  r.outcomes := r.outcomes || coalesce(v_new, '[]');

  if not p_regen then
    update public.insight_actions a
       set status = 'expired', updated_at = now()
      from public.insight_reports pr
     where pr.id = a.report_id and a.branch_id = r.branch_id and a.status = 'suggested'
       and pr.period_kind = r.period_kind and pr.period_start < r.period_start;
  end if;

  update public.insight_reports
     set status = 'generating', attempts = attempts + 1, regenerating = p_regen,
         metrics = r.metrics, outcomes = r.outcomes, last_error = null, updated_at = now()
   where id = r.id;

  select pr.id into v_prev
    from public.insight_reports pr
   where pr.branch_id = r.branch_id and pr.period_kind = r.period_kind and pr.period_start < r.period_start
   order by pr.period_start desc limit 1;

  return jsonb_build_object(
    'report_id', r.id, 'branch_id', r.branch_id, 'period_kind', r.period_kind,
    'period_start', r.period_start, 'period_end', r.period_end,
    'regen', p_regen, 'metrics', r.metrics,
    'langs', (select jsonb_agg(x.lang order by x.lang)
                from (select 'en' as lang union select i.lang from private.insights_recipients(r.branch_id, true) i) x),
    'thin', (r.metrics -> 'm' -> 'orders' ->> 0)::int < 10,
    'ai_allowed', private.insights_ai_allowed(r.branch_id),
    -- A tracked link counts nothing while link tracking is off.
    'kinds', to_jsonb(case when private.branch_feature_on(r.branch_id, 'link_tracking')
                           then private.insights_action_kinds()
                           else array_remove(private.insights_action_kinds(), 'tracked_link_post') end),
    -- Turned down on the previous report, or on this one before "Ask again".
    'dismissed_kinds', (select coalesce(jsonb_agg(distinct a.kind), '[]') from public.insight_actions a
                         where a.report_id in (v_prev, r.id) and a.status = 'dismissed'),
    'outcomes', (select coalesce(jsonb_agg(jsonb_build_object('kind', x -> 'kind', 'metric', x -> 'metric',
                                                              'verdict', x -> 'verdict') order by n), '[]')
                   from jsonb_array_elements(r.outcomes) with ordinality as e(x, n)),
    'currency', 'USD');
end $$;

-- The edge function's work list. '[]' when there is nothing to do.
create or replace function public.insights_claim(p_limit integer default 3)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r     record;
  v_out jsonb := '[]';
begin
  for r in
    select i.id, i.branch_id, i.regenerating from public.insight_reports i
     where i.status = 'queued'
        or (i.status in ('failed','generating') and i.attempts < 3 and i.updated_at < now() - interval '10 minutes')
     -- A branch's week and month are made together, so their one message is not held up.
     order by i.created_at, i.branch_id, i.period_kind
     limit greatest(1, least(coalesce(p_limit, 3), 10))
       for update skip locked
  loop
    if not private.branch_feature_on(r.branch_id, 'ai_analyst') then
      -- A report that was finished before (an "Ask again" that never came back) keeps its text.
      update public.insight_reports
         set status = case when ai is not null then 'ready' when numbers_reason is not null then 'numbers_only'
                           else 'failed' end,
             attempts = 3, regenerating = false, last_error = 'feature_off', updated_at = now()
       where id = r.id;
      continue;
    end if;
    begin
      -- An "Ask again" that crashed stays one: same figures, and it does not hold up the other report's message.
      v_out := v_out || jsonb_build_array(private.insights_payload(r.id, r.regenerating));
    exception when others then
      -- The block's own writes (attempts + 1) were rolled back with it, so the attempt is counted here.
      update public.insight_reports
         set status = 'failed', attempts = attempts + 1, last_error = left(sqlerrm, 300), updated_at = now()
       where id = r.id;
    end;
  end loop;
  return v_out;
end $$;

-- One message per branch once its due reports are finished: push, and email within a daily cap.
create or replace function private.insights_notify(p_branch uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ids      uuid[];
  v_week     boolean;
  v_month    boolean;
  v_template text;
  v_emails   integer;
begin
  -- Two reports finishing at once must not each wait for the other: the second one sees the first.
  perform pg_advisory_xact_lock(hashtext('insights_notify:' || p_branch::text));

  if exists (select 1 from public.insight_reports
              where branch_id = p_branch and status in ('queued','generating') and not regenerating) then
    return;
  end if;

  select array_agg(id), bool_or(sold and period_kind = 'week'), bool_or(sold and period_kind = 'month')
    into v_ids, v_week, v_month
    from (select id, period_kind, coalesce((metrics -> 'm' -> 'orders' ->> 0)::int, 0) > 0 as sold
            from public.insight_reports
           where branch_id = p_branch and sent_at is null and status in ('ready','numbers_only')) x;
  if v_ids is null then return; end if;

  -- Nothing is sent about a period without a single order.
  v_template := case when v_week and v_month then 'insights_both_ready'
                     when v_week then 'insights_weekly_ready'
                     when v_month then 'insights_monthly_ready' end;
  if v_template is not null then
    -- Brevo's free 300 a day is shared with sign-in and order emails.
    select 150 - count(*) into v_emails
      from public.notifications_outbox
     where channel = 'email' and template like 'insights\_%' and created_at > now() - interval '24 hours';

    insert into public.notifications_outbox (branch_id, channel, recipient_type, recipient_id, template, variables)
    select p_branch, ch.channel, 'staff', i.staff_id, v_template,
           jsonb_build_object('branch_name', (select b.name from public.branches b where b.id = p_branch))
      from (select staff_id, row_number() over (order by staff_id) as n
              from private.insights_recipients(p_branch, false)) i
     cross join (values ('push'), ('email')) ch(channel)
     where ch.channel = 'push' or i.n <= v_emails;
  end if;

  update public.insight_reports set sent_at = now() where id = any(v_ids);
end $$;

-- "Ask again": same numbers, new text. Called by insights-report as the signed-in user.
create or replace function public.insights_ask_again(p_report_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        public.insight_reports;
  v_month  date := date_trunc('month', now() at time zone 'UTC')::date;
  v_regens integer;
begin
  -- Locked first, so a second click waits and then finds it generating.
  select * into r from public.insight_reports where id = p_report_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not (private.user_is_platform_admin() or private.staff_has_capability(r.branch_id, 'reports.view')) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not private.branch_feature_on(r.branch_id, 'ai_analyst') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  if r.status not in ('ready','numbers_only') then
    raise exception 'not_ready' using errcode = 'P0001';
  end if;
  if coalesce((r.metrics -> 'm' -> 'orders' ->> 0)::int, 0) < 10 then
    raise exception 'thin_data' using errcode = 'P0001';
  end if;

  insert into public.insight_usage (branch_id, month) values (r.branch_id, v_month) on conflict do nothing;
  select u.regens into v_regens from public.insight_usage u
   where u.branch_id = r.branch_id and u.month = v_month for update;
  if v_regens >= 3 then
    raise exception 'regen_cap' using errcode = 'P0001';
  end if;
  if not private.insights_ai_allowed(r.branch_id) then
    raise exception 'ai_cap' using errcode = 'P0001';
  end if;

  update public.insight_usage set regens = regens + 1 where branch_id = r.branch_id and month = v_month;
  -- attempts starts over, so an "Ask again" that crashes gets its own retries.
  update public.insight_reports set regen_count = regen_count + 1, attempts = 0 where id = r.id;
  return private.insights_payload(p_report_id, true);
end $$;

-- Stores insights-report's result:
-- {status, ai_mode?, numbers_reason?, ai?, actions?[], model?, tokens_in?, tokens_out?, cost_usd?, ai_calls, error?}
create or replace function public.insights_complete(p_report_id uuid, p_result jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        public.insight_reports;
  v_ready  boolean := p_result ->> 'status' = 'ready';
begin
  if coalesce(p_result ->> 'status', '') not in ('ready','numbers_only')
     or (v_ready and jsonb_typeof(p_result -> 'ai') is distinct from 'object') then
    raise exception 'bad_result' using errcode = 'P0001';
  end if;

  select * into r from public.insight_reports where id = p_report_id for update;
  if not found or r.status <> 'generating' then
    return jsonb_build_object('ok', false, 'error', 'not_generating');
  end if;

  if not v_ready and r.ai is not null then
    -- A failed "Ask again" keeps the text and suggestions the branch already had.
    update public.insight_reports
       set status = 'ready', regenerating = false, updated_at = now(),
           last_error = coalesce(p_result ->> 'error', p_result ->> 'numbers_reason')
     where id = r.id;
  else
    update public.insight_reports
       set status         = p_result ->> 'status',
           ai             = case when v_ready then p_result -> 'ai' end,
           ai_mode        = case when v_ready then p_result ->> 'ai_mode' end,
           numbers_reason = case when not v_ready then p_result ->> 'numbers_reason' end,
           model          = p_result ->> 'model',
           tokens_in      = (p_result ->> 'tokens_in')::int,
           tokens_out     = (p_result ->> 'tokens_out')::int,
           cost_usd       = (p_result ->> 'cost_usd')::numeric,
           last_error     = p_result ->> 'error',
           regenerating   = false,
           updated_at     = now()
     where id = r.id;

    delete from public.insight_actions where report_id = r.id and status = 'suggested';
    insert into public.insight_actions (report_id, branch_id, position, kind, metric, params, text, baseline)
    select r.id, r.branch_id,
           (select coalesce(max(k.position), 0) from public.insight_actions k where k.report_id = r.id)
             + row_number() over (order by e.n),
           e.a ->> 'kind', e.a ->> 'metric', coalesce(e.a -> 'params', '{}'), coalesce(e.a -> 'text', '{}'),
           (r.metrics -> 'm' -> (e.a ->> 'metric') ->> 0)::numeric
      from jsonb_array_elements(case when jsonb_typeof(p_result -> 'actions') = 'array'
                                     then p_result -> 'actions' else '[]' end) with ordinality as e(a, n)
     where e.a ->> 'kind' = any(private.insights_action_kinds())
       and r.metrics -> 'm' ? (e.a ->> 'metric')
     order by e.n
     limit 3;
  end if;

  -- Before the usage row: insights_ask_again also locks a report first and the usage row second.
  perform private.insights_notify(r.branch_id);

  insert into public.insight_usage as u (branch_id, month, ai_calls, cost_usd)
  values (r.branch_id, date_trunc('month', now() at time zone 'UTC')::date,
          coalesce((p_result ->> 'ai_calls')::int, 0), coalesce((p_result ->> 'cost_usd')::numeric, 0))
  on conflict (branch_id, month) do update
     set ai_calls = u.ai_calls + excluded.ai_calls, cost_usd = u.cost_usd + excluded.cost_usd;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Suggested actions
-- ---------------------------------------------------------------------------------------------

-- The caller's action, locked, or an error.
create or replace function private.insights_action_for(p_action_id uuid, p_capability text)
returns public.insight_actions
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a public.insight_actions;
begin
  select * into a from public.insight_actions where id = p_action_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(a.branch_id, p_capability) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not private.branch_feature_on(a.branch_id, 'ai_analyst') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  return a;
end $$;

-- "I did this" (done), "Not for us" (dismissed), Undo (suggested).
create or replace function public.set_insight_action_status(p_action_id uuid, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a public.insight_actions := private.insights_action_for(p_action_id, 'reports.view');
begin
  if not coalesce(case p_status
       when 'done'      then a.status in ('suggested','drafted')
       when 'dismissed' then a.status in ('suggested','drafted')
       when 'suggested' then a.status = 'dismissed' or (a.status = 'done' and a.outcome is null)
     end, false) then
    raise exception 'bad_transition' using errcode = 'P0001';
  end if;

  update public.insight_actions
     -- Undo with a draft already made goes back to that draft: "suggested" would offer a second one.
     set status = case when p_status = 'suggested' and draft_ref is not null then 'drafted' else p_status end,
         done_at = case when p_status = 'done' then now() end,
         done_by = case when p_status = 'done' then auth.uid() end,
         updated_at = now()
   where id = a.id
  returning * into a;
  return to_jsonb(a);
end $$;

-- Makes the promo, happy hour or tracked link of a suggestion. Promos and happy hours start switched off.
create or replace function public.draft_insight_action(p_action_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a       public.insight_actions := private.insights_action_for(p_action_id, 'promos.manage');
  v_names jsonb;
  v_pct   numeric := least(30, greatest(5, coalesce((a.params ->> 'percent')::numeric,
                                                    case a.kind when 'happy_hour' then 15 else 10 end)));
  v_id    uuid;
  v_code  text;
  v_from  time;
  v_to    time;
  v_ref   jsonb;
begin
  if a.status <> 'suggested' then
    raise exception 'bad_transition' using errcode = 'P0001';
  end if;
  if a.kind not in ('promo_percent','free_delivery','happy_hour','tracked_link_post') then
    raise exception 'not_draftable' using errcode = 'P0001';
  end if;
  select i.metrics -> 'names' into v_names from public.insight_reports i where i.id = a.report_id;

  if a.kind = 'happy_hour' then
    select t.f, t.u into v_from, v_to
      from (values ('morning', time '06:00', time '10:59'), ('lunch', time '11:00', time '13:59'),
                   ('afternoon', time '14:00', time '16:59'), ('dinner', time '17:00', time '20:59'),
                   ('late', time '21:00', time '23:59')) t(dp, f, u)
     where t.dp = coalesce(v_names ->> 'slow_dp', 'afternoon');
    insert into public.happy_hours (branch_id, name, days_of_week, start_time, end_time, discount_type, discount_value,
                                    applies_to_item_ids, applies_to_category_ids, is_active)
    values (a.branch_id, private.insights_plain(a.text -> 'title' ->> 'en', v_names, 60, 'Happy hour'),
            '{1,2,3,4}', v_from, v_to, 'percent', v_pct, '{}', '{}', false)
    returning id into v_id;
    v_ref := jsonb_build_object('table', 'happy_hours', 'id', v_id);
  else
    -- The code is random; one retry if the branch (promo) or the platform (link) already has it.
    for i in 1..2 loop
      begin
        if a.kind = 'tracked_link_post' then
          insert into public.marketing_links (branch_id, channel, label, created_by)
          values (a.branch_id, coalesce(a.params ->> 'channel', 'instagram'),
                  private.insights_plain(a.text -> 'title' ->> 'en', v_names, 80, 'AI analyst'), auth.uid())
          returning id, code into v_id, v_code;
          v_ref := jsonb_build_object('table', 'marketing_links', 'id', v_id, 'code', v_code);
        else
          insert into public.promos (branch_id, code, kind, value, is_active, ends_at)
          values (a.branch_id, 'AI' || upper(substr(md5(gen_random_uuid()::text), 1, 6)),
                  case a.kind when 'promo_percent' then 'percent_off' else 'free_delivery' end,
                  case a.kind when 'promo_percent' then v_pct else 0 end,
                  false, now() + interval '14 days')
          returning id, code into v_id, v_code;
          v_ref := jsonb_build_object('table', 'promos', 'id', v_id, 'code', v_code);
        end if;
        exit;
      exception when unique_violation then
        if i = 2 then
          raise exception 'draft_failed' using errcode = 'P0001';
        end if;
      end;
    end loop;
  end if;

  update public.insight_actions set status = 'drafted', draft_ref = v_ref, updated_at = now() where id = a.id;
  return v_ref;
end $$;

-- AI spend per restaurant and UTC month, newest first:
-- [{month, restaurant_id, restaurant_name, analyst_calls, analyst_cost, import_cost, total_cost}]
create or replace function public.platform_ai_costs(p_months integer default 3)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_from date := (date_trunc('month', now() at time zone 'UTC')
                  - make_interval(months => greatest(1, least(coalesce(p_months, 3), 12)) - 1))::date;
begin
  if not private.user_is_platform_admin() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'month', t.month, 'restaurant_id', t.restaurant_id, 'restaurant_name', t.name,
             'analyst_calls', t.calls, 'analyst_cost', t.analyst, 'import_cost', t.import,
             'total_cost', t.analyst + t.import) order by t.month desc, t.analyst + t.import desc, t.name), '[]')
      from (
        select u.month, b.restaurant_id, r.name, sum(u.calls) as calls, sum(u.analyst) as analyst, sum(u.import) as import
          from (select iu.month, iu.branch_id, iu.ai_calls as calls, iu.cost_usd as analyst, 0::numeric as import
                  from public.insight_usage iu
                 where iu.month >= v_from
                union all
                select date_trunc('month', mu.updated_at at time zone 'UTC')::date, j.branch_id, 0, 0, mu.cost_usd
                  from public.menu_import_units mu
                  join public.menu_import_jobs j on j.id = mu.job_id
                 where mu.cost_usd is not null and mu.updated_at >= v_from::timestamp at time zone 'UTC') u
          join public.branches b on b.id = u.branch_id
          join public.restaurants r on r.id = b.restaurant_id
         group by u.month, b.restaurant_id, r.name
        -- Sample-text reports use no AI; they are not a cost line.
        having sum(u.calls) > 0 or sum(u.analyst) + sum(u.import) > 0) t);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Tick
-- ---------------------------------------------------------------------------------------------

create or replace function private.insights_tick()
returns void
language plpgsql
security definer
set search_path = public, net, private, pg_temp
as $$
declare
  v_url     text;
  v_target  text;
  v_secret  text;
  v_headers jsonb;
  v_branch  uuid;
begin
  perform private.insights_enqueue_due();

  -- Out of attempts: marked once (the error text stays after the prefix), then the sibling's message goes.
  -- An "Ask again" that gave up goes back to the text it had.
  for v_branch in
    with gave_up as (
      update public.insight_reports
         set status = case when ai is not null then 'ready' when numbers_reason is not null then 'numbers_only'
                           else 'failed' end,
             regenerating = false, last_error = 'gave_up: ' || coalesce(last_error, ''), updated_at = now()
       where status in ('generating','failed') and attempts >= 3
         and coalesce(last_error, '') not like 'gave_up%' and coalesce(last_error, '') <> 'feature_off'
         and updated_at < now() - interval '10 minutes'
      returning branch_id)
    select distinct branch_id from gave_up
  loop
    perform private.insights_notify(v_branch);
  end loop;

  if not exists (select 1 from public.insight_reports
                  where status = 'queued'
                     or (status in ('failed','generating') and attempts < 3
                         and updated_at < now() - interval '10 minutes')) then
    return;                         -- the usual case: no write, no HTTP call
  end if;

  -- Kick the insights-report function, as private.tick_group_orders kicks group-orders.
  begin
    v_url := nullif(btrim(coalesce(private.get_setting('notify_worker_url'), '')), '');
    -- shortcut: the URL is derived from notify_worker_url; add an insights_report_url setting if the functions ever live apart.
    v_target := regexp_replace(v_url, '/notify-worker(\?.*)?$', '/insights-report\1');
    -- No match means an unknown URL shape: never post the tick to the worker itself.
    if v_url is not null and v_target <> v_url then
      v_secret := nullif(private.get_setting('notify_worker_secret'), '');
      v_headers := jsonb_build_object('Content-Type', 'application/json');
      if v_secret is not null then
        v_headers := v_headers || jsonb_build_object('x-worker-secret', v_secret);
      end if;
      perform net.http_post(
        url := v_target,
        body := jsonb_build_object('action', 'tick'),
        headers := v_headers,
        timeout_milliseconds := 5000);
    end if;
  exception when others then
    raise warning 'insights_tick kick: % (%)', sqlerrm, sqlstate;
  end;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 7. Grants and cron
-- ---------------------------------------------------------------------------------------------

revoke all on function private.insights_pct(numeric, numeric), private.insights_lower_better(text),
  private.insights_verdict(numeric, numeric, boolean), private.insights_row(numeric, numeric, numeric),
  private.insights_action_kinds(), private.insights_plain(text, jsonb, integer, text),
  private.insights_window(uuid, date, date, text), private.insights_metrics(uuid, text, date, date),
  private.insights_enqueue_due(), private.insights_recipients(uuid, boolean), private.insights_ai_allowed(uuid),
  private.insights_payload(uuid, boolean), private.insights_notify(uuid),
  private.insights_action_for(uuid, text), private.insights_tick()
  from public, anon, authenticated;
revoke all on function public.insights_claim(integer), public.insights_complete(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.insights_claim(integer), public.insights_complete(uuid, jsonb) to service_role;
revoke all on function public.insights_ask_again(uuid), public.set_insight_action_status(uuid, text),
  public.draft_insight_action(uuid), public.platform_ai_costs(integer) from public, anon;
grant execute on function public.insights_ask_again(uuid), public.set_insight_action_status(uuid, text),
  public.draft_insight_action(uuid), public.platform_ai_costs(integer) to authenticated;

-- cron.schedule replaces a job of the same name.
select cron.schedule('insights-tick', '*/5 * * * *', $$select private.insights_tick()$$);

commit;
