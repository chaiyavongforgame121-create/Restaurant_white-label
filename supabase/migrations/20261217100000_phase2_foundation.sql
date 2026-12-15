-- Phase 2 foundation (docs/phase2/wave0-foundation.md §2.3, §3, §4.1, §6.1, §7). Additive and
-- idempotent; nothing visible changes for any restaurant (no product carries a new key, and the
-- demo store's grant is the separate migration 20261217100100).
--
-- A. Feature registry
--    private.branch_switch_on(settings, key)    the merchant's per-branch opt-in (spec §2.2)
--    private.branch_feature_on(branch, key)     granted, paid up and switched on at the branch
--    private.branch_features_on(branch)         the same for the 12 preview keys in one read
--    private.restaurant_has_feature(r, key)     for restaurant-level rows (no branch)
--    public.storefront_status(uuid)             live body (20261212170000) + 'features'
--    public.platform_set_feature_override       live body (read 2026-12-16; it was never in git)
--                                               with the allow-list grown to the 16 keys
-- B. Per-person language and the driver's unit
--    staff_members.preferred_language, drivers.preferred_language, drivers.distance_unit (nullable)
--    CHECKs on those and on customers.preferred_language (live values: en, th)
--    public.set_my_language(scope, language), public.set_my_distance_unit(unit)
-- C. Branch settings lock: CHECK branches_settings_valid via private.branch_settings_valid
--    (currency USD only, distance_unit mi|km, courier_mode, the opt-in switches are booleans)
-- D. Health: private.purge_run_logs() (the daily purge plus a heartbeat in private.app_settings),
--    cron job 'purge-cron-and-net-logs' now calls it; public.platform_health() for /platform
--
-- Tests: supabase/tests/phase2_foundation.sql (local stack). Pinned elsewhere:
-- supabase/tests/delivery_hours_outside_opening.sql (storefront_status, now 20 keys).
--
-- Rollback: drop the 9 new functions (the CHECK first: alter table public.branches drop constraint
-- branches_settings_valid), the 4 new CHECKs and the 3 new columns; re-create storefront_status
-- from 20261212170000 §6, platform_set_feature_override with its 6-key list, and the cron command
-- from 20261216100000.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on branches
-- would block every storefront read until it got the lock.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- A. Feature registry
-- ---------------------------------------------------------------------------------------------

-- Mirrors branchSwitchOn (packages/shared/src/utils/entitlements.ts). Group ordering is opt-out;
-- the other setup features are opt-in; every other key has no switch.
create or replace function private.branch_switch_on(p_settings jsonb, p_key text)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select case p_key
    when 'group_ordering'   then coalesce(p_settings ->> 'group_orders_enabled', 'true') <> 'false'
    when 'catering'         then coalesce(p_settings ->> 'catering_enabled', 'false') = 'true'
    when 'meal_plans'       then coalesce(p_settings ->> 'meal_plans_enabled', 'false') = 'true'
    when 'corporate'        then coalesce(p_settings ->> 'corporate_enabled', 'false') = 'true'
    when 'pos_integration'  then coalesce(p_settings ->> 'pos_integration_enabled', 'false') = 'true'
    when 'digital_signage'  then coalesce(p_settings ->> 'signage_enabled', 'false') = 'true'
    when 'courier_delivery' then coalesce(p_settings ->> 'courier_mode', 'off') <> 'off'
    else true
  end;
$$;

-- An unknown branch is false, never null (a caller's "if not ... then raise" must not pass).
create or replace function private.branch_feature_on(p_branch_id uuid, p_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((
    select private.branch_has_feature(b.id, p_key) and private.branch_switch_on(b.settings, p_key)
      from public.branches b
     where b.id = p_branch_id
  ), false);
$$;

-- Runs on every storefront_status call (menu, checkout): one branch read, one entitlement read and
-- one branch_entitled call instead of branch_has_feature per key. Equals branch_feature_on for each
-- key because none of them is 'delivery', the only per-branch key in branch_feature_granted. Do
-- not add 'delivery' to this list.
create or replace function private.branch_features_on(p_branch_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_object_agg(k, e.entitled
                                   and coalesce((be.features -> k) = to_jsonb(true), false)
                                   and private.branch_switch_on(b.settings, k)), '{}'::jsonb)
    from public.branches b
    left join public.billing_entitlements be on be.restaurant_id = b.restaurant_id
   cross join lateral (select coalesce(private.branch_entitled(b.id), false) as entitled) e
   cross join unnest(array['group_ordering','catering','meal_plans','corporate','saved_cards',
                           'courier_delivery','ai_analyst','customer_map','link_tracking',
                           'pos_integration','digital_signage','ai_menu_import']) as k
   where b.id = p_branch_id;
$$;

create or replace function private.restaurant_has_feature(p_restaurant_id uuid, p_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(private.restaurant_entitled(p_restaurant_id)
                  and (select (be.features ->> p_key) = 'true'
                         from public.billing_entitlements be
                        where be.restaurant_id = p_restaurant_id), false);
$$;

-- As private.branch_has_feature: only SECURITY DEFINER code calls these.
revoke all on function private.branch_switch_on(jsonb, text), private.branch_feature_on(uuid, text),
                       private.branch_features_on(uuid), private.restaurant_has_feature(uuid, text)
  from public, anon, authenticated;

-- storefront_status: the live body (20261212170000 §6, identical on 2026-12-16) with 'features'
-- added to the answer and '{}' to the fallback.
create or replace function public.storefront_status(p_branch_id uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((
    select jsonb_build_object(
      'entitled',           coalesce(b.entitled_through is not null and b.entitled_through > now(), false),
      'delivery',           coalesce(private.branch_has_feature(b.id, 'delivery')
                                     and public.is_delivery_available(b.id), false),
      'delivery_entitled',  coalesce(private.branch_has_feature(b.id, 'delivery'), false),
      'delivery_available', public.is_delivery_available(b.id),
      'delivery_hours_on',  coalesce((b.settings->>'delivery_hours_enabled')::boolean, false),
      -- Can a diner order delivery right now: the delivery windows alone while delivery hours are
      -- on, else opening hours; a pause or a closure stops it either way (is_branch_open_for).
      'delivery_open_now',  coalesce(private.branch_has_feature(b.id, 'delivery')
                                     and public.is_branch_open_for(b.id, 'delivery', now()), false),
      'delivery_mode',      coalesce(b.settings->>'delivery_mode', 'platform'),
      'delivery_windows',   coalesce((
                              select jsonb_agg(jsonb_build_object(
                                       'day_of_week', h.day_of_week,
                                       'opens_at', to_char(h.opens_at,'HH24:MI'),
                                       'closes_at', to_char(h.closes_at,'HH24:MI'))
                                     order by h.day_of_week, h.opens_at)
                              from public.branch_delivery_hours h where h.branch_id = b.id
                            ), '[]'::jsonb),
      -- Pickup's own hours (20261212170000), the twin of the delivery keys above: the switch,
      -- its windows (listed while it is off too, as delivery_windows are), and whether a diner can
      -- order pickup right now (the pickup windows alone while it is on, else opening hours; a pause
      -- or a closure stops it either way). Pickup is not a sold feature: no entitlement is asked.
      'pickup_hours_on',    coalesce(b.settings->>'pickup_hours_enabled' = 'true', false),
      'pickup_windows',     coalesce((
                              select jsonb_agg(jsonb_build_object(
                                       'day_of_week', h.day_of_week,
                                       'opens_at', to_char(h.opens_at,'HH24:MI'),
                                       'closes_at', to_char(h.closes_at,'HH24:MI'))
                                     order by h.day_of_week, h.opens_at)
                              from public.branch_pickup_hours h where h.branch_id = b.id
                            ), '[]'::jsonb),
      'pickup_open_now',    coalesce(public.is_branch_open_for(b.id, 'pickup', now()), false),
      -- Sold with the base, so it stays restaurant-wide.
      'card_payment',       coalesce(b.entitled_through > now() and (be.features -> 'card_payment') = to_jsonb(true), false),
      -- The branch's own Stripe account can take charges. The checkout offers card only when
      -- card_payment AND card_ready are both true; the account id itself is never exposed.
      'card_ready',         private.branch_card_ready(b.id),

      'timezone',           coalesce(b.timezone, 'America/New_York'),
      -- Empty array means "no hours configured", which is_branch_open() treats as
      -- always-open. The client must read it the same way, so the distinction between
      -- "no hours" and "closed all week" is preserved rather than flattened to [].
      'opening_hours',      coalesce((
                              select jsonb_agg(jsonb_build_object(
                                       'day_of_week', h.day_of_week,
                                       'opens_at', to_char(h.opens_at,'HH24:MI'),
                                       'closes_at', to_char(h.closes_at,'HH24:MI'))
                                     order by h.day_of_week, h.opens_at)
                              from public.branch_hours h where h.branch_id = b.id
                            ), '[]'::jsonb),
      'scheduling_enabled', coalesce((b.settings->>'scheduling_enabled')::boolean, true),
      'schedule_min_lead_min', greatest(0, coalesce((b.settings->>'schedule_min_lead_min')::int, 15)),
      'schedule_max_days',     greatest(0, coalesce((b.settings->>'schedule_max_days')::int, 14)),
      'schedule_slot_minutes', greatest(5, coalesce((b.settings->>'schedule_slot_minutes')::int, 15)),
      -- Phase 2 preview features (20261217100000): granted, paid up and switched on at this branch.
      -- Later waves read their storefront switch here, with no request of their own.
      'features',           private.branch_features_on(b.id)
    )
    from public.branches b
    left join public.billing_entitlements be on be.restaurant_id = b.restaurant_id
    where b.id = p_branch_id
  ), jsonb_build_object('entitled', false, 'delivery', false, 'delivery_entitled', false,
                        'delivery_available', false, 'delivery_hours_on', false,
                        'delivery_open_now', false,
                        'delivery_mode', 'platform', 'delivery_windows', '[]'::jsonb,
                        'pickup_hours_on', false, 'pickup_windows', '[]'::jsonb,
                        'pickup_open_now', false,
                        'card_payment', false, 'card_ready', false,
                        'timezone', 'America/New_York', 'opening_hours', '[]'::jsonb,
                        'scheduling_enabled', false,
                        'schedule_min_lead_min', 15, 'schedule_max_days', 14,
                        'schedule_slot_minutes', 15,
                        'features', '{}'::jsonb));
$function$;

grant execute on function public.storefront_status(uuid) to anon, authenticated, service_role;

-- The live body with one change: the allow-list names the 16 keys of FEATURE_KEYS (spec §2.1).
-- Its live ACL is restated below because no migration in git created it, so a local stack would
-- otherwise get the default one.
CREATE OR REPLACE FUNCTION public.platform_set_feature_override(p_restaurant_id uuid, p_feature text, p_state text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_allowed   text[];
  v_overrides jsonb;
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden'; end if;
  if p_restaurant_id is null then raise exception 'restaurant_required'; end if;
  if p_state is null or p_state not in ('on', 'off', 'plan') then
    raise exception 'bad_state:%', coalesce(p_state, 'null');
  end if;

  -- Anything the catalog can grant is overridable, plus every key the apps
  -- gate on (FEATURE_KEYS) — so a feature can still be forced on before it is packaged.
  select array_agg(distinct k) into v_allowed
  from (
    select f.key as k from public.billing_products bp cross join lateral jsonb_each(bp.features) f
    union
    select unnest(array['card_payment','ai_menu_import','delivery','ai_suite','digital_signage','ai_voice',
                        'group_ordering','catering','meal_plans','corporate','saved_cards','courier_delivery',
                        'ai_analyst','customer_map','link_tracking','pos_integration'])
  ) keys;

  if p_feature is null or not (p_feature = any(v_allowed)) then
    raise exception 'unknown_feature:%', coalesce(p_feature, 'null');
  end if;

  select coalesce(feature_overrides, '{}'::jsonb) into v_overrides
  from public.restaurants where id = p_restaurant_id;
  if v_overrides is null then raise exception 'restaurant_not_found'; end if;

  v_overrides := case p_state
    when 'on'  then v_overrides || jsonb_build_object(p_feature, true)
    when 'off' then v_overrides || jsonb_build_object(p_feature, false)
    else v_overrides - p_feature
  end;

  -- The AFTER UPDATE trigger recomputes billing_entitlements, so the read below
  -- already reflects the flip.
  update public.restaurants set feature_overrides = v_overrides, updated_at = now()
  where id = p_restaurant_id;

  return jsonb_build_object(
    'ok', true,
    'feature_overrides', v_overrides,
    'entitlements', private.entitlements_json(p_restaurant_id)
  );
end $function$;

revoke all on function public.platform_set_feature_override(uuid, text, text) from public;
grant execute on function public.platform_set_feature_override(uuid, text, text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- B. Per-person language and the driver's unit (absent = English, and miles for the unit)
-- ---------------------------------------------------------------------------------------------

alter table public.staff_members add column if not exists preferred_language text;
alter table public.drivers       add column if not exists preferred_language text;
alter table public.drivers       add column if not exists distance_unit text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'staff_members_preferred_language_check'
                   and conrelid = 'public.staff_members'::regclass) then
    alter table public.staff_members add constraint staff_members_preferred_language_check
      check (preferred_language in ('en','es','vi','th'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'drivers_preferred_language_check'
                   and conrelid = 'public.drivers'::regclass) then
    alter table public.drivers add constraint drivers_preferred_language_check
      check (preferred_language in ('en','es','vi','th'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'drivers_distance_unit_check'
                   and conrelid = 'public.drivers'::regclass) then
    alter table public.drivers add constraint drivers_distance_unit_check
      check (distance_unit in ('mi','km'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customers_preferred_language_check'
                   and conrelid = 'public.customers'::regclass) then
    alter table public.customers add constraint customers_preferred_language_check
      check (preferred_language in ('en','es','vi','th')) not valid;
    alter table public.customers validate constraint customers_preferred_language_check;
  end if;
end $$;

-- Every row of the caller in one table; 0 rows is normal (a diner with no row yet, a platform
-- admin with no staff row). The staff guards let a user change their own row when role, status,
-- branch, user, permissions and invited email stay as they are, which is all this touches.
create or replace function public.set_my_language(p_scope text, p_language text)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_n integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '42501'; end if;
  if p_language is null or p_language not in ('en','es','vi','th') then
    raise exception 'invalid_language' using errcode = '22023';
  end if;
  if p_scope = 'customer' then
    update public.customers set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  elsif p_scope = 'staff' then
    update public.staff_members set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  elsif p_scope = 'driver' then
    update public.drivers set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  else
    raise exception 'invalid_scope' using errcode = '22023';
  end if;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function public.set_my_distance_unit(p_unit text)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_n integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '42501'; end if;
  if p_unit is null or p_unit not in ('mi','km') then
    raise exception 'invalid_unit' using errcode = '22023';
  end if;
  update public.drivers set distance_unit = p_unit
   where user_id = v_uid and distance_unit is distinct from p_unit;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke all on function public.set_my_language(text, text), public.set_my_distance_unit(text) from public, anon;
grant execute on function public.set_my_language(text, text), public.set_my_distance_unit(text) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- C. Branch settings lock
-- ---------------------------------------------------------------------------------------------

-- A later wave that validates a new setting re-creates this function (the constraint keeps
-- calling it). A multi-currency change must replace it first.
create or replace function private.branch_settings_valid(s jsonb)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select s is not null and jsonb_typeof(s) = 'object'
     and coalesce(s ->> 'currency', 'USD') = 'USD'
     and coalesce(s ->> 'distance_unit', 'mi') in ('mi','km')
     and coalesce(s ->> 'courier_mode', 'off') in ('off','own_first','courier_only','manual')
     and not exists (
       select 1
         from unnest(array['group_orders_enabled','party_orders_enabled','catering_enabled',
                           'meal_plans_enabled','corporate_enabled','pos_integration_enabled',
                           'signage_enabled']) k
        where s ? k and jsonb_typeof(s -> k) <> 'boolean');
$$;

-- NOT revoked, unlike the other private functions: a CHECK calls its function with the WRITER's
-- rights on every UPDATE of the row, and staff update branches directly (timezone, branding,
-- brand). Without EXECUTE every such save fails. The function is pure and reveals nothing.
grant execute on function private.branch_settings_valid(jsonb) to anon, authenticated, service_role;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'branches_settings_valid'
                   and conrelid = 'public.branches'::regclass) then
    alter table public.branches add constraint branches_settings_valid
      check (private.branch_settings_valid(settings)) not valid;
    alter table public.branches validate constraint branches_settings_valid;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- D. Health
-- ---------------------------------------------------------------------------------------------

-- The purge empties cron.job_run_details, its own run record included, so "last run" can only
-- come from this heartbeat.
create or replace function private.purge_run_logs()
returns void
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  truncate cron.job_run_details;
  truncate net._http_response;
  insert into private.app_settings (key, value, updated_at)
  values ('purge_run_logs_last_run', now()::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;
end $$;

revoke all on function private.purge_run_logs() from public, anon, authenticated;

-- Same job name and owner (postgres): cron.schedule updates job 62 in place.
select cron.schedule('purge-cron-and-net-logs', '17 9 * * *', $$select private.purge_run_logs()$$);

create or replace function public.platform_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not private.user_is_platform_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'db_limit_bytes', 524288000,
    'largest', (select coalesce(jsonb_agg(jsonb_build_object('name', t.name, 'bytes', t.bytes) order by t.bytes desc), '[]'::jsonb)
                  from (select n.nspname || '.' || c.relname as name, pg_total_relation_size(c.oid) as bytes
                          from pg_class c
                          join pg_namespace n on n.oid = c.relnamespace
                         where c.relkind in ('r','m') and c.relpersistence <> 't'
                           and n.nspname not in ('pg_catalog','information_schema')
                         order by 2 desc
                         limit 5) t),
    -- updated_at, not the text value: JSON carries it as ISO 8601, which every browser parses.
    'purge_last_run', (select a.updated_at from private.app_settings a where a.key = 'purge_run_logs_last_run'),
    'cron_failed', (select coalesce(jsonb_agg(jsonb_build_object('job', f.jobname, 'count', f.n,
                                                                 'last_at', f.last_at, 'last_message', f.last_message)
                                              order by f.n desc), '[]'::jsonb)
                      from (select j.jobname, count(*) as n, max(d.start_time) as last_at,
                                   (array_agg(left(d.return_message, 200) order by d.start_time desc))[1] as last_message
                              from cron.job_run_details d
                              join cron.job j on j.jobid = d.jobid
                             where d.status = 'failed' and d.start_time > now() - interval '24 hours'
                             group by j.jobname) f),
    'cron_inactive', (select coalesce(jsonb_agg(j.jobname order by j.jobname), '[]'::jsonb)
                        from cron.job j where not j.active),
    'http_failed_24h', (select count(*) from net._http_response r
                         where r.created > now() - interval '24 hours'
                           and (r.error_msg is not null or r.status_code >= 400 or r.timed_out)),
    'outbox_gave_up_24h', (select count(*) from public.notifications_outbox o
                            where o.status = 'failed' and o.attempts >= 5
                              and o.created_at > now() - interval '24 hours'),
    'outbox_top_errors', (select coalesce(jsonb_agg(jsonb_build_object('error', e.err, 'count', e.n) order by e.n desc), '[]'::jsonb)
                            from (select left(coalesce(o.last_error, '?'), 80) as err, count(*) as n
                                    from public.notifications_outbox o
                                   where o.status = 'failed' and o.created_at > now() - interval '24 hours'
                                   group by 1
                                   order by 2 desc
                                   limit 3) e),
    'email_sent_today', (select count(*) from public.notifications_outbox o
                          where o.channel = 'email' and o.status = 'sent'
                            and o.sent_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    'email_day_limit', 300);
end $$;

revoke all on function public.platform_health() from public, anon;
grant execute on function public.platform_health() to authenticated;

commit;
