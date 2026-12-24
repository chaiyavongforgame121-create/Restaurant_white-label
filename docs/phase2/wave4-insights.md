# Phase 2 wave 4: AI analyst (C2) and customer map (C3)

Status: spec, 2026-12-16. Owner notes covered: note 2 (pull and analyse the data, compare week on week and month
on month, use promotions and the menu, advise how to raise sales), the AI analyst and its weekly/monthly marketing
plan (Area C2), and the customer map (Area C3, decision Q19).

Builds on wave 0 (`wave0-foundation.md`: feature registry, per-person language, notification catalog, units),
wave 1 (`wave1-favorites-links-units.md` §3: link tracking) and the wave-2 AI pattern
(`wave2-ai-import-signage.md`: raw fetch to Claude Haiku 5.5, `readAnthropicMessage`, `costUsd`). It edits no wave 0-3
file outside the registry step (§13.2), and it never touches the hot paths (menu, item sheet, checkout, kitchen, till).

---

## 0. Decisions

| # | Decision | Why |
|---|---|---|
| I1 | Feature keys are wave 0's `ai_analyst` and `customer_map`. Neither has a per-branch switch, so `private.branch_feature_on(branch, key)` = granted. Off for every restaurant; the demo (3333) already has both in `20261217100100_phase2_demo_feature_grants.sql`. Nothing to grant. | Owner: new features off except the demo. |
| I2 | Every figure is computed in SQL: the period metrics, percent changes, last-year values and the "did it work" verdicts. TypeScript only formats them. The AI writes words with placeholders (`{{net_sales.change}}`) and never a digit; the page fills the placeholders from the SQL figures. | "Every number computed in SQL; AI only writes text." |
| I3 | The AI input is built by one SQL function (`private.insights_metrics`) from a fixed list of aggregate keys plus dish names, promo codes and link channels. No customer row, name, email, phone or address is read into it. The existing report RPCs are not reused: they gate on `auth.uid()` and `get_branch_customers_report` returns `top_customers` with names. | PII boundary in one place; no service-role impersonation. |
| I4 | Model `claude-haiku-5-5` as a constant, raw `fetch` to `https://api.anthropic.com/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`, `output_config: { effort: 'low', format: { type: 'json_schema', schema } }`, no `thinking`, no `temperature`, no prefill. The same shape as wave 2's import-menu. | Owner decision; Haiku 5.5 ($0.10 / $0.50 per MTok). |
| I5 | No `ANTHROPIC_API_KEY` → stub mode: a canned valid answer (`STUB_REPLY`) goes through the same validator and store path, marked `ai_mode = 'stub'`, cost 0. The page shows "Sample text – AI not connected". | Vendor stub rule; the demo works before a key exists. |
| I6 | Fallbacks are numbers-only reports, never a missing report: fewer than 10 non-cancelled orders (`thin_data`), AI cap reached (`ai_cap`), Anthropic error, refusal or invalid text after one retry (`ai_failed`, `ai_refused`, `ai_invalid`). | Owner extras list: "AI down still sends a numbers report; low-order branches get a short numbers report". |
| I7 | Caps: 20 AI calls per branch per calendar month (UTC), 3 "Ask again" per branch per month (Q5), 3,000 AI calls per month platform-wide (≈ $6 at the token sizes below). Past a cap the report is numbers-only. | Q5 = ข: everything in $49 with caps. |
| I8 | Schedule: Monday 07:00 branch-local for the previous Monday-Sunday; the 1st at 07:00 for the previous month. A branch whose feature turns on gets its latest due periods within 5 minutes (a welcome report). One notification per branch per day, also when both are due the same day. | Analysis Area I defaults. |
| I9 | Delivery: push and email (email only when the worker's Brevo is on, as every template) to each active staff member whose role holds `reports.view` (owner, admin, manager) at the branch, in their `staff_members.preferred_language`. Each person can mute a restaurant's reports (`insight_mutes`). The report page is always there. Insight emails stop at 150 a day platform-wide (Brevo free 300/day is shared). | "Delivered in the recipient's language via the wave-0 catalog; email when Brevo is on; always in admin." |
| I10 | Hex cells are computed in SQL on a flat projection around the branch (equirectangular, pointy-top axial hexes, two sizes). No `h3-js`: it is ~1 MB of emscripten JS and would need raw coordinates outside the database. Raw customer coordinates never leave SQL; the browser gets cell indexes and counts. | "No paid map service; no heavy dependency." |
| I11 | Map display uses the existing `@favornoms/maps` `MapView` (Mapbox GL, already an admin dependency, free tier 50k loads/month). Without `NEXT_PUBLIC_MAPBOX_TOKEN` the page shows the zone and ZIP lists only. | No new service. |
| I12 | Q19: new capabilities `customers.map` (owner, admin, manager) and `customers.export` (owner, admin). Cells and zones with fewer than 3 customers are never returned. Zone lists exist only at the coarse level (~5 km²) or by ZIP. Every zone list view and every export is written to `audit_logs`. Export = consenting customers only. | Owner decision Q19. |
| I13 | No new browser round trip on any existing screen. Each new screen reads with one RPC (map) or one parallel set of plain reads (reports); "Ask again" is one edge call with `FUNCTION_REGION_QUERY`. No realtime. | Speed rules. |

Skipped on purpose (ponytail): a dashboard card ("this week's report is ready"; the push and the sidebar entry cover
it), per-channel opt-outs (one mute switch per person), AI-drafted customer messages (`reengage_customers` is advice
only), a heat-map of raw points, and reports for a custom date range (Reports already does that).

---

## 1. Live facts checked (code and `packages/database/src/types.ts`, no database access)

| Fact | Source |
|---|---|
| `orders`: `branch_id, customer_id, channel (dine_in, pickup, delivery, qr_ordering), source ('web', 'counter', 'pos'…), status (pending … completed, cancelled, refunded), subtotal, discount_amount, promo_code, promo_discount, total, delivery_fee, delivery_address jsonb {line1, city, state, postal_code, lat?, lng?}, created_at`; wave 1 adds `marketing_link_id`. | types.ts; `place-order/index.ts:90,1071` |
| Money rules of the report RPCs: money excludes `cancelled` only; refunds come from `audit_logs (action 'refund', entity_type 'order', metadata.amount)`; promo use from `orders.promo_code`; delivery time = `delivered_at - orders.created_at` on `deliveries.status = 'delivered'`; dates are branch-local, inclusive end. | `20260908100000_branch_report_sections.sql` header and §1-§4 |
| `order_items`: `order_id, menu_item_id, combo_id, item_name, quantity, subtotal`. | same file §3 |
| `deliveries`: `order_id, branch_id, status (… delivered, failed, cancelled), dropoff_lat, dropoff_lng, delivered_at`. | types.ts |
| `customers` are per branch: `id, branch_id, restaurant_id, full_name, email, phone, marketing_consent boolean, preferred_language, total_orders, total_spent, last_order_at`. | types.ts; `export-csv/index.ts:5` |
| `customer_addresses`: `customer_id, lat, lng, postal_code, is_default, created_at`. | types.ts |
| `branches`: `geo_lat, geo_lng, timezone, settings (delivery_radius_km, distance_unit), restaurant_id, is_active, name`. | types.ts; `delivery-settings.ts:76`; wave 0 §4 |
| `promos.kind` ∈ `percent_off, fixed_off, free_delivery`; insert needs `branch_id, code, kind`, defaults for the rest. | `promos-manager.tsx:14,67`; `20260918140000_order_pipeline_integrity.sql:274` |
| `happy_hours`: `name, days_of_week int[] (0 = Sunday, extract(dow)), start_time, end_time (inclusive, between), discount_type percent|fixed, discount_value, applies_to_item_ids, applies_to_category_ids, is_active`. Admin page `/b/{id}/menu/happy-hours`. | types.ts; `20260922100000_exact_unit_prices.sql:52-62` |
| `marketing_links (branch_id, code default random 7 chars, channel check 10 values, label)`; insert by `promos.manage`; `link_clicks (link_id, clicked_at, confirmed_at)`, `link_click_daily (link_id, day, clicks)`. | wave 1 §3.1 |
| `role_capabilities (role, capability)` primary key; `private.staff_has_capability(branch, cap)` (platform admin, `restaurants.owner_user_id`, active staff row covering the branch; minus `app_metadata.denied_capabilities`); `private.user_capability_denied(user_id, cap)`; admin `Capability` union in `apps/admin/src/lib/capabilities.ts`. | `20261123100000_per_account_denied_capabilities.sql:55,118` |
| `audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)`; the Activity page prints `action` raw. | `20261112100000_delete_removed_staff_member.sql:235`; `activity/page.tsx:45` |
| `notifications_outbox (branch_id, channel, recipient_type, recipient_id, template, variables)`; staff recipients are `staff_members.id`, language `staff_members.preferred_language` (wave 0), email to the auth user; `in_app` is a no-op. Unknown template renders as raw English. | `notify-worker/index.ts:13,489-599` |
| Catalog: `notify-catalog-<area>.ts` spread into `CATALOG`; `notifyLink` sends every `staff` template to `/b/{branch}/orders` (`low_stock` → `inventory`). | `notify-catalog.ts:11,365` |
| Cron → edge pattern: `private.get_setting('supabase_url'/'service_role_key')` + `net.http_post` with `Bearer <service key>`; the function treats `token === SUPABASE_SERVICE_ROLE_KEY` as internal. **Not used here:** live has neither setting, so that call never goes out, and no service key is stored for this. The tick copies `private.tick_group_orders` instead (§3.11): live has `notify_worker_url`, and no `notify_worker_secret` yet. | `20260908111000_…:692`; `dispatch-driver/index.ts:60-79`; `20261219100000_group_orders_core.sql` ("Rounds due"); live read 2026-12-25 |
| Running a query "as nobody" inside a definer function is done with `set_config('request.jwt.claims', …, true)` at run time; a custom GUC in a function `SET` clause is refused on this project. Not needed here (I3). | `20260918190000_branch_setup.sql:339`; memory |
| `MapView({ center, zoom, onMapReady, fallback, interactive })`, `loadMapboxGl()`, token from `NEXT_PUBLIC_MAPBOX_TOKEN`; admin already depends on `@favornoms/maps`. | `packages/maps/src/map-view.tsx`, `gl.ts`, `token.ts` |
| `@favornoms/ui`: `Sheet side 'bottom'|'right'`, `Segmented`, `Card`, `Badge`, `Button`, `EmptyState`; no Select or Switch (native elements). | `packages/ui/src/components` |
| Sidebar entries `{ href, label, icon, feature?, capability }`; `sidebar-capabilities.test.ts` requires the page to contain `can('<capability>')`; `feature` entries are hidden when not entitled. Wave 1 labels its entry from its own namespace (`tm = useTranslations('marketing')`). | `sidebar.tsx:71-91,143-209`; wave 1 §3.5 |
| Admin i18n: `scripts/i18n/namespaces.json` + `node scripts/i18n/scaffold.mjs` → `apps/admin/src/i18n/messages.ts`; client namespaces under `/b` must be in `BACKOFFICE_NAMESPACES` (`sections.test.ts`). Server components can read any namespace. | `apps/admin/src/i18n/sections.ts` |
| `export-csv`: GET, `my_capabilities` must include `reports.view`, `402` when the restaurant is not entitled, CSV helpers and E.164 phones; existing `customers` kind exports every customer for any `reports.view` holder. | `export-csv/index.ts:1-123` |
| Reports range helpers `localDay(at, tz)`, `addDays(day, n)`. `FUNCTION_REGION_QUERY` from `@favornoms/database/env`. | `reports/_components/report-range.ts`; `export-buttons.tsx:7,51` |
| Customer drawer opens at `/b/{branch}/customers?customer=<uuid>` (needs `customers.view`). | `customers/page.tsx:31,52` |
| `private.branch_feature_on(p_branch_id, p_key)` is definer, revoked from `authenticated`, callable inside definer functions. | `20261217100000_phase2_foundation.sql:61` |
| Wave-2 AI cost log: `menu_import_units (job_id, cost_usd, updated_at)` joined to `menu_import_jobs (id, branch_id)`. | `wave2-ai-import-signage.md` §3.9 |

`types.ts` is not regenerated by this wave's slices (wave 0 F10): new tables and RPCs are called with the
`as never` cast pattern (`report-queries.ts`). Z4 regenerates once after both migrations are live.

---

## 2. AI analyst: data model (migration `20261223140000_ai_analyst.sql`)

Additive, idempotent, one transaction. Version assigned by the cross-check (last of wave 4, because it is applied last:
its tick must not start before `notify-worker` knows the insight templates; `wave4-catering-meal-plans.md` §18). Needs wave 0
(`branch_feature_on`, `staff_members.preferred_language`), wave 1's link tracking and wave 2's `menu_import_*`
tables live.

```sql
begin;

-- A. Reports: one row per branch, kind and period.
create table if not exists public.insight_reports (
  id             uuid        primary key default gen_random_uuid(),
  branch_id      uuid        not null references public.branches(id) on delete cascade,
  period_kind    text        not null check (period_kind in ('week','month')),
  period_start   date        not null,
  period_end     date        not null,
  status         text        not null default 'queued'
                 check (status in ('queued','generating','ready','numbers_only','failed')),
  attempts       smallint    not null default 0,
  metrics        jsonb,                       -- §3.3, written by SQL only, < 10 KB
  outcomes       jsonb       not null default '[]'::jsonb,  -- earlier actions judged by this report (§3.6)
  ai             jsonb,                       -- validated text with placeholders; null when numbers_only
  ai_mode        text        check (ai_mode in ('ai','stub')),
  numbers_reason text        check (numbers_reason in ('thin_data','ai_cap','ai_failed','ai_refused','ai_invalid')),
  model          text,
  tokens_in      integer,
  tokens_out     integer,
  cost_usd       numeric(10,6),
  regen_count    smallint    not null default 0,
  regenerating   boolean     not null default false,
  last_error     text,
  sent_at        timestamptz,                 -- notification queued (never for a regeneration)
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint insight_reports_period_key unique (branch_id, period_kind, period_start),
  constraint insight_reports_period_order check (period_end >= period_start)
);
create index if not exists insight_reports_work_idx
  on public.insight_reports (status, updated_at) where status in ('queued','generating','failed');

-- B. Suggested actions and what became of them.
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

-- C. Monthly usage per branch (caps and the platform cost view).
create table if not exists public.insight_usage (
  branch_id uuid          not null references public.branches(id) on delete cascade,
  month     date          not null,            -- first day of the UTC month
  ai_calls  integer       not null default 0,
  regens    integer       not null default 0,
  cost_usd  numeric(12,6) not null default 0,
  primary key (branch_id, month)
);

-- D. Who does not want the push/email (the page stays readable).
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
  using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all on public.insight_reports, public.insight_actions, public.insight_usage, public.insight_mutes
  from anon, authenticated;
grant select on public.insight_reports, public.insight_actions, public.insight_usage to authenticated;
grant select, insert, delete on public.insight_mutes to authenticated;
-- Every write to reports, actions and usage goes through the definer functions of §3.
```

Footprint: metrics ≈ 3-4 KB, AI text ≈ 1.5 KB per language, both TOASTed (compressed). About 64 reports a branch a
year, so ≈ 0.3 MB a branch a year; reports older than 13 months are deleted (§3.4). 100 branches ≈ 30 MB a year.

---

## 3. AI analyst: SQL functions

All `security definer`, `set search_path = public, pg_temp` (plus `net, private` where they call them). Helpers in
`private` are `revoke all … from public, anon, authenticated`.

### 3.1 Pure helpers

```sql
create or replace function private.insights_pct(p_cur numeric, p_prev numeric)
returns numeric language sql immutable as $$
  select case when p_cur is null or p_prev is null or p_prev = 0 then null
              else round((p_cur - p_prev) / abs(p_prev) * 100, 1) end $$;

create or replace function private.insights_lower_better(p_metric text)
returns boolean language sql immutable as $$
  select p_metric in ('cancelled','cancel_rate','refunds','avg_delivery_min') $$;

-- ±5 % is "about the same".
create or replace function private.insights_verdict(p_before numeric, p_after numeric, p_lower_better boolean)
returns text language sql immutable as $$
  select case
    when p_before is null or p_after is null then 'unknown'
    when p_before = 0 and p_after = 0 then 'flat'
    when p_before = 0 then case when p_lower_better then 'worse' else 'improved' end
    when abs((p_after - p_before) / abs(p_before)) < 0.05 then 'flat'
    when (p_after > p_before) <> coalesce(p_lower_better, false) then 'improved'
    else 'worse' end $$;
```

### 3.2 `private.insights_window(p_branch uuid, p_from date, p_to date, p_tz text) returns jsonb` (stable)

One window, branch-local dates, `p_to` inclusive: `t0 = p_from::timestamp at time zone p_tz`,
`t1 = (p_to + 1)::timestamp at time zone p_tz`. CTEs: `o` = the branch's orders with `created_at` in `[t0, t1)`;
`sold` = `o` minus `cancelled`. Same rules as the report RPCs (§1). Output keys (all numbers):

| Key | Formula |
|---|---|
| `orders` | `count(sold)` |
| `gross_sales` | `sum(sold.subtotal)` |
| `discounts` | `sum(sold.discount_amount)` |
| `refunds` | `sum(audit_logs.metadata->>'amount')` for `action='refund', entity_type='order'`, branch, in window |
| `net_sales` | `gross_sales - discounts - refunds` |
| `avg_order` | `avg(sold.total)` |
| `cancelled`, `cancel_rate` | `count(o where cancelled)`; that ÷ `count(o)` × 100, 1 decimal |
| `customers` | distinct `sold.customer_id` (not null) |
| `new_customers` | of those, the ones whose first non-cancelled order at this branch is in `[t0, t1)` |
| `returning_customers` | `customers - new_customers` |
| `guest_orders` | `count(sold where customer_id is null)` |
| `ch_delivery`, `ch_pickup`, `ch_dine_in` | `count(sold)` by channel; `ch_dine_in` = `dine_in` + `qr_ordering` |
| `src_online`, `src_counter` | `coalesce(source,'web') not in ('counter','pos')` / `in (…)` |
| `dp_morning … dp_late` | `sum(subtotal - discount_amount)` of `sold` by local hour: 6-10, 11-13, 14-16, 17-20, 21-5 |
| `promo_orders`, `promo_discount`, `promo_sales` | `promo_code is not null`: count, `sum(promo_discount)`, `sum(subtotal - discount_amount)` |
| `deliveries`, `avg_delivery_min` | delivered `deliveries` joined to `sold`: count; `avg(delivered_at - orders.created_at)` minutes, 1 decimal |
| `link_clicks` | `link_clicks` confirmed in window + `link_click_daily` days in `[p_from, p_to]`, for the branch's links |
| `link_orders`, `link_sales` | `sold where marketing_link_id is not null`: count, `sum(subtotal - discount_amount)` |

Plus, for name lookups by the caller: `items` (top 50 by sales: `item_name → {qty, sales}` from `order_items` of
`sold`), `promos` (`promo_code → {orders, sales}`), `dow_sales` (ISO 1-7 → sales), `hour_orders` (0-23 → count),
`link_channels` (`channel → orders`). All money rounded to 2 decimals.

### 3.3 `private.insights_metrics(p_branch uuid, p_kind text, p_from date, p_to date) returns jsonb` (stable)

1. `tz` from the branch (`coalesce(nullif(timezone,''),'UTC')`).
2. Windows: previous = `(p_from - 7, p_to - 7)` for a week, the previous calendar month for a month. Last year =
   `(p_from - 364, p_to - 364)` (same weekdays) for a week, the same month a year earlier for a month.
3. `c`, `p`, `l` = `insights_window` of each. `has_ly = (l->>'orders')::int > 0`.
4. `m[key] = [cur, prev, ly or null, insights_pct(cur, prev), insights_pct(cur, ly)]` for every numeric key of §3.2.
5. Names (only when they exist; absent keys cannot be referenced by the AI):
   - `item1…item5`: top 5 dishes by sales in `c`; `m.itemN_sales`, `m.itemN_qty` with the same name's prev values.
   - `riser1`, `faller1`: the dish with the largest sales rise / fall vs `p`, among dishes with ≥ 3 sold in either
     window; `m.riser1_sales`, `m.faller1_sales`.
   - `promo1…promo3`: top 3 codes by orders; `m.promoN_orders`, `m.promoN_sales`.
   - `best_day` (ISO 1-7 of the highest-sales day), `peak_hour` (0-23, most orders), `slow_dp` (the daypart with the
     lowest sales among those with any order in `c` or `p`), `link_top_channel` (channel with most link orders).
6. Return `{v: 1, kind, from, to, tz, has_ly, m, names}`. The dry run asserts `octet_length(… ::text) < 10240`.

Example (trimmed):

```json
{ "v": 1, "kind": "week", "from": "2026-12-07", "to": "2026-12-13", "tz": "America/Los_Angeles", "has_ly": false,
  "m": { "net_sales": [4120.5, 3890.0, null, 5.9, null], "orders": [131, 125, null, 4.8, null],
         "cancel_rate": [3.1, 4.8, null, -35.4, null], "item1_sales": [612.0, 540.0, null, 13.3, null] },
  "names": { "item1": "Pad Thai", "promo1": "SAVE10", "best_day": 5, "peak_hour": 18, "slow_dp": "afternoon",
             "link_top_channel": "instagram" } }
```

### 3.4 `private.insights_enqueue_due() returns void`

```sql
insert into public.insight_reports (branch_id, period_kind, period_start, period_end)
select b.id, k.kind, k.ps, k.pe
  from public.branches b
  -- Shifted by 7 hours, so the "current" week or month flips at 07:00 local, not midnight.
  cross join lateral (select (now() at time zone coalesce(nullif(b.timezone,''),'UTC')) - interval '7 hours' as lt) l
  cross join lateral (values
    ('week',  date_trunc('week', l.lt)::date - 7, date_trunc('week', l.lt)::date - 1),
    ('month', (date_trunc('month', l.lt) - interval '1 month')::date, date_trunc('month', l.lt)::date - 1)
  ) k(kind, ps, pe)
 where b.is_active and private.branch_feature_on(b.id, 'ai_analyst')
on conflict (branch_id, period_kind, period_start) do nothing;

delete from public.insight_reports where period_end < current_date - interval '13 months';
```

Only the latest due period of each kind is ever created, so turning the feature on never back-fills a year.

### 3.5 Recipients: `private.insights_recipients(p_branch uuid, p_include_muted boolean) returns table (staff_id uuid, user_id uuid, lang text)`

```sql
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
```

### 3.6 `private.insights_payload(p_report_id uuid, p_regen boolean) returns jsonb`

Locks the row (`for update`), sets `status = 'generating'`, `attempts = attempts + 1`, `regenerating = p_regen`,
`updated_at = now()`. If `metrics` is null or `p_regen` is false, recomputes and stores
`metrics = private.insights_metrics(…)`. Then:

1. **Outcomes** (SQL, I2). For each action of this branch with `status = 'done'`, `outcome is null`, whose report
   has the same `period_kind`, an earlier `period_start`, and `done_at < (period_end + 1)` of this report: set
   `outcome = {report_id, before: baseline, after: m[metric][0], change_pct: insights_pct(after, before),
   verdict: insights_verdict(before, after, insights_lower_better(metric))}`, and append
   `{action_id, kind, metric, title: text.title, before, after, change_pct, verdict}` to this report's `outcomes`
   (the page shows "Did it work?" from it without a second read).
2. **Expired**. Unless `p_regen`: actions still `suggested` on earlier reports of the same kind → `expired`.
3. **Return**:

```json
{ "report_id": "…", "branch_id": "…", "period_kind": "week", "period_start": "…", "period_end": "…",
  "regen": false, "metrics": { … }, "langs": ["en","th"],
  "thin": false, "ai_allowed": true,
  "kinds": ["promo_percent","free_delivery","happy_hour","tracked_link_post","feature_item","price_review",
            "slow_hours_review","reengage_customers"],
  "dismissed_kinds": ["free_delivery"],
  "outcomes": [{ "kind": "happy_hour", "metric": "dp_afternoon", "verdict": "improved" }],
  "currency": "USD" }
```

- `langs` = `'en'` plus the distinct `lang` of `insights_recipients(branch, true)`, at most 4, sorted.
- `thin` = `m.orders[0] < 10`.
- `ai_allowed` = branch `insight_usage.ai_calls < 20` for the current UTC month and the platform's month sum
  `< 3000`.
- `kinds` = all eight, minus `tracked_link_post` when `private.branch_feature_on(branch, 'link_tracking')` is false
  (a link would count nothing).
- `dismissed_kinds` = kinds dismissed on the previous report of the same kind (suppressed one cycle).
- `outcomes` = this report's evaluations, kinds and verdicts only, for the AI to mention.

### 3.7 `public.insights_claim(p_limit integer default 3) returns jsonb` (service_role only)

```sql
for r in
  select id, branch_id from public.insight_reports
   where status = 'queued'
      or (status in ('failed','generating') and attempts < 3 and updated_at < now() - interval '10 minutes')
   order by created_at
   limit greatest(1, least(p_limit, 10))
   for update skip locked
loop
  if not private.branch_feature_on(r.branch_id, 'ai_analyst') then
    update … set status = 'failed', attempts = 3, last_error = 'feature_off' where id = r.id;
    continue;
  end if;
  begin
    v_out := v_out || jsonb_build_array(private.insights_payload(r.id, false));
  exception when others then
    -- The block's own writes (attempts + 1) were rolled back with it, so count the attempt here.
    update … set status = 'failed', attempts = attempts + 1, last_error = left(sqlerrm, 300), updated_at = now()
     where id = r.id;
  end;
end loop;
return v_out;   -- '[]' when nothing to do
```

### 3.8 `public.insights_ask_again(p_report_id uuid) returns jsonb` (authenticated)

Errors are `raise exception '<code>' using errcode = 'P0001'` unless noted.

1. Report not found → `not_found` (`P0002`).
2. `not (private.user_is_platform_admin() or private.staff_has_capability(r.branch_id,'reports.view'))` → `42501`.
3. `not private.branch_feature_on(r.branch_id,'ai_analyst')` → `feature_off`.
4. `r.status not in ('ready','numbers_only')` → `not_ready`.
5. `(r.metrics->'m'->'orders'->>0)::int < 10` → `thin_data`.
6. Upsert the month's usage row and lock it; `regens >= 3` → `regen_cap`; branch AI cap reached → `ai_cap`.
7. `regens = regens + 1`; `regen_count = regen_count + 1`.
8. `return private.insights_payload(p_report_id, true)`.

### 3.9 `public.insights_complete(p_report_id uuid, p_result jsonb) returns jsonb` (service_role only)

`p_result` = `{status: 'ready'|'numbers_only', ai_mode?, numbers_reason?, ai?, actions?[], model?, tokens_in?,
tokens_out?, cost_usd?, ai_calls (0-2), error?}` (built by the edge function, §4.3).

1. Lock the report; not `generating` → return `{"ok": false, "error": "not_generating"}`.
2. Store `status, ai, ai_mode, numbers_reason, model, tokens_in, tokens_out, cost_usd, last_error`,
   `regenerating = false`, `updated_at = now()`.
3. Actions: delete this report's actions still `suggested`; insert `p_result.actions` (≤ 3) with
   `position` after the kept ones, `baseline = metrics.m[metric][0]`, `branch_id` from the report. Unknown kinds or
   metrics are dropped (the check constraint plus `metric` must be a key of `metrics.m`).
4. Usage: upsert `(branch, date_trunc('month', now() at time zone 'UTC'))`, `ai_calls += ai_calls`,
   `cost_usd += coalesce(cost_usd, 0)`.
5. `perform private.insights_notify(branch)` (below).
6. Return `{"ok": true}`.

**`private.insights_notify(p_branch uuid) returns void`** (also called by the tick for branches whose report just
gave up, so one failed report never holds back the other's message):

1. Return if any report of the branch is `queued` or `generating` with `regenerating = false` (wait for the sibling;
   a Monday the 1st sends once).
2. `v_rows` = the branch's reports with `sent_at is null`, `status in ('ready','numbers_only')`.
3. Kinds = those rows with `(metrics->'m'->'orders'->>0)::int > 0`. Template: `insights_weekly_ready`,
   `insights_monthly_ready`, or `insights_both_ready` when both kinds are there. None → skip to step 5.
4. For each row of `insights_recipients(branch, false)`: one `push` row, and one `email` row while fewer than 150
   `insights_%` email rows were created in the last 24 hours:
   `(branch_id, channel, 'staff', staff_id, template, jsonb_build_object('branch_name', b.name))`.
5. `sent_at = now()` on `v_rows`. A regeneration never reaches here with `sent_at` null, so it never re-notifies.

### 3.10 Action functions (authenticated)

**`public.set_insight_action_status(p_action_id uuid, p_status text) returns jsonb`**: needs `reports.view` at the
action's branch (`42501`); allowed moves in §9.2, else `bad_transition`. `done` sets `done_at = now()`,
`done_by = auth.uid()`; back to `suggested` clears them. Returns the row as jsonb.

**`public.draft_insight_action(p_action_id uuid) returns jsonb`**: needs `promos.manage` (`42501`); the action must be
`suggested` (`bad_transition`) and of a draftable kind (`not_draftable`). Everything it creates is switched off:

| Kind | Insert |
|---|---|
| `promo_percent` | `promos (branch_id, code, kind 'percent_off', value clamp(params.percent, 5, 30) default 10, is_active false, ends_at now() + 14 days)`, `code = 'AI' || upper(substr(md5(gen_random_uuid()::text), 1, 6))`; one retry on `unique_violation` |
| `free_delivery` | `promos (…, kind 'free_delivery', value 0, is_active false, ends_at now() + 14 days)` |
| `happy_hour` | `happy_hours (branch_id, name left(coalesce(text.title.en, 'Happy hour'), 60), days_of_week '{1,2,3,4}', start_time, end_time, discount_type 'percent', discount_value clamp(params.percent, 5, 30) default 15, applies_to_item_ids '{}', applies_to_category_ids '{}', is_active false)`; times from the report's `metrics.names.slow_dp`: morning 06:00-10:59, lunch 11:00-13:59, afternoon 14:00-16:59, dinner 17:00-20:59, late 21:00-23:59 (Monday-Thursday, 0 = Sunday) |
| `tracked_link_post` | `marketing_links (branch_id, channel coalesce(params.channel, 'instagram'), label left(coalesce(text.title.en, 'AI analyst'), 80), created_by auth.uid())`; code from the column default |

Sets `status = 'drafted'`, `draft_ref = {table, id, code?}`. Returns `draft_ref`.

**`public.platform_ai_costs(p_months integer default 3) returns jsonb`**: `private.user_is_platform_admin()` else
`42501`. Per restaurant and UTC month for the last `p_months` (1-12): `analyst_calls`, `analyst_cost`
(`insight_usage`), `import_cost` (`menu_import_units` joined to `menu_import_jobs` by `updated_at` month),
`total_cost`. Ordered by month desc, total desc.

### 3.11 Tick and cron

```sql
create or replace function private.insights_tick() returns void
language plpgsql security definer set search_path = public, net, private, pg_temp as $$
declare v_url text; v_target text; v_secret text; v_headers jsonb; v_branch uuid;
begin
  perform private.insights_enqueue_due();
  -- Out of attempts: mark once (the SQL error text is kept after the prefix) and let the sibling's message go.
  for v_branch in
    with gave_up as (
      update public.insight_reports
         set status = case when ai is not null then 'ready' when numbers_reason is not null then 'numbers_only'
                           else 'failed' end,   -- an "Ask again" that gave up goes back to the text it had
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
  begin
    v_url := nullif(btrim(coalesce(private.get_setting('notify_worker_url'), '')), '');
    v_target := regexp_replace(v_url, '/notify-worker(\?.*)?$', '/insights-report\1');
    if v_url is not null and v_target <> v_url then   -- an unknown URL shape: nothing is posted
      v_secret := nullif(private.get_setting('notify_worker_secret'), '');
      v_headers := jsonb_build_object('Content-Type', 'application/json');
      if v_secret is not null then
        v_headers := v_headers || jsonb_build_object('x-worker-secret', v_secret);
      end if;
      perform net.http_post(url := v_target, body := jsonb_build_object('action', 'tick'),
        headers := v_headers, timeout_milliseconds := 5000);
    end if;
  exception when others then
    raise warning 'insights_tick kick: % (%)', sqlerrm, sqlstate;
  end;
end $$;

select cron.schedule('insights-tick', '*/5 * * * *', $$select private.insights_tick()$$);
```

The kick is the one of `private.tick_group_orders`. It carries no service key, and none is stored in the database for it.

### 3.12 Grants

```sql
revoke all on function private.insights_pct(numeric, numeric), private.insights_lower_better(text),
  private.insights_verdict(numeric, numeric, boolean), private.insights_window(uuid, date, date, text),
  private.insights_metrics(uuid, text, date, date), private.insights_enqueue_due(),
  private.insights_recipients(uuid, boolean), private.insights_payload(uuid, boolean),
  private.insights_notify(uuid), private.insights_tick()
  from public, anon, authenticated;
revoke all on function public.insights_claim(integer), public.insights_complete(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.insights_claim(integer), public.insights_complete(uuid, jsonb) to service_role;
revoke all on function public.insights_ask_again(uuid), public.set_insight_action_status(uuid, text),
  public.draft_insight_action(uuid), public.platform_ai_costs(integer) from public, anon;
grant execute on function public.insights_ask_again(uuid), public.set_insight_action_status(uuid, text),
  public.draft_insight_action(uuid), public.platform_ai_costs(integer) to authenticated;
commit;
```

---

## 4. Edge function `insights-report`

New `supabase/functions/insights-report/index.ts` (Deno) and `report-logic.ts` (pure, imports nothing, tested from
Vitest). Deployed with `--no-verify-jwt`, like `group-orders` (the tick sends no token), with
`_shared/entitlements.ts` for `featureNotEntitledBody`.

### 4.1 Two callers

| Caller | Request | Flow |
|---|---|---|
| Cron | `POST {"action": "tick"}`, no token; `x-worker-secret` when `NOTIFY_WORKER_SECRET` is set | With the secret set, a missing or wrong header → `403 forbidden` (constant-time compare). `EdgeRuntime.waitUntil(runBatches())`, answer `202 {"accepted": true}` at once. `runBatches`: loop `admin.rpc('insights_claim', {p_limit: 3})` → for each payload `run(payload)` then `admin.rpc('insights_complete', …)`; stop when a claim returns `[]` or 100 s have passed (Free plan wall clock 150 s). |
| Signed-in user ("Ask again") | `POST {report_id}` + `?forceFunctionRegion=us-east-1` | `userClient.rpc('insights_ask_again', {p_report_id})` as the caller (PostgREST checks the JWT; no `getUser`); map errors (below); `run(payload)`; `admin.rpc('insights_complete')`; answer `200 {status, numbers_reason?}`. |

**The open tick.** Until the owner sets `NOTIFY_WORKER_SECRET` anyone may send the tick, as `group-orders`'
`submit_due`. It takes no report id, returns no data and makes nothing due: only the cron creates reports. It cannot
multiply AI calls either, because `insights_claim` hands them out: `for update skip locked` (two runs never get the
same report), a taken report is not taken again for 10 minutes, and 3 times at most, with at most 2 AI calls each
time. The caps of I7 are checked at the claim and counted at `insights_complete`, so runs side by side can pass a cap
by the reports in hand, never by more than what was already due. To close it: first set `notify_worker_secret` in
`private.app_settings`, then `NOTIFY_WORKER_SECRET` to the same value.

**Ask again without the gateway's JWT check.** No bearer is refused before any request. Every other token goes to
PostgREST with `insights_ask_again`: a forged, expired or unreadable one gets PostgREST's 401, the anon key may not run
the function (`42501`), and a signed-in stranger, a cashier or the service key is refused by its own capability check.
The AI is called only after that RPC has returned a payload.

User errors: no bearer → `401 auth_required`; no `report_id` → `400 report_id_required`; `42501` → `403
not_authorized`; `feature_off` → `403 featureNotEntitledBody('ai_analyst')`; `P0002` → `404 not_found`;
`not_ready` → `409`; `thin_data` → `422`; `regen_cap`, `ai_cap` → `429`; anything else → `500 failed` (and the
report stays `generating`, so the tick retries it after 10 minutes).

### 4.2 `run(payload)` (in `index.ts`, decisions from `report-logic.ts`)

1. `payload.thin` → `numbersOnly('thin_data')`. `!payload.ai_allowed` → `numbersOnly('ai_cap')`.
2. No `ANTHROPIC_API_KEY` → `validateAi(STUB_REPLY(payload.langs), payload)` → `ready`, `ai_mode 'stub'`,
   `model 'stub'`, cost 0, `ai_calls 0`.
3. Otherwise up to 2 calls (`ai_calls` counts them):
   - `fetch(ANTHROPIC_URL, {method: 'POST', headers: {'content-type': 'application/json', 'x-api-key': KEY,
     'anthropic-version': '2023-06-01'}, body: JSON.stringify(anthropicBody(payload)), signal:
     AbortSignal.timeout(60_000)})`.
   - HTTP 429/5xx/timeout: wait 2 s, second attempt; still failing → `numbersOnly('ai_failed')`.
   - `readAnthropicMessage(body)`: `refusal` → `numbersOnly('ai_refused')` (Haiku has no server-side fallback);
     `truncated` or `bad` → second attempt; `ok` → `validateAi(json, payload)`.
   - Invalid → second attempt with `anthropicBody(payload, reason)`; still invalid → `numbersOnly('ai_invalid')`.
   - Valid → `ready`, `ai_mode 'ai'`, tokens and `costUsd(MODEL, usage)` summed over both attempts.
4. Log `insights-report <report_id> <status> <reason>`; never log the prompt or the answer.

### 4.3 `report-logic.ts` exports

| Export | What |
|---|---|
| `MODEL = 'claude-haiku-5-5'`, `ANTHROPIC_URL` | constants |
| `METRIC_KINDS: Record<string, 'money'|'count'|'pct'|'minutes'>` | every `m` key of §3.2/§3.3 (`itemN_*`, `riserN_*`, `promoN_*` by pattern) |
| `NAME_KEYS` | `item1…item5, riser1, faller1, promo1…promo3, best_day, peak_hour, slow_dp, link_top_channel` |
| `ACTION_KINDS`, `DRAFTABLE`, `ACTION_METRICS`, `LINK_CHANNELS` | the enums of the schema (link channels = wave 1's ten) |
| `PLACEHOLDER_RE = /\{\{([a-z0-9_]+)(?:\.(prev|ly|change|ly_change))?\}\}/g` | the one placeholder grammar |
| `aiSchema(langs)` | the JSON schema below |
| `SYSTEM_PROMPT`, `userPrompt(payload, retryReason?)` | §4.4 |
| `anthropicBody(payload, retryReason?)` | `{model: MODEL, max_tokens: 8000, output_config: {effort: 'low', format: {type: 'json_schema', schema: aiSchema(langs)}}, system: SYSTEM_PROMPT, messages: [{role: 'user', content: userPrompt(…)}]}` |
| `readAnthropicMessage(body)` | `{kind:'ok', json, usage}` from the first `text` block after any `thinking` blocks / `{kind:'refusal'}` on `stop_reason 'refusal'` / `{kind:'truncated'}` on `'max_tokens'` / `{kind:'bad'}` (no text or not JSON). Own copy: wave 2's `import-menu/extract.ts` belongs to AI2. |
| `costUsd(model, usage)` | prompt tokens = `input + cache_creation_input + cache_read_input`; ≤ 100k: `(in × 0.10 + out × 0.50) / 1e6`, else `(in × 0.50 + out × 2.50) / 1e6`; 6 decimals; unknown model → null |
| `validateAi(json, payload)` | §4.5 → `{ok: true, ai, actions} | {ok: false, reason}` |
| `numbersOnly(reason)` | `{status: 'numbers_only', numbers_reason: reason, ai_calls}` |
| `STUB_REPLY(langs)` | canned answer: a headline and one "went well" line per language using only `{{net_sales}}`, `{{net_sales.change}}`, `{{orders}}`; one action `tracked_link_post` (`channel 'instagram'`, `metric 'link_orders'`) |

Schema (`langs = ['en','th']`; `TEXT` = `{"type":"object","additionalProperties":false,"required":["en","th"],"properties":{"en":{"type":"string"},"th":{"type":"string"}}}`):

```json
{ "type": "object", "additionalProperties": false,
  "required": ["headline", "went_well", "watch", "actions"],
  "properties": {
    "headline":  TEXT,
    "went_well": { "type": "array", "items": TEXT },
    "watch":     { "type": "array", "items": TEXT },
    "actions": { "type": "array", "items": {
      "type": "object", "additionalProperties": false,
      "required": ["kind", "metric", "percent", "channel", "item", "title", "why"],
      "properties": {
        "kind":    { "type": "string", "enum": ["promo_percent","free_delivery","happy_hour","tracked_link_post","feature_item","price_review","slow_hours_review","reengage_customers"] },
        "metric":  { "type": "string", "enum": ["net_sales","orders","avg_order","new_customers","returning_customers","cancel_rate","avg_delivery_min","promo_orders","link_orders","ch_delivery","ch_pickup","dp_morning","dp_lunch","dp_afternoon","dp_dinner","dp_late"] },
        "percent": { "type": "integer" },
        "channel": { "type": "string", "enum": ["none","instagram","facebook","tiktok","google","youtube","x","email","sms","print","other"] },
        "item":    { "type": "string", "enum": ["none","item1","item2","item3","item4","item5","riser1","faller1"] },
        "title":   TEXT, "why": TEXT } } } } }
```

No numeric, length or array-size keywords (structured outputs refuse them); the validator enforces limits.

### 4.4 Prompt

`SYSTEM_PROMPT` (English, constant):

```text
You are the marketing analyst of one US restaurant branch. You get this period's figures next to the previous
period and, when there is one, the same period last year. Write short, plain advice for the owner.

Rules:
- Never write a digit. Refer to figures only with placeholders: {{key}} for this period, {{key.prev}}, {{key.ly}},
  {{key.change}} (percent vs previous) and {{key.ly_change}}. Use only keys listed in METRICS.
- Name dishes, promo codes, days and hours only with the NAMES placeholders, e.g. {{item1}}, {{promo1}},
  {{best_day}}, {{peak_hour}}, {{slow_dp}}. Use only names listed.
- Write every text field in each requested language, the same meaning in each, natural for a restaurant owner.
- headline: one sentence. went_well and watch: up to three items each, each under 25 words.
- actions: one to three, chosen from the kinds given. Suggest actions whether sales went up or down: when up, how to
  keep it; when down, how to recover. Do not repeat a kind listed under DISMISSED. If RESULTS lists an earlier
  action, say in went_well or watch whether it helped.
- percent is the discount for promo_percent or happy_hour (between 5 and 30), else 0. channel is set only for
  tracked_link_post, item only for feature_item; otherwise "none".
- You see only totals. There is no information about individual customers; do not ask for it or invent it.
```

`userPrompt(payload)` is JSON-like text built only from whitelisted fields (a test proves extra payload fields
never reach it): `LANGUAGES`, `PERIOD` (kind, from, to), `METRICS` (`metrics.m` as `key: [cur, prev, ly, change,
ly_change]`), `NAMES` (`metrics.names`), `RESULTS` (`payload.outcomes`), `DISMISSED`, `KINDS` (`payload.kinds`
with one-line meanings), and on a retry `PREVIOUS ANSWER WAS REJECTED: <reason>. Follow the rules.`

Token size: ≈ 2.5k in, ≈ 1.5-3k out (thinking included) → ≈ $0.002 a call; ≈ $0.02 a branch a month.

### 4.5 `validateAi(json, payload)`

Fails with a reason (used in the retry note) when:

- a required field is missing or a text object lacks a requested language;
- any text, after removing placeholders, contains `[0-9๐-๙]`;
- a placeholder names a key not in `metrics.m` (with a suffix) or `metrics.names` (without one), or a suffix on a name;
- a text is longer than 400 characters (after trim).

Then normalises: trims texts, keeps the first 3 `went_well`, `watch` and `actions`; drops actions whose kind is not
in `payload.kinds` or is in `dismissed_kinds`; `percent` = clamp 5-30 for `promo_percent`/`happy_hour`, else 0; `channel` must be a link channel
for `tracked_link_post` (else `instagram`), else dropped; `feature_item` needs an `item` present in `names` (else the
action is dropped); `metric` must be in `metrics.m` (else the kind's default: promo → `promo_orders`, link →
`link_orders`, happy hour → `dp_<slow_dp>`, others → `net_sales`). Output:
`ai = {langs, headline, went_well, watch}`, `actions = [{kind, metric, params: {percent?, channel?, item?}, text:
{title, why}}]`.

---

## 5. Notifications

New `supabase/functions/_shared/notify-catalog-insights.ts`, pure, imports nothing:

```ts
import type { CatalogEntry } from './notify-catalog.ts'; // type-only, erased
export const INSIGHTS_CATALOG: Record<string, CatalogEntry> = { insights_weekly_ready: {…}, insights_monthly_ready: {…}, insights_both_ready: {…} };
```

All three: `audience: 'staff'`, `cta: 'generic'`, one variable `{branch_name}`.

| Template | en title / body | es | vi | th |
|---|---|---|---|---|
| `insights_weekly_ready` | Your weekly report is ready / {branch_name}: how last week went and what to try next. | Tu informe semanal está listo / {branch_name}: cómo fue la semana pasada y qué probar ahora. | Báo cáo tuần đã sẵn sàng / {branch_name}: tuần trước thế nào và nên thử gì tiếp. | รายงานประจำสัปดาห์พร้อมแล้ว / {branch_name}: สัปดาห์ที่แล้วเป็นอย่างไร และควรลองอะไรต่อ |
| `insights_monthly_ready` | Your monthly report is ready / {branch_name}: how last month went and what to try next. | Tu informe mensual está listo / {branch_name}: cómo fue el mes pasado y qué probar ahora. | Báo cáo tháng đã sẵn sàng / {branch_name}: tháng trước thế nào và nên thử gì tiếp. | รายงานประจำเดือนพร้อมแล้ว / {branch_name}: เดือนที่แล้วเป็นอย่างไร และควรลองอะไรต่อ |
| `insights_both_ready` | Your weekly and monthly reports are ready / {branch_name}: last week, last month, and what to try next. | Tus informes semanal y mensual están listos / {branch_name}: la semana pasada, el mes pasado y qué probar ahora. | Báo cáo tuần và tháng đã sẵn sàng / {branch_name}: tuần trước, tháng trước và nên thử gì tiếp. | รายงานประจำสัปดาห์และประจำเดือนพร้อมแล้ว / {branch_name}: สัปดาห์ที่แล้ว เดือนที่แล้ว และควรลองอะไรต่อ |

Registry edit to `notify-catalog.ts` (step R4-2 of `wave4-catering-meal-plans.md` §18.2), three lines:

```ts
import { INSIGHTS_CATALOG } from './notify-catalog-insights.ts';
// in CATALOG:
  ...INSIGHTS_CATALOG,
// in notifyLink, the staff branch:
    const page = template === 'low_stock' ? 'inventory' : template.startsWith('insights_') ? 'insights' : 'orders';
```

Push opens `/b/{branch}/insights`; email links get `ADMIN_ORIGIN` from the worker. `notify-worker` itself is not
edited; it is redeployed with the two `_shared` files.

---

## 6. Admin: AI analyst screens

### 6.1 `apps/admin/src/app/b/[branchId]/insights/page.tsx` (server)

1. ``getBranchAccess(branchId, `/b/${branchId}/insights`)``. `!can('reports.view')` → `<AccessDenied title={t('accessDenied.title')} reason={t('accessDenied.reason', {branch})} />` (`t = getTranslations('insights')`; the literal `can('reports.view')` keeps `sidebar-capabilities.test.ts` green).
2. `Promise.all`:
   - `getEntitlementsForBranch(supabase, branchId)`;
   - list: `from('insight_reports' as never).select('id, period_kind, period_start, period_end, status').eq('branch_id', branchId).order('period_end', {ascending: false}).order('period_start', {ascending: false}).limit(30)`;
   - detail: `select('*, insight_actions(*)').eq('branch_id', branchId)`, plus `.eq('id', report)` when
     `searchParams.report` is a UUID, in the same order (`period_end`, then `period_start`, both descending; actions by
     `position`), `.limit(1)`. By its last day, because by its first day a month sorts behind its own weeks and "Your
     monthly report is ready" would open last week's; a week and a month that end together show the week first;
   - `from('insight_usage' as never).select('regens, ai_calls').eq('branch_id', branchId).eq('month', <first of UTC month>)`;
   - `from('insight_mutes' as never).select('restaurant_id').eq('user_id', user.id).eq('restaurant_id', branch.restaurant_id)`.
   One parallel round; no RPC.
3. `!hasFeature(entitlements, 'ai_analyst')` → `<LockedFeature feature="ai_analyst" description={t('locked')} />`.
4. No reports → `EmptyState` (`empty.title`, `empty.body`).
5. Else ``<InsightsView report list usage muted branchId restaurantId currency="USD" canDraft={can('promos.manage')} linkBase={`${storefrontBase()}/l/`} />``.

### 6.2 `_components/insights-view.tsx` (`'use client'`)

- **Header**: title, kind badge (Weekly/Monthly), status badge (`status.numbersOnly` + reason line, `status.sample`
  for stub, `status.generating`), period label (`period.week` with `Intl.DateTimeFormat` short dates; a month as
  `month: 'long', year: 'numeric'`), `asOf` (report `updated_at`).
- **Report picker**: native `<select>` of the list (label `picker`), navigates with `?report=<id>`.
- **Ask again**: `Button` with `askAgainLeft` (`3 - usage.regens`); disabled for thin data, a `generating` report, or
  0 left. Click → ``fetch(`${url}/functions/v1/insights-report?${FUNCTION_REGION_QUERY}`, {method: 'POST', headers:
  {Authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json'}, body: JSON.stringify({report_id})})``
  (the `export-buttons.tsx` pattern), shows `askAgainWorking`, then `router.refresh()`; maps 409 → `errors.busy`,
  429 → `errors.regenCap`, others → `errors.generic` (in an `aria-live` region).
- **KPI grid** (`Kpi` from `reports/_components/kpi.tsx`): net sales, orders, average order, new customers, cancel
  rate, order-to-door time. Value = current; hint = `vsPrev` with the signed change and, when `has_ly`, `lastYear`.
  `tone`: success/danger by direction (lower-is-better metrics inverted), neutral when null. Phone 2 columns,
  `md` 3, `xl` 6.
- **Text** (when `ai` is set): headline paragraph, `sections.wentWell` and `sections.watch` lists, rendered with
  `renderInsightText` (§6.4) in the UI locale, falling back to `en`.
- **Did it work?**: from `report.outcomes` (already in the detail row). Each row: the action's title (or
  `action.kind.<kind>`), `outcomeLine` (metric label, before → after formatted), verdict chip (`verdict.*`;
  improved = success, worse = danger, flat/unknown = muted). Hidden when empty.
- **Try next**: one `ActionCard` per action.
- **The numbers** (always, collapsible `<details>` on phone, open on `md+`): tables `table.dayparts`, `table.items`
  (`item1-5`, riser, faller), `table.channels` (`ch_*`, `src_*`), `table.customers`, `table.promos`, `table.delivery`,
  `table.links` (hidden when all link figures are 0). Columns: label, this period, previous, change.
- **Footer**: `privacy` note; a native checkbox `role="switch"` `notify.label` (checked = not muted) that inserts or
  deletes the `insight_mutes` row with the browser client.

Layout: phone (< 768 px) one column in the order above, 44 px targets, the picker full width. Tablet (≥ 768 px)
two columns from `lg`: text and "Did it work?" left (`lg:col-span-3`), action cards right (`lg:col-span-2`), tables
in a 2-column grid below.

### 6.3 `_components/action-card.tsx` (`'use client'`)

`Card` with the kind icon, `title` and `why` (rendered text; fallback `action.kind.<kind>` when missing), a status
line, and buttons by status:

| Status | Shown |
|---|---|
| `suggested` | `action.createDraft` (draftable kinds and `canDraft`; else `action.noDraftRight` hint for draftable kinds), `action.markDone`, `action.dismiss` |
| `drafted` | the draft line (`action.drafted.promo` with code + `action.openPromos` → `/b/{id}/promos`; `action.drafted.happyHour` + `action.openHappyHours` → `/b/{id}/menu/happy-hours`; `action.drafted.link` + the URL `linkBase + code` + `action.copyLink`), `action.markDone`, `action.dismiss` |
| `done` | `action.doneOn`, `action.undo` (only while `outcome` is null) |
| `dismissed` | `action.dismissed`, `action.undo` |
| `expired` | `action.expired` |

Buttons call `supabase.rpc('draft_insight_action' as never, {p_action_id} as never)` or
`rpc('set_insight_action_status' as never, {p_action_id, p_status} as never)`, then `router.refresh()`. A tracked link
needs its code: `draft_ref.code` is returned by the RPC (read back with `select code` inside it).

### 6.4 `_lib/insight-text.ts` (pure, tested)

- `METRIC_KINDS` mirror (the edge test asserts it equals `report-logic.ts`'s) and `LOWER_BETTER`.
- `pickLang(text, locale)`: `text[locale] ?? text.en ?? ''`.
- `formatMetric(key, value, locale, currency)`: money `formatMoney(value, currency)`; count `Intl.NumberFormat`;
  pct `x.x %`; minutes `t('minutes', {n})` via a passed formatter; change `+5.9 %` / `−3.0 %` (U+2212); null → `—`.
- `formatName(key, value, locale, tChannel, tDaypart)`: `best_day` → `Intl.DateTimeFormat(locale, {weekday: 'long'})`
  of a reference Monday + (n-1) days; `peak_hour` → `Intl.DateTimeFormat(locale, {hour: 'numeric'})`; `slow_dp` →
  `daypart.<name>`; `link_top_channel` → `marketing` `links.channels.<ch>`; others as typed.
- `renderInsightText(text, metrics, locale, fmt)`: one `replace` with `PLACEHOLDER_RE`; unknown key → `—`.

### 6.5 Platform AI cost

New `apps/admin/src/app/platform/reports/_components/ai-costs.tsx` (server component): calls
`supabase.rpc('platform_ai_costs' as never, {p_months: 3} as never)` and renders a `Card` table
(`platform.title`; columns restaurant, month, AI analyst (`platform.calls` + cost), AI menu import (cost), total;
`platform.empty`). Money with `formatCurrency(n, 'USD')` to 2 decimals (below a cent shows `<$0.01`).
`apps/admin/src/app/platform/reports/page.tsx`: one import and `<AiCosts />` after the existing cards. Strings from
`getTranslations('insights')` (server side, so `PLATFORM_NAMESPACES` is untouched).

---

## 7. Customer map: data and SQL (migration `20261223100000_customer_map.sql`)

Additive, one transaction, no tables.

```sql
begin;

insert into public.role_capabilities (role, capability) values
  ('owner','customers.map'), ('admin','customers.map'), ('manager','customers.map'),
  ('owner','customers.export'), ('admin','customers.export')
on conflict do nothing;
```

### 7.1 Hex math (SQL and TS share it, §7.4)

Local plane around the branch: `x_km = (lng - lng0) × 111.320 × cos(radians(lat0))`,
`y_km = (lat - lat0) × 110.574`. Pointy-top axial hexes of circumradius `s`:

```sql
create or replace function private.hex_axial(p_x double precision, p_y double precision, p_size double precision)
returns integer[] language plpgsql immutable as $$
declare
  q  double precision := (sqrt(3.0) / 3 * p_x - p_y / 3) / p_size;
  r  double precision := (2.0 / 3 * p_y) / p_size;
  s  double precision := -q - r;
  rq double precision := round(q);  rr double precision := round(r);  rs double precision := round(s);
begin
  if abs(rq - q) > abs(rr - r) and abs(rq - q) > abs(rs - s) then rq := -rr - rs;
  elsif abs(rr - r) > abs(rs - s) then rr := -rq - rs;
  end if;
  return array[rq::integer, rr::integer];
end $$;
```

Sizes: fine `s = 0.35 km` (≈ 0.32 km² a cell, counts only), zone `s = 1.4 km` (≈ 5.1 km², the list level of Q19).

### 7.2 `private.customer_map_points(p_branch uuid, p_from date, p_to date, p_min_orders int, p_min_spend numeric, p_segment text) returns table (customer_id uuid, orders int, spend numeric, last_order_at timestamptz, is_new boolean, lat double precision, lng double precision, zip text)` (stable)

- Window `[t0, t1)` from branch-local dates as §3.2.
- `win` = the branch's orders in the window, `status <> 'cancelled'`, `customer_id is not null`.
- `agg` per customer: `count(*)`, `sum(subtotal - discount_amount)`, `max(created_at)`;
  `having count(*) >= greatest(p_min_orders, 1) and sum(…) >= greatest(coalesce(p_min_spend, 0), 0)`.
- `is_new` = the customer's first non-cancelled order at the branch is `>= t0`; `p_segment` `'new'` keeps
  `is_new`, `'returning'` keeps `not is_new`.
- Location: the latest delivery order of the customer in `win` (lateral, `channel = 'delivery'`, newest first):
  `coalesce(d.dropoff_lat, <delivery_address lat when jsonb_typeof = 'number'>)`, same for lng, and
  `substring(btrim(delivery_address->>'postal_code') from '^\d{5}')`; else the customer's saved address with
  coordinates (`customer_addresses`, `is_default desc, created_at desc`). A point is usable when
  `lat between -90 and 90 and lng between -180 and 180 and not (lat = 0 and lng = 0)`; otherwise lat/lng null.

### 7.3 RPCs (authenticated)

Common checks, in order: `not (private.user_is_platform_admin() or private.staff_has_capability(p_branch_id,
'customers.map'))` → `42501`; `not private.branch_feature_on(p_branch_id,'customer_map')` → return
`{"enabled": false}` (list RPC: raise `feature_off`); dates required (`range_required`), `p_to - p_from > 366` →
`range_too_wide`; `p_segment not in ('all','new','returning')` → `bad_segment`; `p_min_orders` clamped 1-100.

**`public.get_customer_map(p_branch_id uuid, p_from date, p_to date, p_min_orders int default 1, p_min_spend numeric default 0, p_segment text default 'all') returns jsonb`** (stable):

```json
{ "enabled": true, "from": "2026-09-18", "to": "2026-12-16", "timezone": "America/Los_Angeles",
  "origin": { "lat": 34.05, "lng": -118.24 },
  "fine_km": 0.35, "zone_km": 1.4, "min_group": 3,
  "totals": { "customers": 412, "located": 377, "no_location": 35, "far": 2, "hidden": 41 },
  "cells": [ { "q": 3, "r": -1, "n": 7 } ],
  "zones": [ { "q": 1, "r": 0, "n": 54, "orders": 131, "spend": 4120.5 } ],
  "zips":  [ { "zip": "90012", "n": 61, "orders": 150, "spend": 5012.0 } ] }
```

- `origin` = the branch's own `geo_lat`/`geo_lng` (public anyway), null when unset.
- `far` = located points more than 80 km from the origin (left out of cells and zones).
- `cells`: fine cells with `n >= 3`; `hidden` = located, not far, customers in fine cells with `n < 3`.
- `zones`: zone cells with `n >= 3`, ordered by `n desc`, at most 50.
- `zips`: ZIPs with `n >= 3`, top 10 by `n`. Works without an origin (cells and zones are then `[]`).

**`public.get_customer_zone(p_branch_id uuid, p_from date, p_to date, p_min_orders int, p_min_spend numeric, p_segment text, p_zone_q int default null, p_zone_r int default null, p_zip text default null, p_export boolean default false) returns jsonb`** (volatile: it writes the audit row):

1. Exactly one of (`p_zone_q` and `p_zone_r`) or `p_zip` → else `bad_zone`. Zone needs an origin → else `no_origin`.
2. `p_export` additionally needs `customers.export` (or platform admin) → `42501`.
3. Members = points in that zone cell (same filters, not far) or with that ZIP. `count < 3` → `too_few`.
4. View: `{"count": n, "customers": [{id, name, orders, spend, last_order_at, is_new, marketing_consent}]}`,
   `name = case when private.is_placeholder_customer_name(full_name) then null else full_name end`, spend desc,
   at most 200.
5. Export: only `marketing_consent`; rows add `phone` (E.164 as stored, the placeholder `+10000000000` → null) and
   `email` (null when `private.is_synthetic_email`); at most 2,000.
6. `insert into audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id,
   metadata) values (b.restaurant_id, p_branch_id, auth.uid(), 'staff', 'customer_zone_view' |
   'customer_zone_export', 'branch', p_branch_id, {zone: {q, r} | zip, from, to, min_orders, min_spend, segment,
   rows})`.

```sql
revoke all on function private.hex_axial(double precision, double precision, double precision),
  private.customer_map_points(uuid, date, date, integer, numeric, text) from public, anon, authenticated;
revoke all on function public.get_customer_map(uuid, date, date, integer, numeric, text),
  public.get_customer_zone(uuid, date, date, integer, numeric, text, integer, integer, text, boolean)
  from public, anon;
grant execute on function public.get_customer_map(uuid, date, date, integer, numeric, text),
  public.get_customer_zone(uuid, date, date, integer, numeric, text, integer, integer, text, boolean)
  to authenticated;
commit;
```

### 7.4 `apps/admin/src/app/b/[branchId]/customer-map/_lib/hex.ts` (pure, tested)

`FINE_KM = 0.35`, `ZONE_KM = 1.4`, `KM_PER_DEG_LAT = 110.574`, `KM_PER_DEG_LNG = 111.32`;
`toLocalKm(p, origin)`, `fromLocalKm(x, y, origin)`, `pointToCell(p, sizeKm, origin)` (same cube rounding as SQL),
`cellCenter(q, r, sizeKm, origin)` (`x = s·√3·(q + r/2)`, `y = s·1.5·r`), `cellPolygon(q, r, sizeKm, origin)`
(6 corners at `60°·i − 30°`, closed, `[lng, lat]`), `circlePolygon(origin, radiusKm, steps = 64)`,
`cellsToGeoJson(cells, sizeKm, origin)` (`FeatureCollection` of polygons with `properties.n`).

Rounding ties (`round()` in Postgres is half-even for double, `Math.round` half-up) only matter for points exactly on
a cell edge; accepted.

---

## 8. Admin: customer map screens

### 8.1 `apps/admin/src/app/b/[branchId]/customer-map/page.tsx` (server)

1. `getBranchAccess`; `!can('customers.map')` → `<AccessDenied …>` from `customerMap` keys.
2. `Promise.all`: `getEntitlementsForBranch`; `supabase.rpc('get_customer_map' as never, {p_branch_id, p_from:
   addDays(today, -89), p_to: today, …defaults} as never)` (`today = localDay(new Date(), branch.timezone)`).
3. `!hasFeature(entitlements, 'customer_map')` → `<LockedFeature feature="customer_map" description={t('locked')} />`.
4. `<CustomerMapView initial branchId radiusKm={parseDeliverySettings(branch.settings).deliveryRadiusKm}
   unit={parseDistanceUnit(branch.settings.distance_unit)} today canExport={can('customers.export')} />`.

### 8.2 `_components/customer-map-view.tsx` (`'use client'`)

- **Filters** (one row, scrolls sideways on a phone): period `<select>` (30/90/180/365 days, `filters.days`), orders
  `<select>` (1/2/3/5, `filters.ordersAtLeast`), spend `<select>` (0/25/50/100, `filters.anySpend`,
  `filters.spendAtLeast` with `formatMoney`), `Segmented` all/new/returning. A change calls `get_customer_map` once
  (debounced 300 ms) and keeps the old data on screen until the answer arrives.
- **Totals strip**: `totals.customers`, `totals.noLocation`, `totals.hidden`, `totals.far` (distance with
  `formatDistance(80, unit)`), as small text chips.
- **Map** (`origin` set and a token): `MapView center=origin zoom=12 className="h-[55vh] md:h-[60vh] rounded-xl"
  fallback={<p>{t('noMap')}</p>}`, wrapped in `role="img" aria-label={t('mapLabel')}`. `onMapReady(map)`:
  - source `cm-cells` (`cellsToGeoJson(cells, FINE_KM, origin)`), `fill` layer, `fill-color` `step` on `n`
    (3 / 5 / 10 / 25 / 50 → a 5-step orange ramp), `fill-opacity 0.6`;
  - source `cm-zones`, `line` layer (1.5 px, dark) and a `symbol` layer showing `n`;
  - source `cm-radius` (`circlePolygon(origin, radiusKm)`), dashed `line`;
  - a `Marker` at the origin (`loadMapboxGl()`); `fitBounds` to the zones (or radius) once;
  - `map.on('click', e => …)`: `pointToCell(e.lngLat, ZONE_KM, origin)` → open the panel when that zone is in
    `zones`. New data later → `getSource(...).setData(...)`.
  - Legend under the map: `legend.title`, the 5 swatches, `legend.store`, `legend.radius` (`formatDistance`).
- No origin → `noLocation` with a link to `/b/{id}/branch`. No token → `MapView`'s fallback; the lists still work.
- **Lists** (phone: under the map; tablet `md+`: a right column `md:w-80` beside the map): `zones.title` buttons
  (`zones.name` numbered by rank, `zones.row`), `zips.title` buttons (`zips.name`); `zones.empty` when empty. Each
  button opens the panel.

### 8.3 `_components/zone-panel.tsx` (`'use client'`)

`Sheet side="bottom"` on a phone, `side="right"` from `md` (`matchMedia('(min-width: 768px)')`). On open:
`get_customer_zone` (view mode). Shows `panel.titleZone`, `panel.logged`, then rows: name (`panel.unnamed`),
`panel.new` and `panel.consent` badges, `panel.row`; the row is a `Link` to
`/b/{branchId}/customers?customer=<id>` (`panel.open` as its `aria-label`). `panel.more` when 200 rows came back;
`panel.tooFew` on `too_few`. When `canExport`: `export.button` and `export.note`; click → GET
`${url}/functions/v1/export-csv?branch_id=…&kind=customer_zone&from=…&to=…&min_orders=…&min_spend=…&segment=…&q=…&r=…`
(or `&zip=…`) `&${FUNCTION_REGION_QUERY}` with the bearer, download as a Blob (the `export-buttons.tsx` code path);
a CSV with no rows shows `export.none`.

### 8.4 `export-csv` kind `customer_zone`

In `supabase/functions/export-csv/index.ts`, a new `else if (kind === 'customer_zone')` before `unknown_kind`:
call `asCaller.rpc('get_customer_zone', {p_branch_id, p_from, p_to, p_min_orders, p_min_spend, p_segment, p_zone_q,
p_zone_r, p_zip, p_export: true})` (the caller's JWT: the RPC enforces `customers.export`, consent and the audit row).
`42501` → `403 not_authorized`; `too_few`, `bad_zone`, `range_*` → `400` with the code. Headers: `name, phone,
email, orders, spend, last_order_at`; filename `customers-zone-<stamp>.csv`. Everything else in the file is unchanged.

### 8.5 `apps/admin/src/lib/capabilities.ts`

Add `| 'customers.map'` and `| 'customers.export'` to `Capability` (with a one-line comment each).

---

## 9. State machines

### 9.1 Report (`insight_reports.status`)

| From | Event | To | Side effects |
|---|---|---|---|
| (none) | `insights_enqueue_due` at 07:00 local | `queued` | — |
| `queued` | `insights_claim` | `generating` | `attempts + 1`, metrics stored, outcomes evaluated, older suggestions expired |
| `generating` | complete with AI text (or stub) | `ready` | actions inserted, usage, notification (§3.9) |
| `generating` | complete without text (thin, cap, AI error, refusal, invalid) | `numbers_only` | usage, notification |
| `generating`, `failed` | 10 min with no complete, `attempts < 3` | `generating` (re-claimed) | `attempts + 1` |
| `generating`, `failed` | 10 min, `attempts >= 3` | `failed`; an "Ask again" goes back to `ready` / `numbers_only` with the text it had | `last_error = 'gave_up: …'` |
| `queued` | claim finds the feature off | `failed` | `attempts = 3`, `last_error = 'feature_off'` |
| any | metrics SQL error | `failed` | `last_error` |
| `ready`, `numbers_only` | Ask again (`insights_ask_again`) | `generating` (`regenerating = true`) | `regens + 1`; no new notification |

### 9.2 Action (`insight_actions.status`)

| From | Event | To | Who |
|---|---|---|---|
| (none) | report completes | `suggested` | system |
| `suggested` | Create draft | `drafted` | `promos.manage` |
| `suggested`, `drafted` | I did this | `done` | `reports.view` |
| `suggested`, `drafted` | Not for us | `dismissed` | `reports.view` |
| `done` (outcome null), `dismissed` | Undo | `suggested` (a drafted action's `draft_ref` is kept, so Undo from it is not offered) | `reports.view` |
| `suggested` | next report of the same kind | `expired` | system |
| `done` | next report of the same kind | `done` + `outcome` | system |
| `suggested` | Ask again on its report | deleted (replaced) | system |

---

## 10. i18n

Registry step R4-1 adds admin namespaces `insights` and `customerMap` to `scripts/i18n/namespaces.json`, runs
`node scripts/i18n/scaffold.mjs` (regenerates `apps/admin/src/i18n/messages.ts`, creates empty JSON files), and adds
both to `BACKOFFICE_NAMESPACES` in `apps/admin/src/i18n/sections.ts`. Content: `insights.json` by IA3,
`customerMap.json` by CM2. The sidebar reads `nav.*` from these namespaces (wave 1's pattern).

### 10.1 `apps/admin/messages/{en,es,vi,th}/insights.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| nav.insights | AI analyst | Analista IA | Trợ lý phân tích AI | ผู้ช่วยวิเคราะห์ AI |
| title | AI analyst | Analista IA | Trợ lý phân tích AI | ผู้ช่วยวิเคราะห์ AI |
| subtitle | A report every Monday and on the 1st: what changed and what to try next. | Un informe cada lunes y el día 1: qué cambió y qué probar ahora. | Báo cáo mỗi thứ Hai và ngày 1: điều gì đã thay đổi và nên thử gì tiếp. | รายงานทุกวันจันทร์และวันที่ 1 ของเดือน: อะไรเปลี่ยนไป และควรลองอะไรต่อ |
| locked | The AI analyst is not on for this restaurant. | El analista IA no está activado para este restaurante. | Trợ lý phân tích AI chưa được bật cho nhà hàng này. | ร้านนี้ยังไม่ได้เปิดผู้ช่วยวิเคราะห์ AI |
| accessDenied.title | Reports are for owners and managers | Los informes son para dueños y gerentes | Báo cáo dành cho chủ và quản lý | รายงานนี้สำหรับเจ้าของและผู้จัดการ |
| accessDenied.reason | Your role at {branch} can't see reports. Ask the owner or an admin if you need to. | Tu rol en {branch} no puede ver informes. Pide acceso al dueño o a un administrador si lo necesitas. | Vai trò của bạn tại {branch} không xem được báo cáo. Hãy hỏi chủ hoặc quản trị viên nếu cần. | ตำแหน่งของคุณที่ {branch} ดูรายงานไม่ได้ ถ้าต้องการให้ขอเจ้าของหรือแอดมิน |
| empty.title | No report yet | Todavía no hay informes | Chưa có báo cáo | ยังไม่มีรายงาน |
| empty.body | The first report arrives within a few minutes, then every Monday at 7 am. | El primer informe llega en unos minutos y después cada lunes a las 7 a. m. | Báo cáo đầu tiên sẽ có sau vài phút, sau đó vào 7 giờ sáng mỗi thứ Hai. | รายงานฉบับแรกจะมาในไม่กี่นาที จากนั้นทุกวันจันทร์ 7 โมงเช้า |
| picker | Choose a report | Elige un informe | Chọn báo cáo | เลือกรายงาน |
| period.week | Week of {from} – {to} | Semana del {from} al {to} | Tuần {from} – {to} | สัปดาห์ {from} – {to} |
| kind.week | Weekly | Semanal | Hằng tuần | รายสัปดาห์ |
| kind.month | Monthly | Mensual | Hằng tháng | รายเดือน |
| asOf | Numbers as of {date} | Cifras al {date} | Số liệu tính đến {date} | ตัวเลข ณ {date} |
| status.generating | Writing… | Escribiendo… | Đang viết… | กำลังเขียน… |
| status.numbersOnly | Numbers only | Solo cifras | Chỉ có số liệu | มีแต่ตัวเลข |
| status.sample | Sample text – AI not connected | Texto de ejemplo: IA sin conectar | Văn bản mẫu – chưa kết nối AI | ข้อความตัวอย่าง – ยังไม่ได้เชื่อม AI |
| status.failed | This report could not be made. | No se pudo preparar este informe. | Không tạo được báo cáo này. | สร้างรายงานนี้ไม่สำเร็จ |
| reason.thin_data | Fewer than 10 orders in this period, so the report shows numbers only. | Menos de 10 pedidos en este periodo, así que el informe solo muestra cifras. | Kỳ này có dưới 10 đơn nên báo cáo chỉ có số liệu. | ช่วงนี้มีออเดอร์ไม่ถึง 10 รายการ รายงานจึงมีแต่ตัวเลข |
| reason.ai | The AI could not answer this time. The numbers are below. | La IA no pudo responder esta vez. Las cifras están abajo. | Lần này AI không trả lời được. Số liệu ở bên dưới. | รอบนี้ AI ตอบไม่ได้ ตัวเลขอยู่ด้านล่าง |
| reason.ai_cap | This branch used its AI allowance for the month. The numbers are below. | Esta sucursal usó su cupo de IA del mes. Las cifras están abajo. | Chi nhánh đã dùng hết lượt AI của tháng. Số liệu ở bên dưới. | สาขานี้ใช้โควตา AI ของเดือนนี้ครบแล้ว ตัวเลขอยู่ด้านล่าง |
| vsPrev | {change} vs previous | {change} vs. el periodo anterior | {change} so với kỳ trước | {change} เทียบกับช่วงก่อน |
| lastYear | Same time last year: {value} | Mismo periodo del año pasado: {value} | Cùng kỳ năm ngoái: {value} | ช่วงเดียวกันปีที่แล้ว: {value} |
| minutes | {n} min | {n} min | {n} phút | {n} นาที |
| sections.wentWell | What went well | Lo que fue bien | Điều làm tốt | สิ่งที่ทำได้ดี |
| sections.watch | Keep an eye on | Para vigilar | Cần để ý | สิ่งที่ต้องจับตา |
| sections.results | Did it work? | ¿Funcionó? | Có hiệu quả không? | ได้ผลไหม |
| sections.actions | Try next | Para probar ahora | Nên thử tiếp | ลองทำต่อ |
| sections.numbers | The numbers | Las cifras | Số liệu | ตัวเลข |
| table.thisPeriod | This period | Este periodo | Kỳ này | ช่วงนี้ |
| table.previous | Previous | Anterior | Kỳ trước | ช่วงก่อน |
| table.change | Change | Cambio | Thay đổi | เปลี่ยนแปลง |
| table.dayparts | Sales by time of day | Ventas por hora del día | Doanh thu theo khung giờ | ยอดขายตามช่วงเวลา |
| table.items | Top dishes | Platos más vendidos | Món bán chạy | เมนูขายดี |
| table.channels | How customers ordered | Cómo pidieron | Cách khách đặt | ลูกค้าสั่งผ่านช่องทางไหน |
| table.customers | Customers | Clientes | Khách hàng | ลูกค้า |
| table.promos | Promotions | Promociones | Khuyến mãi | โปรโมชัน |
| table.delivery | Delivery | Entrega | Giao hàng | การจัดส่ง |
| table.links | Tracked links | Enlaces con seguimiento | Liên kết theo dõi | ลิงก์ติดตาม |
| table.rising | Rising | En alza | Đang tăng | ขายดีขึ้น |
| table.falling | Falling | En baja | Đang giảm | ขายลดลง |
| metric.net_sales | Net sales | Ventas netas | Doanh thu thuần | ยอดขายสุทธิ |
| metric.gross_sales | Gross sales | Ventas brutas | Doanh thu gộp | ยอดขายรวม |
| metric.discounts | Discounts | Descuentos | Giảm giá | ส่วนลด |
| metric.refunds | Refunds | Reembolsos | Hoàn tiền | คืนเงิน |
| metric.orders | Orders | Pedidos | Đơn hàng | ออเดอร์ |
| metric.avg_order | Average order | Pedido promedio | Giá trị đơn trung bình | ยอดเฉลี่ยต่อออเดอร์ |
| metric.cancelled | Cancelled orders | Pedidos cancelados | Đơn bị hủy | ออเดอร์ที่ยกเลิก |
| metric.cancel_rate | Cancel rate | Tasa de cancelación | Tỷ lệ hủy | อัตรายกเลิก |
| metric.customers | Customers | Clientes | Khách hàng | ลูกค้า |
| metric.new_customers | New customers | Clientes nuevos | Khách mới | ลูกค้าใหม่ |
| metric.returning_customers | Returning customers | Clientes recurrentes | Khách quay lại | ลูกค้าประจำ |
| metric.guest_orders | Orders without an account | Pedidos sin cuenta | Đơn không có tài khoản | ออเดอร์ที่ไม่มีบัญชี |
| metric.deliveries | Deliveries | Entregas | Lượt giao | การจัดส่ง |
| metric.avg_delivery_min | Order to door | Del pedido a la puerta | Từ lúc đặt đến khi giao | ตั้งแต่สั่งจนถึงมือลูกค้า |
| metric.ch_delivery | Delivery | Entrega | Giao hàng | จัดส่ง |
| metric.ch_pickup | Pickup | Para llevar | Tự đến lấy | รับเอง |
| metric.ch_dine_in | Dine-in | En el local | Ăn tại chỗ | ทานที่ร้าน |
| metric.src_online | Ordered online | Pedidos en línea | Đặt online | สั่งออนไลน์ |
| metric.src_counter | Ordered at the counter | Pedidos en caja | Đặt tại quầy | สั่งที่เคาน์เตอร์ |
| metric.promo_orders | Orders with a promo | Pedidos con promoción | Đơn dùng khuyến mãi | ออเดอร์ที่ใช้โปร |
| metric.promo_discount | Promo discounts | Descuentos de promociones | Giảm giá khuyến mãi | ส่วนลดจากโปร |
| metric.promo_sales | Sales with a promo | Ventas con promoción | Doanh thu có khuyến mãi | ยอดขายที่ใช้โปร |
| metric.link_clicks | Link clicks | Clics en enlaces | Lượt nhấp liên kết | คลิกลิงก์ |
| metric.link_orders | Orders from links | Pedidos desde enlaces | Đơn từ liên kết | ออเดอร์จากลิงก์ |
| metric.link_sales | Sales from links | Ventas desde enlaces | Doanh thu từ liên kết | ยอดขายจากลิงก์ |
| daypart.morning | Morning (6–11 am) | Mañana (6–11 a. m.) | Sáng (6–11 giờ) | เช้า (6–11 น.) |
| daypart.lunch | Lunch (11 am–2 pm) | Almuerzo (11 a. m.–2 p. m.) | Trưa (11–14 giờ) | กลางวัน (11–14 น.) |
| daypart.afternoon | Afternoon (2–5 pm) | Tarde (2–5 p. m.) | Chiều (14–17 giờ) | บ่าย (14–17 น.) |
| daypart.dinner | Dinner (5–9 pm) | Cena (5–9 p. m.) | Tối (17–21 giờ) | เย็น (17–21 น.) |
| daypart.late | Late (9 pm–6 am) | Noche (9 p. m.–6 a. m.) | Khuya (21–6 giờ) | ดึก (21–6 น.) |
| verdict.improved | Better | Mejor | Tốt hơn | ดีขึ้น |
| verdict.flat | About the same | Más o menos igual | Gần như không đổi | พอๆ เดิม |
| verdict.worse | Worse | Peor | Kém hơn | แย่ลง |
| verdict.unknown | Not enough data yet | Aún faltan datos | Chưa đủ dữ liệu | ข้อมูลยังไม่พอ |
| outcomeLine | {metric}: {before} → {after} | {metric}: {before} → {after} | {metric}: {before} → {after} | {metric}: {before} → {after} |
| action.kind.promo_percent | Run a percent-off promo | Haz una promoción con descuento | Chạy khuyến mãi giảm theo phần trăm | จัดโปรลดเป็นเปอร์เซ็นต์ |
| action.kind.free_delivery | Offer free delivery | Ofrece entrega gratis | Miễn phí giao hàng | ให้ส่งฟรี |
| action.kind.happy_hour | Add a happy hour at a slow time | Agrega una hora feliz en un horario flojo | Thêm giờ vàng vào khung giờ vắng | เพิ่ม Happy Hour ช่วงที่ขายน้อย |
| action.kind.tracked_link_post | Post on social with a tracked link | Publica en redes con un enlace con seguimiento | Đăng mạng xã hội kèm liên kết theo dõi | โพสต์โซเชียลพร้อมลิงก์ติดตาม |
| action.kind.feature_item | Feature a dish | Destaca un plato | Làm nổi bật một món | ดันเมนูเด่น |
| action.kind.price_review | Review a price | Revisa un precio | Xem lại giá | ทบทวนราคา |
| action.kind.slow_hours_review | Look at your slow hours | Revisa tus horas flojas | Xem lại giờ vắng khách | ดูช่วงเวลาที่ขายน้อย |
| action.kind.reengage_customers | Win back past customers | Recupera clientes anteriores | Mời khách cũ quay lại | ดึงลูกค้าเก่ากลับมา |
| action.createDraft | Create a draft | Crear borrador | Tạo bản nháp | สร้างฉบับร่าง |
| action.noDraftRight | Only someone who manages promos can create drafts. | Solo quien gestiona promociones puede crear borradores. | Chỉ người quản lý khuyến mãi mới tạo được bản nháp. | เฉพาะคนที่จัดการโปรโมชันได้เท่านั้นที่สร้างฉบับร่างได้ |
| action.drafted.promo | Draft promo {code} saved, switched off. | Borrador de promoción {code} guardado, desactivado. | Đã lưu bản nháp khuyến mãi {code}, đang tắt. | บันทึกโปรฉบับร่าง {code} แล้ว (ยังปิดอยู่) |
| action.drafted.happyHour | Draft happy hour saved, switched off. | Borrador de hora feliz guardado, desactivado. | Đã lưu bản nháp giờ vàng, đang tắt. | บันทึก Happy Hour ฉบับร่างแล้ว (ยังปิดอยู่) |
| action.drafted.link | Tracked link ready to copy. | Enlace con seguimiento listo para copiar. | Liên kết theo dõi đã sẵn sàng để sao chép. | ลิงก์ติดตามพร้อมให้คัดลอก |
| action.openPromos | Open Promos | Abrir Promociones | Mở Khuyến mãi | เปิดหน้าโปรโมชัน |
| action.openHappyHours | Open Happy hours | Abrir Horas felices | Mở Giờ vàng | เปิดหน้า Happy Hour |
| action.copyLink | Copy link | Copiar enlace | Sao chép liên kết | คัดลอกลิงก์ |
| action.copied | Copied | Copiado | Đã sao chép | คัดลอกแล้ว |
| action.markDone | I did this | Ya lo hice | Tôi đã làm | ทำแล้ว |
| action.dismiss | Not for us | No es para nosotros | Không phù hợp | ไม่เหมาะกับร้าน |
| action.undo | Undo | Deshacer | Hoàn tác | เลิกทำ |
| action.doneOn | Done {date}. The next report will say if it worked. | Hecho el {date}. El próximo informe dirá si funcionó. | Đã làm ngày {date}. Báo cáo sau sẽ cho biết có hiệu quả không. | ทำเมื่อ {date} รายงานฉบับหน้าจะบอกว่าได้ผลไหม |
| action.dismissed | Hidden. It won't be suggested next time. | Oculto. No se sugerirá la próxima vez. | Đã ẩn. Lần sau sẽ không gợi ý việc này. | ซ่อนแล้ว รอบหน้าจะไม่แนะนำเรื่องนี้ |
| action.expired | Not done | No se hizo | Chưa làm | ไม่ได้ทำ |
| askAgain | Ask again | Volver a preguntar | Hỏi lại | ถามใหม่ |
| askAgainLeft | {count} left this month | Quedan {count} este mes | Còn {count} lần trong tháng | เหลือ {count} ครั้งในเดือนนี้ |
| askAgainWorking | Writing a new version… | Escribiendo una nueva versión… | Đang viết bản mới… | กำลังเขียนฉบับใหม่… |
| errors.regenCap | You've used this month's 3 asks. | Ya usaste las 3 consultas de este mes. | Bạn đã dùng hết 3 lượt hỏi của tháng này. | ใช้สิทธิ์ถามใหม่ 3 ครั้งของเดือนนี้ครบแล้ว |
| errors.busy | This report is already being written. | Este informe ya se está escribiendo. | Báo cáo này đang được viết. | รายงานนี้กำลังเขียนอยู่ |
| errors.generic | Something went wrong. Try again in a minute. | Algo salió mal. Inténtalo de nuevo en un minuto. | Đã xảy ra lỗi. Hãy thử lại sau một phút. | มีบางอย่างผิดพลาด ลองใหม่ในอีกสักครู่ |
| notify.label | Send me these reports (app and email) | Envíame estos informes (app y correo) | Gửi cho tôi các báo cáo này (ứng dụng và email) | ส่งรายงานเหล่านี้ให้ฉัน (แอปและอีเมล) |
| privacy | The AI sees only this branch's totals. It never sees names, phone numbers, emails or addresses. | La IA solo ve los totales de esta sucursal. Nunca ve nombres, teléfonos, correos ni direcciones. | AI chỉ thấy số tổng của chi nhánh này, không bao giờ thấy tên, số điện thoại, email hay địa chỉ. | AI เห็นเฉพาะยอดรวมของสาขานี้ ไม่เคยเห็นชื่อ เบอร์โทร อีเมล หรือที่อยู่ |
| platform.title | AI cost per restaurant | Costo de IA por restaurante | Chi phí AI theo nhà hàng | ค่า AI ต่อร้าน |
| platform.restaurant | Restaurant | Restaurante | Nhà hàng | ร้าน |
| platform.month | Month | Mes | Tháng | เดือน |
| platform.analyst | AI analyst | Analista IA | Trợ lý phân tích AI | ผู้ช่วยวิเคราะห์ AI |
| platform.menuImport | AI menu import | Importación de menú con IA | Nhập thực đơn bằng AI | นำเข้าเมนูด้วย AI |
| platform.calls | {count} calls | {count} llamadas | {count} lượt gọi | {count} ครั้ง |
| platform.total | Total | Total | Tổng | รวม |
| platform.empty | No AI use yet. | Aún no hay uso de IA. | Chưa có lượt dùng AI. | ยังไม่มีการใช้ AI |

### 10.2 `apps/admin/messages/{en,es,vi,th}/customerMap.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| nav.customerMap | Customer map | Mapa de clientes | Bản đồ khách hàng | แผนที่ลูกค้า |
| title | Customer map | Mapa de clientes | Bản đồ khách hàng | แผนที่ลูกค้า |
| subtitle | Where your customers order from. Areas with fewer than 3 customers are hidden. | De dónde piden tus clientes. Las zonas con menos de 3 clientes se ocultan. | Khách của bạn đặt món từ đâu. Khu vực có dưới 3 khách sẽ bị ẩn. | ลูกค้าของคุณสั่งจากที่ไหน พื้นที่ที่มีลูกค้าไม่ถึง 3 คนจะถูกซ่อน |
| locked | The customer map is not on for this restaurant. | El mapa de clientes no está activado para este restaurante. | Bản đồ khách hàng chưa được bật cho nhà hàng này. | ร้านนี้ยังไม่ได้เปิดแผนที่ลูกค้า |
| accessDenied.title | The customer map is for owners and managers | El mapa de clientes es para dueños y gerentes | Bản đồ khách hàng dành cho chủ và quản lý | แผนที่ลูกค้าสำหรับเจ้าของและผู้จัดการ |
| accessDenied.reason | Your role at {branch} can't see the customer map. Ask the owner or an admin if you need to. | Tu rol en {branch} no puede ver el mapa de clientes. Pide acceso al dueño o a un administrador si lo necesitas. | Vai trò của bạn tại {branch} không xem được bản đồ khách hàng. Hãy hỏi chủ hoặc quản trị viên nếu cần. | ตำแหน่งของคุณที่ {branch} ดูแผนที่ลูกค้าไม่ได้ ถ้าต้องการให้ขอเจ้าของหรือแอดมิน |
| filters.period | Period | Periodo | Khoảng thời gian | ช่วงเวลา |
| filters.days | Last {count} days | Últimos {count} días | {count} ngày qua | {count} วันที่ผ่านมา |
| filters.minOrders | Orders | Pedidos | Số đơn | จำนวนออเดอร์ |
| filters.ordersAtLeast | {count}+ orders | {count}+ pedidos | Từ {count} đơn | {count} ออเดอร์ขึ้นไป |
| filters.minSpend | Spent | Gasto | Chi tiêu | ยอดใช้จ่าย |
| filters.anySpend | Any amount | Cualquier monto | Mọi mức | ทุกยอด |
| filters.spendAtLeast | {amount}+ | {amount}+ | Từ {amount} | {amount} ขึ้นไป |
| filters.segment | Customers | Clientes | Khách hàng | ลูกค้า |
| filters.all | All | Todos | Tất cả | ทั้งหมด |
| filters.new | New | Nuevos | Mới | ใหม่ |
| filters.returning | Returning | Recurrentes | Quay lại | ลูกค้าประจำ |
| totals.customers | {count} customers | {count} clientes | {count} khách | ลูกค้า {count} คน |
| totals.noLocation | {count} with no address (pickup or dine-in) | {count} sin dirección (para llevar o en el local) | {count} khách không có địa chỉ (tự lấy hoặc ăn tại chỗ) | {count} คนไม่มีที่อยู่ (รับเองหรือทานที่ร้าน) |
| totals.hidden | {count} in areas with fewer than 3 customers | {count} en zonas con menos de 3 clientes | {count} khách ở khu vực có dưới 3 khách | {count} คนอยู่ในพื้นที่ที่มีลูกค้าไม่ถึง 3 คน |
| totals.far | {count} far away (over {distance}) | {count} lejos (a más de {distance}) | {count} khách ở xa (hơn {distance}) | {count} คนอยู่ไกล (เกิน {distance}) |
| legend.title | Customers per area | Clientes por zona | Khách theo khu vực | ลูกค้าต่อพื้นที่ |
| legend.store | Your store | Tu local | Cửa hàng của bạn | ร้านของคุณ |
| legend.radius | Delivery area ({distance}) | Zona de entrega ({distance}) | Khu vực giao hàng ({distance}) | พื้นที่จัดส่ง ({distance}) |
| zones.title | Busiest areas | Zonas con más clientes | Khu vực đông khách nhất | พื้นที่ที่มีลูกค้ามากที่สุด |
| zones.name | Area {n} | Zona {n} | Khu vực {n} | พื้นที่ {n} |
| zones.row | {count} customers · {orders} orders · {spend} | {count} clientes · {orders} pedidos · {spend} | {count} khách · {orders} đơn · {spend} | ลูกค้า {count} คน · {orders} ออเดอร์ · {spend} |
| zones.empty | No area has 3 or more customers for these filters. | Ninguna zona tiene 3 o más clientes con estos filtros. | Không có khu vực nào có từ 3 khách trở lên với bộ lọc này. | ไม่มีพื้นที่ใดมีลูกค้าตั้งแต่ 3 คนขึ้นไปตามตัวกรองนี้ |
| zips.title | Top ZIP codes | Códigos postales principales | Mã ZIP nhiều khách nhất | รหัสไปรษณีย์ที่มีลูกค้ามากที่สุด |
| zips.name | ZIP {zip} | CP {zip} | ZIP {zip} | ZIP {zip} |
| panel.titleZone | Customers in {name} | Clientes en {name} | Khách ở {name} | ลูกค้าใน {name} |
| panel.row | {orders} orders · {spend} · last {date} | {orders} pedidos · {spend} · último {date} | {orders} đơn · {spend} · gần nhất {date} | {orders} ออเดอร์ · {spend} · ล่าสุด {date} |
| panel.unnamed | Customer without a name | Cliente sin nombre | Khách chưa có tên | ลูกค้าไม่มีชื่อ |
| panel.new | New | Nuevo | Mới | ใหม่ |
| panel.consent | Agreed to marketing | Acepta marketing | Đồng ý nhận tiếp thị | ยินยอมรับข่าวสาร |
| panel.open | Open customer card | Abrir ficha del cliente | Mở thẻ khách hàng | เปิดข้อมูลลูกค้า |
| panel.more | Showing the first {count}. | Se muestran los primeros {count}. | Đang hiển thị {count} khách đầu tiên. | แสดง {count} คนแรก |
| panel.logged | Opening this list is recorded in the activity log. | Abrir esta lista queda registrado en el registro de actividad. | Việc mở danh sách này được ghi vào nhật ký hoạt động. | การเปิดรายชื่อนี้จะถูกบันทึกในบันทึกกิจกรรม |
| panel.tooFew | This area has fewer than 3 customers. | Esta zona tiene menos de 3 clientes. | Khu vực này có dưới 3 khách. | พื้นที่นี้มีลูกค้าไม่ถึง 3 คน |
| export.button | Export (agreed to marketing) | Exportar (aceptaron marketing) | Xuất (đã đồng ý tiếp thị) | ส่งออก (ยินยอมรับข่าวสาร) |
| export.note | Only customers who agreed to marketing are exported, and each export is recorded. | Solo se exportan clientes que aceptaron marketing, y cada exportación queda registrada. | Chỉ xuất khách đã đồng ý nhận tiếp thị, và mỗi lần xuất đều được ghi lại. | ส่งออกเฉพาะลูกค้าที่ยินยอมรับข่าวสาร และทุกครั้งที่ส่งออกจะถูกบันทึก |
| export.none | No one in this area agreed to marketing. | Nadie en esta zona aceptó marketing. | Không ai trong khu vực này đồng ý nhận tiếp thị. | ไม่มีใครในพื้นที่นี้ยินยอมรับข่าวสาร |
| noLocation | Set the branch location in Branch settings to see the map. | Configura la ubicación de la sucursal en Ajustes de la sucursal para ver el mapa. | Hãy đặt vị trí chi nhánh trong Cài đặt chi nhánh để xem bản đồ. | ตั้งตำแหน่งสาขาในหน้าตั้งค่าสาขาก่อน จึงจะเห็นแผนที่ |
| noMap | The map can't load here. The lists below still work. | El mapa no puede cargar aquí. Las listas de abajo siguen funcionando. | Bản đồ không tải được. Các danh sách bên dưới vẫn dùng được. | โหลดแผนที่ไม่ได้ แต่รายการด้านล่างยังใช้ได้ |
| mapLabel | Map of customer areas | Mapa de zonas de clientes | Bản đồ khu vực khách hàng | แผนที่พื้นที่ลูกค้า |
| errors.generic | Something went wrong. Try again in a minute. | Algo salió mal. Inténtalo de nuevo en un minuto. | Đã xảy ra lỗi. Hãy thử lại sau một phút. | มีบางอย่างผิดพลาด ลองใหม่ในอีกสักครู่ |

Link channel names come from wave 1's `marketing` `links.channels.*`.

---

## 11. Edge cases

| Case | Behaviour |
|---|---|
| Branch without a timezone | `UTC`, as every report RPC. |
| DST weeks | Due time and windows are computed with `at time zone` on every tick; a 23- or 25-hour day is just a day. |
| Feature turned on mid-week | The latest due week and month are created within 5 minutes; no older periods. |
| Feature or subscription off while queued | Claim marks the row `failed` / `feature_off`; nothing is sent. |
| Brand-new branch, no orders | Report `numbers_only` (`thin_data`), no notification (`orders = 0`). |
| Fewer than 10 orders | Numbers only, no AI call, notification still sent. Ask again refused (`thin_data`). |
| Monday the 1st | Both rows created in the same tick; one `insights_both_ready` after the second completes. |
| Edge function crashes mid-report | Row stays `generating`; re-claimed after 10 minutes, up to 3 attempts, then `failed`. |
| Somebody calls the open tick again and again | Each call is one cheap claim. No report is written twice, no AI call is added (§4.1). |
| `notify_worker_url` missing or of an unknown shape | The tick posts nothing; reports stay `queued` and go out once it is right. A failed kick only warns. |
| Two "Ask again" clicks | The second gets `409 not_ready` (row is `generating`). |
| AI writes a digit, unknown key or a too-long line | One retry with the reason; then numbers only (`ai_invalid`). |
| AI refuses / truncates / 5xx | Refusal → `ai_refused` at once; truncation or 5xx → one retry, then `ai_failed`. |
| No `ANTHROPIC_API_KEY` | Stub text, badge "Sample text – AI not connected", cost 0, AI cap not used. |
| Viewer's language not in `ai.langs` | English text (always generated). |
| Item renamed between periods | Names come from `order_items.item_name` snapshots; the old name counts as another dish. |
| Refund recorded after the report | The report keeps its numbers; `asOf` shows when they were taken. |
| Action marked done, then the next report is thin | Verdict computed anyway from SQL figures; `unknown` only when a figure is null. |
| Draft promo code collides | One retry with a new code; a second collision returns `draft_failed`. |
| Dismissed kind | Excluded from the next report of the same kind (prompt and validator). |
| Owner with no staff row | Sees the page (`staff_has_capability` via `owner_user_id`) but gets no push/email. |
| Account with `reports.view` denied | Not a recipient (`user_capability_denied`); the page refuses (JWT). |
| More than 150 insight emails in 24 h | Further email rows are not created; push still goes. |
| Branch with no location | Map RPC returns `origin: null`; only ZIP lists; link to Branch settings. |
| No Mapbox token | Lists only. |
| Pickup or dine-in only customers | Counted in `no_location`. |
| Bad or `(0,0)` coordinates, or > 80 km away | Not placed; counted in `no_location` or `far`. |
| All cells < 3 customers | Empty map, `zones.empty`, `totals.hidden` explains. |
| Zone tapped with < 3 customers | Not tappable (not in `zones`); a crafted call gets `too_few`. |
| Export with nobody consenting | Headers-only CSV, `export.none`. |
| Manager tries export | Button hidden; the RPC refuses `42501` anyway. |
| Customer row merged or deleted | `orders.customer_id` null → not on the map. |
| Comparing filters to isolate one person | Accepted: the same staff can already open the Customers list (Q19 only hides small groups on the map). |

---

## 12. Tests

### 12.1 Unit (Vitest)

| File | Cases |
|---|---|
| `apps/admin/src/lib/insights-report-edge.test.ts` (imports `supabase/functions/insights-report/report-logic`) | `validateAi`: accepts a good answer; rejects digits (ASCII and Thai), unknown key, suffix on a name, missing language, 401-char text; trims arrays to 3; clamps percent; channel fallback; drops `feature_item` without a valid item and dismissed kinds; metric default per kind. `aiSchema`: `required` equals langs, `additionalProperties: false` on every object, no `minimum/maxLength/maxItems` anywhere. `readAnthropicMessage`: thinking then text, refusal, max_tokens, empty, non-JSON. `costUsd`: ≤ 100k, > 100k, cache tokens counted, unknown model null. `userPrompt`: a payload with an extra `customer_name` field and an extra metrics key outside the catalog does not leak them. `STUB_REPLY` passes `validateAi` for `['en']` and all four languages. `METRIC_KINDS` equals the admin mirror in `insight-text.ts`. |
| `supabase/functions/insights-report/index.test.ts` (Deno, isolated config) | The tick: no token needed, no data back, twenty at once make one AI call per claimed report, `403` without the secret once it is set. Ask again: no token, a garbage token, the anon key, a cashier and the service key never reach the AI. |
| `apps/admin/src/app/b/[branchId]/insights/_lib/insight-text.test.ts` | money `$1,234.50` (en) and the th/es/vi forms; signed change with U+2212; `.prev`, `.ly`, `.ly_change`; null → `—`; unknown key → `—`; `best_day` 1 → Monday in 4 locales; `peak_hour` 18; `pickLang` fallback to en. |
| `apps/admin/src/app/b/[branchId]/customer-map/_lib/hex.test.ts` | `pointToCell(origin) = (0,0)`; every cell center within ±10 cells maps back to itself; corner distance = size (±1 m); neighbours differ by one axial step; `circlePolygon` closed with `steps + 1` points; parity fixtures: 6 points (km offsets) with the `(q, r)` the dry run also asserts in SQL. |
| `packages/shared/src/i18n/notify-catalog-insights-edge.test.ts` | 3 templates, `audience 'staff'`, 4 non-empty languages, only `{branch_name}` as a placeholder. |
| `packages/shared/src/i18n/notify-catalog-edge.test.ts` (existing, R4-2 adds one case) | `renderNotification('insights_weekly_ready', {branch_name: 'X'}, 'th', 'b1').link` = `{app: 'admin', path: '/b/b1/insights'}`. |
| existing `sidebar-capabilities.test.ts`, `sections.test.ts` | stay green with the new entries and namespaces. |

### 12.2 Dry runs (one each, rolled back, on live; orchestrator only)

`supabase/tests/ai_analyst_dry_run.sql` (`begin; <migration body without its begin/commit>; checks; rollback;`):

1. `private.insights_pct(110, 100) = 10.0`, `(1, 0) is null`; `insights_verdict` for (100, 106, false) improved,
   (100, 104, false) flat, (10, 8, true) improved, (0, 5, false) improved, (0, 0, false) flat.
2. `private.insights_metrics('<demo branch>', 'week', <last week>)` runs, `octet_length(::text) < 10240`, contains no
   `@` and no key outside the catalog (check against a literal list).
3. `private.insights_enqueue_due()` creates the demo's week and month rows. With `set local role service_role`:
   `insights_claim(2)` returns 2 payloads (rows `generating`, `metrics` stored); `insights_complete` on the first
   with `{"status":"numbers_only","numbers_reason":"ai_failed","ai_calls":0}` queues no outbox row (sibling still
   generating); on the second with a minimal valid `ready` result (one `tracked_link_post` action) queues one `push`
   row per recipient with `insights_both_ready` (or the single kind when only one was due) and sets both `sent_at`.
4. `insights_ask_again` as the demo owner (`select set_config('request.jwt.claims', '{"sub":"<owner>","role":"authenticated"}', true); set local role authenticated;`):
   three succeed, each followed by a service-role `insights_complete`; the fourth raises `regen_cap`; no new outbox rows.
5. `draft_insight_action` on a `promo_percent` action creates an inactive promo; `set_insight_action_status` moves
   per §9.2 and refuses `expired → done`.
6. As `anon`: selects on the four tables return nothing; `insights_claim` refused. `insights_ask_again` is refused to
   the anon key, a stranger and the service key, and changes nothing.
7. The tick's call: `notify_worker_url` is set in the known shape; one POST of `{"action": "tick"}` without
   `Authorization`; with a query string and a secret both are carried; an unknown shape or no URL posts nothing; a
   failed kick only warns.

`supabase/tests/customer_map_dry_run.sql`:

1. `private.hex_axial` for the 6 parity fixtures equals the TS results.
2. `get_customer_map` on the demo branch as its owner: `enabled`, every `cells[].n >= 3`, every `zones[].n >= 3`,
   totals add up (`located + no_location = customers`), no key named `lat`/`lng` outside `origin`.
3. `get_customer_zone` view on the first zone: rows ≤ 200, an `audit_logs` row `customer_zone_view`; export mode as a
   manager JWT raises `42501`; as owner returns only `marketing_consent` rows.
4. A cashier JWT: `get_customer_map` raises `42501`.

---

## 13. Files, slices and order

### 13.1 Files

| File | New/changed | Slice |
|---|---|---|
| `supabase/migrations/20261223140000_ai_analyst.sql` | new | IA1 |
| `supabase/tests/ai_analyst_dry_run.sql` | new | IA1 |
| `supabase/functions/insights-report/index.ts`, `report-logic.ts`, `index.test.ts` | new | IA2 |
| `apps/admin/src/lib/insights-report-edge.test.ts` | new | IA2 |
| `supabase/functions/_shared/notify-catalog-insights.ts` | new | IA2 |
| `packages/shared/src/i18n/notify-catalog-insights-edge.test.ts` | new | IA2 |
| `apps/admin/src/app/b/[branchId]/insights/page.tsx`, `_components/insights-view.tsx`, `_components/action-card.tsx`, `_lib/insight-text.ts`, `_lib/insight-text.test.ts` | new | IA3 |
| `apps/admin/src/app/platform/reports/_components/ai-costs.tsx` | new | IA3 |
| `apps/admin/src/app/platform/reports/page.tsx` | changed (import + element) | IA3 |
| `apps/admin/messages/{en,es,vi,th}/insights.json` | content | IA3 |
| `supabase/migrations/20261223100000_customer_map.sql`, `supabase/tests/customer_map_dry_run.sql` | new | CM1 |
| `apps/admin/src/app/b/[branchId]/customer-map/_lib/hex.ts`, `hex.test.ts` | new | CM1 |
| `apps/admin/src/app/b/[branchId]/customer-map/page.tsx`, `_components/customer-map-view.tsx`, `_components/zone-panel.tsx` | new | CM2 |
| `apps/admin/messages/{en,es,vi,th}/customerMap.json` | content | CM2 |
| `apps/admin/src/lib/capabilities.ts` | changed (2 union members) | CM2 |
| `supabase/functions/export-csv/index.ts` | changed (kind `customer_zone`) | CM2 |
| `scripts/i18n/namespaces.json`, `apps/admin/src/i18n/messages.ts` (regenerated), `apps/admin/src/i18n/sections.ts` | changed | R4-1 |
| `apps/admin/src/components/sidebar.tsx` | changed (2 entries) | R4-3 |
| `supabase/functions/_shared/notify-catalog.ts` (3 lines), `packages/shared/src/i18n/notify-catalog-edge.test.ts` (1 link case) | changed | R4-2 |
| `packages/database/src/types.ts` | regenerated | Z4 (orchestrator) |

Not edited by this wave: `notify-worker/index.ts` (redeployed only), `entitlements.ts`, the six report RPCs,
`purge_run_logs`, `page-access-denied.tsx`, `shell.json`, any wave 0-3 migration, `packages/maps/**`, any web app file.

### 13.2 Registry steps (slice R, shared with the other wave 4-5 specs)

The cross-check (2026-12-16) moved the order, the waits and the registry steps of this spec into one plan for waves
4-5: `wave4-catering-meal-plans.md` §18. That section wins where this one differs. This spec's registry lines:

- **R4-1**: `namespaces.json` admin list + `insights`, `customerMap`; `node scripts/i18n/scaffold.mjs`;
  `BACKOFFICE_NAMESPACES` + `'customerMap', 'insights'` (alphabetical).
- **R4-2** (after IA2 merged): the three `notify-catalog.ts` lines of §5, and the link case in the existing
  `packages/shared/src/i18n/notify-catalog-edge.test.ts` (§12.1). IA2's own test file stays IA2's.
- **R4-3** (after IA3 and CM2 merged): `sidebar.tsx`, `people` group, after the Customers entry:
  ``{ href: `${base}/customer-map`, label: tc('nav.customerMap'), icon: MapPinned, feature: 'customer_map', capability: 'customers.map' }``;
  after wave 1's Links entry: ``{ href: `${base}/insights`, label: ti('nav.insights'), icon: Sparkles, feature: 'ai_analyst', capability: 'reports.view' }``;
  `ti = useTranslations('insights')`, `tc = useTranslations('customerMap')`, icons from `lucide-react`.

### 13.3 Slices

A merge to `main` is a deploy (Vercel builds web and admin from `main`), so a slice whose code reads a new table or
RPC merges after its migration is applied.

| Slice | Builds | Starts when | Merges / goes live when |
|---|---|---|---|
| R4-1 | §13.2 | GATE-4 (waves 0-3 merged, Z3 done) | at once |
| CM1 | customer map migration + dry run (§7) and `hex.ts` with its test | R4-1 merged | dry run after wave 0 is live; apply with the owner's go |
| IA1 | AI analyst migration + dry run (§2, §3, §12.2) | R4-1 merged (batch order only) | dry run after wave 0, wave 1 link tracking (`20261218110000`) and wave 2 `20261219130000` are live and the DB is under 500 MB; apply with the owner's go **after** R4-2 is merged and `notify-worker` redeployed (the tick starts at apply) |
| IA2 | edge function, `report-logic.ts`, catalog file, tests (§4, §5) | IA1's file merged (RPC names and payload, §3.6-§3.9) | merge at once (nothing calls `insights-report` before IA1 is applied); deploy `insights-report` (`--no-verify-jwt`) after IA1 is applied |
| IA3 | insights page, action card, renderer, platform AI cost, `insights.json` (§6, §10.1) | R4-1; IA1 merged; IA2's `report-logic.ts` merged (metric catalog parity) | merge after IA1 is applied |
| CM2 | map page, view, panel, export kind, capabilities, `customerMap.json` (§8, §10.2) | R4-1; CM1 merged | merge after CM1 is applied; then `export-csv` deploy |
| R4-2 | §13.2 | IA2 merged | `notify-worker` redeployed with every catalog file |
| R4-3 | §13.2 | IA3 and CM2 merged | admin deploy |
| Z4 | `types.ts` | every wave 4 migration applied | once |

### 13.4 Live order (orchestrator; full wave 4 list in `wave4-catering-meal-plans.md` §18.6)

1. Database under 500 MB (about 40 MB since the 2026-12-16 purge). Dry run CM1, dry run IA1, each once.
2. Apply `20261223100000_customer_map.sql`.
3. Deploy `notify-worker` with `_shared/notify-catalog.ts` + `_shared/notify-catalog-insights.ts` (after R4-2), so
   the first insight notification is never rendered as a raw template name.
4. Apply `20261223140000_ai_analyst.sql` after the catering and meal plan migrations (version order; the tick starts;
   rows wait `queued` until step 5).
5. Deploy `insights-report` (`--no-verify-jwt`, with `_shared/entitlements.ts`), then `export-csv`.
6. Admin deploy (Vercel). Z4.
7. Within 5 minutes the demo branch has its latest weekly and monthly reports.

---

## 14. Owner steps (เจ้าของทำเอง)

1. **ไม่ต้องเปิดฟีเจอร์ให้ร้านทดลอง** ร้าน Demo-FavorNoms (3333) เปิดผู้ช่วยวิเคราะห์ AI และแผนที่ลูกค้าไว้แล้ว ร้านอื่นยังปิดอยู่ทั้งหมด
2. **กุญแจ AI:** เปิดโปรเจกต์ Supabase ตัวจริง ("122") ที่ https://supabase.com/dashboard/project/ayyfczidnzxetndiijmv/settings/functions แล้วดูว่ามี secret ชื่อ `ANTHROPIC_API_KEY` หรือยัง ถ้ายังไม่มี รายงานจะยังมาตามปกติแต่เป็น "ข้อความตัวอย่าง" ถ้าต้องการให้ AI เขียนจริง ให้ใส่กุญแจจาก console.anthropic.com เอง (ค่าใช้จ่ายราว 2 เซนต์ต่อสาขาต่อเดือน)
3. **แผนที่:** ใน Vercel โปรเจกต์ admin ดูว่ามีตัวแปร `NEXT_PUBLIC_MAPBOX_TOKEN` หรือไม่ ถ้าไม่มี หน้าแผนที่ลูกค้าจะแสดงเป็นรายการพื้นที่และรหัสไปรษณีย์แทนแผนที่ (ใช้ฟรีได้ถึง 50,000 ครั้งต่อเดือน)
4. **ลองดู:** ล็อกอินเป็นเจ้าของร้าน demo เมนูด้านซ้ายจะมี "ผู้ช่วยวิเคราะห์ AI" และ "แผนที่ลูกค้า" รายงานฉบับแรกจะขึ้นภายใน 5 นาทีหลังติดตั้ง จากนั้นมาทุกวันจันทร์ 7 โมงเช้าและวันที่ 1 ของเดือน (เวลาของสาขา) พร้อมแจ้งเตือนบนมือถือ และอีเมลถ้าเปิด Brevo ไว้
5. **ปิดแจ้งเตือนของตัวเอง:** ในหน้ารายงาน ปิดสวิตช์ "ส่งรายงานเหล่านี้ให้ฉัน" ได้ หน้ารายงานยังเปิดดูได้ตามปกติ
6. **ค่า AI ต่อร้าน:** หน้าแพลตฟอร์ม → รายงาน มีตาราง "ค่า AI ต่อร้าน" รวมค่าผู้ช่วยวิเคราะห์และค่านำเข้าเมนูด้วย AI ย้อนหลัง 3 เดือน
7. **ใครเห็นอะไร:** เจ้าของ แอดมิน และผู้จัดการ เห็นรายงานและแผนที่ เฉพาะเจ้าของและแอดมินส่งออกรายชื่อได้ และส่งออกได้เฉพาะลูกค้าที่ยินยอมรับข่าวสาร ทุกครั้งที่เปิดรายชื่อในพื้นที่หรือส่งออกจะถูกบันทึกในหน้า "บันทึกกิจกรรม"
8. **เปิดให้ร้านอื่นภายหลัง:** ใช้สวิตช์ฟีเจอร์ในหน้าแพลตฟอร์ม (เมื่อพร้อม) ไม่มีค่าใช้จ่ายเพิ่ม ทุกอย่างอยู่ในแพ็กเกจ $49 โดยมีเพดานการใช้ AI ต่อสาขา

---

## 15. Risks

1. **Database size.** ≈ 0.3 MB per enabled branch per year plus audit rows; fine for the demo, ≈ 30 MB/year at 100
   branches. Reports older than 13 months are deleted; watch the wave-0 health card before enabling widely.
2. **Brevo quota.** Monday mornings with many branches; the 150-a-day insight cap protects auth and order emails but
   means some managers get push only that day.
3. **Edge wall clock.** 100 s a batch, about 10 reports; 100 branches due at the same local hour need ~10 ticks
   (50 minutes). Acceptable; `EdgeRuntime.waitUntil` must be supported on the Free plan (it is on current Supabase;
   if not, fall back to a synchronous answer with `timeout_milliseconds := 120000` in the tick).
4. **AI quality.** Haiku at effort `low` can give generic advice; the placeholder rule removes wrong numbers but not
   weak advice. Outcome verdicts are correlation, not proof; the UI words them as "after you did this".
5. **Prompt injection through dish names or promo codes.** They are data in the prompt; the schema, enums and
   placeholder validator limit what can come back, and the text is shown only to that restaurant's managers.
6. **Re-identification on the map.** k ≥ 3 and 5 km² lists follow Q19; filter-differencing is possible but the same
   staff already see the Customers list. Q20 (no lawyer) means the privacy wording is placeholder text.
7. **Existing Customers CSV.** `export-csv kind=customers` still lets any `reports.view` holder (managers) export
   every customer with phone and email, regardless of consent. Q19's export rule is applied to the new zone export
   only; aligning the old export is a separate owner decision.
8. **Shared files.** `sidebar.tsx`, `notify-catalog.ts`, `sections.ts` and `namespaces.json` belong to slice R;
   `capabilities.ts`, `export-csv/index.ts` and `platform/reports/page.tsx` have no other wave 4-5 claimant (checked
   in `wave4-catering-meal-plans.md` §18.3).
9. **Dependency on earlier waves.** IA1 reads wave 1's link tables and wave 2's `menu_import_*`; if either is renamed
   during implementation, `insights_window` and `platform_ai_costs` must follow.
10. **Mapbox token absent on live.** Then the map is lists only; nothing breaks.
