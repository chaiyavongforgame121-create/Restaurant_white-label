-- AI analyst (20261223140000_ai_analyst, docs/phase2/wave4-insights.md §2, §3, §12.2).
-- A ready, rolled-back dry run: one transaction with the migration body, the checks, and an exception at
-- the end ('DRYRUN {"fail": 0, ...}'), so nothing persists. Not a migration.
--
-- Run it ONCE on live, as is, just before the apply (after the catering and meal plan migrations, with the
-- database under 500 MB). Pass = "fail": 0. Then confirm with a read-only query that
-- to_regclass('public.insight_reports') is null and cron.job has no 'insights-tick'.
--
-- The part between the MIGRATION BODY marks is a copy of the migration without its own begin and commit.
-- If the migration changes, paste it again: a stale copy would test the wrong thing.
--
-- Checks: the pure helpers; the figures against the live report RPCs over a year; size, keys and PII of
-- the metrics; the due week and month (demo 3333 only); the tick's one call and its silence when nothing
-- is due; claim, complete, the one message per branch, mutes; "Ask again" and its cap; a failed rewrite
-- keeps the text; the drafts (all switched off); every action move; "did it work?" on the next report;
-- retries, giving up, a branch without the feature; grants and row access; the platform cost view; where
-- the tick's call goes for each shape of notify_worker_url, and that a failed kick only warns.
-- 81 checks, plus 5 for each branch of the demo restaurant.
--
-- Writes (all rolled back): the new tables; on one demo branch 2 promos, 1 happy hour and 1 tracked link;
-- notifications_outbox rows for its managers; three net.http_request_queue rows (never sent: pg_net sees
-- committed rows only). No order, customer, staff or settings row is written; the checks replace
-- private.insights_metrics and private.get_setting (other sessions never see an uncommitted function).

begin;

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>> MIGRATION BODY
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

-- <<<<<<<<<<<<<<<<<<<<<<<<<<<<<< MIGRATION BODY

-- Results live in a variable, not a table: a section that fails is rolled back to its start, and the
-- checks it already passed must survive that.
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
  v_last text; v_msg text; v_det text; v_state text;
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

do $dry$
declare
  v_out     jsonb := '[]';
  v_me      text := current_user;
  c_demo    constant uuid := '33333333-3333-3333-3333-333333333333';
  c_keys    constant text := '^(orders|gross_sales|discounts|refunds|net_sales|avg_order|cancelled|cancel_rate|customers'
              '|new_customers|returning_customers|guest_orders|ch_(delivery|pickup|dine_in)|src_(online|counter)'
              '|dp_(morning|lunch|afternoon|dinner|late)|promo_(orders|discount|sales)|deliveries|avg_delivery_min'
              '|link_(clicks|orders|sales)|item[1-5]_(sales|qty)|(riser1|faller1)_sales|promo[1-3]_(orders|sales))$';
  c_names   constant text := '^(item[1-5]|riser1|faller1|promo[1-3]|best_day|peak_hour|slow_dp|link_top_channel)$';
  v_owner   uuid;
  v_manager uuid;
  v_cashier uuid;
  v_b       uuid;
  v_week    uuid;
  v_month   uuid;
  v_next    uuid;
  v_other   uuid;
  v_act     uuid[];
  v_people  integer;
  v_emails  integer;
  v_n       integer;
  v_id      uuid;
  v_txt     text;
  v_hash    text;
  v_j       jsonb;
  v_w       jsonb;
  v_ref     jsonb;
  v_metrics jsonb;
  v_ready   jsonb;
  b         record;
begin
  select owner_user_id into v_owner from public.restaurants where id = c_demo;
  select sm.user_id into v_cashier from public.staff_members sm
   where sm.restaurant_id = c_demo and sm.status = 'active' and sm.role = 'cashier'
     and not exists (select 1 from public.staff_members x where x.user_id = sm.user_id and x.status = 'active'
                        and x.role in ('owner','admin','manager')) limit 1;
  perform pg_temp.as_(null);

  -- 1. Pure helpers
  begin
    v_out := pg_temp.ck(v_out, 'pct', private.insights_pct(110, 100) = 10.0 and private.insights_pct(1, 0) is null
      and private.insights_pct(-50, -100) = 50.0 and private.insights_pct(null, 5) is null);
    v_txt := concat_ws(' ', private.insights_verdict(100, 106, false), private.insights_verdict(100, 104, false),
      private.insights_verdict(10, 8, true), private.insights_verdict(0, 5, false), private.insights_verdict(0, 0, false),
      private.insights_verdict(0, -5, false), private.insights_verdict(0, 5, true), private.insights_verdict(null, 5, false));
    v_out := pg_temp.ck(v_out, 'verdict', v_txt = 'improved flat improved improved flat worse worse unknown', v_txt);
    v_txt := concat_ws('|',
      private.insights_plain('Push {{item1}} in the {{slow_dp}}', '{"item1": "Pad Thai", "slow_dp": "afternoon"}', 60, 'x'),
      private.insights_plain('Open at {{peak_hour}}', '{"peak_hour": 18}', 60, 'x'),
      private.insights_plain(null, null, 60, 'x'), private.insights_plain('   ', '{}', 60, 'x'),
      private.insights_plain('abcdef', '{}', 3, 'x'));
    v_out := pg_temp.ck(v_out, 'plain titles never show a placeholder', v_txt = 'Push Pad Thai in the afternoon|x|x|x|abc', v_txt);
  exception when others then v_out := pg_temp.ck(v_out, 'section 1', false, sqlerrm);
  end;

  -- 2. Figures: the window equals the live report RPCs over the last year, on every demo branch
  begin
    perform pg_temp.as_(v_owner);
    for b in select br.id, br.slug, coalesce(nullif(br.timezone, ''), 'UTC') as tz from public.branches br where br.restaurant_id = c_demo loop
      v_w := private.insights_window(b.id, current_date - 365, current_date, b.tz);
      v_j := public.get_branch_sales_report(b.id, current_date - 365, current_date) -> 'totals';
      v_out := pg_temp.ck(v_out, 'sales figures = sales report: ' || b.slug,
        (v_w ->> 'orders')::numeric = (v_j ->> 'orders')::numeric
        and (v_w ->> 'gross_sales')::numeric = (v_j ->> 'gross_sales')::numeric
        and (v_w ->> 'discounts')::numeric = (v_j ->> 'discounts')::numeric
        and (v_w ->> 'refunds')::numeric = (v_j ->> 'refunds')::numeric
        and (v_w ->> 'net_sales')::numeric = (v_j ->> 'net_sales')::numeric
        and coalesce((v_w ->> 'avg_order')::numeric, 0) = (v_j ->> 'avg_order_value')::numeric,
        (v_w - 'items' - 'promos')::text);
      v_j := public.get_branch_orders_report(b.id, current_date - 365, current_date) -> 'totals';
      v_out := pg_temp.ck(v_out, 'cancelled = orders report: ' || b.slug,
        (v_w ->> 'cancelled')::int = (v_j ->> 'cancelled')::int
        and coalesce((v_w ->> 'cancel_rate')::numeric, 0) = (v_j ->> 'cancel_rate_pct')::numeric, v_j::text);
      v_j := public.get_branch_links_report(b.id, current_date - 365, current_date) -> 'totals';
      v_out := pg_temp.ck(v_out, 'links = links report: ' || b.slug,
        (v_w ->> 'link_clicks')::int = (v_j ->> 'clicks')::int and (v_w ->> 'link_orders')::int = (v_j ->> 'orders')::int
        and (v_w ->> 'link_sales')::numeric = (v_j ->> 'sales')::numeric, v_j::text);
      v_out := pg_temp.ck(v_out, 'the splits add up: ' || b.slug,
        (v_w ->> 'ch_delivery')::int + (v_w ->> 'ch_pickup')::int + (v_w ->> 'ch_dine_in')::int = (v_w ->> 'orders')::int
        and (v_w ->> 'src_online')::int + (v_w ->> 'src_counter')::int = (v_w ->> 'orders')::int
        and (v_w ->> 'new_customers')::int between 0 and (v_w ->> 'customers')::int
        and (select sum((v_w ->> k)::numeric) from unnest(array['dp_morning','dp_lunch','dp_afternoon','dp_dinner','dp_late']) k)
            = (v_w ->> 'gross_sales')::numeric - (v_w ->> 'discounts')::numeric
        and (select coalesce(sum(value::int), 0) from jsonb_each_text(v_w -> 'hour_orders')) = (v_w ->> 'orders')::int, v_w::text);

      -- The busiest month: the fullest metrics this branch can make.
      v_j := (select private.insights_metrics(b.id, 'month', x.m, (x.m + interval '1 month')::date - 1)
                from (select date_trunc('month', o.created_at at time zone b.tz)::date as m
                        from public.orders o where o.branch_id = b.id group by 1 order by count(*) desc, 1 limit 1) x);
      v_j := coalesce(v_j, private.insights_metrics(b.id, 'week', current_date - 7, current_date - 1));
      v_out := pg_temp.ck(v_out, 'metrics: under 10 KB, only known keys, no PII: ' || b.slug,
        octet_length(v_j::text) < 10240
        and (select array_agg(k order by k) from jsonb_object_keys(v_j) k) = array['from','has_ly','kind','m','names','to','tz','v']
        and not exists (select 1 from jsonb_object_keys(v_j -> 'm') k where k !~ c_keys)
        and (select count(*) from jsonb_object_keys(v_j -> 'm') k where k !~ '^(item|riser|faller|promo)[0-9]') = 30
        and not exists (select 1 from jsonb_each(v_j -> 'm') e where jsonb_array_length(e.value) <> 5)
        and not exists (select 1 from jsonb_object_keys(v_j -> 'names') k where k !~ c_names)
        and v_j::text not like '%@%'
        and not exists (select 1 from public.orders o where o.branch_id = b.id and length(o.customer_phone) >= 7
                           and strpos(v_j::text, o.customer_phone) > 0),
        octet_length(v_j::text) || ' bytes ' || v_j::text);
    end loop;
    v_out := pg_temp.ck(v_out, 'the figures never read a customer''s contact columns', not exists (
      select 1 from pg_proc p where p.pronamespace = 'private'::regnamespace and p.proname in ('insights_window','insights_metrics')
         and p.prosrc ~* 'public\.customers|customer_name|customer_phone|delivery_address|customer_notes|recipient_name'));
  exception when others then v_out := pg_temp.ck(v_out, 'section 2', false, sqlerrm);
  end;
  perform pg_temp.as_(null);

  -- 3. What is due, and the tick's one call
  begin
    v_n := (select count(*) from net.http_request_queue where url like '%/functions/v1/insights-report%');
    perform private.insights_tick();
    v_txt := (select count(*)::text from public.insight_reports) || ' of ' || (select 2 * count(*) from public.branches where restaurant_id = c_demo and is_active);
    v_out := pg_temp.ck(v_out, 'due: one week and one month per active demo branch, no other restaurant',
      (select count(*) from public.insight_reports) = (select 2 * count(*) from public.branches where restaurant_id = c_demo and is_active)
      and not exists (select 1 from public.insight_reports i join public.branches br on br.id = i.branch_id where br.restaurant_id <> c_demo), v_txt);
    v_out := pg_temp.ck(v_out, 'due: the last whole Monday-Sunday and calendar month', not exists (
      select 1 from public.insight_reports i join public.branches br on br.id = i.branch_id
       where i.status <> 'queued' or i.period_end >= (now() at time zone br.timezone)::date
          or (i.period_kind = 'week' and (extract(isodow from i.period_start) <> 1 or i.period_end <> i.period_start + 6
                or i.period_end < (now() at time zone br.timezone)::date - 8))
          or (i.period_kind = 'month' and (extract(day from i.period_start) <> 1
                or i.period_end <> (i.period_start + interval '1 month')::date - 1
                or i.period_end < (now() at time zone br.timezone)::date - 32))),
      (select string_agg(distinct period_kind || ' ' || period_start || '..' || period_end, ', ') from public.insight_reports));
    v_out := pg_temp.ck(v_out, 'tick: notify_worker_url is set, in the shape the URL is made from',
      private.get_setting('notify_worker_url') ~ '/functions/v1/notify-worker(\?.*)?$');
    v_out := pg_temp.ck(v_out, 'tick: one call to insights-report while work waits, with no key',
      (select count(*) from net.http_request_queue where url like '%/functions/v1/insights-report%') - v_n = 1
      and (select q.url = regexp_replace(btrim(private.get_setting('notify_worker_url')), '/notify-worker(\?.*)?$', '/insights-report\1')
                  and convert_from(q.body, 'UTF8')::jsonb = '{"action": "tick"}' and not q.headers ? 'Authorization'
                  and q.headers ->> 'x-worker-secret' is not distinct from nullif(private.get_setting('notify_worker_secret'), '')
             from net.http_request_queue q where q.url like '%/functions/v1/insights-report%' order by q.id desc limit 1));
    v_out := pg_temp.ck(v_out, 'tick: reads no service key', (select p.prosrc !~ 'service_role|supabase_url|Authorization|Bearer'
        from pg_proc p where p.oid = 'private.insights_tick()'::regprocedure));
    v_n := (select count(*) from public.insight_reports);
    perform private.insights_enqueue_due();
    v_out := pg_temp.ck(v_out, 'due: a second tick adds nothing', (select count(*) from public.insight_reports) = v_n);
    v_out := pg_temp.ck(v_out, 'cron: every 5 minutes, once',
      (select string_agg(schedule || ' ' || command, ';') from cron.job where jobname = 'insights-tick') = '*/5 * * * * select private.insights_tick()');
  exception when others then v_out := pg_temp.ck(v_out, 'section 3', false, sqlerrm);
  end;

  -- 4. Claim, complete, one message
  begin
    perform set_config('role', 'service_role', true);
    v_j := public.insights_claim(2);
    perform set_config('role', v_me, true);
    v_b := (v_j -> 0 ->> 'branch_id')::uuid;
    select id into v_week  from public.insight_reports where branch_id = v_b and period_kind = 'week';
    select id into v_month from public.insight_reports where branch_id = v_b and period_kind = 'month';
    v_out := pg_temp.ck(v_out, 'claim: a branch''s week and month together, taken once', jsonb_array_length(v_j) = 2
      and v_j -> 1 ->> 'branch_id' = v_b::text
      and (select count(*) from public.insight_reports where branch_id = v_b and status = 'generating' and attempts = 1
              and metrics is not null and not regenerating) = 2
      and (select count(*) from public.insight_reports where status = 'generating') = 2, v_j::text);
    -- One session cannot show two claims at once, so the lock itself is read from the source.
    v_out := pg_temp.ck(v_out, 'claim: two callers at once never share a report', (select p.prosrc ~ 'for update skip locked'
        from pg_proc p where p.oid = 'public.insights_claim(integer)'::regprocedure));
    v_out := pg_temp.ck(v_out, 'claim: the payload', (select array_agg(k order by k) from jsonb_object_keys(v_j -> 0) k)
        = array['ai_allowed','branch_id','currency','dismissed_kinds','kinds','langs','metrics','outcomes','period_end',
                'period_kind','period_start','regen','report_id','thin']
      and v_j -> 0 -> 'langs' ? 'en' and jsonb_array_length(v_j -> 0 -> 'langs') <= 4
      and jsonb_array_length(v_j -> 0 -> 'kinds') = 8 and v_j -> 0 -> 'ai_allowed' = 'true'
      and (v_j -> 0 ->> 'thin')::boolean = ((v_j -> 0 -> 'metrics' -> 'm' -> 'orders' ->> 0)::int < 10)
      and v_j -> 0 -> 'outcomes' = '[]' and v_j -> 0 -> 'dismissed_kinds' = '[]' and v_j -> 0 -> 'regen' = 'false',
      ((v_j -> 0) - 'metrics')::text);

    -- The demo may be quiet, so both reports get a busy period's figures. Orders are never written.
    v_metrics := jsonb_set(jsonb_set(v_j -> 0 -> 'metrics', '{m}', (v_j -> 0 -> 'metrics' -> 'm')
      || '{"orders": [25, 20, null, 25.0, null], "net_sales": [500, 400, null, 25.0, null], "promo_orders": [3, 0, null, null, null],
           "link_orders": [2, 1, null, 100.0, null], "dp_afternoon": [40, 60, null, -33.3, null]}'),
      '{names}', '{"item1": "Pad Thai", "slow_dp": "afternoon", "peak_hour": 18}');
    update public.insight_reports set metrics = v_metrics where branch_id = v_b;

    select count(*) into v_people from private.insights_recipients(v_b, true);
    v_out := pg_temp.ck(v_out, 'recipients: the demo has managers, one row per person',
      v_people > 0 and v_people = (select count(distinct user_id) from private.insights_recipients(v_b, true))
      and not exists (select 1 from private.insights_recipients(v_b, true) where user_id = v_cashier), v_people::text);
    -- One of them mutes this restaurant, through RLS as the page does.
    select user_id into v_manager from private.insights_recipients(v_b, true) where user_id <> v_owner order by user_id limit 1;
    perform pg_temp.as_(v_manager);
    perform set_config('role', 'authenticated', true);
    insert into public.insight_mutes (user_id, restaurant_id) values (v_manager, c_demo);
    perform set_config('role', v_me, true);
    perform pg_temp.as_(null);
    v_out := pg_temp.ck(v_out, 'recipients: a muted manager is left out',
      (select count(*) from private.insights_recipients(v_b, false)) = v_people - 1);
    v_emails := (select count(*) from public.notifications_outbox where channel = 'email' and template like 'insights\_%'
                    and created_at > now() - interval '24 hours');

    v_out := pg_temp.ck(v_out, 'complete: a malformed result is refused',
      pg_temp.try_('service_role', format('select public.insights_complete(%L, ''{"status":"ready"}'')', v_week)) = 'ERR P0001 bad_result'
      and pg_temp.try_('service_role', format('select public.insights_complete(%L, ''{"status":"failed"}'')', v_week)) = 'ERR P0001 bad_result'
      and pg_temp.try_('service_role', format('select public.insights_complete(%L, null)', v_week)) = 'ERR P0001 bad_result');

    perform set_config('role', 'service_role', true);
    v_j := public.insights_complete(v_week, '{"status":"numbers_only","numbers_reason":"ai_failed","ai_calls":0}');
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'complete: the first report waits for its sibling before any message', v_j = '{"ok": true}'
      and (select status = 'numbers_only' and numbers_reason = 'ai_failed' and ai is null and sent_at is null from public.insight_reports where id = v_week)
      and not exists (select 1 from public.notifications_outbox where template like 'insights\_%' and created_at = now()), v_j::text);
    v_out := pg_temp.ck(v_out, 'complete: a late second answer is ignored',
      public.insights_complete(v_week, '{"status":"numbers_only","numbers_reason":"ai_failed"}') = '{"ok": false, "error": "not_generating"}');

    v_ready := '{"status":"ready","ai_mode":"ai","model":"test","tokens_in":10,"tokens_out":20,"cost_usd":0.002,"ai_calls":1,
      "ai":{"langs":["en"],"headline":{"en":"Sales are up {{net_sales.change}}"},"went_well":[],"watch":[]},
      "actions":[
        {"kind":"buy_ads","metric":"orders"},
        {"kind":"promo_percent","metric":"no_such_metric"},
        {"kind":"promo_percent","metric":"promo_orders","params":{"percent":50},"text":{"title":{"en":"A promo"},"why":{"en":"w"}}},
        {"kind":"happy_hour","metric":"dp_afternoon","params":{},"text":{"title":{"en":"Happy hour in the {{slow_dp}}"},"why":{"en":"w"}}},
        {"kind":"tracked_link_post","metric":"link_orders","params":{"channel":"tiktok"},"text":{"title":{"en":"Post at {{peak_hour}}"},"why":{"en":"w"}}},
        {"kind":"price_review","metric":"net_sales","params":{},"text":{"title":{"en":"A price"},"why":{"en":"w"}}}]}';
    perform set_config('role', 'service_role', true);
    v_j := public.insights_complete(v_month, v_ready);
    perform set_config('role', v_me, true);
    v_txt := (select string_agg(position || ' ' || kind || ' ' || baseline, ', ' order by position) from public.insight_actions where report_id = v_month);
    v_out := pg_temp.ck(v_out, 'complete: three suggestions, unknown kinds and figures dropped, baselines kept',
      v_txt = '1 promo_percent 3, 2 happy_hour 40, 3 tracked_link_post 2', v_txt);
    v_txt := (select string_agg(channel || ' ' || n, ', ' order by channel) from (select channel, count(*) n from public.notifications_outbox
                where template = 'insights_both_ready' and branch_id = v_b and created_at = now() and recipient_type = 'staff'
                  and variables ? 'branch_name' group by channel) x);
    v_out := pg_temp.ck(v_out, 'message: one push and one email per person, both reports in one',
      v_txt = format('email %s, push %s', least(v_people - 1, 150 - v_emails), v_people - 1)
      and (select count(*) from public.insight_reports where branch_id = v_b and sent_at = now()) = 2, v_txt);
    v_out := pg_temp.ck(v_out, 'usage: calls and cost counted for the month', (select ai_calls = 1 and cost_usd = 0.002 and regens = 0
        from public.insight_usage where branch_id = v_b and month = date_trunc('month', now() at time zone 'UTC')::date));
  exception when others then v_out := pg_temp.ck(v_out, 'section 4', false, sqlerrm);
  end;

  -- 5. Ask again
  begin
    v_n := (select count(*) from public.notifications_outbox where template like 'insights\_%');
    perform pg_temp.as_(v_cashier);
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_month));
    v_out := pg_temp.ck(v_out, 'ask again: a cashier is refused', v_txt like 'ERR 42501 %', v_txt);
    -- insights-report is deployed without the gateway's JWT check: this is what stops every other token.
    v_hash := (select md5(string_agg(i::text, '|' order by id)) from public.insight_reports i);
    perform pg_temp.as_(gen_random_uuid());
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_month));
    perform pg_temp.as_(null);
    v_txt := v_txt || ' / ' || pg_temp.try_('anon', format('select public.insights_ask_again(%L)', v_month))
      || ' / ' || pg_temp.try_('service_role', format('select public.insights_ask_again(%L)', v_month));
    v_out := pg_temp.ck(v_out, 'ask again: a stranger, the anon key and the service key are refused, nothing changes',
      v_txt like 'ERR 42501 not_authorized / ERR 42501 permission denied % / ERR 42501 %'
      and v_hash = (select md5(string_agg(i::text, '|' order by id)) from public.insight_reports i), v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', gen_random_uuid()));
    v_out := pg_temp.ck(v_out, 'ask again: unknown report', v_txt = 'ERR P0002 not_found', v_txt);
    update public.insight_reports set metrics = jsonb_set(metrics, '{m,orders,0}', '9') where id = v_week;
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_week));
    v_out := pg_temp.ck(v_out, 'ask again: refused under 10 orders', v_txt = 'ERR P0001 thin_data', v_txt);
    update public.insight_reports set metrics = v_metrics where id = v_week;

    for i in 1..3 loop
      perform set_config('role', 'authenticated', true);
      v_j := public.insights_ask_again(v_month);
      perform set_config('role', v_me, true);
      v_out := pg_temp.ck(v_out, 'ask again ' || i || ': same figures, own retries, no expiry', v_j -> 'regen' = 'true'
        and v_j -> 'metrics' = v_metrics and (select status = 'generating' and regenerating and attempts = 1 and regen_count = i
                                                from public.insight_reports where id = v_month));
      if i = 1 then
        v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_month));
        v_out := pg_temp.ck(v_out, 'ask again: a second click is refused', v_txt = 'ERR P0001 not_ready', v_txt);
      end if;
      perform set_config('role', 'service_role', true);
      if i = 2 then
        perform public.insights_complete(v_month, '{"status":"numbers_only","numbers_reason":"ai_refused","ai_calls":1,"cost_usd":0.001}');
      else
        perform public.insights_complete(v_month, v_ready);
      end if;
      perform set_config('role', v_me, true);
      v_out := pg_temp.ck(v_out, 'ask again ' || i || ': text and three suggestions in place', (select status = 'ready' and not regenerating
          and ai ? 'headline' and ai_mode = 'ai' and numbers_reason is null and last_error is not distinct from case when i = 2 then 'ai_refused' end
          from public.insight_reports where id = v_month)
        and (select count(*) from public.insight_actions where report_id = v_month and status = 'suggested') = 3);
    end loop;
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_month));
    v_out := pg_temp.ck(v_out, 'ask again: three a month', v_txt = 'ERR P0001 regen_cap', v_txt);
    update public.insight_usage set regens = 0, ai_calls = 20 where branch_id = v_b;
    v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_month));
    v_out := pg_temp.ck(v_out, 'ask again: the AI cap', v_txt = 'ERR P0001 ai_cap' and not private.insights_ai_allowed(v_b), v_txt);
    update public.insight_usage set regens = 3, ai_calls = 4 where branch_id = v_b;
    v_out := pg_temp.ck(v_out, 'ask again: never a second message',
      (select count(*) from public.notifications_outbox where template like 'insights\_%') = v_n);
  exception when others then v_out := pg_temp.ck(v_out, 'section 5', false, sqlerrm);
  end;

  -- 6. Drafts and action moves
  begin
    select array_agg(id order by position) into v_act from public.insight_actions where report_id = v_month;
    perform pg_temp.as_(v_cashier);
    v_txt := pg_temp.try_('authenticated', format('select public.draft_insight_action(%L)', v_act[1])) || ' / '
      || pg_temp.try_('authenticated', format('select public.set_insight_action_status(%L, ''done'')', v_act[1]));
    v_out := pg_temp.ck(v_out, 'actions: a cashier is refused', v_txt like 'ERR 42501 % / ERR 42501 %', v_txt);

    perform pg_temp.as_(v_owner);
    perform set_config('role', 'authenticated', true);
    v_ref := public.draft_insight_action(v_act[1]);
    v_j   := public.draft_insight_action(v_act[2]);
    v_w   := public.draft_insight_action(v_act[3]);
    perform set_config('role', v_me, true);
    v_txt := (select concat_ws(' ', kind, trim_scale(value), is_active, (ends_at - now())::text) from public.promos
               where id = (v_ref ->> 'id')::uuid and branch_id = v_b and code = v_ref ->> 'code' and code ~ '^AI[0-9A-F]{6}$');
    v_out := pg_temp.ck(v_out, 'draft promo: percent capped at 30, off, 14 days', v_txt = 'percent_off 30 f 14 days', v_txt);
    v_txt := (select concat_ws('|', name, days_of_week::text, start_time, end_time, discount_type, trim_scale(discount_value), is_active)
                from public.happy_hours where id = (v_j ->> 'id')::uuid and branch_id = v_b);
    v_out := pg_temp.ck(v_out, 'draft happy hour: the slow daypart, a clean name, off',
      v_txt = 'Happy hour in the afternoon|{1,2,3,4}|14:00:00|16:59:00|percent|15|f', v_txt);
    v_txt := (select concat_ws('|', channel, label, created_by = v_owner, code = v_w ->> 'code')
                from public.marketing_links where id = (v_w ->> 'id')::uuid and branch_id = v_b);
    v_out := pg_temp.ck(v_out, 'draft link: its channel and code, no placeholder in the label', v_txt = 'tiktok|AI analyst|t|t', v_txt);
    v_out := pg_temp.ck(v_out, 'drafts: the action keeps its reference', (select count(*) from public.insight_actions
        where report_id = v_month and status = 'drafted' and draft_ref in (v_ref, v_j, v_w)) = 3);
    v_txt := pg_temp.try_('authenticated', format('select public.draft_insight_action(%L)', v_act[1]));
    v_out := pg_temp.ck(v_out, 'drafts: not twice', v_txt = 'ERR P0001 bad_transition', v_txt);

    insert into public.insight_actions (report_id, branch_id, position, kind, metric, baseline)
    values (v_month, v_b, 9, 'price_review', 'orders', 25) returning id into v_id;
    v_txt := pg_temp.try_('authenticated', format('select public.draft_insight_action(%L)', v_id));
    v_out := pg_temp.ck(v_out, 'drafts: advice has none', v_txt = 'ERR P0001 not_draftable', v_txt);
    insert into public.insight_actions (report_id, branch_id, position, kind, metric)
    values (v_month, v_b, 10, 'free_delivery', 'ch_delivery') returning id into v_id;
    perform set_config('role', 'authenticated', true);
    v_ref := public.draft_insight_action(v_id);
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'draft free delivery: off, no value', (select kind = 'free_delivery' and value = 0 and not is_active
        from public.promos where id = (v_ref ->> 'id')::uuid));

    -- Every move from every state; "=" marks an allowed one with where it lands.
    v_txt := '';
    for b in select s.s as from_s, t.t as to_s, d.d as drafted
               from unnest(array['suggested','drafted','done','judged','dismissed','expired']) with ordinality s(s, n)
              cross join unnest(array['done','dismissed','suggested']) with ordinality t(t, n)
              cross join unnest(array[false, true]) d(d)
              where d.d = (s.s = 'drafted') or (d.d and s.s = 'done')
              order by s.n, d.d, t.n loop
      update public.insight_actions set status = case b.from_s when 'judged' then 'done' else b.from_s end,
             outcome = case b.from_s when 'judged' then '{}'::jsonb end,
             draft_ref = case when b.drafted then '{"table":"promos"}'::jsonb end where id = v_id;
      v_hash := pg_temp.try_('authenticated', format(
        'select x ->> ''status'' || (x ->> ''done_at'' is not null)::text || coalesce(x ->> ''done_by'' = %L, false)::text
           from public.set_insight_action_status(%L, %L) x', v_owner, v_id, b.to_s));
      if v_hash not in ('ERR P0001 bad_transition') then
        v_txt := v_txt || b.from_s || case when b.drafted and b.from_s <> 'drafted' then '+draft' else '' end || '>' || b.to_s || '=' || v_hash || '; ';
      end if;
    end loop;
    v_out := pg_temp.ck(v_out, 'moves: exactly the allowed ones', v_txt =
      'suggested>done=ok donetruetrue; suggested>dismissed=ok dismissedfalsefalse; '
      'drafted>done=ok donetruetrue; drafted>dismissed=ok dismissedfalsefalse; '
      'done>suggested=ok suggestedfalsefalse; done+draft>suggested=ok draftedfalsefalse; '
      'dismissed>suggested=ok suggestedfalsefalse; ', v_txt);
    v_txt := pg_temp.try_('authenticated', format('select public.set_insight_action_status(%L, ''expired'')', v_id));
    v_out := pg_temp.ck(v_out, 'moves: nobody can set expired', v_txt = 'ERR P0001 bad_transition', v_txt);
  exception when others then v_out := pg_temp.ck(v_out, 'section 6', false, sqlerrm);
  end;

  -- 7. The next report judges what was done
  begin
    insert into public.insight_actions (report_id, branch_id, position, kind, metric, baseline, status, done_at, text)
    values (v_week, v_b, 1, 'happy_hour', 'orders', 1000000, 'done', (select period_end + 1 from public.insight_reports where id = v_week), '{"title":{"en":"Fill the {{slow_dp}}"}}'),
           (v_week, v_b, 2, 'feature_item', 'gone_metric', 5, 'done', (select period_end + 1 from public.insight_reports where id = v_week),
            '{"title":{"en":"Push {{item1}}","th":"ดัน {{item1}}"}}'),
           (v_week, v_b, 3, 'price_review', 'orders', 1, 'suggested', null, '{}'),
           (v_week, v_b, 4, 'free_delivery', 'orders', 1, 'dismissed', null, '{}'),
           (v_week, v_b, 5, 'promo_percent', 'orders', 1, 'drafted', null, '{}'),
           (v_week, v_b, 6, 'slow_hours_review', 'orders', 1, 'done', now() + interval '30 days', '{}');
    insert into public.insight_reports (branch_id, period_kind, period_start, period_end)
    select v_b, 'week', period_start + 7, period_end + 7 from public.insight_reports where id = v_week returning id into v_next;
    v_j := private.insights_payload(v_next, false);
    v_txt := (select string_agg(position || ' ' || status || ' ' || coalesce(outcome ->> 'verdict', '-'), ', ' order by position)
                from public.insight_actions where report_id = v_week);
    v_out := pg_temp.ck(v_out, 'next report: done is judged, suggested expires, the rest stays',
      v_txt = '1 done worse, 2 done unknown, 3 expired -, 4 dismissed -, 5 drafted -, 6 done -', v_txt);
    v_out := pg_temp.ck(v_out, 'next report: the outcome is this report''s own figure', (select a.outcome =
        jsonb_build_object('report_id', v_next, 'before', 1000000, 'after', i.metrics -> 'm' -> 'orders' -> 0,
          'change_pct', private.insights_pct((i.metrics -> 'm' -> 'orders' ->> 0)::numeric, 1000000), 'verdict', 'worse')
        and jsonb_array_length(i.outcomes) = 2 and i.outcomes -> 0 ->> 'action_id' = a.id::text
        from public.insight_actions a, public.insight_reports i where a.report_id = v_week and a.position = 1 and i.id = v_next),
      (select outcomes::text from public.insight_reports where id = v_next));
    v_out := pg_temp.ck(v_out, 'next report: a title keeps its own report''s dish; one that cannot be filled is null',
      (select outcomes -> 1 -> 'title' = '{"en":"Push Pad Thai","th":"ดัน Pad Thai"}' and outcomes -> 0 -> 'title' = 'null'
         from public.insight_reports where id = v_next), (select outcomes::text from public.insight_reports where id = v_next));
    v_out := pg_temp.ck(v_out, 'next report: the AI gets verdicts and what was turned down', v_j -> 'dismissed_kinds' = '["free_delivery"]'
      and v_j -> 'outcomes' = '[{"kind":"happy_hour","metric":"orders","verdict":"worse"},{"kind":"feature_item","metric":"gone_metric","verdict":"unknown"}]',
      ((v_j -> 'outcomes') || (v_j -> 'dismissed_kinds'))::text);
    v_j := private.insights_payload(v_next, false);
    v_out := pg_temp.ck(v_out, 'next report: a retry judges nothing twice', (select jsonb_array_length(outcomes) = 2 and attempts = 2
        from public.insight_reports where id = v_next));
    v_out := pg_temp.ck(v_out, 'next report: the month''s actions are untouched',
      not exists (select 1 from public.insight_actions where report_id = v_month and outcome is not null and outcome <> '{}'));
  exception when others then v_out := pg_temp.ck(v_out, 'section 7', false, sqlerrm);
  end;

  -- 8. Retries, giving up, no feature, silence
  begin
    -- Everything still queued belongs to the quieter demo branches: finish it, no orders = no message.
    perform set_config('role', 'service_role', true);
    v_j := public.insights_claim(10);
    perform set_config('role', v_me, true);
    v_n := (select count(*) from public.notifications_outbox where template like 'insights\_%');
    update public.insight_reports set metrics = jsonb_set(metrics, '{m,orders,0}', '0') where status = 'generating' and id <> v_next;
    perform public.insights_complete((x ->> 'report_id')::uuid, '{"status":"numbers_only","numbers_reason":"thin_data","ai_calls":0}')
       from jsonb_array_elements(v_j) x;
    v_out := pg_temp.ck(v_out, 'no orders: finished without a message', not exists (select 1 from public.insight_reports
        where status in ('queued','generating') and id <> v_next)
      and not exists (select 1 from public.insight_reports where branch_id <> v_b and sent_at is null)
      and (select count(*) from public.notifications_outbox where template like 'insights\_%') = v_n);

    v_out := pg_temp.ck(v_out, 'retry: not before 10 minutes', public.insights_claim(3) = '[]');
    update public.insight_reports set updated_at = now() - interval '11 minutes' where id = v_next;
    v_j := public.insights_claim(3);
    v_out := pg_temp.ck(v_out, 'retry: a crashed run is taken again', v_j -> 0 ->> 'report_id' = v_next::text
      and (select attempts = 3 from public.insight_reports where id = v_next));
    update public.insight_reports set updated_at = now() - interval '11 minutes' where id = v_next;
    v_out := pg_temp.ck(v_out, 'retry: three times at most', public.insights_claim(3) = '[]');

    -- The week that never came back, and an "Ask again" that never came back.
    update public.insight_reports set status = 'generating', regenerating = true, attempts = 3, updated_at = now() - interval '11 minutes' where id = v_month;
    v_n := (select count(*) from net.http_request_queue where url like '%/functions/v1/insights-report%');
    perform private.insights_tick();
    v_txt := (select string_agg(status || ' ' || last_error || regenerating::text, ', ' order by status) from public.insight_reports where id in (v_next, v_month));
    v_out := pg_temp.ck(v_out, 'give up: failed, but a finished report keeps its text', v_txt = 'failed gave_up: false, ready gave_up: false', v_txt);
    perform private.insights_payload(v_month, true);
    update public.insight_reports set attempts = 1, updated_at = now() - interval '11 minutes' where id = v_month;
    v_j := public.insights_claim(3);
    v_out := pg_temp.ck(v_out, 'retry: a crashed "Ask again" keeps its figures and stays one', jsonb_array_length(v_j) = 1
      and v_j -> 0 ->> 'report_id' = v_month::text and v_j -> 0 -> 'regen' = 'true' and v_j -> 0 -> 'metrics' = v_metrics
      and (select metrics = v_metrics and regenerating and attempts = 2 from public.insight_reports where id = v_month), ((v_j -> 0) - 'metrics')::text);
    update public.insight_reports set attempts = 3, updated_at = now() - interval '11 minutes' where id = v_month;
    perform private.insights_tick();
    v_txt := (select status || ' ' || regenerating from public.insight_reports where id = v_month);
    v_out := pg_temp.ck(v_out, 'give up: also the second time', v_txt = 'ready false', v_txt);

    v_hash := (select md5(string_agg(i::text, '|' order by id)) from public.insight_reports i);
    perform private.insights_tick();
    v_out := pg_temp.ck(v_out, 'quiet: nothing due, no write and no call',
      v_hash = (select md5(string_agg(i::text, '|' order by id)) from public.insight_reports i)
      and (select count(*) from net.http_request_queue where url like '%/functions/v1/insights-report%') = v_n);

    -- A branch without the feature: never queued by the tick; a stray row is refused, nothing is sent.
    select br.id into v_other from public.branches br
     where br.is_active and not private.branch_feature_on(br.id, 'ai_analyst') order by br.id limit 1;
    if v_other is null then
      v_out := pg_temp.ck(v_out, 'no feature: some branch must be without it', false);
    else
      insert into public.insight_reports (branch_id, period_kind, period_start, period_end)
      values (v_other, 'week', current_date - 14, current_date - 8) returning id into v_id;
      v_j := public.insights_claim(3);
      v_out := pg_temp.ck(v_out, 'no feature: refused at claim', v_j = '[]' and (select status = 'failed' and last_error = 'feature_off'
          and metrics is null and attempts = 3 from public.insight_reports where id = v_id), v_j::text);
      update public.insight_reports set updated_at = now() - interval '1 hour' where id = v_id;
      perform private.insights_tick();
      v_out := pg_temp.ck(v_out, 'no feature: stays refused', (select last_error = 'feature_off' from public.insight_reports where id = v_id)
        and (select count(*) from net.http_request_queue where url like '%/functions/v1/insights-report%') = v_n);
      update public.insight_reports set status = 'ready' where id = v_id;
      perform pg_temp.as_(v_owner, true);
      v_txt := pg_temp.try_('authenticated', format('select public.insights_ask_again(%L)', v_id));
      v_out := pg_temp.ck(v_out, 'no feature: ask again refused', v_txt = 'ERR P0001 feature_off', v_txt);
      perform pg_temp.as_(null);
    end if;
  exception when others then v_out := pg_temp.ck(v_out, 'section 8', false, sqlerrm);
  end;

  -- 9. Access
  begin
    perform pg_temp.as_(null);
    v_txt := (select string_agg(pg_temp.try_('anon', 'select count(*) from public.' || t), ' ') from unnest(array['insight_reports','insight_actions','insight_usage','insight_mutes']) t);
    v_out := pg_temp.ck(v_out, 'anon: no table', (select count(*) from regexp_matches(v_txt, 'ERR 42501 permission denied', 'g')) = 4, v_txt);
    v_out := pg_temp.ck(v_out, 'functions: anon none; signed-in users only the four; RLS on', not exists (
        select 1 from pg_proc p where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
           and (p.proname like 'insights\_%' or p.proname in ('set_insight_action_status','draft_insight_action','platform_ai_costs'))
           and (has_function_privilege('anon', p.oid, 'execute')
                or has_function_privilege('authenticated', p.oid, 'execute') <> (p.proname in
                     ('insights_ask_again','set_insight_action_status','draft_insight_action','platform_ai_costs'))))
      and has_function_privilege('service_role', 'public.insights_claim(integer)', 'execute')
      and has_function_privilege('service_role', 'public.insights_complete(uuid, jsonb)', 'execute')
      and (select bool_and(relrowsecurity) and count(*) = 4 from pg_class
            where relnamespace = 'public'::regnamespace and relname in ('insight_reports','insight_actions','insight_usage','insight_mutes')));
    perform pg_temp.as_(v_owner);
    v_hash := format('select (select count(*) from public.insight_reports where branch_id = %1$L) || '' '' || (select count(*) from public.insight_actions where branch_id = %1$L)
      || '' '' || (select count(*) from public.insight_usage where branch_id = %1$L) || '' '' || (select count(*) from public.insight_mutes)', v_b);
    v_txt := pg_temp.try_('authenticated', v_hash);
    v_out := pg_temp.ck(v_out, 'owner: reads the branch''s rows, not another person''s mute', v_txt = 'ok ' ||
      (select count(*) from public.insight_reports where branch_id = v_b) || ' ' || (select count(*) from public.insight_actions where branch_id = v_b) || ' 1 0'
      and v_txt not like 'ok 0%', v_txt);
    v_txt := pg_temp.try_('authenticated', 'update public.insight_reports set status = ''ready'' where true returning 1') || ' / '
      || pg_temp.try_('authenticated', 'delete from public.insight_usage where true returning 1') || ' / '
      || pg_temp.try_('authenticated', format('insert into public.insight_mutes (user_id, restaurant_id) values (%L, %L) returning 1', v_manager, c_demo));
    v_out := pg_temp.ck(v_out, 'owner: cannot write reports, usage or another person''s mute', v_txt like 'ERR 42501 % / ERR 42501 % / ERR 42501 %', v_txt);
    perform pg_temp.as_(v_cashier);
    v_txt := pg_temp.try_('authenticated', v_hash);
    v_out := pg_temp.ck(v_out, 'cashier: no rows', v_txt = 'ok 0 0 0 0', v_txt);
    perform pg_temp.as_(gen_random_uuid());
    v_txt := pg_temp.try_('authenticated', 'select (select count(*) from public.insight_reports) + (select count(*) from public.insight_actions) + (select count(*) from public.insight_usage) + (select count(*) from public.insight_mutes)');
    v_out := pg_temp.ck(v_out, 'a stranger: no rows at all', v_txt = 'ok 0', v_txt);
    perform pg_temp.as_(v_manager);
    v_txt := pg_temp.try_('authenticated', 'with d as (delete from public.insight_mutes where restaurant_id = ''' || c_demo || ''' returning 1) select count(*) from d');
    v_out := pg_temp.ck(v_out, 'mutes: can be taken back', v_txt = 'ok 1', v_txt);
  exception when others then v_out := pg_temp.ck(v_out, 'section 9', false, sqlerrm);
  end;

  -- 10. The platform's cost view
  begin
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', 'select public.platform_ai_costs(3)');
    v_out := pg_temp.ck(v_out, 'costs: platform admins only', v_txt like 'ERR 42501 %', v_txt);
    perform pg_temp.as_(v_owner, true);
    v_j := public.platform_ai_costs(3);
    v_out := pg_temp.ck(v_out, 'costs: the demo''s calls this month', exists (select 1 from jsonb_array_elements(v_j) x
        where (x ->> 'restaurant_id')::uuid = c_demo and (x ->> 'month')::date = date_trunc('month', now() at time zone 'UTC')::date
          and (x ->> 'analyst_calls')::int = 4 and (x ->> 'analyst_cost')::numeric = 0.007
          and (x ->> 'total_cost')::numeric = 0.007 + (x ->> 'import_cost')::numeric), v_j::text);
  exception when others then v_out := pg_temp.ck(v_out, 'section 10', false, sqlerrm);
  end;

  -- 11. A figure query that fails: counted, retried, then given up. It replaces insights_metrics.
  begin
    perform pg_temp.as_(null);
    execute $x$create or replace function private.insights_metrics(p_branch uuid, p_kind text, p_from date, p_to date) returns jsonb
      language plpgsql stable security definer set search_path = public, pg_temp as $y$ begin raise exception 'boom'; end $y$$x$;
    update public.insight_reports set status = 'queued', attempts = 0, ai = null, numbers_reason = null, last_error = null where id = v_next;
    for i in 1..3 loop
      v_j := public.insights_claim(3);
      v_out := pg_temp.ck(v_out, 'figures fail ' || i || ': counted, not lost', v_j = '[]' and (select status = 'failed' and attempts = i and last_error = 'boom'
          from public.insight_reports where id = v_next), v_j::text);
      update public.insight_reports set updated_at = now() - interval '11 minutes' where id = v_next;
    end loop;
    perform private.insights_tick();
    v_txt := (select status || ' ' || last_error from public.insight_reports where id = v_next);
    v_out := pg_temp.ck(v_out, 'figures fail: given up with the reason', v_txt = 'failed gave_up: boom', v_txt);
  exception when others then v_out := pg_temp.ck(v_out, 'section 11', false, sqlerrm);
  end;

  -- 12. Where the tick's call goes. Last: it replaces private.get_setting, so no settings row is written.
  begin
    execute $x$create or replace function private.get_setting(p_key text) returns text
      language plpgsql stable security definer set search_path = private, pg_temp as $y$ begin
        if current_setting('x.' || p_key, true) = 'boom' then raise exception 'boom'; end if;
        return current_setting('x.' || p_key, true); end $y$$x$;
    update public.insight_reports set status = 'queued', attempts = 0, last_error = null where id = v_next;
    for b in select * from (values
      ('plain',         'https://dry.invalid/functions/v1/notify-worker',           '',       'https://dry.invalid/functions/v1/insights-report - {"action": "tick"}'),
      ('query, secret', ' https://dry.invalid/functions/v1/notify-worker?region=x ', 's3cret', 'https://dry.invalid/functions/v1/insights-report?region=x "s3cret" {"action": "tick"}'),
      ('unknown shape', 'https://dry.invalid/functions/v1/notify-worker/v2',        's3cret', 'no call'),
      ('not set',       '',                                                         's3cret', 'no call'),
      ('a failed kick', 'boom',                                                     '',       'no call')) v(name, url, secret, want)
    loop
      perform set_config('x.notify_worker_url', b.url, true), set_config('x.notify_worker_secret', b.secret, true);
      select coalesce(max(id), 0) into v_n from net.http_request_queue;
      perform private.insights_tick();
      v_txt := coalesce((select string_agg(concat_ws(' ', q.url, coalesce((q.headers -> 'x-worker-secret')::text, '-'), convert_from(q.body, 'UTF8')::jsonb), ', ')
                           from net.http_request_queue q where q.id > v_n and q.url like 'https://dry.invalid/%'), 'no call');
      v_out := pg_temp.ck(v_out, 'tick, notify_worker_url ' || b.name || ': the report waits', v_txt = b.want
        and (select status = 'queued' from public.insight_reports where id = v_next), v_txt);
    end loop;
  exception when others then v_out := pg_temp.ck(v_out, 'section 12', false, sqlerrm);
  end;

  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'pass', count(*) filter (where (x ->> 'ok')::boolean),
      'fail', count(*) filter (where not (x ->> 'ok')::boolean),
      'failed', coalesce(jsonb_agg(x - 'ok' order by o) filter (where not (x ->> 'ok')::boolean), '[]'),
      'passed', coalesce(jsonb_agg(x ->> 'n' order by o) filter (where (x ->> 'ok')::boolean), '[]'),
      'role', current_user, 'session', session_user)
      from jsonb_array_elements(v_out) with ordinality as e(x, o));
end $dry$;

rollback;
