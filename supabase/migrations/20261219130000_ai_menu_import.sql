-- AI menu import v2, step 1 (docs/phase2/wave2-ai-import-signage.md §3.3, §3.4, §3.8, §3.10, §5.1).
-- Additive and idempotent. Nothing changes for any restaurant without the ai_menu_import key (demo
-- 3333 only, granted last by 20261219130200_ai_import_signage_demo_grants.sql).
--
-- WHY: the import-menu edge function (v2) reads a menu with Claude, one unit (photo, PDF pages, sheet
-- rows, website text) per call. The merchant reviews the draft in the admin and commits it here in
-- ONE transaction, which can be undone as a whole. Sources live in branch-assets under
-- imports/<branch_id>/<job_id>/ (existing policy, no storage change); the edge sweep removes them.
--
-- 1. TABLES. menu_import_jobs: id = the browser's id = the storage folder = the batch id.
--    open -> committed (import_menu_batch) -> undone (undo_menu_import); open -> discarded
--    (discard_menu_import); open -> expired (edge sweep, 7 days). Any other write: import_closed.
--    menu_import_units: one Anthropic call each, with model, tokens and cost_usd (the cost log).
--    pending -> running (menu_import_claim_unit, attempts + 1) -> done | failed; failed with
--    attempts < 2, or running for over 3 minutes (the earlier run died), may be claimed again.
--    Whether a job is still being read is derived from its units, never stored.
-- 2. BATCH COLUMNS. import_job_id on menu_categories, menu_items, modifier_groups (on delete set
--    null, partial indexes). Options and rules hang off groups, links off dishes and groups. anon
--    reads menu_items column by column and gets no grant for this one (the storefront never reads it).
-- 3. RLS. Staff with menu.manage at the job's branch read jobs and units; only service_role writes.
-- 4. RPCs. Errors carry the code as the message (the admin maps error.message to
--    menuImport.errors.<code>): auth_required, not_authorized (42501), job_not_found (P0002),
--    feature_not_entitled, import_closed, import_not_ready, import_in_use, unit_not_pending (55000),
--    invalid_plan (22023, DETAIL = the failing path, e.g. items[3].price). A modifier_rule_* 23514
--    from the modifiers v2 guard aborts the whole commit.
--      import_menu_batch(job, plan, publish)  authenticated: validates and writes the reviewed plan
--                                             (new categories, library groups, options, rules,
--                                             dishes switched on only with publish, links)
--      undo_menu_import(job)                  authenticated: deletes the batch; import_in_use when an
--                                             order line or a combo holds a batch dish, or a dish
--                                             outside the batch shows a batch group; a batch category
--                                             that now holds another dish stays
--      discard_menu_import(job)               authenticated: open -> discarded
--      menu_import_usage(branch)              authenticated (menu.manage) and service_role:
--                                             {used, cap: 30, resets_at}; used = this UTC month's jobs
--                                             with a unit Anthropic billed (input_tokens set)
--      menu_import_claim_unit(job, idx)       service_role only: returns the unit's source jsonb
--
-- Tests: supabase/tests/ai_menu_import_dry_run.sql (one rolled-back dry run on live, run with this body).
--
-- Rollback: drop function public.import_menu_batch(uuid, jsonb, boolean), public.undo_menu_import(uuid),
-- public.discard_menu_import(uuid), public.menu_import_usage(uuid), public.menu_import_claim_unit(uuid, integer),
-- private.menu_import_num_ok(jsonb, numeric, numeric, boolean), private.menu_import_text_ok(jsonb, integer);
-- alter table public.menu_items, public.menu_categories, public.modifier_groups drop column import_job_id
-- (one statement each); drop table public.menu_import_units, public.menu_import_jobs.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on menu_items
-- would block every storefront read until it got the lock.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Tables (§3.3)
-- ---------------------------------------------------------------------------------------------

create table if not exists public.menu_import_jobs (
  id              uuid primary key,
  branch_id       uuid not null references public.branches(id) on delete cascade,
  created_by      uuid not null,
  source_kind     text not null check (source_kind in ('photos', 'pdf', 'rows', 'url')),
  status          text not null default 'open'
                  check (status in ('open', 'committed', 'discarded', 'undone', 'expired')),
  created_at      timestamptz not null default now(),
  committed_at    timestamptz,
  summary         jsonb,
  files_purged_at timestamptz
);
create index if not exists menu_import_jobs_branch_created_idx
  on public.menu_import_jobs (branch_id, created_at desc);

create table if not exists public.menu_import_units (
  job_id        uuid not null references public.menu_import_jobs(id) on delete cascade,
  idx           integer not null check (idx between 0 and 29),
  source        jsonb not null check (jsonb_typeof(source) = 'object'),
  status        text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  attempts      integer not null default 0 check (attempts between 0 and 2),
  result        jsonb,
  error         text,
  model         text,
  input_tokens  integer,
  output_tokens integer,
  cost_usd      numeric(10,6),
  updated_at    timestamptz not null default now(),
  primary key (job_id, idx)
);

-- ---------------------------------------------------------------------------------------------
-- 2. Batch columns
-- ---------------------------------------------------------------------------------------------

alter table public.menu_categories add column if not exists import_job_id uuid
  constraint menu_categories_import_job_id_fkey references public.menu_import_jobs(id) on delete set null;
alter table public.menu_items add column if not exists import_job_id uuid
  constraint menu_items_import_job_id_fkey references public.menu_import_jobs(id) on delete set null;
alter table public.modifier_groups add column if not exists import_job_id uuid
  constraint modifier_groups_import_job_id_fkey references public.menu_import_jobs(id) on delete set null;

create index if not exists menu_categories_import_job_idx
  on public.menu_categories (import_job_id) where import_job_id is not null;
create index if not exists menu_items_import_job_idx
  on public.menu_items (import_job_id) where import_job_id is not null;
create index if not exists modifier_groups_import_job_idx
  on public.modifier_groups (import_job_id) where import_job_id is not null;

-- ---------------------------------------------------------------------------------------------
-- 3. RLS and grants
-- ---------------------------------------------------------------------------------------------

alter table public.menu_import_jobs enable row level security;
alter table public.menu_import_units enable row level security;

drop policy if exists menu_import_jobs_staff_read on public.menu_import_jobs;
create policy menu_import_jobs_staff_read on public.menu_import_jobs
  for select to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'));

drop policy if exists menu_import_units_staff_read on public.menu_import_units;
create policy menu_import_units_staff_read on public.menu_import_units
  for select to authenticated
  using (exists (select 1 from public.menu_import_jobs j
                  where j.id = menu_import_units.job_id
                    and private.staff_has_capability(j.branch_id, 'menu.manage')));

-- The schema's default privileges gave both API roles everything, TRUNCATE included.
revoke all on public.menu_import_jobs, public.menu_import_units from anon, authenticated;
grant select on public.menu_import_jobs, public.menu_import_units to authenticated;
grant all on public.menu_import_jobs, public.menu_import_units to service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. Functions (§3.8)
-- ---------------------------------------------------------------------------------------------

-- p is a JSON number in [p_min, p_max] (and whole when p_whole). CASE so a non-number is never cast.
create or replace function private.menu_import_num_ok(p jsonb, p_min numeric, p_max numeric, p_whole boolean)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case when jsonb_typeof(p) = 'number'
              then (p #>> '{}')::numeric between p_min and p_max
                   and (not p_whole or (p #>> '{}')::numeric = trunc((p #>> '{}')::numeric))
              else false
         end;
$$;

-- p is a JSON string of 1..p_max characters once trimmed.
create or replace function private.menu_import_text_ok(p jsonb, p_max integer)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(jsonb_typeof(p) = 'string' and char_length(btrim(p #>> '{}')) between 1 and p_max, false);
$$;

revoke all on function private.menu_import_num_ok(jsonb, numeric, numeric, boolean),
                       private.menu_import_text_ok(jsonb, integer)
  from public, anon, authenticated;

create or replace function public.import_menu_batch(p_job_id uuid, p_plan jsonb, p_publish boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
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
  v_cat_map    jsonb;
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
  if not private.branch_feature_on(v_job.branch_id, 'ai_menu_import') then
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

  -- Dishes.
  for v_x, v_i in select e.x, (e.n - 1)::integer from jsonb_array_elements(v_items) with ordinality e(x, n) loop
    v_bad := case
      when jsonb_typeof(v_x) <> 'object' then ''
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
  return jsonb_build_object('job_id', p_job_id) || v_summary;
end;
$$;

create or replace function public.undo_menu_import(p_job_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_job    public.menu_import_jobs%rowtype;
  v_items  integer;
  v_groups integer;
  v_cats   integer;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  select * into v_job from public.menu_import_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  -- No feature check: a merchant whose key was revoked can still take a batch back off the menu.
  if not private.staff_has_capability(v_job.branch_id, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_job.status <> 'committed' then
    raise exception 'import_closed' using errcode = '55000';
  end if;

  -- Locked before the checks: an order line (its foreign key takes FOR KEY SHARE on the dish) or a
  -- link (tg_menu_item_modifiers_same_branch takes FOR SHARE on the group) made meanwhile waits for
  -- this transaction, so it is either seen below or finds the rows gone.
  perform 1 from public.menu_items where import_job_id = p_job_id for update;
  perform 1 from public.modifier_groups where import_job_id = p_job_id for update;

  if exists (select 1 from public.order_items oi
               join public.menu_items mi on mi.id = oi.menu_item_id
              where mi.import_job_id = p_job_id)
     or exists (select 1 from public.combo_items ci
                  join public.menu_items mi on mi.id = ci.menu_item_id
                 where mi.import_job_id = p_job_id)
     or exists (select 1 from public.menu_item_modifiers l
                  join public.modifier_groups g on g.id = l.modifier_group_id
                  join public.menu_items mi on mi.id = l.menu_item_id
                 where g.import_job_id = p_job_id
                   and mi.import_job_id is distinct from p_job_id) then
    raise exception 'import_in_use' using errcode = '55000';
  end if;

  -- The dishes' own groups and links cascade with them; the groups' options and rules with them.
  delete from public.menu_items where import_job_id = p_job_id;
  get diagnostics v_items = row_count;
  delete from public.modifier_groups where import_job_id = p_job_id;
  get diagnostics v_groups = row_count;
  -- A batch category the merchant has since put another dish in stays.
  delete from public.menu_categories c
   where c.import_job_id = p_job_id
     and not exists (select 1 from public.menu_items mi where mi.category_id = c.id);
  get diagnostics v_cats = row_count;

  update public.menu_import_jobs set status = 'undone' where id = p_job_id;
  return jsonb_build_object('job_id', p_job_id, 'items', v_items, 'groups', v_groups, 'categories', v_cats);
end;
$$;

create or replace function public.discard_menu_import(p_job_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_job public.menu_import_jobs%rowtype;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  select * into v_job from public.menu_import_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(v_job.branch_id, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_job.status <> 'open' then
    raise exception 'import_closed' using errcode = '55000';
  end if;
  update public.menu_import_jobs set status = 'discarded' where id = p_job_id;
end;
$$;

create or replace function public.menu_import_usage(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_month timestamp := date_trunc('month', now() at time zone 'UTC');
  v_used  integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and not private.staff_has_capability(p_branch_id, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- A job counts once Anthropic billed one of its calls (a unit with tokens).
  select count(*)::integer into v_used
    from public.menu_import_jobs j
   where j.branch_id = p_branch_id
     and j.created_at >= v_month at time zone 'UTC'
     and exists (select 1 from public.menu_import_units u where u.job_id = j.id and u.input_tokens is not null);
  return jsonb_build_object('used', v_used, 'cap', 30,
                            'resets_at', (v_month + interval '1 month') at time zone 'UTC');
end;
$$;

create or replace function public.menu_import_claim_unit(p_job_id uuid, p_idx integer)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_source jsonb;
begin
  -- One statement, so two claims of one unit cannot both win: the second re-checks the row after
  -- the first commits and finds it running.
  update public.menu_import_units u
     set status = 'running', attempts = u.attempts + 1, error = null, updated_at = now()
    from public.menu_import_jobs j
   where u.job_id = p_job_id
     and u.idx = p_idx
     and j.id = u.job_id
     and j.status = 'open'
     and u.attempts < 2
     and (u.status in ('pending', 'failed')
          or (u.status = 'running' and u.updated_at < now() - interval '3 minutes'))
  returning u.source into v_source;
  if not found then
    raise exception 'unit_not_pending' using errcode = '55000';
  end if;
  return v_source;
end;
$$;

revoke all on function public.import_menu_batch(uuid, jsonb, boolean), public.undo_menu_import(uuid),
  public.discard_menu_import(uuid), public.menu_import_usage(uuid), public.menu_import_claim_unit(uuid, integer)
  from public, anon;
grant execute on function public.import_menu_batch(uuid, jsonb, boolean), public.undo_menu_import(uuid),
  public.discard_menu_import(uuid), public.menu_import_usage(uuid) to authenticated, service_role;
revoke all on function public.menu_import_claim_unit(uuid, integer) from authenticated;
grant execute on function public.menu_import_claim_unit(uuid, integer) to service_role;

commit;
