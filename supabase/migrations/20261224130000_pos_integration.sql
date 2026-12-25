-- POS integration, Square first: accounts, links between a store's menu and its POS, the job queue, order push, and
-- the menu import through the review screen (docs/phase2/wave5-couriers-pos.md 4.1-4.3). Additive and idempotent.
-- Nothing happens for a store without the pos_integration feature AND its branch switch (today: every store).
--
-- 1. integrations: the provider list takes 'square'. The owner reads every row, as before; staff with branch.settings
--    read the square row; nobody signed in writes (no app does). OAuth tokens live in Vault as pos:<integration>:token
--    (public.integration_secret_*, 20261224110000), service role only, and a token in config is refused.
-- 2. pos_links: which POS object is which local row. Staff of the branch read it, the server writes it.
-- 3. sync_jobs: the POS kinds, and one waiting pull, reconcile and push of an order at a time.
-- 4. menu_import_jobs takes source_kind 'pos', and public.import_menu_batch is its live body of 2026-12-25 plus the
--    lines marked "POS": the gate, dish keys, and maps (plan key -> new row) in the answer.
-- 5. private.tg_orders_pos_push: queues a confirmed, paid storefront order. Inert until
--    platform_settings.features.pos_order_push is true (off: who pays Square's 1% is not settled) and the store turned
--    order push on.
-- 6. private.pos_tick, every 5 minutes and once a day. Nothing is posted until private.app_settings has
--    pos_worker_secret (the owner's step), and then only when there is work.
--
-- Where this differs from the spec's outline, and why:
--   * integrations.provider and sync_jobs.kind have CHECK lists the spec did not know of: both are extended. The kinds
--     include pos_order_status, which 4.5 queues for order.fulfillment.updated without naming it.
--   * unique (branch_id, provider) and the due index of sync_jobs already exist, so they are not made again.
--   * Staff read the square row only: another provider's config can hold a credential (live has a Slack webhook URL).
--   * public.enqueue_sync_job, which no app calls, is closed to signed-in users: with the new kinds an owner could
--     have queued another restaurant's order for their own Square.
--   * "Paid" is checked: a cash order still to be collected, or a balance still due, is not sent as a paid sale. Nor is
--     a till sale (spec section 0).
--   * The nightly prune removes POS jobs only, so the queue's older rows stay.
--   * The tick also wakes the worker for a job left 'running' by one that died, and calls it at night only for a
--     connected store. Without pos_worker_url the URL is notify-worker's neighbour, as for the couriers.
--
-- Tests: supabase/tests/pos_integration.sql (one rolled-back dry run on live).
--
-- Rollback: select cron.unschedule('pos-tick'), cron.unschedule('pos-reconcile'); drop trigger orders_pos_push on
-- public.orders; drop the two new functions, the two sync_jobs indexes and public.pos_links; re-create import_menu_batch
-- from 20261219130000_ai_menu_import, and policy integrations_owner_only from 20260916070000 with its grants. Delete the
-- square rows and their Vault secrets before narrowing the CHECK lists again.

begin;

set local lock_timeout = '5s';

do $$
declare
  v_src text;
begin
  if to_regprocedure('public.integration_secret_get(text)') is null then
    raise exception 'apply 20261224110000_couriers first (integration_secret_*)';
  end if;
  -- 4 replaces a live body: stop if it changed since 2026-12-25 (md5 of prosrc without CR), or that change would be
  -- silently undone. The body this file wrote passes, so a re-run works.
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.import_menu_batch(uuid,jsonb,boolean)'::regprocedure;
  if md5(replace(v_src, chr(13), '')) <> 'beef1eac1b589607db50fdc068a389cb' and v_src not like '%''maps''%' then
    raise exception 'import_menu_batch changed since 2026-12-25: rebase 20261224130000 on pg_get_functiondef';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. integrations
-- ---------------------------------------------------------------------------------------------

alter table public.integrations drop constraint if exists integrations_provider_check;
alter table public.integrations add constraint integrations_provider_check
  check (provider in ('doordash', 'ubereats', 'grubhub', 'quickbooks', 'xero', 'google_business', 'yelp', 'tripadvisor',
                      'mailchimp', 'klaviyo', 'slack', 'discord', 'square'));

-- Staff read config: a token belongs in Vault, never here.
alter table public.integrations drop constraint if exists integrations_square_no_token;
alter table public.integrations add constraint integrations_square_no_token
  check (provider <> 'square' or not config ?| array['access', 'refresh', 'token', 'access_token', 'refresh_token']);

drop policy if exists integrations_owner_only on public.integrations;
drop policy if exists integrations_read on public.integrations;
create policy integrations_read on public.integrations for select to authenticated
  using (exists (select 1 from public.branches b
                  where b.id = integrations.branch_id
                    and (private.user_owns_restaurant(b.restaurant_id)
                         or (integrations.provider = 'square' and private.staff_has_capability(b.id, 'branch.settings')))));

revoke all on public.integrations, public.sync_jobs from public, anon, authenticated;
grant select on public.integrations, public.sync_jobs to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. pos_links
-- ---------------------------------------------------------------------------------------------

create table if not exists public.pos_links (
  id               uuid primary key default gen_random_uuid(),
  integration_id   uuid not null references public.integrations(id) on delete cascade,
  branch_id        uuid not null references public.branches(id) on delete cascade,
  external_type    text not null check (external_type in ('item', 'variation', 'modifier_list', 'modifier', 'category', 'order')),
  external_id      text not null,
  local_table      text not null check (local_table in ('menu_items', 'modifier_groups', 'modifier_options', 'menu_categories', 'orders')),
  local_id         uuid not null,
  external_version bigint,
  updated_at       timestamptz not null default now(),
  unique (integration_id, external_type, external_id)
);
create index if not exists pos_links_local_idx on public.pos_links (local_table, local_id);

alter table public.pos_links enable row level security;
revoke all on public.pos_links from public, anon, authenticated;
grant select on public.pos_links to authenticated;
grant all on public.pos_links to service_role;

drop policy if exists pos_links_staff_read on public.pos_links;
create policy pos_links_staff_read on public.pos_links for select to authenticated
  using (branch_id in (select private.user_branch_ids()));

drop trigger if exists set_updated_at_pos_links on public.pos_links;
create trigger set_updated_at_pos_links
  before update on public.pos_links
  for each row execute function extensions.moddatetime('updated_at');

-- ---------------------------------------------------------------------------------------------
-- 3. sync_jobs
-- ---------------------------------------------------------------------------------------------

alter table public.sync_jobs drop constraint if exists sync_jobs_kind_check;
alter table public.sync_jobs add constraint sync_jobs_kind_check
  check (kind in ('pull_orders', 'push_menu', 'push_hours', 'export_invoices', 'sync_reviews', 'custom',
                  'pos_catalog_pull', 'pos_reconcile', 'pos_order_push', 'pos_order_status'));

create unique index if not exists sync_jobs_one_queued on public.sync_jobs (integration_id, kind)
  where status = 'queued' and kind in ('pos_catalog_pull', 'pos_reconcile');
create unique index if not exists sync_jobs_order_push_once on public.sync_jobs ((payload ->> 'order_id'))
  where kind = 'pos_order_push';

-- It takes any payload, and a push job names an order: only the server queues one.
revoke all on function public.enqueue_sync_job(uuid, text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 4. The menu import
-- ---------------------------------------------------------------------------------------------

alter table public.menu_import_jobs drop constraint if exists menu_import_jobs_source_kind_check;
alter table public.menu_import_jobs add constraint menu_import_jobs_source_kind_check
  check (source_kind in ('photos', 'pdf', 'rows', 'url', 'pos'));

CREATE OR REPLACE FUNCTION public.import_menu_batch(p_job_id uuid, p_plan jsonb, p_publish boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_job        public.menu_import_jobs%rowtype;
  v_cats       jsonb;
  v_groups     jsonb;
  v_rules      jsonb;
  v_items      jsonb;
  v_x          jsonb;
  v_y          jsonb;
  v_i          integer;
  v_j          integer;
  v_bad        text;
  v_cat_keys   jsonb := '{}';
  v_group_keys jsonb := '{}';
  v_opt_keys   jsonb := '{}';
  v_item_keys  jsonb := '{}';
  v_cat_map    jsonb;
  v_new_cats   jsonb;
  v_group_map  jsonb;
  v_opt_map    jsonb;
  v_item_map   jsonb;
  v_n_cats     integer;
  v_n_groups   integer;
  v_n_opts     integer := 0;
  v_n_rules    integer;
  v_n_items    integer;
  v_summary    jsonb;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  -- The row lock makes a double tap, or two staff committing the same job, wait and then see
  -- import_closed.
  select * into v_job from public.menu_import_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(v_job.branch_id, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- POS: a menu pulled from the till needs the POS feature, not the AI one (no AI is used).
  if not (private.branch_feature_on(v_job.branch_id, 'ai_menu_import')
          or (v_job.source_kind = 'pos' and private.branch_feature_on(v_job.branch_id, 'pos_integration'))) then
    raise exception 'feature_not_entitled' using errcode = 'P0001';
  end if;
  if v_job.status <> 'open' then
    raise exception 'import_closed' using errcode = '55000';
  end if;
  -- A running unit older than 3 minutes died with its edge call and counts as failed.
  if exists (select 1 from public.menu_import_units u
              where u.job_id = p_job_id
                and (u.status = 'pending'
                     or (u.status = 'running' and u.updated_at > now() - interval '3 minutes'))) then
    raise exception 'import_not_ready' using errcode = '55000';
  end if;

  -- ---- Validate the whole plan before writing anything --------------------------------------
  v_cats   := coalesce(p_plan -> 'categories', '[]');
  v_groups := coalesce(p_plan -> 'groups', '[]');
  v_rules  := coalesce(p_plan -> 'rules', '[]');
  v_items  := coalesce(p_plan -> 'items', '[]');
  v_bad := case
    when jsonb_typeof(p_plan) is distinct from 'object' then 'plan'
    when jsonb_typeof(v_cats) <> 'array' or jsonb_array_length(v_cats) > 50 then 'categories'
    when jsonb_typeof(v_groups) <> 'array' or jsonb_array_length(v_groups) > 200 then 'groups'
    when jsonb_typeof(v_rules) <> 'array' or jsonb_array_length(v_rules) > 400 then 'rules'
    when jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) not between 1 and 300 then 'items'
  end;
  if v_bad is not null then
    raise exception 'invalid_plan' using errcode = '22023', detail = v_bad;
  end if;

  -- Categories: an existing one of this branch (its name is not changed), or a new one.
  for v_x, v_i in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_cats) with ordinality e(x, n) loop
    v_bad := case
      when jsonb_typeof(v_x) <> 'object' then ''
      when not private.menu_import_text_ok(v_x -> 'key', 64) or v_cat_keys ? (v_x ->> 'key') then '.key'
      when coalesce(jsonb_typeof(v_x -> 'existing_id'), 'null') not in ('string', 'null') then '.existing_id'
      when jsonb_typeof(v_x -> 'existing_id') = 'string' then
        case
          when (v_x ->> 'existing_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then '.existing_id'
          when not exists (select 1 from public.menu_categories c
                            where c.id = (v_x ->> 'existing_id')::uuid and c.branch_id = v_job.branch_id) then '.existing_id'
        end
      when not private.menu_import_text_ok(v_x -> 'name', 120) then '.name'
    end;
    if v_bad is not null then
      raise exception 'invalid_plan' using errcode = '22023', detail = format('categories[%s]%s', v_i, v_bad);
    end if;
    v_cat_keys := v_cat_keys || jsonb_build_object(v_x ->> 'key', true);
  end loop;

  -- Groups (all library groups) and their options. Option keys are unique in the whole plan: rules
  -- name an option by its key alone.
  for v_x, v_i in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_groups) with ordinality e(x, n) loop
    v_bad := case
      when jsonb_typeof(v_x) <> 'object' then ''
      when not private.menu_import_text_ok(v_x -> 'key', 64) or v_group_keys ? (v_x ->> 'key') then '.key'
      when not private.menu_import_text_ok(v_x -> 'name', 120) then '.name'
      when coalesce(v_x ->> 'kind', '') not in ('options', 'size') then '.kind'
      when coalesce(v_x ->> 'selection_type', '') not in ('single', 'multiple') then '.selection_type'
      when jsonb_typeof(v_x -> 'is_required') is distinct from 'boolean' then '.is_required'
      when not private.menu_import_num_ok(v_x -> 'min_select', 0, 20, true) then '.min_select'
      -- Up to 40, the option cap: a menu that sets no max becomes the option count (§3.7).
      when not private.menu_import_num_ok(v_x -> 'max_select', 1, 40, true) then '.max_select'
      when (v_x ->> 'max_select')::numeric < (v_x ->> 'min_select')::numeric then '.max_select'
      when not private.menu_import_num_ok(v_x -> 'free_quantity', 0, 99, true) then '.free_quantity'
      -- The modifiers v2 size shape: one required pick, nothing free.
      when v_x ->> 'kind' = 'size'
           and not (v_x ->> 'selection_type' = 'single' and (v_x ->> 'is_required')::boolean
                    and (v_x ->> 'min_select')::numeric = 1 and (v_x ->> 'max_select')::numeric = 1
                    and (v_x ->> 'free_quantity')::numeric = 0) then '.kind'
      when v_x ->> 'selection_type' = 'single' and (v_x ->> 'max_select')::numeric <> 1 then '.selection_type'
      when jsonb_typeof(v_x -> 'options') is distinct from 'array'
           or jsonb_array_length(v_x -> 'options') not between 1 and 40 then '.options'
    end;
    if v_bad is not null then
      raise exception 'invalid_plan' using errcode = '22023', detail = format('groups[%s]%s', v_i, v_bad);
    end if;
    for v_y, v_j in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_x -> 'options') with ordinality e(x, n) loop
      v_bad := case
        when jsonb_typeof(v_y) <> 'object' then ''
        when not private.menu_import_text_ok(v_y -> 'key', 64) or v_opt_keys ? (v_y ->> 'key') then '.key'
        when not private.menu_import_text_ok(v_y -> 'name', 120) then '.name'
        -- A size option's price is its full price less the smallest size's: never negative.
        when not private.menu_import_num_ok(v_y -> 'price_delta',
               case when v_x ->> 'kind' = 'size' then 0 else -1000 end,
               case when v_x ->> 'kind' = 'size' then 9999.99 else 1000 end, false) then '.price_delta'
        when not private.menu_import_num_ok(v_y -> 'max_quantity', 1,
               case when v_x ->> 'selection_type' = 'single' then 1 else 20 end, true) then '.max_quantity'
        when coalesce(jsonb_typeof(v_y -> 'is_default'), 'null') not in ('boolean', 'null') then '.is_default'
      end;
      if v_bad is not null then
        raise exception 'invalid_plan' using errcode = '22023',
          detail = format('groups[%s].options[%s]%s', v_i, v_j, v_bad);
      end if;
      v_opt_keys := v_opt_keys || jsonb_build_object(v_y ->> 'key', true);
      v_n_opts := v_n_opts + 1;
    end loop;
    v_group_keys := v_group_keys || jsonb_build_object(v_x ->> 'key', true);
  end loop;
  if v_n_opts > 1500 then
    raise exception 'invalid_plan' using errcode = '22023', detail = 'groups (more than 1500 options)';
  end if;

  -- Rules. Self, scope, cycle and depth are the modifiers v2 guard's to refuse (modifier_rule_*).
  for v_x, v_i in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_rules) with ordinality e(x, n) loop
    v_bad := case
      when jsonb_typeof(v_x) <> 'object' then ''
      when jsonb_typeof(v_x -> 'option_key') is distinct from 'string'
           or not v_opt_keys ? (v_x ->> 'option_key') then '.option_key'
      when jsonb_typeof(v_x -> 'target_group_key') is distinct from 'string'
           or not v_group_keys ? (v_x ->> 'target_group_key') then '.target_group_key'
      when coalesce(v_x ->> 'effect', '') not in ('show', 'limit') then '.effect'
      when v_x ->> 'effect' = 'limit' and not private.menu_import_num_ok(v_x -> 'max_select', 1, 20, true) then '.max_select'
      when v_x ->> 'effect' = 'limit' and coalesce(jsonb_typeof(v_x -> 'min_select'), 'null') <> 'null'
           and not private.menu_import_num_ok(v_x -> 'min_select', 0, (v_x ->> 'max_select')::numeric, true) then '.min_select'
    end;
    if v_bad is not null then
      raise exception 'invalid_plan' using errcode = '22023', detail = format('rules[%s]%s', v_i, v_bad);
    end if;
  end loop;

  -- Dishes. POS: a dish may carry a key, unique in the plan like the others.
  for v_x, v_i in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_items) with ordinality e(x, n) loop
    v_bad := case
      when jsonb_typeof(v_x) <> 'object' then ''
      when coalesce(jsonb_typeof(v_x -> 'key'), 'null') <> 'null'
           and (not private.menu_import_text_ok(v_x -> 'key', 64) or v_item_keys ? (v_x ->> 'key')) then '.key'
      when jsonb_typeof(v_x -> 'category_key') is distinct from 'string'
           or not v_cat_keys ? (v_x ->> 'category_key') then '.category_key'
      when not private.menu_import_text_ok(v_x -> 'name', 120) then '.name'
      when coalesce(jsonb_typeof(v_x -> 'description'), 'null') not in ('string', 'null') then '.description'
      when char_length(btrim(coalesce(v_x ->> 'description', ''))) > 1000 then '.description'
      when not private.menu_import_num_ok(v_x -> 'price', 0, 9999.99, false) then '.price'
      when coalesce(jsonb_typeof(v_x -> 'calories'), 'null') <> 'null'
           and not private.menu_import_num_ok(v_x -> 'calories', 0, 5000, true) then '.calories'
      when coalesce(jsonb_typeof(v_x -> 'dietary_tags'), 'null') not in ('array', 'null') then '.dietary_tags'
      when jsonb_typeof(v_x -> 'dietary_tags') = 'array'
           and exists (select 1 from jsonb_array_elements(v_x -> 'dietary_tags') t(v)
                        where t.v not in ('"vegan"', '"halal"', '"spicy"', '"gluten-free"')) then '.dietary_tags'
      when coalesce(jsonb_typeof(v_x -> 'station'), 'null') not in ('string', 'null') then '.station'
      when coalesce(v_x ->> 'station', '') <> ''
           and not exists (select 1 from public.kitchen_stations s
                            where s.branch_id = v_job.branch_id and s.key = v_x ->> 'station') then '.station'
      when coalesce(jsonb_typeof(v_x -> 'group_keys'), 'null') not in ('array', 'null') then '.group_keys'
      when jsonb_typeof(v_x -> 'group_keys') = 'array'
           and (exists (select 1 from jsonb_array_elements(v_x -> 'group_keys') k(v)
                         where jsonb_typeof(k.v) <> 'string' or not v_group_keys ? (k.v #>> '{}'))
                or (select count(*) <> count(distinct k.v) from jsonb_array_elements(v_x -> 'group_keys') k(v))) then '.group_keys'
    end;
    if v_bad is not null then
      raise exception 'invalid_plan' using errcode = '22023', detail = format('items[%s]%s', v_i, v_bad);
    end if;
    if jsonb_typeof(v_x -> 'key') = 'string' then
      v_item_keys := v_item_keys || jsonb_build_object(v_x ->> 'key', true);
    end if;
  end loop;

  -- ---- Write -------------------------------------------------------------------------------
  -- Ids are minted up front so each child row can point at its parent (the copy_branch_setup
  -- pattern). Each kind is one statement, so its rows exist before the next kind's triggers look.

  -- New categories after the branch's current last.
  with src as materialized (
    select e.x, e.n, gen_random_uuid() as id
      from jsonb_array_elements(v_cats) with ordinality e(x, n)
     where jsonb_typeof(e.x -> 'existing_id') is distinct from 'string'
  ),
  ins as (
    insert into public.menu_categories (id, branch_id, name, display_order, import_job_id)
    select s.id, v_job.branch_id, btrim(s.x ->> 'name'),
           (select coalesce(max(c.display_order), -1) from public.menu_categories c where c.branch_id = v_job.branch_id)
             + (row_number() over (order by s.n))::integer,
           p_job_id
      from src s
    returning 1
  )
  select coalesce(jsonb_object_agg(s.x ->> 'key', s.id), '{}'), count(*)::integer
    into v_cat_map, v_n_cats
    from src s;
  v_new_cats := v_cat_map;
  select v_cat_map || coalesce(jsonb_object_agg(e.x ->> 'key', e.x ->> 'existing_id'), '{}')
    into v_cat_map
    from jsonb_array_elements(v_cats) e(x)
   where jsonb_typeof(e.x -> 'existing_id') = 'string';

  with src as materialized (
    select e.x, (e.n - 1)::integer as pos, gen_random_uuid() as id
      from jsonb_array_elements(v_groups) with ordinality e(x, n)
  ),
  ins as (
    insert into public.modifier_groups (id, branch_id, name, selection_type, is_required, min_select, max_select,
                                        display_order, kind, free_quantity, import_job_id)
    select s.id, v_job.branch_id, btrim(s.x ->> 'name'), s.x ->> 'selection_type', (s.x ->> 'is_required')::boolean,
           (s.x ->> 'min_select')::numeric::integer, (s.x ->> 'max_select')::numeric::integer, s.pos,
           s.x ->> 'kind', (s.x ->> 'free_quantity')::numeric::integer, p_job_id
      from src s
    returning 1
  )
  select coalesce(jsonb_object_agg(s.x ->> 'key', s.id), '{}'), count(*)::integer
    into v_group_map, v_n_groups
    from src s;

  with src as materialized (
    select o.x, (o.n - 1)::integer as pos, gen_random_uuid() as id, (v_group_map ->> (g.x ->> 'key'))::uuid as group_id
      from jsonb_array_elements(v_groups) g(x)
     cross join lateral jsonb_array_elements(g.x -> 'options') with ordinality o(x, n)
  ),
  ins as (
    insert into public.modifier_options (id, group_id, name, price_delta, is_default, display_order, max_quantity)
    select s.id, s.group_id, btrim(s.x ->> 'name'), round((s.x ->> 'price_delta')::numeric, 2),
           coalesce((s.x ->> 'is_default')::boolean, false), s.pos, (s.x ->> 'max_quantity')::numeric::integer
      from src s
    returning 1
  )
  select coalesce(jsonb_object_agg(s.x ->> 'key', s.id), '{}')
    into v_opt_map
    from src s;

  -- A repeated rule is written once.
  insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
  select (v_opt_map ->> (r.x ->> 'option_key'))::uuid, (v_group_map ->> (r.x ->> 'target_group_key'))::uuid,
         r.x ->> 'effect',
         case when r.x ->> 'effect' = 'limit' then (r.x ->> 'min_select')::numeric::integer end,
         case when r.x ->> 'effect' = 'limit' then (r.x ->> 'max_select')::numeric::integer end
    from jsonb_array_elements(v_rules) with ordinality r(x, n)
   order by r.n
  on conflict (option_id, target_group_id, effect) do nothing;
  get diagnostics v_n_rules = row_count;

  -- Dishes after each category's current last, switched on only when the merchant asked.
  with src as materialized (
    select e.x, e.n, gen_random_uuid() as id, (v_cat_map ->> (e.x ->> 'category_key'))::uuid as category_id
      from jsonb_array_elements(v_items) with ordinality e(x, n)
  ),
  ins as (
    insert into public.menu_items (id, branch_id, category_id, name, description, price, calories, dietary_tags,
                                   station, is_active, display_order, import_job_id)
    select s.id, v_job.branch_id, s.category_id, btrim(s.x ->> 'name'), nullif(btrim(s.x ->> 'description'), ''),
           round((s.x ->> 'price')::numeric, 2), (s.x ->> 'calories')::numeric::integer,
           case when jsonb_typeof(s.x -> 'dietary_tags') = 'array'
                then array(select distinct t.v from jsonb_array_elements_text(s.x -> 'dietary_tags') t(v) order by t.v)
                else '{}'::text[] end,
           nullif(s.x ->> 'station', ''), coalesce(p_publish, false),
           coalesce((select max(mi.display_order) from public.menu_items mi where mi.category_id = s.category_id), -1)
             + (row_number() over (partition by s.category_id order by s.n))::integer,
           p_job_id
      from src s
    returning 1
  )
  select coalesce(jsonb_object_agg(s.n::text, s.id), '{}'), count(*)::integer
    into v_item_map, v_n_items
    from src s;

  insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order)
  select (v_item_map ->> e.n::text)::uuid, (v_group_map ->> gk.k)::uuid, (gk.n - 1)::integer
    from jsonb_array_elements(v_items) with ordinality e(x, n)
   cross join lateral jsonb_array_elements_text(
           case when jsonb_typeof(e.x -> 'group_keys') = 'array' then e.x -> 'group_keys' else '[]'::jsonb end
         ) with ordinality gk(k, n);

  v_summary := jsonb_build_object('categories', v_n_cats, 'items', v_n_items, 'groups', v_n_groups,
                                  'options', v_n_opts, 'rules', v_n_rules);
  update public.menu_import_jobs
     set status = 'committed', committed_at = now(), summary = v_summary
   where id = p_job_id;
  -- POS: plan key -> new row, so the caller can link what it imported. An existing category is not in it, nor is a
  -- dish without a key. Not kept in the summary.
  return jsonb_build_object('job_id', p_job_id) || v_summary || jsonb_build_object('maps', jsonb_build_object(
    'categories', v_new_cats, 'groups', v_group_map, 'options', v_opt_map,
    'items', (select coalesce(jsonb_object_agg(e.x ->> 'key', v_item_map ->> e.n::text), '{}')
                from jsonb_array_elements(v_items) with ordinality e(x, n)
               where jsonb_typeof(e.x -> 'key') = 'string')));
end;
$function$
;

-- ---------------------------------------------------------------------------------------------
-- 5. Order push
-- ---------------------------------------------------------------------------------------------

-- Runs inside the confirm of a paid order, so nothing here may raise: the switches are compared as jsonb, never cast,
-- and a job that cannot be queued (the store disconnects at that moment: foreign key) is a warning in the log.
create or replace function private.tg_orders_pos_push()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if not exists (select 1 from public.platform_settings where id = 1 and features -> 'pos_order_push' = 'true'::jsonb) then
    return null;
  end if;
  begin
    insert into public.sync_jobs (integration_id, kind, payload)
    select i.id, 'pos_order_push', jsonb_build_object('order_id', new.id)
      from public.integrations i
     where i.branch_id = new.branch_id and i.provider = 'square' and i.is_active
       and i.config -> 'order_push' = 'true'::jsonb
       and private.branch_feature_on(new.branch_id, 'pos_integration')
       -- Square books it as paid in full. awaiting_payment covers cards and transfers; a card hold is captured later.
       and not exists (select 1 from public.payments p
                        where p.order_id = new.id and p.status = 'pending' and p.capture_method <> 'manual')
       and not exists (select 1 from public.payment_schedules s
                         join public.payment_installments x on x.schedule_id = s.id
                        where s.order_id = new.id and x.status not in ('paid', 'waived', 'cancelled'))
    on conflict do nothing;
  exception when others then
    raise warning 'orders_pos_push: order % not queued: % (%)', new.id, sqlerrm, sqlstate;
  end;
  return null;
end $function$;

revoke all on function private.tg_orders_pos_push() from public, anon, authenticated;

drop trigger if exists orders_pos_push on public.orders;
create trigger orders_pos_push
  after update of status on public.orders
  for each row
  when (new.status = 'confirmed' and old.status is distinct from new.status and not new.awaiting_payment and new.source = 'web')
  execute function private.tg_orders_pos_push();

-- ---------------------------------------------------------------------------------------------
-- 6. The tick
-- ---------------------------------------------------------------------------------------------

-- 'run' (every 5 minutes): no write, and no call unless a job is due. 'reconcile' (once a day): old jobs go, and the
-- worker compares every connected menu. It talks to Square with the merchant's account and refuses a call without its
-- own secret, so nothing is posted before pos_worker_secret is set.
create or replace function private.pos_tick(p_task text default 'run')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_secret text := nullif(private.get_setting('pos_worker_secret'), '');
  v_url    text := nullif(btrim(private.get_setting('pos_worker_url')), '');
  v_notify text;
begin
  if p_task = 'reconcile' then
    delete from public.sync_jobs
     where kind like 'pos\_%' and status in ('done', 'failed')
       and coalesce(finished_at, created_at) < now() - interval '14 days';
  end if;
  if v_secret is null then
    return;
  end if;
  if p_task = 'reconcile' then
    if not exists (select 1 from public.integrations i
                    where i.provider = 'square' and i.is_active
                      and private.branch_feature_on(i.branch_id, 'pos_integration')) then
      return;
    end if;
  elsif not exists (select 1 from public.sync_jobs
                     where kind like 'pos\_%'
                       and ((status = 'queued' and scheduled_for <= now())
                            -- Its worker died: the next run queues it again.
                            or (status = 'running' and started_at < now() - interval '10 minutes'))) then
    return;
  end if;
  -- Without a setting of its own, the URL is notify-worker's neighbour (as for courier-worker).
  if v_url is null then
    v_notify := btrim(private.get_setting('notify_worker_url'));
    v_url := nullif(regexp_replace(v_notify, '/notify-worker(\?.*)?$', '/integration-sync\1'), v_notify);
  end if;
  if v_url is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('task', p_task),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', v_secret),
    timeout_milliseconds := 5000);
end $function$;

revoke all on function private.pos_tick(text) from public, anon, authenticated;

select cron.schedule('pos-tick', '*/5 * * * *', $$select private.pos_tick('run')$$);
select cron.schedule('pos-reconcile', '47 9 * * *', $$select private.pos_tick('reconcile')$$);

commit;
