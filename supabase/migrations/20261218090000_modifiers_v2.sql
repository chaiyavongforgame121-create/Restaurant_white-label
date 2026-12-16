-- Modifiers v2 (docs/phase2/wave1-modifiers-v2.md §2; the owner's Phase 2 asks of 2026-12-16): a
-- +/- quantity per option with a merchant max, "first N free" per group, a size group, options
-- that show another group or change how many may be picked in it, and optional nutrition per dish.
-- Additive and idempotent; no data is rewritten. Every new column defaults to today's behaviour, so
-- nothing changes for any restaurant until its merchant sets a max, free picks, a size or a rule.
-- No entitlement key and no per-branch switch (core improvement, no money risk).
--
-- 1. COLUMNS. modifier_groups.kind ('options' | 'size') and free_quantity (0..99);
--    modifier_options.max_quantity (1..20); menu_items.serving_size, protein_g, carbs_g, fat_g,
--    sodium_mg, sugar_g (nullable). Named CHECKs, added only when missing. A size group is one
--    required pick with nothing free (modifier_groups_size_shape_check). anon reads menu_items
--    column by column (20260918110000 §9), so the six nutrition columns get their own grant.
--
-- 2. RULES. public.modifier_option_rules (option_id, target_group_id, effect, min_select,
--    max_select): while the option is picked in a visible group, 'show' makes the target visible
--    and 'limit' replaces the target's min/max. Read by place-order v12 and the item sheets.
--    THE RULE, enforced by private.tg_modifier_option_rules_guard (BEFORE INSERT OR UPDATE),
--    23514 with the code as the message:
--      modifier_rule_branch_mismatch  the option's group and the target are in different branches
--      modifier_rule_self             the target is the option's own group
--      modifier_rule_scope            a library option names a dish's own group, a dish's option
--                                     names another dish's own group, or the target is a size group
--      modifier_rule_cycle            show rules would let groups reveal each other in a loop
--      modifier_rule_depth            a show chain deeper than 3 (group > group > group > group)
--    The show checks hold a per-branch advisory lock, so two editors adding A>B and B>A at once
--    cannot both pass. A missing option or group is the foreign key's to report.
--    RLS: read as open as the option itself (anon sees rules of options it can see); writes need
--    menu.manage at the option's branch, the modifier_options pattern (20260918110000).
--
-- 3. STOREFRONT REFRESH. The item sheets now take options from the menu page's server payload, so
--    an option edit must refresh open storefronts and tills as a dish edit does.
--    private.bump_storefront_version, re-created from its live body (2026-12-16) with three
--    lookups added (modifier_options, menu_item_modifiers, modifier_option_rules; modifier_groups
--    carries branch_id), fires on all four modifier tables; menu_items' trigger, re-created from
--    its live definition, also fires on the six nutrition columns.
--
-- 4. COPIES, each re-created from its live body (pg_get_functiondef, 2026-12-16) with only this
--    added; owners, grants, SECURITY DEFINER and search_path unchanged:
--      customize_item_modifier_group  the copy takes kind, free_quantity, max_quantity and its
--                                     options' rules (option ids mapped, targets unchanged)
--      copy_branch_setup              nutrition, kind, free_quantity, max_quantity; option ids
--                                     minted up front; rules with option and target both mapped
--      duplicate_menu_item            nutrition, kind, free_quantity, max_quantity; own options'
--                                     rules, a target among the dish's own groups mapped to the copy
--    A rule the guard would refuse today (its target since made a size group or a dish's own
--    group) is left behind by the copies instead of failing them. reset_item_modifier_group is
--    unchanged: a copy's options and their rules, and rules aimed at the copy, cascade away.
--
-- Deploy order (§4.4): this migration, then place-order v12, then web and admin. Readers that do
-- not know the new columns keep working (every default is today's behaviour).
-- Tests: supabase/tests/modifiers_v2.sql (local stack).
--
-- Rollback: drop table public.modifier_option_rules (its triggers go with it); drop function
-- private.tg_modifier_option_rules_guard(); drop trigger trg_bump_storefront_version on
-- modifier_groups, modifier_options, menu_item_modifiers; re-create bump_storefront_version and
-- the menu_items trigger from 20261024100000 / the live definition; re-create the three copy
-- functions from their bodies before this file; then drop the five CHECKs and nine columns.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on menu_items
-- would block every storefront read until it got the lock.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------------------------

alter table public.modifier_groups
  add column if not exists kind          text    not null default 'options',
  add column if not exists free_quantity integer not null default 0;

alter table public.modifier_options
  add column if not exists max_quantity  integer not null default 1;

alter table public.menu_items
  add column if not exists serving_size text,
  add column if not exists protein_g    numeric(6,1),
  add column if not exists carbs_g      numeric(6,1),
  add column if not exists fat_g        numeric(6,1),
  add column if not exists sodium_mg    integer,
  add column if not exists sugar_g      numeric(6,1);

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.modifier_groups'::regclass and conname = 'modifier_groups_kind_check') then
    alter table public.modifier_groups add constraint modifier_groups_kind_check
      check (kind in ('options', 'size'));
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.modifier_groups'::regclass and conname = 'modifier_groups_free_quantity_check') then
    alter table public.modifier_groups add constraint modifier_groups_free_quantity_check
      check (free_quantity between 0 and 99);
  end if;
  -- A size is one required pick: Small / Medium / Large. Nothing is free in it.
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.modifier_groups'::regclass and conname = 'modifier_groups_size_shape_check') then
    alter table public.modifier_groups add constraint modifier_groups_size_shape_check
      check (kind <> 'size' or (selection_type = 'single' and is_required and min_select = 1
                                and coalesce(max_select, 1) = 1 and free_quantity = 0));
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.modifier_options'::regclass and conname = 'modifier_options_max_quantity_check') then
    alter table public.modifier_options add constraint modifier_options_max_quantity_check
      check (max_quantity between 1 and 20);
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.menu_items'::regclass and conname = 'menu_items_nutrition_check') then
    alter table public.menu_items add constraint menu_items_nutrition_check
      check (coalesce(protein_g, 0) >= 0 and coalesce(carbs_g, 0) >= 0 and coalesce(fat_g, 0) >= 0
             and coalesce(sodium_mg, 0) between 0 and 99999 and coalesce(sugar_g, 0) >= 0
             and (serving_size is null or char_length(serving_size) <= 60));
  end if;
end $$;

-- The storefront reads menu_items signed out through column grants.
grant select (serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g)
  on public.menu_items to anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. Rules
-- ---------------------------------------------------------------------------------------------

create table if not exists public.modifier_option_rules (
  id              uuid primary key default gen_random_uuid(),
  option_id       uuid not null references public.modifier_options(id) on delete cascade,
  target_group_id uuid not null references public.modifier_groups(id)  on delete cascade,
  effect          text not null check (effect in ('show', 'limit')),
  min_select      integer check (min_select between 0 and 99),
  max_select      integer check (max_select between 1 and 99),
  created_at      timestamptz not null default now(),
  unique (option_id, target_group_id, effect),
  check (   (effect = 'show'  and min_select is null and max_select is null)
         or (effect = 'limit' and max_select is not null and coalesce(min_select, 0) <= max_select))
);
-- option_id is covered by the unique index's leading column.
create index if not exists modifier_option_rules_target_idx
  on public.modifier_option_rules (target_group_id);
comment on table public.modifier_option_rules is
  'While option_id is picked (in a visible group): show = target_group_id becomes visible; limit = target''s min/max become this row''s. Read by place-order v12 and the storefront/till item sheets.';

create or replace function private.tg_modifier_option_rules_guard()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_src   public.modifier_groups%rowtype;  -- the option's group
  v_tgt   public.modifier_groups%rowtype;
  v_cycle boolean;
  v_up    integer;
  v_down  integer;
begin
  select g.* into v_src
    from public.modifier_options o
    join public.modifier_groups g on g.id = o.group_id
   where o.id = new.option_id;
  select g.* into v_tgt
    from public.modifier_groups g
   where g.id = new.target_group_id;
  if v_src.id is null or v_tgt.id is null then
    return new;  -- the foreign key's to report
  end if;

  if v_src.branch_id is distinct from v_tgt.branch_id then
    raise exception 'modifier_rule_branch_mismatch'
      using errcode = '23514',
            detail  = format('option %s and group %s are in different branches', new.option_id, new.target_group_id);
  end if;
  if v_src.id = new.target_group_id then
    raise exception 'modifier_rule_self'
      using errcode = '23514',
            detail  = format('option %s is in group %s', new.option_id, new.target_group_id);
  end if;
  if v_tgt.kind = 'size'
     or (v_src.owner_menu_item_id is null and v_tgt.owner_menu_item_id is not null)
     or (v_src.owner_menu_item_id is not null and v_tgt.owner_menu_item_id is not null
         and v_src.owner_menu_item_id <> v_tgt.owner_menu_item_id) then
    raise exception 'modifier_rule_scope'
      using errcode = '23514',
            detail  = format('option %s may not name group %s', new.option_id, new.target_group_id);
  end if;

  if new.effect = 'show' then
    -- Two editors adding opposite edges at once must not both pass the cycle check.
    perform pg_advisory_xact_lock(hashtext('modifier_rules:' || v_src.branch_id::text));
    -- Every other show rule of the branch as a group -> group edge. The walks stop at depth 4, so
    -- they end even on a loop already in the data.
    with recursive edges as (
      select distinct o.group_id as from_g, r.target_group_id as to_g
        from public.modifier_option_rules r
        join public.modifier_options o on o.id = r.option_id
        join public.modifier_groups g on g.id = o.group_id
       where r.effect = 'show'
         and g.branch_id = v_src.branch_id
         and r.id is distinct from new.id
    ),
    walk_down (grp, depth) as (
      select new.target_group_id, 0
      union
      select e.to_g, w.depth + 1 from walk_down w join edges e on e.from_g = w.grp where w.depth < 4
    ),
    walk_up (grp, depth) as (
      select v_src.id, 0
      union
      select e.from_g, w.depth + 1 from walk_up w join edges e on e.to_g = w.grp where w.depth < 4
    )
    select exists (select 1 from walk_down where grp = v_src.id),
           (select max(depth) from walk_down),
           (select max(depth) from walk_up)
      into v_cycle, v_down, v_up;

    if v_cycle then
      raise exception 'modifier_rule_cycle'
        using errcode = '23514',
              detail  = format('group %s already reveals group %s', new.target_group_id, v_src.id);
    end if;
    if v_up + 1 + v_down > 3 then
      raise exception 'modifier_rule_depth'
        using errcode = '23514',
              detail  = format('the show chain through group %s would be %s deep', new.target_group_id, v_up + 1 + v_down);
    end if;
  end if;
  return new;
end;
$$;

revoke all on function private.tg_modifier_option_rules_guard() from public, anon, authenticated;

drop trigger if exists trg_modifier_option_rules_guard on public.modifier_option_rules;
create trigger trg_modifier_option_rules_guard
  before insert or update on public.modifier_option_rules
  for each row execute function private.tg_modifier_option_rules_guard();

alter table public.modifier_option_rules enable row level security;

-- Exactly as open as the option: anon sees rules of active options at active branches
-- (modifier_options_public), staff also those of their branches (modifier_options_staff_read).
drop policy if exists modifier_option_rules_read on public.modifier_option_rules;
create policy modifier_option_rules_read on public.modifier_option_rules
  for select to anon, authenticated
  using (exists (select 1 from public.modifier_options o where o.id = modifier_option_rules.option_id));

drop policy if exists modifier_option_rules_staff_insert on public.modifier_option_rules;
create policy modifier_option_rules_staff_insert on public.modifier_option_rules
  for insert to authenticated
  with check (exists (select 1 from public.modifier_options o
                        join public.modifier_groups mg on mg.id = o.group_id
                       where o.id = modifier_option_rules.option_id
                         and private.staff_has_capability(mg.branch_id, 'menu.manage')));

drop policy if exists modifier_option_rules_staff_update on public.modifier_option_rules;
create policy modifier_option_rules_staff_update on public.modifier_option_rules
  for update to authenticated
  using (exists (select 1 from public.modifier_options o
                   join public.modifier_groups mg on mg.id = o.group_id
                  where o.id = modifier_option_rules.option_id
                    and private.staff_has_capability(mg.branch_id, 'menu.manage')))
  with check (exists (select 1 from public.modifier_options o
                        join public.modifier_groups mg on mg.id = o.group_id
                       where o.id = modifier_option_rules.option_id
                         and private.staff_has_capability(mg.branch_id, 'menu.manage')));

drop policy if exists modifier_option_rules_staff_delete on public.modifier_option_rules;
create policy modifier_option_rules_staff_delete on public.modifier_option_rules
  for delete to authenticated
  using (exists (select 1 from public.modifier_options o
                   join public.modifier_groups mg on mg.id = o.group_id
                  where o.id = modifier_option_rules.option_id
                    and private.staff_has_capability(mg.branch_id, 'menu.manage')));

-- The schema's default privileges gave both API roles everything, TRUNCATE included.
revoke all on public.modifier_option_rules from anon, authenticated;
grant select on public.modifier_option_rules to anon;
grant select, insert, update, delete on public.modifier_option_rules to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. Storefront refresh on option changes
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.bump_storefront_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  r record;
  v_branch_ids uuid[];
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;

  if tg_table_name = 'branches' then
    v_branch_ids := array[r.id];
  elsif tg_table_name = 'restaurants' then
    select array_agg(id) into v_branch_ids from public.branches where restaurant_id = r.id;
  elsif tg_table_name = 'brands' then
    -- A brand is restaurant-scoped; every branch of that restaurant may render from it.
    select array_agg(id) into v_branch_ids from public.branches where restaurant_id = r.restaurant_id;
  elsif tg_table_name = 'combo_items' then
    -- The only storefront table with no branch_id of its own.
    select array_agg(c.branch_id) into v_branch_ids from public.combo_sets c where c.id = r.combo_id;
  elsif tg_table_name = 'modifier_options' then
    -- Mid-cascade the parent is gone and nothing is found; the parent's own row already bumped.
    select array_agg(g.branch_id) into v_branch_ids from public.modifier_groups g where g.id = r.group_id;
  elsif tg_table_name = 'menu_item_modifiers' then
    select array_agg(i.branch_id) into v_branch_ids from public.menu_items i where i.id = r.menu_item_id;
  elsif tg_table_name = 'modifier_option_rules' then
    select array_agg(g.branch_id) into v_branch_ids
      from public.modifier_options o join public.modifier_groups g on g.id = o.group_id
     where o.id = r.option_id;
  else
    -- menu_items, menu_categories, happy_hours, branch_hours, branch_delivery_hours,
    -- branch_closures, combo_sets, branch_addons (the delivery switch), modifier_groups: all carry
    -- branch_id.
    v_branch_ids := array[r.branch_id];
  end if;

  insert into public.storefront_versions (branch_id, version, updated_at)
  select b, 1, now()
    from unnest(coalesce(v_branch_ids, '{}'::uuid[])) as b
   where b is not null
     -- Mid-cascade the branch is already deleted: nothing left to refresh.
     and exists (select 1 from public.branches x where x.id = b)
  on conflict (branch_id) do update
    set version = public.storefront_versions.version + 1,
        updated_at = now();

  return null;
end;
$function$;

revoke execute on function private.bump_storefront_version() from public, anon, authenticated;

drop trigger if exists trg_bump_storefront_version on public.modifier_groups;
create trigger trg_bump_storefront_version
  after insert or update or delete on public.modifier_groups
  for each row execute function private.bump_storefront_version();

drop trigger if exists trg_bump_storefront_version on public.modifier_options;
create trigger trg_bump_storefront_version
  after insert or update or delete on public.modifier_options
  for each row execute function private.bump_storefront_version();

drop trigger if exists trg_bump_storefront_version on public.menu_item_modifiers;
create trigger trg_bump_storefront_version
  after insert or update or delete on public.menu_item_modifiers
  for each row execute function private.bump_storefront_version();

drop trigger if exists trg_bump_storefront_version on public.modifier_option_rules;
create trigger trg_bump_storefront_version
  after insert or update or delete on public.modifier_option_rules
  for each row execute function private.bump_storefront_version();

-- The live definition (pg_get_triggerdef, 2026-12-16) with the six nutrition columns added.
drop trigger if exists trg_bump_storefront_version on public.menu_items;
CREATE TRIGGER trg_bump_storefront_version AFTER INSERT OR DELETE OR UPDATE OF name, name_translations, description, description_translations, price, image_url, image_urls, is_active, is_new, is_recommended, category_id, display_order, dietary_tags, allergens, calories, prep_time_minutes, track_stock, stock_quantity, sold_out_until, available_channels, availability_schedule, station, requires_age_verification, slug, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g ON public.menu_items FOR EACH ROW EXECUTE FUNCTION private.bump_storefront_version();

-- ---------------------------------------------------------------------------------------------
-- 4. Copies (live bodies of 2026-12-16; only the modifiers v2 lines are new)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.customize_item_modifier_group(p_menu_item_id uuid, p_group_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_branch  uuid;
  v_group   public.modifier_groups%rowtype;
  v_copy_id uuid;
  v_options jsonb;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;

  -- One change at a time on a dish: this, reset_item_modifier_group and
  -- reorder_item_modifier_groups all lock the dish first. It also holds back a link being added to
  -- the dish meanwhile: tg_menu_item_modifiers_same_branch locks the dish before it checks, so it
  -- waits for this to commit and then finds the copy.
  select mi.branch_id into v_branch
    from public.menu_items mi
   where mi.id = p_menu_item_id
     for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(v_branch, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- The group, held against a delete until this commits (deleting a library group takes the group
  -- first and then its links, in the same order as here, so the two cannot deadlock). Only one this
  -- dish shows.
  select g.* into v_group
    from public.modifier_groups g
   where g.id = p_group_id
     for key share;
  if not found
     or not exists (select 1 from public.menu_item_modifiers l
                     where l.menu_item_id = p_menu_item_id and l.modifier_group_id = p_group_id) then
    raise exception 'modifier_link_not_found' using errcode = 'P0002';
  end if;

  -- Already this dish's own (its copy, or made in its editor): the change goes straight to it.
  if v_group.owner_menu_item_id = p_menu_item_id then
    return jsonb_build_object(
      'group_id', p_group_id,
      'copied', false,
      'source_group_id', v_group.source_group_id,
      'options', coalesce((select jsonb_object_agg(o.id::text, o.id::text)
                             from public.modifier_options o
                            where o.group_id = p_group_id), '{}'::jsonb));
  end if;
  -- Another dish's own group, which tg_menu_item_modifiers_same_branch never lets a dish show.
  if v_group.owner_menu_item_id is not null then
    raise exception 'modifier_group_owned_elsewhere'
      using errcode = '23514',
            detail  = format('modifier group %s belongs to another dish', p_group_id);
  end if;

  -- The copy: the library group's name, rules and place, owned by this dish. Written into the
  -- dish's branch, the one menu.manage was checked at (the library group's, as the link says).
  insert into public.modifier_groups (
    branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
    kind, free_quantity, owner_menu_item_id, source_group_id
  )
  values (
    v_branch, v_group.name, v_group.name_translations, v_group.selection_type, v_group.is_required,
    v_group.min_select, v_group.max_select, v_group.display_order,
    v_group.kind, v_group.free_quantity, p_menu_item_id, p_group_id
  )
  returning id into v_copy_id;

  -- Its options, in the order the storefront lists them (display_order, then created_at and id
  -- for two at the same position), numbered 0..n-1. The copies' ids are minted in the same
  -- statement that inserts them, so the map handed back is exactly what was inserted, even while
  -- the library group is being edited.
  with src as materialized (
    select o.id, gen_random_uuid() as copy_id, o.name, o.name_translations, o.price_delta, o.is_default,
           o.is_active, o.max_quantity, (row_number() over (order by o.display_order, o.created_at, o.id) - 1)::integer as pos
      from public.modifier_options o
     where o.group_id = p_group_id
  ),
  copied as (
    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active, display_order,
                                         max_quantity)
    select s.copy_id, v_copy_id, s.name, s.name_translations, s.price_delta, s.is_default, s.is_active, s.pos,
           s.max_quantity
      from src s
    returning id
  )
  select coalesce(jsonb_object_agg(s.id::text, s.copy_id::text), '{}'::jsonb) into v_options
    from src s;

  -- The options' rules follow them (modifiers v2), targets unchanged: a dish's own option may name
  -- a library group, which the dish resolves to its own copy when it shows one. A rule the guard
  -- would refuse today (its target since made a size group or another dish's own) stays behind
  -- rather than blocking every edit of this group on the dish.
  insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
  select (v_options ->> r.option_id::text)::uuid, r.target_group_id, r.effect, r.min_select, r.max_select
    from public.modifier_option_rules r
    join public.modifier_groups t on t.id = r.target_group_id
   where v_options ? r.option_id::text
     and t.branch_id = v_branch
     and t.kind <> 'size'
     and (t.owner_menu_item_id is null or t.owner_menu_item_id = p_menu_item_id);

  -- The dish shows the copy where it showed the library group: the same link row, so its
  -- display_order stays. Taken off the dish meanwhile (a link's delete does not wait for the dish):
  -- nothing is kept.
  update public.menu_item_modifiers l
     set modifier_group_id = v_copy_id
   where l.menu_item_id = p_menu_item_id
     and l.modifier_group_id = p_group_id;
  if not found then
    raise exception 'modifier_link_not_found' using errcode = 'P0002';
  end if;

  return jsonb_build_object(
    'group_id', v_copy_id,
    'copied', true,
    'source_group_id', p_group_id,
    'options', v_options
  );
end;
$function$;

revoke all on function public.customize_item_modifier_group(uuid, uuid) from public, anon, service_role;
grant execute on function public.customize_item_modifier_group(uuid, uuid) to authenticated;

CREATE OR REPLACE FUNCTION public.copy_branch_setup(p_source_branch_id uuid, p_target_branch_id uuid, p_copy_menu boolean, p_copy_hours boolean, p_copy_settings boolean, p_copy_look boolean DEFAULT false, p_copy_loyalty boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  -- The payment, delivery, tip, service-fee, kitchen-timing, dine-in and scheduling settings the
  -- Branch settings cards edit, plus the currency the copied prices are written in.
  -- Deliberately absent:
  --   qr_transfer            the source branch's bank account. Each branch uploads its own.
  --   storefront_override    the look, copied only with p_copy_look.
  --   orders_paused, busy_extra_prep_min   the source kitchen's live state.
  --   driver_* tuning        set by the platform.
  --   delivery_min_fee, delivery_max_fee, batch_max_dropoff_mi   read by nothing.
  v_setting_keys constant text[] := array[
    'currency', 'payment_methods', 'tip_config', 'service_fee_percent', 'prep_time_min', 'dine_in',
    'delivery_mode', 'delivery_hours_enabled', 'delivery_base_fee', 'delivery_per_km_fee',
    'delivery_radius_km', 'delivery_surge_from_mi', 'delivery_surge_multiplier',
    'batch_enabled', 'batch_max_detour_mi',
    'scheduling_enabled', 'schedule_hours_enabled', 'schedule_min_lead_min', 'schedule_max_days',
    'schedule_slot_minutes', 'schedule_lead_time_min', 'asap_delivery_enabled'
  ];
  -- Theme keys that describe the logo or icons rather than colours; each branch owns those.
  v_icon_theme_keys constant text[] := array['logoUrl', 'logo_url', 'faviconUrl', 'appIcon', 'brandName'];
  v_source public.branches%rowtype;
  v_target public.branches%rowtype;
  v_cat_map jsonb;
  v_item_map jsonb;
  v_group_map jsonb;
  v_option_map jsonb;
  v_combo_map jsonb;
  v_settings jsonb;
  v_pm jsonb;
  v_target_has_qr boolean;
  v_source_transfer boolean := false;
  v_transfer_needs_qr boolean := false;
  v_categories int := 0;
  v_stations int := 0;
  v_items int := 0;
  v_groups int := 0;
  v_own_groups int := 0;
  v_combos int := 0;
  v_stock_off int := 0;
  v_hours int := 0;
  v_schedule_windows int := 0;
  v_settings_copied boolean := false;
  v_tax_copied boolean := false;
  v_look_copied boolean := false;
  v_loyalty jsonb;
  v_ladder jsonb;
  v_loyalty_copied boolean := false;
  v_rewards int := 0;
  v_rewards_skipped int := 0;
begin
  if auth.uid() is null then raise exception 'auth_required'; end if;
  if p_source_branch_id is null or p_target_branch_id is null then raise exception 'branch_required'; end if;
  -- Nothing ticked means nothing to authorise, so answer before the lookups below could tell a
  -- caller whether two branch ids share a restaurant.
  if not (coalesce(p_copy_menu, false) or coalesce(p_copy_hours, false) or coalesce(p_copy_settings, false)
          or coalesce(p_copy_look, false) or coalesce(p_copy_loyalty, false)) then
    return jsonb_build_object('categories_copied', 0, 'stations_copied', 0, 'items_copied', 0, 'modifier_groups_copied', 0,
                              'combos_copied', 0, 'stock_tracking_off', 0, 'hours_copied', 0,
                              'schedule_windows_copied', 0, 'settings_copied', false, 'tax_copied', false,
                              'transfer_needs_qr', false, 'look_copied', false,
                              'loyalty_copied', false, 'rewards_copied', 0, 'rewards_skipped', 0);
  end if;
  if p_source_branch_id = p_target_branch_id then raise exception 'same_branch'; end if;

  select * into v_source from public.branches where id = p_source_branch_id;
  if not found then raise exception 'source_not_found'; end if;
  -- Locked so two retries of the same copy cannot both find the target menu empty.
  select * into v_target from public.branches where id = p_target_branch_id for update;
  if not found then raise exception 'target_not_found'; end if;
  if v_source.restaurant_id <> v_target.restaurant_id then raise exception 'different_restaurant'; end if;

  if coalesce(p_copy_menu, false) then
    if not (private.staff_has_capability(p_source_branch_id, 'menu.manage')
            and private.staff_has_capability(p_target_branch_id, 'menu.manage')) then
      raise exception 'not_authorized';
    end if;
    -- Copying into a branch that already has a menu would duplicate every dish and group.
    if exists (select 1 from public.menu_items where branch_id = p_target_branch_id)
       or exists (select 1 from public.menu_categories where branch_id = p_target_branch_id)
       or exists (select 1 from public.modifier_groups where branch_id = p_target_branch_id)
       or exists (select 1 from public.combo_sets where branch_id = p_target_branch_id) then
      raise exception 'target_menu_not_empty';
    end if;
  end if;

  if (coalesce(p_copy_hours, false) or coalesce(p_copy_settings, false) or coalesce(p_copy_look, false))
     and not (private.staff_has_capability(p_source_branch_id, 'branch.settings')
              and private.staff_has_capability(p_target_branch_id, 'branch.settings')) then
    raise exception 'not_authorized';
  end if;

  if coalesce(p_copy_loyalty, false) then
    if not (private.staff_has_capability(p_source_branch_id, 'loyalty.manage')
            and private.staff_has_capability(p_target_branch_id, 'loyalty.manage')) then
      raise exception 'not_authorized';
    end if;
    -- Like the menu: copying next to an existing catalogue would list every reward twice.
    if exists (select 1 from public.loyalty_rewards where branch_id = p_target_branch_id) then
      raise exception 'target_rewards_not_empty';
    end if;
  end if;

  if coalesce(p_copy_menu, false) then
    -- Fresh ids are minted up front so every child row can point at its copied parent.
    select coalesce(jsonb_object_agg(c.id::text, gen_random_uuid()), '{}'::jsonb) into v_cat_map
      from public.menu_categories c where c.branch_id = p_source_branch_id;
    select coalesce(jsonb_object_agg(i.id::text, gen_random_uuid()), '{}'::jsonb) into v_item_map
      from public.menu_items i where i.branch_id = p_source_branch_id;
    select coalesce(jsonb_object_agg(g.id::text, gen_random_uuid()), '{}'::jsonb) into v_group_map
      from public.modifier_groups g where g.branch_id = p_source_branch_id;
    select coalesce(jsonb_object_agg(o.id::text, gen_random_uuid()), '{}'::jsonb) into v_option_map
      from public.modifier_options o
      join public.modifier_groups g on g.id = o.group_id
     where g.branch_id = p_source_branch_id;
    -- Archived combos are history, not menu. Read as JSON so this holds with or without the column.
    select coalesce(jsonb_object_agg(cs.id::text, gen_random_uuid()), '{}'::jsonb) into v_combo_map
      from public.combo_sets cs
     where cs.branch_id = p_source_branch_id
       and (to_jsonb(cs) ->> 'archived_at') is null;

    insert into public.menu_categories (
      id, branch_id, name, name_translations, description, icon_emoji, display_order, is_active, available_hours
    )
    select (v_cat_map ->> c.id::text)::uuid, p_target_branch_id, c.name, c.name_translations, c.description,
           c.icon_emoji, c.display_order, c.is_active, c.available_hours
      from public.menu_categories c
     where c.branch_id = p_source_branch_id;
    get diagnostics v_categories = row_count;

    -- Kitchen stations before the dishes, which may only name a station their branch has
    -- (menu_items_branch_id_station_fkey). The target's menu is empty (checked above, with the
    -- target row locked so no dish can be added meanwhile), so none of its stations is in use, and
    -- its list is replaced by the source's, keys, names and order included, as hours are: the
    -- copied dishes keep their keys, and a station of the same name under another key would
    -- collide with the source's.
    delete from public.kitchen_stations where branch_id = p_target_branch_id;
    insert into public.kitchen_stations (branch_id, key, name, display_order)
    select p_target_branch_id, s.key, s.name, s.display_order
      from public.kitchen_stations s
     where s.branch_id = p_source_branch_id;
    get diagnostics v_stations = row_count;

    -- Stock counts, sold-out-until and ratings are the source kitchen's live state, not menu. The
    -- new kitchen has counted nothing, so tracking starts off (a tracked dish with no count shows
    -- as sold out); the merchant switches it on after the first stock count.
    select count(*) into v_stock_off
      from public.menu_items i
     where i.branch_id = p_source_branch_id and i.track_stock;

    insert into public.menu_items (
      id, branch_id, category_id, name, name_translations, description, description_translations,
      price, cost, image_url, image_urls, is_active, is_recommended, is_new, available_channels,
      track_stock, low_stock_threshold, allergens, dietary_tags, prep_time_minutes, calories,
      display_order, layout_config, slug, station, availability_schedule, requires_age_verification,
      serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g
    )
    select (v_item_map ->> i.id::text)::uuid, p_target_branch_id, (v_cat_map ->> i.category_id::text)::uuid,
           i.name, i.name_translations, i.description, i.description_translations,
           i.price, i.cost, i.image_url, i.image_urls, i.is_active, i.is_recommended, i.is_new, i.available_channels,
           false, i.low_stock_threshold, i.allergens, i.dietary_tags, i.prep_time_minutes, i.calories,
           i.display_order, i.layout_config, i.slug, i.station, i.availability_schedule, i.requires_age_verification,
           i.serving_size, i.protein_g, i.carbs_g, i.fat_g, i.sodium_mg, i.sugar_g
      from public.menu_items i
     where i.branch_id = p_source_branch_id;
    get diagnostics v_items = row_count;

    -- Library groups first, then the dishes' own groups (their copies of library groups and the
    -- groups made in their editors), whose dish and library group tg_modifier_groups_ownership
    -- checks exist: each points at the target's copy of its dish and of its library group. That
    -- trigger checks a copy's source only when the copy itself is written, so a copy whose library
    -- group has since been made a dish's own keeps no source in the target (the join to s below
    -- finds nothing), as reset_item_modifier_group already treats it (modifier_source_missing).
    -- Mapped as it stands, it would fail the whole copy or name an owned group, depending on which
    -- of the two rows was copied first.
    insert into public.modifier_groups (
      id, branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
      kind, free_quantity
    )
    select (v_group_map ->> g.id::text)::uuid, p_target_branch_id, g.name, g.name_translations, g.selection_type,
           g.is_required, g.min_select, g.max_select, g.display_order, g.kind, g.free_quantity
      from public.modifier_groups g
     where g.branch_id = p_source_branch_id
       and g.owner_menu_item_id is null;
    get diagnostics v_groups = row_count;

    insert into public.modifier_groups (
      id, branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
      kind, free_quantity, owner_menu_item_id, source_group_id
    )
    select (v_group_map ->> g.id::text)::uuid, p_target_branch_id, g.name, g.name_translations, g.selection_type,
           g.is_required, g.min_select, g.max_select, g.display_order, g.kind, g.free_quantity,
           (v_item_map ->> g.owner_menu_item_id::text)::uuid, (v_group_map ->> s.id::text)::uuid
      from public.modifier_groups g
      left join public.modifier_groups s
        on s.id = g.source_group_id and s.owner_menu_item_id is null and s.branch_id = p_source_branch_id
     where g.branch_id = p_source_branch_id
       and g.owner_menu_item_id is not null;
    get diagnostics v_own_groups = row_count;
    v_groups := v_groups + v_own_groups;

    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active,
                                         display_order, max_quantity)
    select (v_option_map ->> o.id::text)::uuid, (v_group_map ->> o.group_id::text)::uuid, o.name, o.name_translations,
           o.price_delta, o.is_default, o.is_active, o.display_order, o.max_quantity
      from public.modifier_options o
      join public.modifier_groups g on g.id = o.group_id
     where g.branch_id = p_source_branch_id;

    -- The options' rules (modifiers v2), option and target both pointing at the target's copies.
    -- One the guard would refuse today (its target since made a size group, or a dish's own group
    -- that the option may not name) stays behind rather than failing the whole copy.
    insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
    select (v_option_map ->> r.option_id::text)::uuid, (v_group_map ->> r.target_group_id::text)::uuid,
           r.effect, r.min_select, r.max_select
      from public.modifier_option_rules r
      join public.modifier_options o on o.id = r.option_id
      join public.modifier_groups g on g.id = o.group_id
      join public.modifier_groups t on t.id = r.target_group_id
     where v_option_map ? r.option_id::text
       and v_group_map ? r.target_group_id::text
       and t.kind <> 'size'
       and (t.owner_menu_item_id is null or t.owner_menu_item_id = g.owner_menu_item_id);

    -- A link to another branch's group has no copy to point at, so it is left behind.
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order)
    select (v_item_map ->> m.menu_item_id::text)::uuid, (v_group_map ->> m.modifier_group_id::text)::uuid, m.display_order
      from public.menu_item_modifiers m
      join public.menu_items i on i.id = m.menu_item_id
     where i.branch_id = p_source_branch_id
       and v_group_map ? m.modifier_group_id::text;

    insert into public.combo_sets (id, branch_id, name, description, total_price, image_url, is_active, display_order)
    select (v_combo_map ->> cs.id::text)::uuid, p_target_branch_id, cs.name, cs.description, cs.total_price,
           cs.image_url, cs.is_active, cs.display_order
      from public.combo_sets cs
     where cs.branch_id = p_source_branch_id
       and v_combo_map ? cs.id::text;
    get diagnostics v_combos = row_count;

    -- Each dish of a combo points at its copy; one that is not on the source menu has none.
    insert into public.combo_items (combo_id, menu_item_id, quantity, is_swappable, swap_group, position)
    select (v_combo_map ->> ci.combo_id::text)::uuid, (v_item_map ->> ci.menu_item_id::text)::uuid,
           ci.quantity, ci.is_swappable, ci.swap_group, ci.position
      from public.combo_items ci
     where v_combo_map ? ci.combo_id::text
       and v_item_map ? ci.menu_item_id::text;
  end if;

  if coalesce(p_copy_hours, false) then
    -- Replaced, not merged, like set_branch_hours: copying hours means "open when that branch is".
    delete from public.branch_hours where branch_id = p_target_branch_id;
    insert into public.branch_hours (branch_id, day_of_week, opens_at, closes_at)
    select p_target_branch_id, h.day_of_week, h.opens_at, h.closes_at
      from public.branch_hours h
     where h.branch_id = p_source_branch_id;
    get diagnostics v_hours = row_count;
  end if;

  if coalesce(p_copy_settings, false) then
    select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into v_settings
      from jsonb_each(case when jsonb_typeof(v_source.settings) = 'object' then v_source.settings else '{}'::jsonb end) e
     where e.key = any (v_setting_keys);

    -- "Accept ASAP delivery orders" is off unless it is exactly true, so a source that never
    -- ticked it is copied as an explicit false: merged as it stands, the target kept its own true.
    v_settings := v_settings || jsonb_build_object('asap_delivery_enabled',
      coalesce((v_source.settings -> 'asap_delivery_enabled') = 'true'::jsonb, false));

    -- "Set pickup hours" (20261212170000) is on only for a JSON true or the string "true". A
    -- source without it (every branch had none before that migration) is copied as an explicit
    -- false: merged as it stands, a target with pickup hours on would keep them on while the
    -- windows below were replaced by the source's none, and take no pickup all week.
    v_settings := v_settings || jsonb_build_object('pickup_hours_enabled',
      coalesce(v_source.settings ->> 'pickup_hours_enabled' = 'true', false));

    -- Transfer needs this branch's own QR (place-order refuses transfer without one). Until it has
    -- one, the copied matrix takes transfer off in both modes and the caller is told why.
    v_target_has_qr := coalesce(btrim(v_target.settings #>> '{qr_transfer,image_url}'), '') <> '';
    if jsonb_typeof(v_settings -> 'payment_methods') = 'object' and not v_target_has_qr then
      v_pm := v_settings -> 'payment_methods';
      v_source_transfer := (v_pm #> '{asap,transfer}') = 'true'::jsonb
                        or (v_pm #> '{scheduled,transfer}') = 'true'::jsonb;
      v_pm := v_pm || jsonb_build_object(
        'asap', (case when jsonb_typeof(v_pm -> 'asap') = 'object' then v_pm -> 'asap' else '{}'::jsonb end)
                || '{"transfer": false}'::jsonb,
        'scheduled', (case when jsonb_typeof(v_pm -> 'scheduled') = 'object' then v_pm -> 'scheduled' else '{}'::jsonb end)
                || '{"transfer": false}'::jsonb);
      v_settings := v_settings || jsonb_build_object('payment_methods', v_pm);
      v_transfer_needs_qr := v_source_transfer;
    end if;

    update public.branches b
       set settings = (case when jsonb_typeof(b.settings) = 'object' then b.settings else '{}'::jsonb end)
                      || v_settings,
           sales_tax_rate = v_source.sales_tax_rate
     where b.id = p_target_branch_id;
    v_settings_copied := v_settings <> '{}'::jsonb;
    v_tax_copied := true;

    -- delivery_hours_enabled copied without its windows would close delivery all week.
    delete from public.branch_delivery_hours where branch_id = p_target_branch_id;
    insert into public.branch_delivery_hours (branch_id, day_of_week, opens_at, closes_at)
    select p_target_branch_id, h.day_of_week, h.opens_at, h.closes_at
      from public.branch_delivery_hours h
     where h.branch_id = p_source_branch_id;

    -- The pickup switch, copied above, likewise travels with its windows (20261212170000).
    delete from public.branch_pickup_hours where branch_id = p_target_branch_id;
    insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at)
    select p_target_branch_id, h.day_of_week, h.opens_at, h.closes_at
      from public.branch_pickup_hours h
     where h.branch_id = p_source_branch_id;

    -- Likewise schedule_hours_enabled without its booking windows would refuse every booking.
    delete from public.branch_schedule_hours where branch_id = p_target_branch_id;
    insert into public.branch_schedule_hours (branch_id, day_of_week, opens_at, closes_at)
    select p_target_branch_id, h.day_of_week, h.opens_at, h.closes_at
      from public.branch_schedule_hours h
     where h.branch_id = p_source_branch_id;
    get diagnostics v_schedule_windows = row_count;
  end if;

  if coalesce(p_copy_look, false) then
    -- Colours, layout and hero. Never the logo or icons: every branch uploads its own.
    update public.branches b
       set theme_override = (case when jsonb_typeof(v_source.theme_override) = 'object'
                                  then v_source.theme_override else '{}'::jsonb end) - v_icon_theme_keys,
           settings = case
                        when jsonb_typeof(v_source.settings -> 'storefront_override') = 'object'
                          then (case when jsonb_typeof(b.settings) = 'object' then b.settings else '{}'::jsonb end)
                               || jsonb_build_object('storefront_override', v_source.settings -> 'storefront_override')
                        else b.settings
                      end
     where b.id = p_target_branch_id;
    v_look_copied := true;
  end if;

  if coalesce(p_copy_loyalty, false) then
    -- The programme. A source that never saved one runs on the platform defaults ('{}'), and so
    -- will the copy.
    select bls.settings into v_loyalty
      from public.branch_loyalty_settings bls
     where bls.branch_id = p_source_branch_id;
    insert into public.branch_loyalty_settings (branch_id, restaurant_id, settings, updated_at, updated_by)
    values (p_target_branch_id, v_target.restaurant_id, coalesce(v_loyalty, '{}'::jsonb), now(), auth.uid())
    on conflict (branch_id) do update
       set settings = excluded.settings,
           restaurant_id = excluded.restaurant_id,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by;
    v_loyalty_copied := true;

    -- Members this branch already has are re-graded on the ladder they now follow, as
    -- set_loyalty_settings does. A brand-new branch has none.
    v_ladder := public.loyalty_settings_for(p_target_branch_id);
    update public.loyalty_points lp
       set tier = (case
                     when lp.lifetime_earned >= (v_ladder ->> 'platinum')::int then 'platinum'
                     when lp.lifetime_earned >= (v_ladder ->> 'gold')::int     then 'gold'
                     when lp.lifetime_earned >= (v_ladder ->> 'silver')::int   then 'silver'
                     else 'bronze'
                   end)::loyalty_tier
     where lp.branch_id = p_target_branch_id
       and lp.tier is distinct from (case
                     when lp.lifetime_earned >= (v_ladder ->> 'platinum')::int then 'platinum'
                     when lp.lifetime_earned >= (v_ladder ->> 'gold')::int     then 'gold'
                     when lp.lifetime_earned >= (v_ladder ->> 'silver')::int   then 'silver'
                     else 'bronze'
                   end)::loyalty_tier;

    -- The catalogue. A free-item reward must name a dish on this branch's own menu, which only
    -- exists when the menu was copied in this same call.
    insert into public.loyalty_rewards (
      branch_id, restaurant_id, name, description, kind, points_cost, value, max_discount,
      menu_item_id, min_subtotal, is_active, sort_order
    )
    select p_target_branch_id, v_target.restaurant_id, r.name, r.description, r.kind, r.points_cost,
           r.value, r.max_discount,
           case when r.menu_item_id is not null then (v_item_map ->> r.menu_item_id::text)::uuid end,
           r.min_subtotal, r.is_active, r.sort_order
      from public.loyalty_rewards r
     where r.branch_id = p_source_branch_id
       and (r.menu_item_id is null or coalesce(v_item_map, '{}'::jsonb) ? r.menu_item_id::text);
    get diagnostics v_rewards = row_count;

    select count(*) into v_rewards_skipped
      from public.loyalty_rewards r
     where r.branch_id = p_source_branch_id
       and r.menu_item_id is not null
       and not (coalesce(v_item_map, '{}'::jsonb) ? r.menu_item_id::text);
  end if;

  return jsonb_build_object(
    'categories_copied', v_categories,
    'stations_copied', v_stations,
    'items_copied', v_items,
    'modifier_groups_copied', v_groups,
    'combos_copied', v_combos,
    'stock_tracking_off', v_stock_off,
    'hours_copied', v_hours,
    'schedule_windows_copied', v_schedule_windows,
    'settings_copied', v_settings_copied,
    'tax_copied', v_tax_copied,
    'sales_tax_rate', case when v_tax_copied then v_source.sales_tax_rate end,
    'transfer_needs_qr', v_transfer_needs_qr,
    'look_copied', v_look_copied,
    'loyalty_copied', v_loyalty_copied,
    'rewards_copied', v_rewards,
    'rewards_skipped', v_rewards_skipped
  );
end $function$;

revoke all on function public.copy_branch_setup(uuid, uuid, boolean, boolean, boolean, boolean, boolean) from public, anon;
grant execute on function public.copy_branch_setup(uuid, uuid, boolean, boolean, boolean, boolean, boolean)
  to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.duplicate_menu_item(p_item_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_src public.menu_items%rowtype;
  v_new_id uuid;
  v_links jsonb;
  v_group_map jsonb;
  v_opt_map jsonb;
begin
  if v_uid is null then raise exception 'auth_required'; end if;
  select * into v_src from public.menu_items where id = p_item_id;
  if not found then raise exception 'item_not_found'; end if;
  if not private.user_manages_branch(v_src.branch_id) then raise exception 'not_authorized'; end if;
  insert into public.menu_items (
    branch_id, category_id, name, name_translations, description, description_translations,
    price, cost, image_url, image_urls, is_active, is_recommended, is_new, available_channels,
    track_stock, stock_quantity, low_stock_threshold, allergens, dietary_tags, prep_time_minutes,
    calories, station, display_order, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g
  ) values (
    v_src.branch_id, v_src.category_id, v_src.name || ' (Copy)', v_src.name_translations,
    v_src.description, v_src.description_translations, v_src.price, v_src.cost, v_src.image_url,
    v_src.image_urls, false, v_src.is_recommended, false, v_src.available_channels,
    false, null, v_src.low_stock_threshold, v_src.allergens,
    v_src.dietary_tags, v_src.prep_time_minutes, v_src.calories, v_src.station, v_src.display_order + 1,
    v_src.serving_size, v_src.protein_g, v_src.carbs_g, v_src.fat_g, v_src.sodium_mg, v_src.sugar_g
  ) returning id into v_new_id;

  -- The option groups the source shows, read in this one statement. A library group of the
  -- branch is shown on the copy as it is, unless the source also shows its own copy of it (only
  -- with the link trigger off); a group the source owns gets a new id, minted here, for the copy's
  -- own group and its options, written in the same statement. The source of a copy is kept only
  -- while it is still a library group of the branch, which tg_modifier_groups_ownership checks.
  with src as materialized (
    select l.modifier_group_id as group_id, l.display_order as link_order,
           g.owner_menu_item_id is not null as own,
           case when g.owner_menu_item_id is not null then gen_random_uuid() end as copy_id,
           g.name, g.name_translations, g.selection_type, g.is_required, g.min_select, g.max_select,
           g.display_order, g.kind, g.free_quantity, s.id as source_group_id
      from public.menu_item_modifiers l
      join public.modifier_groups g on g.id = l.modifier_group_id
      left join public.modifier_groups s
        on s.id = g.source_group_id and s.owner_menu_item_id is null and s.branch_id = v_src.branch_id
     where l.menu_item_id = p_item_id
       and g.branch_id = v_src.branch_id
       and (g.owner_menu_item_id = p_item_id
            or (g.owner_menu_item_id is null
                and not exists (select 1
                                  from public.menu_item_modifiers l2
                                  join public.modifier_groups c on c.id = l2.modifier_group_id
                                 where l2.menu_item_id = p_item_id
                                   and c.owner_menu_item_id = p_item_id
                                   and c.source_group_id = g.id)))
  ),
  own_groups as (
    insert into public.modifier_groups (
      id, branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
      kind, free_quantity, owner_menu_item_id, source_group_id
    )
    select k.copy_id, v_src.branch_id, k.name, k.name_translations, k.selection_type, k.is_required,
           k.min_select, k.max_select, k.display_order, k.kind, k.free_quantity, v_new_id, k.source_group_id
      from src k
     where k.own
    returning id
  ),
  -- In the order the storefront lists them (display_order, then created_at and id for two at the
  -- same position), numbered 0..n-1: the copies all get this transaction's created_at. Their ids
  -- are minted here, like the groups', so the options' rules can follow them below.
  own_opt_src as materialized (
    select o.id, gen_random_uuid() as new_id, k.copy_id, o.name, o.name_translations, o.price_delta,
           o.is_default, o.is_active, o.max_quantity,
           (row_number() over (partition by o.group_id order by o.display_order, o.created_at, o.id) - 1)::integer as pos
      from src k
      join public.modifier_options o on o.group_id = k.group_id
     where k.own
  ),
  own_options as (
    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active,
                                         display_order, max_quantity)
    select s.new_id, s.copy_id, s.name, s.name_translations, s.price_delta, s.is_default, s.is_active, s.pos,
           s.max_quantity
      from own_opt_src s
    returning id
  )
  select coalesce(jsonb_agg(jsonb_build_object('group_id', coalesce(k.copy_id, k.group_id),
                                               'display_order', k.link_order)), '[]'::jsonb),
         coalesce(jsonb_object_agg(k.group_id::text, k.copy_id) filter (where k.own), '{}'::jsonb),
         (select coalesce(jsonb_object_agg(s.id::text, s.new_id), '{}'::jsonb) from own_opt_src s)
    into v_links, v_group_map, v_opt_map
    from src k;

  -- The copy shows them where the source does, in a statement of its own so the link trigger finds
  -- the copy's own groups. A library group deleted, made a dish's own or moved to another branch
  -- since the read above is left off rather than failing the copy.
  insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order)
  select v_new_id, g.id, (e ->> 'display_order')::integer
    from jsonb_array_elements(v_links) e
    join public.modifier_groups g on g.id = (e ->> 'group_id')::uuid
   where g.branch_id = v_src.branch_id
     and (g.owner_menu_item_id is null or g.owner_menu_item_id = v_new_id);

  -- The copied options' rules, in a statement of their own so the rule guard finds the new groups
  -- and options. A target that is one of the source's own groups becomes the copy's; a library
  -- target is kept. One the guard would refuse today (a size group, another dish's own group, an
  -- own group the source no longer shows) stays behind rather than failing the copy.
  insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
  select (v_opt_map ->> r.option_id::text)::uuid,
         coalesce((v_group_map ->> r.target_group_id::text)::uuid, r.target_group_id),
         r.effect, r.min_select, r.max_select
    from public.modifier_option_rules r
    join public.modifier_groups t on t.id = r.target_group_id
   where v_opt_map ? r.option_id::text
     and t.branch_id = v_src.branch_id
     and t.kind <> 'size'
     and (v_group_map ? t.id::text or t.owner_menu_item_id is null);

  return v_new_id;
end $function$;

revoke all on function public.duplicate_menu_item(uuid) from public, anon;
grant execute on function public.duplicate_menu_item(uuid) to authenticated, service_role;

commit;
