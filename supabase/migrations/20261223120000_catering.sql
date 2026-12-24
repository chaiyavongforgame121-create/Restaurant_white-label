-- Catering (docs/phase2/wave4-catering-meal-plans.md §5; the owner's Q15-Q21 of 2026-12-16): a customer
-- asks for an event quote, the restaurant sends versions of it, the customer accepts one, and it becomes a
-- held order with a deposit and balance (money core) or a pay-at-event cash row. Additive and idempotent;
-- no row is rewritten. Off for every restaurant: the key `catering` is granted to demo 3333 only and the
-- branch switch settings.catering_enabled is off. Every new column defaults to today's behaviour.
--
-- A. MENU. menu_categories.menu_scope; menu_items.sell_unit, serves, min_qty, lead_hours;
--    modifier_options.serves. anon reads menu_items column by column, so the four dish columns get their
--    own grant, and the storefront-refresh trigger names them. copy_branch_setup, duplicate_menu_item and
--    customize_item_modifier_group are their live bodies of 2026-12-25 with these columns added and
--    nothing else (md5 guard below); owners, grants and settings unchanged.
-- B. ORDERS. orders.service_charge (Q10, "not a tip", inside total) and orders.meal_credit_amount (always 0
--    until 20261223130000_meal_plans; here so the order writer is complete from the start).
--    order_items.is_custom: a quote line that is not a dish ("Setup fee", or a dish deleted since), which
--    order_items_item_or_combo refused.
-- C. TABLES. catering_quotes, catering_quote_versions: RLS on, no policy, no anon/authenticated grant;
--    the functions here are the only way in. A sent version is never changed, and it keeps the event it was
--    sent for: staff may edit the quote's date or address for the next version while the customer still reads,
--    and accepts, the last one sent (private.catering_as_sent).
-- D. HELPERS. private.insert_order_from_lines is the second order writer beside place-order (catering and
--    meal plans): a later place-order column or side table must be added there too.
-- E, F, J. RPCs for the customer, the staff and the edge function `catering`.
-- G. THE MONEY CORE. Triggers: the first installment paid books the event; a second payment of an installment
--    staff already took in cash is sent back (refund_due). pay_link_open_payment is its live body of
--    2026-12-25 with one change: a new link of an installment carries on the payment its customer left open.
-- H. private.catering_tick, hourly: reminders, expiry, unpaid deposits, purge. Writes nothing when idle.
--
-- RULES
--   * Money comes from the stored version, never from a request: catering_accept takes its amounts, lines,
--     times and address from the version sent.
--   * Card deposits need the payments worker (private.schedule_card_ready): until the owner sets it up,
--     every event is paid at the event.
--   * Lock order: quote, order, installment, schedule (the money core's own order).
--   * Refund money never moves here: cancel stores a suggestion, staff refund through stripe-refund.
--
-- Tests: supabase/tests/catering.sql (one rolled-back dry run on live).
--
-- Rollback: select cron.unschedule('catering-tick'); drop the triggers catering_on_installment_paid
-- (payment_installments) and payments_installment_paid_twice (payments); drop every function named here
-- except the three copies, which are re-created from 20261218090000_modifiers_v2, and pay_link_open_payment,
-- re-created from 20261221100000_money_core; drop tables
-- catering_quote_versions, catering_quotes; re-create trg_bump_storefront_version on menu_items without the
-- four columns; put order_items_item_or_combo back (fails while an is_custom line exists); then drop the
-- new columns.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on orders or
-- menu_items would block every read until it got the lock.
set local lock_timeout = '5s';

-- The three copies and pay_link_open_payment replace live bodies: stop if one changed since 2026-12-25 (md5
-- of prosrc without CR), or that change would be silently undone. A body this file already wrote passes, so
-- a re-run works.
do $$
declare
  r record;
begin
  for r in
    select x.f, x.h, x.mark
      from (values
        ('public.copy_branch_setup(uuid,uuid,boolean,boolean,boolean,boolean,boolean)', 'b502badf2a11fc4569ed0bd4c3455b9d', '%c.menu_scope%'),
        ('public.duplicate_menu_item(uuid)', '8b2a5782aa3c0c99ad8852016543d56d', '%v_src.lead_hours%'),
        ('public.customize_item_modifier_group(uuid,uuid)', '9fc70d0c03f7c89a039fbefa45bc3f68', '%s.serves%'),
        ('public.pay_link_open_payment(uuid,jsonb)', '19732b23b450546e3aa86735070e45ca', '%not p.off_session%')
      ) x(f, h, mark)
      join pg_proc p on p.oid = x.f::regprocedure
     where md5(replace(p.prosrc, chr(13), '')) <> x.h
       and p.prosrc not like x.mark
  loop
    raise exception '% changed since 2026-12-25: rebase 20261223120000 on pg_get_functiondef', r.f;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- A. Menu columns
-- ---------------------------------------------------------------------------------------------

alter table public.menu_categories add column if not exists menu_scope text not null default 'regular';
alter table public.menu_items
  add column if not exists sell_unit  text     not null default 'item',
  add column if not exists serves     smallint,
  add column if not exists min_qty    smallint not null default 1,
  add column if not exists lead_hours smallint not null default 0;
alter table public.modifier_options add column if not exists serves smallint;

-- ---------------------------------------------------------------------------------------------
-- B. Order columns
-- ---------------------------------------------------------------------------------------------

alter table public.orders
  add column if not exists service_charge     numeric(10,2) not null default 0,
  add column if not exists meal_credit_amount numeric(10,2) not null default 0;
alter table public.order_items add column if not exists is_custom boolean not null default false;

do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('public.menu_categories',  'menu_categories_menu_scope_check', $c$menu_scope in ('regular', 'catering', 'both')$c$),
      ('public.menu_items',       'menu_items_sell_unit_check',       $c$sell_unit in ('item', 'piece', 'box', 'tray', 'set', 'per_person')$c$),
      ('public.menu_items',       'menu_items_serves_range',          'serves between 1 and 1000'),
      ('public.menu_items',       'menu_items_min_qty_range',         'min_qty between 1 and 999'),
      ('public.menu_items',       'menu_items_lead_hours_range',      'lead_hours between 0 and 720'),
      ('public.modifier_options', 'modifier_options_serves_range',    'serves between 1 and 1000'),
      ('public.orders',           'orders_service_charge_nonneg',     'service_charge >= 0'),
      ('public.orders',           'orders_meal_credit_nonneg',        'meal_credit_amount >= 0')
    ) x(tbl, name, expr)
  loop
    if not exists (select 1 from pg_constraint where conrelid = r.tbl::regclass and conname = r.name) then
      execute format('alter table %s add constraint %I check (%s)', r.tbl, r.name, r.expr);
    end if;
  end loop;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.order_items'::regclass and conname = 'order_items_item_or_combo'
                    and pg_get_constraintdef(oid) like '%is_custom%') then
    alter table public.order_items drop constraint if exists order_items_item_or_combo;
    alter table public.order_items add constraint order_items_item_or_combo
      check (menu_item_id is not null or combo_id is not null or is_custom);
  end if;
end $$;

comment on column public.menu_categories.menu_scope is 'Where the category shows: regular menu, Catering tab, or both.';
comment on column public.menu_items.serves is 'People one unit feeds (NULL: unknown). A size option''s own serves wins.';
comment on column public.orders.service_charge is 'Catering service charge, its own line, not a tip. Inside total.';
comment on column public.orders.meal_credit_amount is 'Meal credit spent on the order, taken off total like gift card credit.';
comment on column public.order_items.is_custom is
  'A catering line that is not a dish of the menu ("Setup fee"), or whose dish is gone. Written by private.insert_order_from_lines only.';

grant select (sell_unit, serves, min_qty, lead_hours) on public.menu_items to anon, authenticated;

-- The live definition (2026-12-25) with the four new columns at the end.
drop trigger if exists trg_bump_storefront_version on public.menu_items;
create trigger trg_bump_storefront_version
  after insert or delete or update of name, name_translations, description, description_translations, price,
    image_url, image_urls, is_active, is_new, is_recommended, category_id, display_order, dietary_tags,
    allergens, calories, prep_time_minutes, track_stock, stock_quantity, sold_out_until, available_channels,
    availability_schedule, station, requires_age_verification, slug, serving_size, protein_g, carbs_g, fat_g,
    sodium_mg, sugar_g, sell_unit, serves, min_qty, lead_hours
  on public.menu_items
  for each row execute function private.bump_storefront_version();

-- The three copies, from pg_get_functiondef on live (2026-12-25), the new columns added.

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
      id, branch_id, name, name_translations, description, icon_emoji, display_order, is_active, available_hours, menu_scope
    )
    select (v_cat_map ->> c.id::text)::uuid, p_target_branch_id, c.name, c.name_translations, c.description,
           c.icon_emoji, c.display_order, c.is_active, c.available_hours, c.menu_scope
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
      serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g,
      sell_unit, serves, min_qty, lead_hours
    )
    select (v_item_map ->> i.id::text)::uuid, p_target_branch_id, (v_cat_map ->> i.category_id::text)::uuid,
           i.name, i.name_translations, i.description, i.description_translations,
           i.price, i.cost, i.image_url, i.image_urls, i.is_active, i.is_recommended, i.is_new, i.available_channels,
           false, i.low_stock_threshold, i.allergens, i.dietary_tags, i.prep_time_minutes, i.calories,
           i.display_order, i.layout_config, i.slug, i.station, i.availability_schedule, i.requires_age_verification,
           i.serving_size, i.protein_g, i.carbs_g, i.fat_g, i.sodium_mg, i.sugar_g,
           i.sell_unit, i.serves, i.min_qty, i.lead_hours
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
                                         display_order, max_quantity, serves)
    select (v_option_map ->> o.id::text)::uuid, (v_group_map ->> o.group_id::text)::uuid, o.name, o.name_translations,
           o.price_delta, o.is_default, o.is_active, o.display_order, o.max_quantity, o.serves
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
    calories, station, display_order, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g,
    sell_unit, serves, min_qty, lead_hours
  ) values (
    v_src.branch_id, v_src.category_id, v_src.name || ' (Copy)', v_src.name_translations,
    v_src.description, v_src.description_translations, v_src.price, v_src.cost, v_src.image_url,
    v_src.image_urls, false, v_src.is_recommended, false, v_src.available_channels,
    false, null, v_src.low_stock_threshold, v_src.allergens,
    v_src.dietary_tags, v_src.prep_time_minutes, v_src.calories, v_src.station, v_src.display_order + 1,
    v_src.serving_size, v_src.protein_g, v_src.carbs_g, v_src.fat_g, v_src.sodium_mg, v_src.sugar_g,
    v_src.sell_unit, v_src.serves, v_src.min_qty, v_src.lead_hours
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
           o.is_default, o.is_active, o.max_quantity, o.serves,
           (row_number() over (partition by o.group_id order by o.display_order, o.created_at, o.id) - 1)::integer as pos
      from src k
      join public.modifier_options o on o.group_id = k.group_id
     where k.own
  ),
  own_options as (
    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active,
                                         display_order, max_quantity, serves)
    select s.new_id, s.copy_id, s.name, s.name_translations, s.price_delta, s.is_default, s.is_active, s.pos,
           s.max_quantity, s.serves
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
           o.is_active, o.max_quantity, o.serves, (row_number() over (order by o.display_order, o.created_at, o.id) - 1)::integer as pos
      from public.modifier_options o
     where o.group_id = p_group_id
  ),
  copied as (
    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active, display_order,
                                         max_quantity, serves)
    select s.copy_id, v_copy_id, s.name, s.name_translations, s.price_delta, s.is_default, s.is_active, s.pos,
           s.max_quantity, s.serves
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

revoke all on function public.copy_branch_setup(uuid, uuid, boolean, boolean, boolean, boolean, boolean),
  public.duplicate_menu_item(uuid), public.customize_item_modifier_group(uuid, uuid) from public, anon;
grant execute on function public.copy_branch_setup(uuid, uuid, boolean, boolean, boolean, boolean, boolean),
  public.duplicate_menu_item(uuid), public.customize_item_modifier_group(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- C. Tables
-- ---------------------------------------------------------------------------------------------

-- A version can become an order: 1-100 complete lines, Σ line_total = subtotal, no part negative or finer
-- than a cent, and a total (without the tip) that adds up: what private.insert_order_from_lines will ask.
-- Checked where it is stored, so a quote nobody could accept is never sent.
create or replace function private.catering_version_ok(p_lines jsonb, p_totals jsonb)
returns boolean
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select case when jsonb_typeof(p_lines) = 'array' and jsonb_typeof(p_totals) = 'object' then coalesce(
      jsonb_array_length(p_lines) between 1 and 100
      and (p_totals ->> 'subtotal')::numeric = (select sum((l ->> 'line_total')::numeric) from jsonb_array_elements(p_lines) l)
      and not exists (select 1 from jsonb_array_elements(p_lines) l
                       where not coalesce(btrim(l ->> 'name') <> '' and (l ->> 'quantity')::integer >= 1
                                          and (l ->> 'unit_price')::numeric >= 0 and (l ->> 'line_total')::numeric >= 0
                                          and (l ->> 'line_total')::numeric = round((l ->> 'line_total')::numeric, 2), false))
      and not exists (select 1 from unnest(array['subtotal', 'discount', 'service_charge', 'delivery_fee', 'tax', 'total']) k
                       where (p_totals ->> k)::numeric < 0 or (p_totals ->> k)::numeric <> round((p_totals ->> k)::numeric, 2))
      and (p_totals ->> 'total')::numeric = (p_totals ->> 'subtotal')::numeric
            - coalesce((p_totals ->> 'discount')::numeric, 0) + coalesce((p_totals ->> 'service_charge')::numeric, 0)
            + coalesce((p_totals ->> 'delivery_fee')::numeric, 0) + coalesce((p_totals ->> 'tax')::numeric, 0), false)
    else false end;
$function$;

create table if not exists public.catering_quotes (
  id                   uuid primary key default gen_random_uuid(),
  branch_id            uuid not null references public.branches(id) on delete cascade,
  customer_id          uuid references public.customers(id) on delete set null,
  requester_user_id    uuid references auth.users(id) on delete set null,   -- who every customer RPC answers to
  staff_copy           boolean not null default false,                      -- made by "Copy event": its customer did not ask for it
  status               text not null default 'requested'
                       check (status in ('requested', 'sent', 'accepted', 'declined', 'expired', 'cancelled')),
  event_name           text not null check (char_length(btrim(event_name)) between 1 and 80),
  event_at             timestamptz not null,
  ready_at             timestamptz not null,                                -- the order's scheduled_for
  guests               integer not null check (guests between 1 and 5000),
  channel              text not null check (channel in ('pickup', 'delivery')),
  saved_address_id     uuid references public.customer_addresses(id) on delete set null,
  event_address        jsonb,                                               -- orders.delivery_address shape
  dropoff_lat          double precision,
  dropoff_lng          double precision,
  onsite_contact_name  text check (char_length(onsite_contact_name) <= 80),
  onsite_contact_phone text check (char_length(onsite_contact_phone) <= 30),
  customer_notes       text check (char_length(customer_notes) <= 1000),
  staff_notes          text check (char_length(staff_notes) <= 2000),       -- never shown to the customer
  equipment            jsonb not null default '[]'::jsonb
                       check (case when jsonb_typeof(equipment) = 'array' then jsonb_array_length(equipment) <= 40
                                     and not jsonb_path_exists(equipment, '$[*] ? (@.type() != "string" || @ like_regex "^.{81,}" flag "s")')
                                   else false end),
  current_version      smallint,                                            -- latest sent; null until first sent
  accepted_version     smallint,
  expires_at           timestamptz,
  reminder_sent_at     timestamptz,
  tip_amount           numeric(10,2) not null default 0 check (tip_amount >= 0),
  order_id             uuid references public.orders(id) on delete set null,
  cancel_reason        text check (char_length(cancel_reason) <= 300),
  cancelled_by         text check (cancelled_by in ('customer', 'restaurant', 'system')),
  cancelled_at         timestamptz,
  refund_suggestion    jsonb,   -- {percent, deduction_percent, deposit_paid_cents, other_paid_cents, days_before, by[, done_at, done_by]}
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint catering_quotes_delivery_address_check check (channel <> 'delivery' or event_address is not null),
  constraint catering_quotes_ready_before_event_check check (ready_at <= event_at)
);
create index if not exists catering_quotes_branch_event_idx on public.catering_quotes (branch_id, event_at);
create index if not exists catering_quotes_requester_idx on public.catering_quotes (requester_user_id, branch_id);
create unique index if not exists catering_quotes_order_uidx on public.catering_quotes (order_id) where order_id is not null;
create index if not exists catering_quotes_sent_expiry_idx on public.catering_quotes (expires_at) where status = 'sent';
create index if not exists catering_quotes_accepted_idx on public.catering_quotes (branch_id) where status = 'accepted';

create table if not exists public.catering_quote_versions (
  id         uuid primary key default gen_random_uuid(),
  quote_id   uuid not null references public.catering_quotes(id) on delete cascade,
  version    smallint not null check (version between 1 and 50),
  lines      jsonb not null,
  totals     jsonb not null,
  message    text check (char_length(message) <= 1000),
  event      jsonb,                                                         -- sent: the event it was sent for (private.catering_event_of)
  created_by uuid,                                                          -- staff user; null: the customer's request
  created_at timestamptz not null default now(),
  sent_at    timestamptz,                                                   -- null: a draft
  unique (quote_id, version),
  constraint catering_quote_versions_money_check check (private.catering_version_ok(lines, totals))
);
create unique index if not exists catering_quote_versions_one_draft_uidx
  on public.catering_quote_versions (quote_id) where sent_at is null;

alter table public.catering_quotes enable row level security;
alter table public.catering_quote_versions enable row level security;
revoke all on public.catering_quotes, public.catering_quote_versions from public, anon, authenticated;
grant all on public.catering_quotes, public.catering_quote_versions to service_role;

drop trigger if exists set_updated_at_catering_quotes on public.catering_quotes;
create trigger set_updated_at_catering_quotes
  before update on public.catering_quotes
  for each row execute function extensions.moddatetime('updated_at');

-- ---------------------------------------------------------------------------------------------
-- D. Private helpers
-- ---------------------------------------------------------------------------------------------

-- A JSON number inside its range (a whole one when p_whole), else the default.
create or replace function private.setting_number(p_settings jsonb, p_key text, p_lo numeric, p_hi numeric,
                                                  p_default numeric, p_whole boolean)
returns numeric
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(case when jsonb_typeof(p_settings -> p_key) = 'number' then
           (select trim_scale(x.n) from (select (p_settings ->> p_key)::numeric as n) x
             where x.n between p_lo and p_hi and (not p_whole or x.n = trunc(x.n)))
         end, p_default);
$function$;

-- branches.settings read with clamps (§2.6): absent, out of range or of the wrong type is the default.
-- cateringSettings() in _shared/catering-math.ts has the same table. Tiers come back highest min_days first.
create or replace function private.catering_settings(p_settings jsonb)
returns jsonb
language plpgsql
immutable
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tiers jsonb := p_settings -> 'catering_refund_tiers';
begin
  if jsonb_typeof(v_tiers) = 'array' and jsonb_array_length(v_tiers) between 1 and 5
     and not exists (select 1 from jsonb_array_elements(v_tiers) t
                      where private.setting_number(t, 'min_days', 0, 365, -1, true) < 0
                         or private.setting_number(t, 'percent', 0, 100, -1, false) < 0)
     and exists (select 1 from jsonb_array_elements(v_tiers) t where private.setting_number(t, 'min_days', 0, 365, -1, true) = 0) then
    select jsonb_agg(jsonb_build_object('min_days', x.t -> 'min_days', 'percent', x.t -> 'percent')
                     order by (x.t ->> 'min_days')::numeric desc, x.n)
      into v_tiers
      from jsonb_array_elements(v_tiers) with ordinality x(t, n);
  else
    v_tiers := '[{"min_days": 7, "percent": 100}, {"min_days": 3, "percent": 50}, {"min_days": 0, "percent": 0}]';
  end if;
  return jsonb_build_object(
    'require_quote',          coalesce(p_settings -> 'catering_require_quote' = 'true'::jsonb, false),
    'min_lead_hours',         private.setting_number(p_settings, 'catering_min_lead_hours', 1, 720, 24, true),
    'max_days_ahead',         private.setting_number(p_settings, 'catering_max_days_ahead', 7, 365, 180, true),
    'deposit_percent',        private.setting_number(p_settings, 'catering_deposit_percent', 0, 100, 25, true),
    'balance_days',           private.setting_number(p_settings, 'catering_balance_days', 0, 30, 3, true),
    'quote_days',             private.setting_number(p_settings, 'catering_quote_days', 1, 30, 7, true),
    'refund_tiers',           v_tiers,
    'deduction_percent',      private.setting_number(p_settings, 'catering_processing_deduction_percent', 0, 10, 0, false),
    'service_charge_percent', private.setting_number(p_settings, 'catering_service_charge_percent', 0, 30, 0, false),
    'service_charge_taxed',   coalesce(p_settings -> 'catering_service_charge_taxed' <> 'false'::jsonb, true),
    'max_events_per_day',     private.setting_number(p_settings, 'catering_max_events_per_day', 0, 50, 0, true),
    'prep_minutes',           private.setting_number(p_settings, 'catering_prep_minutes', 0, 10080, 60, true));
end $function$;

-- Can a card schedule (deposit, balance, renewal) run at this branch. The worker test is
-- private.group_card_pay_ready's: without it no link is re-sent, no card charged and no refund made.
create or replace function private.schedule_card_ready(p_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(private.branch_has_feature(p_branch_id, 'card_payment'), false)
     and coalesce(private.branch_card_ready(p_branch_id), false)
     and exists (select 1 from public.branches b
                  where b.id = p_branch_id
                    and (b.settings #>> '{payment_methods,scheduled,card}') is distinct from 'false')
     and nullif(btrim(coalesce(private.get_setting('payments_worker_url'), '')), '') is not null
     and nullif(private.get_setting('payments_worker_secret'), '') is not null;
$function$;

-- Who hears about catering by email: up to 5 active people who decide payments, owners first.
create or replace function private.catering_staff_recipients(p_branch_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select sm.id
    from public.branches b
    join public.staff_members sm on sm.restaurant_id = b.restaurant_id
    join public.role_capabilities rc on rc.role = sm.role::text and rc.capability = 'payments.decide'
   where b.id = p_branch_id
     and sm.status = 'active'
     and sm.user_id is not null
     and (sm.role = 'owner' or sm.branch_id is null or sm.branch_id = b.id)
     and not private.user_capability_denied(sm.user_id, 'payments.decide')
   order by array_position(array['owner', 'admin', 'manager'], sm.role::text) nulls last, sm.created_at, sm.id
   limit 5;
$function$;

create or replace function private.catering_vars(p_quote public.catering_quotes)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
      'quote_id',   p_quote.id,
      'branch_id',  p_quote.branch_id,
      'event_name', p_quote.event_name,
      'event_at',   to_char(p_quote.event_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'timezone',   coalesce(b.timezone, 'America/New_York'),
      'guests',     p_quote.guests,
      'customer',   coalesce(nullif(btrim(c.full_name), ''), nullif(btrim(p_quote.onsite_contact_name), ''), c.phone, '-'))
    from public.branches b
    left join public.customers c on c.id = p_quote.customer_id
   where b.id = p_quote.branch_id;
$function$;

create or replace function private.catering_note(p_quote public.catering_quotes, p_template text, p_vars jsonb default '{}')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_vars jsonb := private.catering_vars(p_quote) || coalesce(p_vars, '{}'::jsonb);
begin
  perform private.queue_group_note(p_template, p_quote.branch_id, 'customer', p_quote.customer_id, 'push', v_vars);
  perform private.queue_group_note(p_template, p_quote.branch_id, 'customer', p_quote.customer_id, 'email', v_vars);
end $function$;

-- catering_deposit_paid is in-app only (§8, the shared email budget).
create or replace function private.catering_staff_note(p_quote public.catering_quotes, p_template text, p_vars jsonb default '{}')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_vars jsonb := private.catering_vars(p_quote) || coalesce(p_vars, '{}'::jsonb);
begin
  perform private.queue_group_note(p_template, p_quote.branch_id, 'staff', p_quote.branch_id, 'in_app', v_vars);
  if p_template <> 'catering_deposit_paid' then
    perform private.queue_group_note(p_template, p_quote.branch_id, 'staff', r.id, 'email', v_vars)
       from private.catering_staff_recipients(p_quote.branch_id) r(id);
  end if;
end $function$;

-- THE SECOND ORDER WRITER (place-order is the first): catering and meal plans. Its callers have priced,
-- gated and locked; it checks shape and sums only. A line's modifier_total is per unit, as in a QuoteLine,
-- and is stored times the quantity, as place-order stores it.
create or replace function private.insert_order_from_lines(p_head jsonb, p_lines jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_branch   public.branches%rowtype;
  v_channel  text        := p_head ->> 'channel';
  v_at       timestamptz := (p_head ->> 'scheduled_for')::timestamptz;
  v_prep     integer     := (p_head ->> 'prep_minutes')::integer;
  v_subtotal numeric     := (p_head ->> 'subtotal')::numeric;
  v_discount numeric     := coalesce((p_head ->> 'discount_amount')::numeric, 0);
  v_service  numeric     := coalesce((p_head ->> 'service_charge')::numeric, 0);
  v_delivery numeric     := coalesce((p_head ->> 'delivery_fee')::numeric, 0);
  v_tip      numeric     := coalesce((p_head ->> 'tip_amount')::numeric, 0);
  v_tax      numeric     := coalesce((p_head ->> 'tax_amount')::numeric, 0);
  v_credit   numeric     := coalesce((p_head ->> 'meal_credit_amount')::numeric, 0);
  v_total    numeric     := (p_head ->> 'total')::numeric;
  v_address  jsonb       := p_head -> 'delivery_address';
  v_lat      double precision := coalesce((p_head ->> 'dropoff_lat')::double precision, (p_head #>> '{delivery_address,lat}')::double precision);
  v_lng      double precision := coalesce((p_head ->> 'dropoff_lng')::double precision, (p_head #>> '{delivery_address,lng}')::double precision);
  v_held     boolean;
  v_order    uuid;
  v_quote    jsonb;
  v_conflict text;
begin
  select * into v_branch from public.branches where id = (p_head ->> 'branch_id')::uuid;
  if not found
     or v_channel is null or v_channel not in ('pickup', 'delivery') or v_at is null
     or (v_channel = 'delivery' and jsonb_typeof(v_address) is distinct from 'object')
     or jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0
     or v_total is null or v_total < 0
     or exists (select 1 from unnest(array[v_subtotal, v_discount, v_service, v_delivery, v_tip, v_tax, v_credit, v_total]) m
                 where m is null or m < 0 or m <> round(m, 2))
     or v_total <> v_subtotal - v_discount + v_service + v_delivery + v_tip + v_tax - v_credit
     or v_subtotal is distinct from (select sum((l ->> 'line_total')::numeric) from jsonb_array_elements(p_lines) l) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;

  v_held := v_at - make_interval(mins => private.order_lead_min(v_prep, v_branch.settings)) > now();

  for v_try in 1..2 loop
    begin
      insert into public.orders (
        order_number, branch_id, customer_id, customer_name, customer_phone, channel, status, source,
        scheduled_for, prep_minutes, held, awaiting_payment, status_history,
        subtotal, discount_amount, service_charge, delivery_fee, service_fee, tip_amount, tax_amount,
        meal_credit_amount, total, delivery_address, customer_notes, kitchen_notes)
      values (
        public.next_order_number(v_branch.id), v_branch.id, nullif(p_head ->> 'customer_id', '')::uuid,
        nullif(btrim(p_head ->> 'customer_name'), ''), nullif(btrim(p_head ->> 'customer_phone'), ''),
        v_channel::public.order_channel, 'pending', 'web',
        v_at, v_prep, v_held, false,
        jsonb_build_array(jsonb_build_object('status', 'pending', 'at', now(), 'scheduled_for', v_at, 'held', v_held)),
        v_subtotal, v_discount, v_service, v_delivery, 0, v_tip, v_tax,
        v_credit, v_total, case when v_channel = 'delivery' then v_address end,
        nullif(btrim(p_head ->> 'customer_notes'), ''), nullif(btrim(p_head ->> 'kitchen_notes'), ''))
      returning id into v_order;
      exit;
    exception when unique_violation then
      get stacked diagnostics v_conflict = constraint_name;
      if v_try = 2 or v_conflict <> 'orders_branch_id_order_number_key' then
        raise;
      end if;
    end;
  end loop;

  insert into public.order_items (order_id, menu_item_id, is_custom, item_name, quantity, unit_price, modifier_total,
                                  modifiers, subtotal, notes, station, item_image_url, recipient_name)
  select v_order, mi.id, mi.id is null, x.l ->> 'name', (x.l ->> 'quantity')::integer, (x.l ->> 'unit_price')::numeric,
         round(coalesce((x.l ->> 'modifier_total')::numeric, 0) * (x.l ->> 'quantity')::integer, 2),
         case when jsonb_typeof(x.l -> 'modifiers') = 'array' then x.l -> 'modifiers' else '[]'::jsonb end,
         (x.l ->> 'line_total')::numeric, nullif(btrim(x.l ->> 'notes'), ''), mi.station, mi.image_url,
         left(nullif(btrim(x.l ->> 'recipient_name'), ''), 60)
    from jsonb_array_elements(p_lines) with ordinality x(l, n)
    left join public.menu_items mi on mi.id = nullif(x.l ->> 'menu_item_id', '')::uuid and mi.branch_id = v_branch.id
   order by x.n;

  if v_channel = 'delivery' then
    -- The distance is kept even out of range (staff may agree to go further): driver pay reads it.
    v_quote := public.quote_delivery(v_branch.id, v_lat, v_lng);
    insert into public.deliveries (order_id, branch_id, status, delivery_fee, pickup_location, delivery_location,
                                   dropoff_lat, dropoff_lng, distance_km, estimated_duration_min, surge_multiplier)
    values (v_order, v_branch.id, 'pending', v_delivery, v_branch.geo_location,
            case when v_lat is not null and v_lng is not null then st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography end,
            v_lat, v_lng, (v_quote ->> 'distance_km')::numeric, (v_quote ->> 'eta_min')::integer,
            coalesce((v_quote ->> 'surge')::numeric, 1));
  end if;

  -- Last, as in place-order: a cash row confirms the order (payments_confirm_cash_order).
  if coalesce((p_head ->> 'cash_payment')::boolean, false) and v_total > 0 then
    insert into public.payments (order_id, branch_id, amount, method, status)
    values (v_order, v_branch.id, v_total, 'cash', 'pending');
  end if;
  return v_order;
end $function$;

-- An order's installments, in order. id and last_error are for staff; the customer's RPC drops them.
create or replace function private.catering_installments(p_order_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id, 'seq', i.seq, 'kind', i.kind, 'amount', i.amount, 'due_at', i.due_at, 'status', i.status,
           'collect', i.collect, 'paid_at', i.paid_at, 'last_error', i.last_error) order by i.seq), '[]'::jsonb)
    from public.payment_schedules s
    join public.payment_installments i on i.schedule_id = s.id
   where s.order_id = p_order_id;
$function$;

-- The board status (§4.2): derived, never stored. First match wins.
create or replace function private.catering_board_status(p_status text, p_order_status text, p_installments jsonb)
returns text
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select case
    when p_status = 'requested' then 'inquiry'
    when p_status = 'sent' then 'quoted'
    when p_status in ('declined', 'expired') then 'closed'
    when p_status = 'cancelled' then 'cancelled'
    when p_order_status = 'completed' then 'completed'
    when p_order_status in ('cancelled', 'refunded') then 'cancelled'
    when p_installments = '[]'::jsonb then 'confirmed'
    when p_installments #>> '{0,status}' not in ('paid', 'waived') then 'accepted'
    when not exists (select 1 from jsonb_array_elements(p_installments) i where i ->> 'status' not in ('paid', 'waived')) then 'paid'
    when exists (select 1 from jsonb_array_elements(p_installments) i
                  where i ->> 'status' in ('link_sent', 'retry', 'processing', 'failed')
                     or (i ->> 'status' not in ('paid', 'waived') and (i ->> 'due_at')::timestamptz <= now())) then 'balance_due'
    else 'deposit_paid'
  end;
$function$;

-- The refund of a cancelled event is still to be settled: the board's flag and the event page's refund panel.
-- Closed by staff (done_at), or once the policy's whole amount (cateringRefundSuggestion) went back to the cards
-- since the cancel; a part of it closes nothing. Only the payments the amount came from count
-- (private.cancel_catering): a second payment of an installment goes back on its own.
-- A refund can fail at the bank days after staff closed this: it is then open again until they close it again.
create or replace function private.catering_refund_open(p_quote public.catering_quotes)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((
    select (s.done_at is null
            or exists (select 1 from public.payment_refunds f
                        where f.order_id = p_quote.order_id and f.status in ('failed', 'canceled')
                          and f.created_at >= p_quote.cancelled_at and f.updated_at > s.done_at))
           and (owed.cents = 0 or owed.cents > (
             select coalesce(sum(round(r.amount * 100)), 0)
               from public.payment_refunds r
               join public.payments p on p.id = r.payment_id
               left join public.payment_installments i on i.id = p.installment_id
              where p.order_id = p_quote.order_id and r.status in ('pending', 'succeeded') and r.created_at >= p_quote.cancelled_at
                and (i.id is null or i.payment_id = p.id) and (p.paid_at > p_quote.cancelled_at) is not true))
      from jsonb_to_record(p_quote.refund_suggestion) s(percent numeric, deduction_percent numeric, deposit_paid_cents numeric,
                                                        other_paid_cents numeric, done_at timestamptz)
      cross join lateral (select round(s.deposit_paid_cents * s.percent / 100) as cents) base
      cross join lateral (select base.cents - round(base.cents * s.deduction_percent / 100)
                                 + case when s.percent > 0 then s.other_paid_cents else 0 end as cents) owed), false);
$function$;

-- What a customer agrees to besides the money. Kept on the version when it is sent. The contact on site is
-- left out: a correction staff make there holds whatever version is accepted.
create or replace function private.catering_event_of(p_quote public.catering_quotes)
returns jsonb
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'event_name', p_quote.event_name, 'event_at', p_quote.event_at, 'ready_at', p_quote.ready_at, 'guests', p_quote.guests,
    'channel', p_quote.channel, 'event_address', p_quote.event_address, 'saved_address_id', p_quote.saved_address_id,
    'dropoff_lat', p_quote.dropoff_lat, 'dropoff_lng', p_quote.dropoff_lng);
$function$;

-- The quote as its customer has it: staff may already be editing the event for the next version.
create or replace function private.catering_as_sent(p_quote public.catering_quotes)
returns public.catering_quotes
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_populate_record(p_quote, coalesce(
    (select v.event from public.catering_quote_versions v
      where v.quote_id = p_quote.id and v.version = p_quote.current_version), '{}'::jsonb));
$function$;

-- The caller's own quote, as it was sent to them. Someone else's is not_found, never forbidden, so ids
-- cannot be probed.
create or replace function private.my_catering_quote(p_quote_id uuid, p_lock boolean default false)
returns public.catering_quotes
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  if p_lock then
    select * into v_q from public.catering_quotes where id = p_quote_id and requester_user_id = auth.uid() for update;
  else
    select * into v_q from public.catering_quotes where id = p_quote_id and requester_user_id = auth.uid();
  end if;
  if v_q.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(v_q.branch_id, 'catering') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  return private.catering_as_sent(v_q);
end $function$;

-- A quote for a staff member who holds p_capability at its branch. The switch is not asked: events taken
-- before catering was switched off still have to be served, cancelled and refunded.
create or replace function private.staff_catering_quote(p_quote_id uuid, p_capability text, p_lock boolean default false)
returns public.catering_quotes
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes;
begin
  select * into v_q from public.catering_quotes where id = p_quote_id;
  if v_q.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.staff_has_capability(v_q.branch_id, p_capability) then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if p_lock then
    select * into v_q from public.catering_quotes where id = p_quote_id for update;
  end if;
  return v_q;
end $function$;

-- Can this version be accepted now. Read by catering_accept_context and again, under the lock, by catering_accept.
create or replace function private.catering_check_acceptable(p_quote public.catering_quotes, p_version smallint)
returns void
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if p_quote.status <> 'sent' then
    raise exception 'not_open' using errcode = 'P0001';
  elsif p_quote.expires_at <= now() then
    raise exception 'quote_expired' using errcode = 'P0001';
  elsif p_version is distinct from p_quote.current_version then
    raise exception 'version_changed' using errcode = 'P0001';
  elsif p_quote.ready_at <= now() + interval '1 hour' then
    raise exception 'event_too_soon' using errcode = 'P0001';
  end if;
end $function$;

-- A sent quote is open for quote_days, and never past the moment catering_check_acceptable or
-- catering_event_check would refuse it as too soon: "expires tomorrow" must leave the customer that day.
create or replace function private.catering_expiry(p_quote public.catering_quotes, p_lines jsonb)
returns timestamptz
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select least(now() + make_interval(days => (c.s ->> 'quote_days')::integer),
               p_quote.ready_at - interval '1 hour',
               least(p_quote.event_at, p_quote.ready_at + interval '30 minutes') - make_interval(hours => (c.s ->> 'min_lead_hours')::integer),
               p_quote.ready_at - make_interval(hours => (
                 select max(mi.lead_hours) from jsonb_array_elements(p_lines) l
                   join public.menu_items mi on mi.id = nullif(l ->> 'menu_item_id', '')::uuid and mi.branch_id = p_quote.branch_id)))
    from (select private.catering_settings(b.settings) as s from public.branches b where b.id = p_quote.branch_id) c;
$function$;

-- ---------------------------------------------------------------------------------------------
-- I. Event checks and the daily limit (before the RPCs that call them)
-- ---------------------------------------------------------------------------------------------

create or replace function private.catering_event_check(p_quote public.catering_quotes, p_lines jsonb)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tz  text;
  v_s   jsonb;
  v_day date;
  v_max integer;
  v_late record;
begin
  select coalesce(b.timezone, 'UTC'), private.catering_settings(b.settings) into v_tz, v_s
    from public.branches b where b.id = p_quote.branch_id;
  -- Notice is for the kitchen, so food wanted long before the event is judged by its own time. The usual half
  -- hour between the two is free.
  if least(p_quote.event_at, p_quote.ready_at + interval '30 minutes') < now() + make_interval(hours => (v_s ->> 'min_lead_hours')::integer)
     or p_quote.ready_at <= now() + interval '1 hour' then
    raise exception 'event_too_soon' using errcode = 'P0001';
  end if;
  if p_quote.event_at > now() + make_interval(days => (v_s ->> 'max_days_ahead')::integer) then
    raise exception 'event_too_far' using errcode = 'P0001';
  end if;
  -- What the order's own triggers will ask when it is accepted.
  if not public.is_branch_open_for(p_quote.branch_id, p_quote.channel, p_quote.ready_at)
     or (p_quote.channel = 'delivery'
         and not public.is_schedule_window_open(p_quote.branch_id, p_quote.ready_at)) then
    raise exception 'branch_closed_at_ready_time' using errcode = 'P0001';
  end if;
  select mi.id, mi.lead_hours into v_late
    from jsonb_array_elements(p_lines) l
    join public.menu_items mi on mi.id = nullif(l ->> 'menu_item_id', '')::uuid and mi.branch_id = p_quote.branch_id
   where p_quote.ready_at < now() + make_interval(hours => mi.lead_hours)
   order by mi.lead_hours desc
   limit 1;
  if found then
    perform private.group_raise('needs_lead_time', jsonb_build_object('item_id', v_late.id, 'lead_hours', v_late.lead_hours));
  end if;

  v_max := (v_s ->> 'max_events_per_day')::integer;
  if v_max > 0 then
    v_day := (p_quote.event_at at time zone v_tz)::date;
    -- Two accepts for one day wait for each other, so the last place is sold once.
    perform pg_advisory_xact_lock(hashtext('catering_day:' || p_quote.branch_id || ':' || v_day));
    if (select count(*)
          from public.catering_quotes q
          join public.orders o on o.id = q.order_id
         where q.branch_id = p_quote.branch_id and q.status = 'accepted' and q.id <> p_quote.id
           and o.status not in ('cancelled', 'refunded')
           and q.event_at >= v_day::timestamp at time zone v_tz
           and q.event_at < (v_day + 1)::timestamp at time zone v_tz) >= v_max then
      raise exception 'day_full' using errcode = 'P0001';
    end if;
  end if;
end $function$;

-- Cancels a quote the caller has locked. Accepted: its order too, with the refund staff are offered (null
-- when nothing was paid); no money moves here. p_by: customer (the tiers agreed to), restaurant (100%), system.
create or replace function private.cancel_catering(p_quote public.catering_quotes, p_by text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_order   public.orders%rowtype;
  v_policy  jsonb;
  v_days    integer := floor(extract(epoch from (p_quote.event_at - now())) / 86400)::integer;
  v_percent numeric := 100;
  v_deposit bigint  := 0;
  v_other   bigint  := 0;
  v_refund  jsonb;
  v_claims  text := current_setting('request.jwt.claims', true);
  v_sub     text := current_setting('request.jwt.claim.sub', true);
  v_blank   boolean;
begin
  if p_quote.status not in ('requested', 'sent', 'accepted') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;

  if p_quote.status = 'accepted' and p_quote.order_id is not null then
    select * into v_order from public.orders where id = p_quote.order_id for update;
    if v_order.status in ('completed', 'cancelled', 'refunded') then
      raise exception 'not_open' using errcode = 'P0001';
    end if;
    if v_order.status not in ('pending', 'confirmed')
       or (p_by <> 'system' and not (v_order.held or v_order.scheduled_for > now())) then
      raise exception 'already_in_kitchen' using errcode = 'P0001';
    end if;

    -- A single full payment ('charge', or cash for a pay-at-event order) follows the tiers as a deposit does.
    -- A second payment of one installment is on its way back in full (payments_installment_paid_twice): not counted.
    select coalesce(sum(round(p.amount * 100)) filter (where i.kind is distinct from 'balance'), 0)::bigint,
           coalesce(sum(round(p.amount * 100)) filter (where i.kind = 'balance'), 0)::bigint
      into v_deposit, v_other
      from public.payments p
      left join public.payment_installments i on i.id = p.installment_id
     where p.order_id = v_order.id and p.status = 'completed' and (i.id is null or i.payment_id = p.id);

    if v_deposit + v_other > 0 then
      if p_by = 'customer' then
        -- The policy agreed to at acceptance; the branch's own for an order without a schedule.
        select s.policy into v_policy from public.payment_schedules s where s.order_id = v_order.id;
        if jsonb_typeof(v_policy -> 'refund_tiers') is distinct from 'array' then
          select jsonb_build_object('refund_tiers', c.s -> 'refund_tiers', 'processing_deduction_percent', c.s -> 'deduction_percent')
            into v_policy
            from (select private.catering_settings(b.settings) as s from public.branches b where b.id = p_quote.branch_id) c;
        end if;
        select (t ->> 'percent')::numeric into v_percent
          from jsonb_array_elements(v_policy -> 'refund_tiers') with ordinality x(t, n)
         where (t ->> 'min_days')::numeric <= v_days
         order by (t ->> 'min_days')::numeric desc, n
         limit 1;
        v_percent := coalesce(v_percent, 0);
      end if;
      v_refund := jsonb_build_object(
        'percent', v_percent,
        'deduction_percent', case when p_by = 'customer' then coalesce((v_policy ->> 'processing_deduction_percent')::numeric, 0) else 0 end,
        'deposit_paid_cents', v_deposit, 'other_paid_cents', v_other, 'days_before', v_days, 'by', p_by);
    end if;

    -- orders_b_card_refund_guard refuses a signed-in cancel until the card is refunded; here staff refund
    -- after it, from the stored suggestion. auth.uid() is blanked as tg_orders_money_on_cancel does.
    v_blank := auth.uid() is not null and private.order_card_refund_due(v_order.id) > 0;
    if v_blank then
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.jwt.claim.sub', '', true);
    end if;
    -- The order's cancel triggers do the rest: schedule and links closed, stock back, delivery called off.
    update public.orders
       set status = 'cancelled', cancellation_reason = 'catering_' || p_by
     where id = v_order.id;
    if v_blank then
      perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
      perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    end if;
  end if;

  update public.catering_quotes
     set status = 'cancelled', cancelled_by = p_by, cancelled_at = now(), refund_suggestion = v_refund,
         cancel_reason = left(nullif(btrim(p_reason), ''), 300)
   where id = p_quote.id;

  if p_by <> 'customer' then
    if p_quote.status = 'accepted' then
      perform private.catering_note(p_quote, 'catering_cancelled');
    elsif p_quote.current_version is not null or not p_quote.staff_copy then
      -- Named as its customer knows it: staff may have been changing the event for the next version. A copy
      -- never sent is unknown to them.
      perform private.catering_note(private.catering_as_sent(p_quote), 'catering_request_cancelled');
    end if;
  elsif p_quote.status = 'accepted' then
    perform private.catering_staff_note(p_quote, 'catering_customer_cancelled');
  end if;
  return v_refund;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- E. Customer RPCs (identity: auth.uid())
-- ---------------------------------------------------------------------------------------------

-- What the Catering tab needs. An unknown branch, or one without catering, is just {enabled: false}.
create or replace function public.catering_setup(p_branch_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((
    select (private.catering_settings(b.settings) - array['max_events_per_day', 'prep_minutes']) || jsonb_build_object(
             'enabled', true,
             'card_ready', private.schedule_card_ready(b.id),
             'channels', jsonb_build_object('pickup', true,
                                            'delivery', coalesce(private.branch_has_feature(b.id, 'delivery'), false)))
      from public.branches b
     where b.id = p_branch_id and private.branch_feature_on(b.id, 'catering')
  ), jsonb_build_object('enabled', false));
$function$;

create or replace function public.get_my_catering_quote(p_quote_id uuid, p_version smallint default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q       public.catering_quotes := private.my_catering_quote(p_quote_id);
  v_b       public.branches%rowtype;
  v_version jsonb;
  v_number  smallint := coalesce(p_version, v_q.accepted_version, v_q.current_version);
  v_order   record;
  v_parts   jsonb := private.catering_installments(v_q.order_id);
begin
  select * into v_b from public.branches where id = v_q.branch_id;
  select o.id, o.order_number, o.status::text as status into v_order from public.orders o where o.id = v_q.order_id;
  -- Sent versions only: a draft is the staff's own.
  select jsonb_build_object('version', v.version, 'lines', v.lines, 'totals', v.totals, 'message', v.message, 'sent_at', v.sent_at)
    into v_version
    from public.catering_quote_versions v
   where v.quote_id = v_q.id and v.version = v_number and v.sent_at is not null;
  if v_version is null and p_version is not null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;

  return (to_jsonb(v_q) - array['staff_notes', 'requester_user_id', 'customer_id', 'reminder_sent_at', 'staff_copy']) || jsonb_build_object(
    'refund_suggestion', v_q.refund_suggestion - case when private.catering_refund_open(v_q) then array['done_by', 'done_at'] else array['done_by'] end,
    'board_status', private.catering_board_status(v_q.status, v_order.status, v_parts),
    'version', v_version,
    'versions', (select coalesce(jsonb_agg(jsonb_build_object('version', v.version, 'sent_at', v.sent_at, 'total', v.totals -> 'total')
                                           order by v.version), '[]'::jsonb)
                   from public.catering_quote_versions v where v.quote_id = v_q.id and v.sent_at is not null),
    'order', case when v_order.id is not null
                  then jsonb_build_object('id', v_order.id, 'order_number', v_order.order_number, 'status', v_order.status) end,
    'installments', (select coalesce(jsonb_agg(i - array['id', 'last_error'] order by (i ->> 'seq')::integer), '[]'::jsonb)
                       from jsonb_array_elements(v_parts) i),
    'policy', (select s.policy from public.payment_schedules s where s.order_id = v_q.order_id),
    'settings', case when v_q.status in ('requested', 'sent') then private.catering_settings(v_b.settings) end,
    'card_ready', private.schedule_card_ready(v_b.id),
    'saved_cards', private.branch_feature_on(v_b.id, 'saved_cards'),
    'cash_allowed', (v_b.settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false',
    'timezone', v_b.timezone);
end $function$;

create or replace function public.list_my_catering_quotes(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(p_branch_id, 'catering') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', x.id, 'event_name', x.event_name, 'event_at', x.event_at, 'guests', x.guests, 'status', x.status,
             'board_status', private.catering_board_status(x.status, x.order_status, private.catering_installments(x.order_id)),
             'total', x.total) order by x.created_at desc, x.id), '[]'::jsonb)
      from (select q.id, q.status, q.order_id, q.created_at, o.status::text as order_status,
                   coalesce(v.event ->> 'event_name', q.event_name) as event_name,
                   coalesce((v.event ->> 'event_at')::timestamptz, q.event_at) as event_at,
                   coalesce((v.event ->> 'guests')::integer, q.guests) as guests,
                   coalesce(o.total, (v.totals ->> 'total')::numeric) as total
              from public.catering_quotes q
              left join public.orders o on o.id = q.order_id
              left join public.catering_quote_versions v on v.quote_id = q.id and v.version = q.current_version
             where q.requester_user_id = auth.uid() and q.branch_id = p_branch_id
             order by q.created_at desc, q.id
             limit 50) x);
end $function$;

create or replace function public.decline_catering_quote(p_quote_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.my_catering_quote(p_quote_id, true);
begin
  if v_q.status <> 'sent' then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
  update public.catering_quotes set status = 'declined' where id = v_q.id;
end $function$;

create or replace function public.cancel_my_catering_quote(p_quote_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  return jsonb_build_object('refund_suggestion',
    private.cancel_catering(private.my_catering_quote(p_quote_id, true), 'customer', p_reason));
end $function$;

-- For the edge `accept`: every refusal it can know before writing, and what it prices the installments from.
create or replace function public.catering_accept_context(p_quote_id uuid, p_version smallint)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.my_catering_quote(p_quote_id);
begin
  perform private.catering_check_acceptable(v_q, p_version);
  return (
    select jsonb_build_object(
             'quote_id', v_q.id, 'branch_id', v_q.branch_id, 'customer_id', v_q.customer_id, 'payer_user_id', v_q.requester_user_id,
             'event_name', v_q.event_name, 'event_at', v_q.event_at, 'ready_at', v_q.ready_at, 'guests', v_q.guests,
             'channel', v_q.channel, 'version', v.version, 'lines', v.lines, 'totals', v.totals,
             'settings', private.catering_settings(b.settings),
             'card_ready', private.schedule_card_ready(b.id),
             'saved_cards', private.branch_feature_on(b.id, 'saved_cards'),
             'cash_allowed', (b.settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false',
             'timezone', b.timezone)
      from public.branches b
      join public.catering_quote_versions v on v.quote_id = v_q.id and v.version = v_q.current_version
     where b.id = v_q.branch_id);
end $function$;

-- For the edge `request`. The customer's row at this branch is made here when they have none.
create or replace function public.catering_request_context(p_branch_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_customer uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(p_branch_id, 'catering') then
    return jsonb_build_object('enabled', false, 'user_id', auth.uid());
  end if;
  v_customer := public.get_or_create_my_customer(p_branch_id);
  return (
    select jsonb_build_object(
             'enabled', true, 'user_id', auth.uid(), 'customer_id', v_customer,
             'settings', private.catering_settings(b.settings),
             'card_ready', private.schedule_card_ready(b.id),
             'saved_cards', private.branch_feature_on(b.id, 'saved_cards'),
             'tax_rate', b.sales_tax_rate, 'timezone', b.timezone,
             'addresses', (select coalesce(jsonb_agg(jsonb_build_object(
                                    'id', a.id, 'label', a.label, 'lat', a.lat, 'lng', a.lng,
                                    -- place-order's shape of orders.delivery_address.
                                    'address', jsonb_strip_nulls(jsonb_build_object(
                                      'line1', a.address_line1, 'line2', a.address_line2, 'city', coalesce(a.city, a.district),
                                      'state', coalesce(a.state, a.province), 'postal_code', a.postal_code,
                                      'notes', a.delivery_notes, 'lat', a.lat, 'lng', a.lng)))
                                    order by a.is_default desc, a.created_at desc), '[]'::jsonb)
                             from public.customer_addresses a where a.customer_id = v_customer))
      from public.branches b where b.id = p_branch_id);
end $function$;

-- For the edge `pay`: what the customer owes next. An earlier part being charged right now is waited for.
create or replace function public.catering_pay_context(p_quote_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q    public.catering_quotes := private.my_catering_quote(p_quote_id);
  v_next record;
begin
  select i.id, i.seq, i.kind, i.amount, i.due_at, i.status, s.payer_user_id into v_next
    from public.payment_schedules s
    join public.payment_installments i on i.schedule_id = s.id
   where v_q.status = 'accepted' and s.order_id = v_q.order_id and s.status = 'active'
     and i.status not in ('paid', 'waived', 'cancelled')
   order by i.seq
   limit 1;
  if v_next.id is null or v_next.status = 'processing' then
    raise exception 'nothing_due' using errcode = 'P0001';
  end if;
  return jsonb_build_object('installment_id', v_next.id, 'seq', v_next.seq, 'kind', v_next.kind, 'amount', v_next.amount,
                            'due_at', v_next.due_at, 'ready_at', v_q.ready_at, 'branch_id', v_q.branch_id,
                            'payer_user_id', v_next.payer_user_id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- F. Staff RPCs
-- ---------------------------------------------------------------------------------------------

create or replace function public.get_catering_board(p_branch_id uuid, p_from date, p_to date, p_status text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tz       text;
  v_settings jsonb;
begin
  if not private.staff_has_capability(p_branch_id, 'orders.view') then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if p_from is null or p_to is null or p_to - p_from not between 0 and 91 then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  select coalesce(b.timezone, 'UTC'), private.catering_settings(b.settings) into v_tz, v_settings
    from public.branches b where b.id = p_branch_id;

  return (
    with quotes as materialized (
      select q.*, o.order_number, o.status::text as order_status, coalesce(o.total, v.total) as total, p.paid, i.parts,
             coalesce(nullif(btrim(c.full_name), ''), q.onsite_contact_name) as customer_name,
             coalesce(c.phone, q.onsite_contact_phone) as phone,
             private.catering_board_status(q.status, o.status::text, i.parts) as board_status,
             private.catering_refund_open(q) as refund_open
        from public.catering_quotes q
        left join public.orders o on o.id = q.order_id
        left join public.customers c on c.id = q.customer_id
        -- The version the customer has; for an inquiry, its draft.
        left join lateral (select (x.totals ->> 'total')::numeric as total
                             from public.catering_quote_versions x
                            where x.quote_id = q.id
                            order by (x.version = q.current_version) desc nulls last, x.version desc
                            limit 1) v on true
        cross join lateral (select private.catering_installments(q.order_id) as parts) i
        cross join lateral (select coalesce(sum(y.amount - coalesce(y.refund_due, 0)), 0) as paid from public.payments y
                             where y.order_id = q.order_id and y.status = 'completed') p
       where q.branch_id = p_branch_id
         and q.event_at >= p_from::timestamp at time zone v_tz
         and q.event_at < (p_to + 1)::timestamp at time zone v_tz
    )
    select jsonb_build_object(
      'timezone', v_tz,
      'max_events_per_day', v_settings -> 'max_events_per_day',
      'quotes', (select coalesce(jsonb_agg(jsonb_build_object(
                          'id', q.id, 'event_name', q.event_name, 'event_at', q.event_at, 'ready_at', q.ready_at,
                          'guests', q.guests, 'channel', q.channel, 'customer_name', q.customer_name, 'phone', q.phone,
                          'board_status', q.board_status, 'total', q.total, 'paid', q.paid,
                          'due_next', (select jsonb_build_object('amount', e -> 'amount', 'due_at', e -> 'due_at', 'status', e -> 'status',
                                                                 'last_error', e -> 'last_error')
                                         from jsonb_array_elements(q.parts) e
                                        where e ->> 'status' not in ('paid', 'waived', 'cancelled')
                                        order by (e ->> 'seq')::integer limit 1),
                          'order_id', q.order_id, 'order_number', q.order_number, 'expires_at', q.expires_at,
                          'refund_suggestion', q.refund_suggestion,
                          'refund_open', q.refund_open)
                          order by q.event_at, q.id), '[]'::jsonb)
                   from quotes q where p_status is null or q.board_status = p_status),
      'counts', (select coalesce(jsonb_object_agg(x.board_status, x.n), '{}'::jsonb)
                   from (select q.board_status, count(*) as n from quotes q group by 1) x),
      'events_per_day', (select coalesce(jsonb_agg(jsonb_build_object('date', x.day, 'events', x.n) order by x.day), '[]'::jsonb)
                           from (select (q.event_at at time zone v_tz)::date as day, count(*) as n
                                   from quotes q
                                  where q.status = 'accepted' and q.order_status not in ('cancelled', 'refunded')
                                  group by 1) x)));
end $function$;

create or replace function public.get_catering_quote(p_quote_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q     public.catering_quotes := private.staff_catering_quote(p_quote_id, 'orders.view');
  v_parts jsonb := private.catering_installments(v_q.order_id);
  v_order record;
begin
  select o.id, o.order_number, o.status::text as status, o.total, o.held, o.scheduled_for, o.payment_plan
    into v_order from public.orders o where o.id = v_q.order_id;
  return to_jsonb(v_q) || (
    select jsonb_build_object(
      'board_status', private.catering_board_status(v_q.status, v_order.status, v_parts),
      'refund_open', private.catering_refund_open(v_q),
      'versions', (select coalesce(jsonb_agg(to_jsonb(v) - array['id', 'quote_id'] order by v.version), '[]'::jsonb)
                     from public.catering_quote_versions v where v.quote_id = v_q.id),
      'order', case when v_order.id is not null then to_jsonb(v_order) end,
      'installments', v_parts,
      'customer', (select jsonb_build_object('id', c.id, 'name', c.full_name, 'phone', c.phone,
                                             'email', case when private.is_synthetic_email(c.email) then null else c.email end)
                     from public.customers c where c.id = v_q.customer_id),
      'settings', private.catering_settings(b.settings),
      'card_ready', private.schedule_card_ready(b.id),
      'timezone', b.timezone)
      from public.branches b where b.id = v_q.branch_id);
end $function$;

-- For the edge `save`, which prices the lines of the quote it names.
create or replace function public.catering_staff_context(p_quote_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.staff_catering_quote(p_quote_id, 'payments.decide');
begin
  return (
    select jsonb_build_object('user_id', auth.uid(), 'branch_id', v_q.branch_id, 'status', v_q.status, 'customer_id', v_q.customer_id,
                              'channel', v_q.channel, 'dropoff_lat', v_q.dropoff_lat, 'dropoff_lng', v_q.dropoff_lng,
                              'event_at', v_q.event_at, 'ready_at', v_q.ready_at,
                              'settings', private.catering_settings(b.settings), 'tax_rate', b.sales_tax_rate, 'timezone', b.timezone)
      from public.branches b where b.id = v_q.branch_id);
end $function$;

create or replace function public.send_catering_quote(p_quote_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.staff_catering_quote(p_quote_id, 'payments.decide', true);
  v_v public.catering_quote_versions;
begin
  if v_q.status not in ('requested', 'sent') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
  select * into v_v from public.catering_quote_versions where quote_id = v_q.id and sent_at is null;
  if v_v.id is null then
    raise exception 'no_draft' using errcode = 'P0001';
  end if;
  perform private.catering_event_check(v_q, v_v.lines);
  update public.catering_quote_versions set sent_at = now(), event = private.catering_event_of(v_q) where id = v_v.id;
  update public.catering_quotes q
     set status = 'sent', current_version = v_v.version, reminder_sent_at = null,
         expires_at = private.catering_expiry(q, v_v.lines)
   where q.id = v_q.id
  returning * into v_q;
  perform private.catering_note(v_q, 'catering_quote_sent', jsonb_build_object('total', v_v.totals -> 'total'));
  return jsonb_build_object('status', v_q.status, 'version', v_q.current_version, 'expires_at', v_q.expires_at);
end $function$;

create or replace function public.cancel_catering_quote(p_quote_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.staff_catering_quote(p_quote_id, 'orders.cancel', true);
begin
  -- cancel_order's rule: once money was taken, cancelling gives it back, which is orders.refund.
  if exists (select 1 from public.payments p where p.order_id = v_q.order_id and p.status in ('completed', 'refunded') and p.amount > 0)
     and not private.staff_has_capability(v_q.branch_id, 'orders.refund') then
    raise exception 'paid_order_needs_refund' using errcode = 'P0001';
  end if;
  return jsonb_build_object('refund_suggestion', private.cancel_catering(v_q, 'restaurant', p_reason));
end $function$;

create or replace function public.duplicate_catering_quote(p_quote_id uuid, p_event_at timestamptz)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q  public.catering_quotes := private.staff_catering_quote(p_quote_id, 'payments.decide');
  v_id uuid;
begin
  if p_event_at is null or p_event_at <= now() then
    raise exception 'event_too_soon' using errcode = 'P0001';
  end if;
  insert into public.catering_quotes (
    branch_id, customer_id, requester_user_id, event_name, event_at, ready_at, guests, channel, saved_address_id,
    event_address, dropoff_lat, dropoff_lng, onsite_contact_name, onsite_contact_phone, customer_notes, staff_notes, equipment, staff_copy)
  values (
    v_q.branch_id, v_q.customer_id, v_q.requester_user_id, v_q.event_name, p_event_at, p_event_at - (v_q.event_at - v_q.ready_at),
    v_q.guests, v_q.channel, v_q.saved_address_id, v_q.event_address, v_q.dropoff_lat, v_q.dropoff_lng, v_q.onsite_contact_name,
    v_q.onsite_contact_phone, v_q.customer_notes, v_q.staff_notes, v_q.equipment, true)
  returning id into v_id;
  -- The last sent version, else the request itself. `save` prices it again before it is sent.
  insert into public.catering_quote_versions (quote_id, version, lines, totals, created_by)
  select v_id, 1, v.lines, v.totals, auth.uid()
    from public.catering_quote_versions v
   where v.quote_id = v_q.id
   order by (v.sent_at is not null) desc, v.version desc
   limit 1;
  return v_id;
end $function$;

-- The work order's notes. The kitchen (kitchen.access, no orders.view) may write them too: nothing is read back,
-- so it learns no price or contact here.
create or replace function public.set_catering_quote_notes(p_quote_id uuid, p_staff_notes text, p_equipment jsonb)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid := (select q.branch_id from public.catering_quotes q where q.id = p_quote_id);
begin
  if v_branch is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not (private.staff_has_capability(v_branch, 'orders.view') or private.staff_has_capability(v_branch, 'kitchen.access')) then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  update public.catering_quotes
     set staff_notes = nullif(btrim(p_staff_notes), ''), equipment = coalesce(p_equipment, equipment)
   where id = p_quote_id;
exception when check_violation then
  raise exception 'bad_request' using errcode = 'P0001';
end $function$;

create or replace function public.catering_refund_done(p_quote_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes := private.staff_catering_quote(p_quote_id, 'orders.refund', true);
begin
  if v_q.refund_suggestion is null then
    raise exception 'nothing_due' using errcode = 'P0001';
  end if;
  update public.catering_quotes
     set refund_suggestion = refund_suggestion || jsonb_build_object('done_at', now(), 'done_by', auth.uid())
   where id = v_q.id;
end $function$;

-- Staff took an installment's money in person (catering balances, meal plans at the counter).
create or replace function public.record_installment_payment(p_installment_id uuid, p_method text)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_s       public.payment_schedules%rowtype;
  v_i       public.payment_installments%rowtype;
  v_payment uuid;
begin
  select s.* into v_s
    from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id
   where i.id = p_installment_id;
  if v_s.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.staff_has_capability(v_s.branch_id, 'payments.decide') then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if p_method is null or p_method not in ('cash', 'transfer') then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  -- Order, installment, schedule: the order stripe_connect_apply_payment_intent locks them in.
  perform 1 from public.orders where id = v_s.order_id for update;
  select * into v_i from public.payment_installments where id = p_installment_id for update;
  select * into v_s from public.payment_schedules where id = v_s.id for update;
  if v_s.status <> 'active' or v_i.status not in ('scheduled', 'link_sent', 'retry', 'failed') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
  -- The customer's card is being charged for it this moment. An attempt that settles later all the same
  -- is sent back by payments_installment_paid_twice.
  if exists (select 1 from public.payments p
              where p.installment_id = v_i.id and p.status = 'pending' and p.gateway = 'stripe'
                and p.gateway_metadata ->> 'stripe_status' = 'processing') then
    raise exception 'payment_in_progress' using errcode = 'P0001';
  end if;

  -- The order is named only once the installment reads paid: a cash row confirms its order at once, which
  -- an order still waiting for its deposit refuses.
  insert into public.payments (installment_id, branch_id, amount, method, status, paid_at, confirmed_by, confirmed_at,
                               payer_user_id, payer_name)
  values (v_i.id, v_i.branch_id, v_i.amount, p_method, 'completed', now(), private.staff_row_for_branch(v_i.branch_id), now(),
          v_s.payer_user_id, left(v_s.payer_name, 80))
  returning id into v_payment;
  update public.payment_installments
     set status = 'paid', payment_id = v_payment, paid_at = now()
   where id = v_i.id;
  update public.pay_links set cancelled_at = now()
   where installment_id = v_i.id and used_at is null and cancelled_at is null;
  update public.payment_schedules s set status = 'completed'
   where s.id = v_s.id
     and not exists (select 1 from public.payment_installments i
                      where i.schedule_id = s.id and i.status not in ('paid', 'waived', 'cancelled'));
  if v_s.order_id is not null then
    update public.payments set order_id = v_s.order_id where id = v_payment;
    update public.orders set status = 'confirmed'
     where id = v_s.order_id and status = 'pending' and not private.order_payment_outstanding(id);
  end if;

  insert into public.audit_logs (branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
  values (v_i.branch_id, auth.uid(), 'staff', 'installment_payment_recorded', 'payment', v_payment,
          jsonb_build_object('installment_id', v_i.id, 'order_id', v_s.order_id, 'method', p_method, 'amount', v_i.amount));
  return v_payment;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- G. The money core: two triggers, and a link that carries on an open payment
-- ---------------------------------------------------------------------------------------------

create or replace function private.tg_catering_installment_paid()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes;
begin
  -- A payment that arrives for a cancelled event books nothing (the webhook sends it back).
  select q.* into v_q
    from public.payment_schedules s
    join public.catering_quotes q on q.order_id = s.order_id
   where s.id = new.schedule_id and s.feature = 'catering' and q.status = 'accepted';
  if v_q.id is not null then
    perform private.catering_note(v_q, 'catering_confirmed');
    perform private.catering_staff_note(v_q, 'catering_deposit_paid');
  end if;
  return null;
end $function$;

drop trigger if exists catering_on_installment_paid on public.payment_installments;
create trigger catering_on_installment_paid
  after update of status on public.payment_installments
  for each row when (new.status = 'paid' and old.status <> 'paid' and new.seq = 1)
  execute function private.tg_catering_installment_paid();

-- Staff recorded cash while the customer still had the pay page open, and the card went through after all:
-- the card money goes back (payments.refund_due, sent by the payments worker). An order closed meanwhile is
-- the webhook's to refund, so it is left alone here.
create or replace function private.tg_payments_installment_paid_twice()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.payments p
     set refund_due = p.amount
    from public.payment_installments i
   where p.id = new.id and p.refund_due is null
     and i.id = new.installment_id and i.status = 'paid' and i.payment_id <> new.id
     and not exists (select 1 from public.orders o where o.id = new.order_id and o.status in ('cancelled', 'refunded'));
  return null;
end $function$;

drop trigger if exists payments_installment_paid_twice on public.payments;
create trigger payments_installment_paid_twice
  after update of status on public.payments
  for each row when (new.installment_id is not null and new.gateway = 'stripe'
                     and new.status = 'completed' and old.status is distinct from new.status)
  execute function private.tg_payments_installment_paid_twice();

-- From pg_get_functiondef on live (2026-12-25), the unique_violation branch changed; owner and grants unchanged.
CREATE OR REPLACE FUNCTION public.pay_link_open_payment(p_link_id uuid, p_payer jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_link    public.pay_links%rowtype;
  v_payment public.payments%rowtype;
  v_order   uuid;
  v_account text;
  v_id      uuid;
begin
  select * into v_link from public.pay_links where id = p_link_id for update;
  if not found then
    raise exception 'link_not_found' using errcode = 'P0001';
  end if;
  if v_link.used_at is not null or v_link.cancelled_at is not null or v_link.expires_at <= now() then
    raise exception 'link_closed' using errcode = 'P0001';
  end if;

  -- The payment is read, not locked: apply locks payment then link, so locking here (link then
  -- payment) would deadlock a re-open against the webhook completing that payment.
  if v_link.payment_id is not null then
    select * into v_payment from public.payments where id = v_link.payment_id;
    if found and v_payment.status in ('pending', 'failed') then
      return jsonb_build_object('payment_id', v_payment.id, 'created', false,
                                'gateway_charge_id', v_payment.gateway_charge_id);
    end if;
  end if;

  v_order := coalesce(v_link.order_id,
                      (select s.order_id
                         from public.payment_installments i
                         join public.payment_schedules s on s.id = i.schedule_id
                        where i.id = v_link.installment_id));
  select a.stripe_account_id into v_account from public.branch_payment_accounts a where a.branch_id = v_link.branch_id;

  begin
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_metadata,
                                 capture_method, installment_id, group_participant_id,
                                 payer_user_id, payer_name, payer_email)
    values (v_order, v_link.branch_id, v_link.amount, 'card', 'pending', 'stripe',
            jsonb_strip_nulls(jsonb_build_object('pending', true, 'stripe_account', v_account)),
            v_link.capture_method, v_link.installment_id, v_link.group_participant_id,
            coalesce(nullif(p_payer ->> 'payer_user_id', '')::uuid, v_link.payer_user_id),
            coalesce(left(nullif(btrim(p_payer ->> 'payer_name'), ''), 80), v_link.payer_name),
            coalesce(nullif(btrim(p_payer ->> 'payer_email'), ''), v_link.payer_email))
    returning id into v_id;
  exception when unique_violation then
    -- payments_one_open_per_installment_uidx. The customer opened it from an earlier link and left: it goes on
    -- under this one, or no later link could ever be paid.
    select * into v_payment from public.payments p
     where p.installment_id = v_link.installment_id and p.status = 'pending' and p.gateway = 'stripe' and not p.off_session;
    if not found then
      -- An automatic attempt for this installment is open.
      raise exception 'payment_in_progress' using errcode = 'P0001';
    end if;
    update public.pay_links set payment_id = v_payment.id where id = v_link.id;
    return jsonb_build_object('payment_id', v_payment.id, 'created', false,
                              'gateway_charge_id', v_payment.gateway_charge_id);
  end;

  update public.pay_links set payment_id = v_id where id = v_link.id;
  return jsonb_build_object('payment_id', v_id, 'created', true, 'gateway_charge_id', null);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- J. Service-role RPCs for the edge function
-- ---------------------------------------------------------------------------------------------

-- The event fields a request or a staff patch may set, laid over a quote row; anything else is ignored.
-- ready_at follows event_at when only event_at is given.
create or replace function private.catering_apply_event(p_quote public.catering_quotes, p_event jsonb, p_keys text[])
returns public.catering_quotes
language plpgsql
stable
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_event jsonb := (select jsonb_object_agg(e.key, e.value) from jsonb_each(p_event) e where e.key = any(p_keys));
  v_new   public.catering_quotes := jsonb_populate_record(p_quote, coalesce(v_event, '{}'::jsonb));
begin
  if (v_event ->> 'ready_at') is null then
    v_new.ready_at := v_new.event_at - coalesce(p_quote.event_at - p_quote.ready_at, interval '30 minutes');
  end if;
  return v_new;
end $function$;

create or replace function public.catering_create_request(p_user uuid, p_branch_id uuid, p_event jsonb, p_lines jsonb,
                                                          p_totals jsonb, p_instant boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q       public.catering_quotes;
  v_claims  text := current_setting('request.jwt.claims', true);
  v_sub     text := current_setting('request.jwt.claim.sub', true);
  v_instant boolean;
begin
  if p_user is null or not private.branch_feature_on(p_branch_id, 'catering') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  v_q := private.catering_apply_event(null, p_event, array['event_name', 'event_at', 'ready_at', 'guests', 'channel',
    'saved_address_id', 'event_address', 'dropoff_lat', 'dropoff_lng', 'onsite_contact_name', 'onsite_contact_phone', 'customer_notes']);
  -- get_or_create_my_customer answers for auth.uid(): lend it the user the edge function verified.
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user)::text, true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  v_q.customer_id := public.get_or_create_my_customer(p_branch_id);
  perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);

  -- One request at a time per customer, so the daily limit cannot be raced past.
  perform 1 from public.customers where id = v_q.customer_id for update;
  if (select count(*) from public.catering_quotes q
       where q.requester_user_id = p_user and q.branch_id = p_branch_id and q.created_at > now() - interval '1 day' and not q.staff_copy) >= 10 then
    raise exception 'too_many_requests' using errcode = 'P0001';
  end if;

  select p_instant and not (private.catering_settings(b.settings) ->> 'require_quote')::boolean into v_instant
    from public.branches b where b.id = p_branch_id;
  insert into public.catering_quotes (
    branch_id, customer_id, requester_user_id, status, event_name, event_at, ready_at, guests, channel, saved_address_id,
    event_address, dropoff_lat, dropoff_lng, onsite_contact_name, onsite_contact_phone, customer_notes, current_version)
  values (
    p_branch_id, v_q.customer_id, p_user, case when v_instant then 'sent' else 'requested' end, btrim(v_q.event_name), v_q.event_at,
    v_q.ready_at, v_q.guests, v_q.channel, v_q.saved_address_id, v_q.event_address, v_q.dropoff_lat, v_q.dropoff_lng,
    nullif(btrim(v_q.onsite_contact_name), ''), nullif(btrim(v_q.onsite_contact_phone), ''), nullif(btrim(v_q.customer_notes), ''),
    case when v_instant then 1 end)
  returning * into v_q;
  perform private.catering_event_check(v_q, p_lines);
  insert into public.catering_quote_versions (quote_id, version, lines, totals, sent_at, event)
  values (v_q.id, 1, p_lines, p_totals, case when v_instant then now() end, case when v_instant then private.catering_event_of(v_q) end);
  if v_instant then
    update public.catering_quotes q set expires_at = private.catering_expiry(q, p_lines) where q.id = v_q.id;
  else
    perform private.catering_staff_note(v_q, 'catering_request_received');
  end if;
  return jsonb_build_object('quote_id', v_q.id, 'status', v_q.status);
exception
  when check_violation or not_null_violation or foreign_key_violation or invalid_text_representation or invalid_datetime_format
    or datetime_field_overflow or numeric_value_out_of_range then
    raise exception 'bad_request' using errcode = 'P0001', detail = sqlerrm;
end $function$;

create or replace function public.save_catering_draft(p_quote_id uuid, p_staff_user uuid, p_lines jsonb, p_totals jsonb,
                                                      p_message text, p_patch jsonb)
returns smallint
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q       public.catering_quotes;
  v_version smallint;
begin
  select * into v_q from public.catering_quotes where id = p_quote_id for update;
  if v_q.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_q.status not in ('requested', 'sent') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
  v_q := private.catering_apply_event(v_q, coalesce(p_patch, '{}'::jsonb), array['event_name', 'event_at', 'ready_at', 'guests', 'channel',
    'event_address', 'saved_address_id', 'dropoff_lat', 'dropoff_lng', 'onsite_contact_name', 'onsite_contact_phone', 'staff_notes', 'equipment']);
  update public.catering_quotes
     set event_name = btrim(v_q.event_name), event_at = v_q.event_at, ready_at = v_q.ready_at, guests = v_q.guests, channel = v_q.channel,
         event_address = v_q.event_address, saved_address_id = v_q.saved_address_id,
         dropoff_lat = v_q.dropoff_lat, dropoff_lng = v_q.dropoff_lng,
         onsite_contact_name = nullif(btrim(v_q.onsite_contact_name), ''),
         onsite_contact_phone = nullif(btrim(v_q.onsite_contact_phone), ''),
         staff_notes = nullif(btrim(v_q.staff_notes), ''), equipment = coalesce(v_q.equipment, '[]'::jsonb)
   where id = v_q.id;

  update public.catering_quote_versions
     set lines = p_lines, totals = p_totals, message = nullif(btrim(p_message), ''), created_by = p_staff_user, created_at = now()
   where quote_id = v_q.id and sent_at is null
  returning version into v_version;
  if not found then
    insert into public.catering_quote_versions (quote_id, version, lines, totals, message, created_by)
    select v_q.id, coalesce(max(v.version), 0) + 1, p_lines, p_totals, nullif(btrim(p_message), ''), p_staff_user
      from public.catering_quote_versions v where v.quote_id = v_q.id
    returning version into v_version;
  end if;
  return v_version;
exception
  when check_violation or not_null_violation or foreign_key_violation or invalid_text_representation or invalid_datetime_format
    or datetime_field_overflow or numeric_value_out_of_range then
    raise exception 'bad_request' using errcode = 'P0001', detail = sqlerrm;
end $function$;

-- Turns the current sent version into an order, once. Only version, customer_name and kitchen_notes of
-- p_head are used, and p_lines not at all: money, lines, times and address come from the version sent. What
-- staff were still editing goes with their draft.
create or replace function public.catering_accept(p_quote_id uuid, p_user uuid, p_tip numeric, p_head jsonb, p_lines jsonb,
                                                  p_schedule jsonb, p_installments jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q      public.catering_quotes;
  v_v      public.catering_quote_versions;
  v_b      public.branches%rowtype;
  v_s      jsonb;
  v_tip    numeric := coalesce(p_tip, 0);
  v_by_card boolean := coalesce(jsonb_array_length(p_installments), 0) > 0;
  v_order  uuid;
  v_schedule uuid;
begin
  select * into v_q from public.catering_quotes where id = p_quote_id and requester_user_id = p_user for update;
  if v_q.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(v_q.branch_id, 'catering') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  v_q := private.catering_as_sent(v_q);
  perform private.catering_check_acceptable(v_q, (p_head ->> 'version')::smallint);
  select * into v_v from public.catering_quote_versions where quote_id = v_q.id and version = v_q.current_version;
  perform private.catering_event_check(v_q, v_v.lines);

  select * into v_b from public.branches where id = v_q.branch_id;
  v_s := private.catering_settings(v_b.settings);
  if v_tip < 0 or v_tip <> round(v_tip, 2) or v_tip > round((v_v.totals ->> 'subtotal')::numeric * 0.30, 2) then
    raise exception 'bad_tip' using errcode = 'P0001';
  end if;
  if not v_by_card and (v_b.settings #>> '{payment_methods,scheduled,cash}') = 'false' then
    raise exception 'payment_unavailable' using errcode = 'P0001';
  end if;

  v_order := private.insert_order_from_lines(jsonb_build_object(
      'branch_id', v_q.branch_id, 'customer_id', v_q.customer_id,
      'customer_name', coalesce((select nullif(btrim(c.full_name), '') from public.customers c where c.id = v_q.customer_id),
                                v_q.onsite_contact_name, p_head ->> 'customer_name'),
      'customer_phone', coalesce((select c.phone from public.customers c where c.id = v_q.customer_id), v_q.onsite_contact_phone),
      'channel', v_q.channel, 'scheduled_for', v_q.ready_at, 'prep_minutes', v_s -> 'prep_minutes',
      'subtotal', v_v.totals -> 'subtotal', 'discount_amount', v_v.totals -> 'discount',
      'service_charge', v_v.totals -> 'service_charge', 'delivery_fee', v_v.totals -> 'delivery_fee',
      'tax_amount', v_v.totals -> 'tax', 'tip_amount', v_tip, 'total', (v_v.totals ->> 'total')::numeric + v_tip,
      'delivery_address', v_q.event_address, 'dropoff_lat', v_q.dropoff_lat, 'dropoff_lng', v_q.dropoff_lng,
      'customer_notes', v_q.customer_notes,
      'kitchen_notes', coalesce(p_head ->> 'kitchen_notes', format('Catering: %s (%s guests)', v_q.event_name, v_q.guests)),
      'cash_payment', not v_by_card), v_v.lines);

  if v_by_card then
    -- The policy the customer was shown wins; what the edge function left out comes from the settings.
    v_schedule := public.payments_create_schedule(
      coalesce(p_schedule, '{}'::jsonb) || jsonb_build_object(
        'branch_id', v_q.branch_id, 'order_id', v_order, 'subject', 'order', 'feature', 'catering', 'payer_user_id', p_user,
        'policy', jsonb_build_object('refund_tiers', v_s -> 'refund_tiers', 'processing_deduction_percent', v_s -> 'deduction_percent',
                                     'event_at', v_q.event_at, 'disclosed_at', now())
                  || coalesce(p_schedule -> 'policy', '{}'::jsonb)),
      p_installments);
  end if;

  delete from public.catering_quote_versions where quote_id = v_q.id and sent_at is null;
  update public.catering_quotes
     set status = 'accepted', accepted_version = v_q.current_version, order_id = v_order, tip_amount = v_tip,
         event_name = v_q.event_name, event_at = v_q.event_at, ready_at = v_q.ready_at, guests = v_q.guests, channel = v_q.channel,
         event_address = v_q.event_address, dropoff_lat = v_q.dropoff_lat, dropoff_lng = v_q.dropoff_lng,
         -- The customer may have deleted the saved address since.
         saved_address_id = (select a.id from public.customer_addresses a where a.id = v_q.saved_address_id)
   where id = v_q.id
  returning * into v_q;
  if not v_by_card then
    perform private.catering_note(v_q, 'catering_confirmed');
  end if;
  return jsonb_build_object(
    'order_id', v_order,
    'order_number', (select o.order_number from public.orders o where o.id = v_order),
    'installment_id', (select i.id from public.payment_installments i where i.schedule_id = v_schedule and i.seq = 1));
end $function$;

-- The installment's link is out (or the customer pays at the counter): the worker leaves link_sent rows
-- alone. Asked again for a row already link_sent, it is simply so. next_attempt_at is NOT NULL and only
-- read for scheduled/retry rows, so it stays.
-- A balance not due yet stays scheduled: a customer who opens the pay page early and leaves is still asked,
-- or charged, on the day, and an event without a deposit is not let go when that early link runs out.
create or replace function public.installment_mark_sent(p_installment_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.payment_installments i
     set status = case when i.kind = 'balance' and i.status = 'scheduled' and i.due_at > now() then i.status else 'link_sent' end,
         last_error = null
    from public.payment_schedules s
   where i.id = p_installment_id and s.id = i.schedule_id and s.status = 'active'
     and i.status in ('scheduled', 'retry', 'failed', 'link_sent');
  if not found then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- H. Tick
-- ---------------------------------------------------------------------------------------------

create or replace function private.catering_tick()
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q public.catering_quotes;
begin
  if not pg_try_advisory_xact_lock(hashtext('catering_tick')) then
    return;
  end if;

  update public.catering_quotes set status = 'expired' where status = 'sent' and expires_at <= now();

  for v_q in
    update public.catering_quotes set reminder_sent_at = now()
     where status = 'sent' and reminder_sent_at is null and expires_at <= now() + interval '24 hours'
    returning *
  loop
    perform private.catering_note(private.catering_as_sent(v_q), 'catering_quote_expiring');
  end loop;

  -- A first payment that never came: its link ran out (nobody writes link_expired today, so an open link is
  -- looked for too), or the food is due. A card being charged this moment is waited for.
  for v_q in
    select q.*
      from public.catering_quotes q
      join public.orders o on o.id = q.order_id and o.status in ('pending', 'confirmed')
      join public.payment_schedules s on s.order_id = q.order_id
      join public.payment_installments i on i.schedule_id = s.id and i.seq = 1
     where q.status = 'accepted'
       and i.status not in ('paid', 'waived', 'processing')
       -- No deposit and 0 balance days: the whole amount falls due at the event itself, so it cannot be late before it.
       and (i.kind <> 'balance' or i.due_at <= q.ready_at - interval '1 hour')
       and (q.ready_at <= now() + interval '1 hour'
            or (i.status = 'failed' and i.last_error = 'link_expired')
            or (i.status = 'link_sent'
                and exists (select 1 from public.pay_links l where l.installment_id = i.id and l.expires_at <= now())
                and not exists (select 1 from public.pay_links l where l.installment_id = i.id and l.used_at is null
                                   and l.cancelled_at is null and l.expires_at > now())))
       and not exists (select 1 from public.payments p
                        where p.installment_id = i.id and p.status = 'pending' and p.gateway_metadata ->> 'stripe_status' = 'processing')
     order by q.ready_at
     limit 100
     for update of q skip locked
  loop
    begin
      perform private.cancel_catering(v_q, 'system', 'deposit_unpaid');
    exception when others then
      raise warning 'catering_tick: quote % not cancelled: % (%)', v_q.id, sqlerrm, sqlstate;
    end;
  end loop;

  -- An open request is kept until its event has passed, however long nobody touched it. Accepted quotes
  -- back an order and are kept.
  delete from public.catering_quotes
   where (updated_at < now() - interval '30 days'
          and (status in ('declined', 'expired') or (status = 'requested' and event_at < now())))
      or (updated_at < now() - interval '90 days' and status = 'cancelled' and order_id is null);
end $function$;

-- cron.schedule with a job name updates that job in place, so re-running this is harmless.
select cron.schedule('catering-tick', '7 * * * *', $$select private.catering_tick()$$);

-- ---------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.catering_version_ok(jsonb, jsonb),
  private.setting_number(jsonb, text, numeric, numeric, numeric, boolean),
  private.catering_settings(jsonb),
  private.schedule_card_ready(uuid),
  private.catering_staff_recipients(uuid),
  private.catering_vars(public.catering_quotes),
  private.catering_note(public.catering_quotes, text, jsonb),
  private.catering_staff_note(public.catering_quotes, text, jsonb),
  private.insert_order_from_lines(jsonb, jsonb),
  private.catering_installments(uuid),
  private.catering_board_status(text, text, jsonb),
  private.catering_refund_open(public.catering_quotes),
  private.catering_event_of(public.catering_quotes),
  private.catering_as_sent(public.catering_quotes),
  private.my_catering_quote(uuid, boolean),
  private.staff_catering_quote(uuid, text, boolean),
  private.catering_check_acceptable(public.catering_quotes, smallint),
  private.catering_event_check(public.catering_quotes, jsonb),
  private.catering_expiry(public.catering_quotes, jsonb),
  private.cancel_catering(public.catering_quotes, text, text),
  private.catering_apply_event(public.catering_quotes, jsonb, text[]),
  private.tg_catering_installment_paid(),
  private.tg_payments_installment_paid_twice(),
  private.catering_tick(),
  public.catering_setup(uuid),
  public.get_my_catering_quote(uuid, smallint),
  public.list_my_catering_quotes(uuid),
  public.decline_catering_quote(uuid),
  public.cancel_my_catering_quote(uuid, text),
  public.catering_accept_context(uuid, smallint),
  public.catering_request_context(uuid),
  public.catering_pay_context(uuid),
  public.get_catering_board(uuid, date, date, text),
  public.get_catering_quote(uuid),
  public.catering_staff_context(uuid),
  public.send_catering_quote(uuid),
  public.cancel_catering_quote(uuid, text),
  public.duplicate_catering_quote(uuid, timestamptz),
  public.set_catering_quote_notes(uuid, text, jsonb),
  public.catering_refund_done(uuid),
  public.record_installment_payment(uuid, text),
  public.catering_create_request(uuid, uuid, jsonb, jsonb, jsonb, boolean),
  public.save_catering_draft(uuid, uuid, jsonb, jsonb, text, jsonb),
  public.catering_accept(uuid, uuid, numeric, jsonb, jsonb, jsonb, jsonb),
  public.installment_mark_sent(uuid)
from public, anon, authenticated;

grant execute on function public.catering_setup(uuid) to anon, authenticated;

grant execute on function
  public.get_my_catering_quote(uuid, smallint),
  public.list_my_catering_quotes(uuid),
  public.decline_catering_quote(uuid),
  public.cancel_my_catering_quote(uuid, text),
  public.catering_accept_context(uuid, smallint),
  public.catering_request_context(uuid),
  public.catering_pay_context(uuid),
  public.get_catering_board(uuid, date, date, text),
  public.get_catering_quote(uuid),
  public.catering_staff_context(uuid),
  public.send_catering_quote(uuid),
  public.cancel_catering_quote(uuid, text),
  public.duplicate_catering_quote(uuid, timestamptz),
  public.set_catering_quote_notes(uuid, text, jsonb),
  public.catering_refund_done(uuid),
  public.record_installment_payment(uuid, text)
to authenticated;

grant execute on function
  public.catering_create_request(uuid, uuid, jsonb, jsonb, jsonb, boolean),
  public.save_catering_draft(uuid, uuid, jsonb, jsonb, text, jsonb),
  public.catering_accept(uuid, uuid, numeric, jsonb, jsonb, jsonb, jsonb),
  public.installment_mark_sent(uuid)
to service_role;

commit;
