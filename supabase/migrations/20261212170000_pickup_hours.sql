-- Pickup hours: when a diner can order pickup, set on its own like Delivery hours, under Opening hours
-- (owner request 2026-12-12: pickup times should be settable separately, like Delivery hours, under
-- Opening hours; his words are quoted in docs/PICKUP-HOURS-2026-12-12.md).
--
-- WHY. Opening hours (branch_hours) decide pickup, for now and booked: is_branch_open_for(b,
-- 'pickup', t) is is_branch_open(b, t) (20261116100000, 20261212110000). Delivery has had hours of
-- its own since 2026-11-16 ("Set delivery hours": settings.delivery_hours_enabled +
-- branch_delivery_hours), which may lie before opening or after closing. Pickup had nothing like
-- it, so a shop open 09:00-21:00 that hands out pickups only 11:00-14:00, or from 08:00 before it
-- opens, could not say so.
--
-- THE RULE (decided 2026-12-12). Pickup mirrors delivery:
--   R1  A diner's pickup while "Set pickup hours" is on: allowed at T when the branch exists, is
--       active and not paused (settings.orders_paused), no branch_closures row covers T, and T is
--       inside a pickup window (public.is_pickup_available: overnight windows included, in the
--       branch's zone). Opening hours are not asked: the pickup windows are pickup's own hours and
--       may lie before opening or after closing. For now (T = now()) and booked (T = scheduled_for)
--       alike; "Accept scheduled orders", the lead time, the horizon and the slot size apply as
--       before, and the retired booking windows are still never asked of a pickup.
--   R2  A pickup while it is off: opening hours decide (is_branch_open), exactly as before.
--   R3  A pickup rung up at the till (source counter or pos): opening hours decide, whatever the
--       pickup hours say. The customer is at the counter while the shop is open; pickup hours are
--       the diner's ordering times. place-order v11.14 asks is_branch_open for such an order, and
--       tg_enforce_scheduled_time (section 5) does the same, so the two cannot disagree.
--   R4  Delivery, dine-in and QR table orders: unchanged.
--   The switch: settings.pickup_hours_enabled, on only when settings->>'pickup_hours_enabled' =
--   'true' (a JSON true or the string "true"; anything else, or no key, is off). Read so, never
--   cast, everywhere in this file, and the same way by place-order (closed-refusal.ts) and the apps.
--   No branch has the key, so every branch is R2/R3 at deploy: nothing changes for anyone until a
--   merchant chooses "Set pickup hours".
--
-- 1. public.branch_pickup_hours (new): branch_delivery_hours' columns, defaults, constraints, index
--    and RLS policies (20260827203125; no later migration alters that table or its policies),
--    renamed. Its table grants are copied from branch_delivery_hours' ACL rather than restated, so
--    the two cannot differ. Its storefront-version trigger is the one branch_delivery_hours has
--    (trg_bump_storefront_version, 20260904151000): private.bump_storefront_version reads the row's
--    branch_id for every table it does not name, so that function is not touched.
--
-- 2. public.set_branch_pickup_hours(p_branch_id uuid, p_windows jsonb) returns void (new):
--    set_branch_delivery_hours (20260827203125, the latest body) with the table renamed. The same
--    contract (the week replaced in one transaction: a half-written week is worse than the old
--    one), the same check (branch.settings at that branch, else P0001 'forbidden'; the owner and
--    platform admins pass), the same validation (the table's NOT NULLs and day_of_week check, the
--    casts). EXECUTE copied from set_branch_delivery_hours' ACL (as 20260827212000 left it:
--    authenticated, not PUBLIC or anon; the service role as the platform's default privileges gave
--    it).
--
-- 3. public.is_pickup_available(p_branch_id uuid, p_at timestamptz default now()) returns boolean
--    (new): is_delivery_available with the table renamed and the switch read as = 'true'. An
--    unknown branch is false; the switch off is true (opening hours alone decide); on, p_at is
--    inside a window in the branch's zone, a window closing at or before it opens crossing midnight
--    (matched on its own day from opening, and on the next day until closing). EXECUTE copied from
--    is_delivery_available's ACL (anon included: the storefront asks before anyone signs in).
--
-- 4. public.is_branch_open_for(p_branch_id, p_channel, p_at) is re-created from its live definition
--    (20261116100000; the md5 of the body read live on 2026-12-12, 7182ea80fcf38b2c6405343be82f6934,
--    is that file's) with a pickup block beside the delivery one: R1 for p_channel 'pickup' while the
--    switch is on, with the delivery block's expressions for the pause and the closures. Otherwise
--    is_branch_open, as before. The delivery block is unchanged. create or replace keeps its ACL,
--    which is is_branch_open's (20261116100000).
--
-- 5. public.tg_enforce_scheduled_time() is re-created from its live definition (as 20261212110000
--    left it) with one change, R3: a pickup from the till is asked is_branch_open(branch,
--    scheduled_for) instead of is_branch_open_for(branch, channel, scheduled_for). The error codes,
--    the staff exemption from the booking windows and the pickup skip are as live. Owner, SECURITY
--    DEFINER and search_path as live; create or replace keeps the ACL, and the revoke below is the
--    one 20260908101000 states.
--
-- 6. public.storefront_status(uuid) is re-created from its live definition (as 20261116100000 left
--    it) with three keys added, in the answer and in the fallback for an unknown branch:
--      pickup_hours_on   the switch (false in the fallback);
--      pickup_windows    the saved pickup windows, the shape of delivery_windows
--                        ([{day_of_week, opens_at 'HH24:MI', closes_at 'HH24:MI'}], ordered by day
--                        and opening; listed while the switch is off too, as delivery_windows are;
--                        [] when there are none);
--      pickup_open_now   can a diner order pickup right now: is_branch_open_for(branch, 'pickup',
--                        now()) (the windows alone while the switch is on, else opening hours; a
--                        pause or a closure stops it either way). Pickup is not a sold feature, so
--                        no entitlement is asked, unlike delivery_open_now.
--    Every other key is as live. Grants restated as 20261116100000 left them.
--
-- 7. public.copy_branch_setup is re-created from its live definition (as 20261030100000 left it) with
--    two additions to the settings copy (p_copy_settings), where the delivery hours are copied:
--    pickup_hours_enabled is copied as an explicit boolean (a source without it, as every branch is
--    today, is copied as false: merged as it stands, a target with pickup hours on would keep them on
--    while its windows were replaced by the source's none, and take no pickup all week), and the
--    target's pickup windows are replaced by the source's. The answer's keys are unchanged. Grants
--    restated as 20261030100000 left them.
--
-- NOT ADDED, on purpose: an insert-time pickup gate like tg_enforce_delivery_hours (which judges the
-- delivery windows at coalesce(scheduled_for, now()) on every delivery insert, any source).
--   * A BOOKED pickup is already judged at insert: tg_enforce_scheduled_time asks is_branch_open_for
--     (branch, 'pickup', scheduled_for), which is R1 while the switch is on (section 4).
--   * An ASAP pickup: the only writer of orders is place-order (orders_public_insert was dropped by
--     20260908110000; nothing in supabase/functions or in SQL inserts into public.orders otherwise),
--     and it asks is_branch_open_for(branch, 'pickup', now()) before the insert. Since v11.11 it asks
--     the same of an ASAP delivery, so delivery's trigger no longer protects any ASAP insert that
--     place-order does not already check; the rule set for this change was to add the twin only if
--     it did. No trigger judges an ASAP pickup by opening hours today either (20260908101000 scoped
--     the scheduled-time gate to booked orders on purpose: re-judging now() at insert could refuse
--     at a closing-minute boundary), and a pickup gate would also need R3's till exemption, which
--     delivery's does not have.
--
-- LEFT AS THEY ARE: is_branch_open, is_delivery_available, tg_enforce_delivery_hours,
-- set_branch_delivery_hours, is_schedule_window_open, branch_schedule_policy (booking windows only),
-- release_scheduled_orders (asks no open question), private.bump_storefront_version (section 1),
-- patch_branch_settings (it takes pickup_hours_enabled like any branch.settings key, exactly as it
-- takes delivery_hours_enabled, and tg_branches_settings_key_rules checks only the kitchen's two
-- keys), private.default_branch_settings (no seed: a missing key is off, as delivery_hours_enabled
-- is not seeded either).
--
-- Rolled-back checks: supabase/tests/pickup_hours.sql. Its section 0 pins every body re-created here
-- against the one before it. Older suites that pinned what this file changes were updated with it,
-- so they pass before and after it is applied:
--   supabase/tests/pickup_bookings_follow_opening_hours.sql  section 0: tg_enforce_scheduled_time's
--     body and is_branch_open_for's md5 are compared with this file's changes put back;
--   supabase/tests/delivery_hours_outside_opening.sql  section 0: storefront_status's and
--     tg_enforce_scheduled_time's bodies likewise (the trigger's also with 20261212110000's line);
--     section 4: the storefront_status keys, now 19;
--   supabase/tests/stripe_connect_payments.sql  section 1: the same 19 keys.
--
-- DEPLOY. This migration FIRST, then place-order v11.14, then web and admin.
--   * The migration alone changes nothing: no branch has the switch. The deployed storefront and
--     admin ignore the new keys and RPCs.
--   * place-order v11.14 asks is_branch_open for a till pickup and is_branch_open_for for the rest,
--     and answers 409 pickup_not_available_at_that_time for a diner's pickup refused for pickup hours
--     alone. Before the migration nothing has the switch, so it answers as v11.13 did; it is safe in
--     either order with the migration.
--   * The admin, which is what offers "Set pickup hours", goes LAST: a branch switched on while
--     place-order v11.13 is still out would have its till pickups judged by the pickup windows
--     (v11.13 asks is_branch_open_for(branch, 'pickup') of every source) and its diners told
--     "branch closed" instead of the pickup-hours code.
--   * The storefront reads pickup_hours_on / pickup_windows / pickup_open_now; against a database
--     without them it must read them as off (opening hours), which is what they would say.
--
-- CHECK after applying (read only):
--   select count(*) from public.branch_pickup_hours;                                -- 0
--   select count(*) from public.branches where settings ? 'pickup_hours_enabled';   -- 0
--   select public.storefront_status(id) ->> 'pickup_open_now', public.is_branch_open(id)
--     from public.branches where is_active limit 5;                                 -- equal pairs
--
-- ROLLBACK. Turn every branch off first if any was switched on (then pickup follows opening hours
-- again at once; the saved windows stay, inert):
--   update public.branches set settings = settings - 'pickup_hours_enabled'
--    where settings ? 'pickup_hours_enabled';
-- With the switch off everywhere, every re-created function answers what it answered before, so the
-- rest can stay. To remove it all: re-run the is_branch_open_for and storefront_status sections of
-- 20261116100000, the tg_enforce_scheduled_time section of 20261212110000 and the copy_branch_setup
-- section of 20261030100000 (each without its begin/commit), then
--   drop function public.set_branch_pickup_hours(uuid, jsonb);
--   drop function public.is_pickup_available(uuid, timestamptz);
--   drop table public.branch_pickup_hours;   -- its rows, policies and trigger go with it
-- (in that order: the re-created bodies call is_pickup_available and read the table). place-order
-- v11.14 keeps working after a rollback: is_branch_open is unchanged, and with no switch it never
-- answers the pickup code.
--
-- Idempotent: if not exists / or replace / drop ... if exists throughout, grants re-copied.

begin;

-- ---------------------------------------------------------------------------------------------
-- 1. public.branch_pickup_hours: branch_delivery_hours, renamed
-- ---------------------------------------------------------------------------------------------

-- Fail-CLOSED like branch_delivery_hours, unlike branch_hours (no rows there means "always open"):
-- the windows apply only once "Set pickup hours" is on, and then a day with no window takes no
-- pickup.
create table if not exists public.branch_pickup_hours (
  id          uuid primary key default gen_random_uuid(),
  branch_id   uuid not null references public.branches(id) on delete cascade,
  day_of_week smallint not null check (day_of_week between 0 and 6),
  opens_at    time not null,
  closes_at   time not null,
  created_at  timestamptz not null default now()
);

create index if not exists branch_pickup_hours_branch_day_idx
  on public.branch_pickup_hours (branch_id, day_of_week);

comment on table public.branch_pickup_hours is
  'Per-weekday windows a diner may order PICKUP inside, for now or booked ("Set pickup hours", 20261212170000). Apply only while branches.settings.pickup_hours_enabled is true (settings->>''pickup_hours_enabled'' = ''true''): then they alone decide pickup, may lie before opening or after closing, and a day with no window takes no pickup (is_pickup_available, is_branch_open_for). Off: opening hours (branch_hours). A pickup rung up at the till always follows opening hours. A window whose closes_at <= opens_at crosses midnight. The twin of branch_delivery_hours.';

alter table public.branch_pickup_hours enable row level security;

drop policy if exists branch_pickup_hours_public_read on public.branch_pickup_hours;
create policy branch_pickup_hours_public_read on public.branch_pickup_hours
  for select to anon, authenticated using (true);

drop policy if exists branch_pickup_hours_manage on public.branch_pickup_hours;
create policy branch_pickup_hours_manage on public.branch_pickup_hours
  for all to authenticated
  using (private.staff_has_capability(branch_id, 'branch.settings'))
  with check (private.staff_has_capability(branch_id, 'branch.settings'));

-- Exactly branch_delivery_hours' table grants, copied from its ACL: everything the new table was
-- created with goes first, then each privilege branch_delivery_hours grants (PUBLIC included) is
-- granted here. The owner keeps its own.
do $grants$
declare
  r record;
begin
  revoke all on table public.branch_pickup_hours from public, anon, authenticated, service_role;
  for r in
    select case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as grantee,
           a.privilege_type
      from pg_class c
     cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
     where c.oid = 'public.branch_delivery_hours'::regclass
       and a.grantee <> c.relowner
  loop
    execute format('grant %s on table public.branch_pickup_hours to %s', r.privilege_type, r.grantee);
  end loop;
end $grants$;

-- An open storefront refreshes when its pickup hours change, as it does for delivery hours.
drop trigger if exists trg_bump_storefront_version on public.branch_pickup_hours;
create trigger trg_bump_storefront_version
  after insert or update or delete on public.branch_pickup_hours
  for each row execute function private.bump_storefront_version();

-- ---------------------------------------------------------------------------------------------
-- 2. public.set_branch_pickup_hours: set_branch_delivery_hours, renamed
-- ---------------------------------------------------------------------------------------------

-- Atomic replace, mirroring set_branch_delivery_hours: a half-written week is worse than the old one.
create or replace function public.set_branch_pickup_hours(p_branch_id uuid, p_windows jsonb)
returns void language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare w jsonb;
begin
  if not private.staff_has_capability(p_branch_id, 'branch.settings') then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;

  delete from public.branch_pickup_hours where branch_id = p_branch_id;

  for w in select * from jsonb_array_elements(coalesce(p_windows, '[]'::jsonb)) loop
    insert into public.branch_pickup_hours (branch_id, day_of_week, opens_at, closes_at)
    values (p_branch_id, (w->>'day_of_week')::smallint, (w->>'opens_at')::time, (w->>'closes_at')::time);
  end loop;
end $$;

comment on function public.set_branch_pickup_hours(uuid, jsonb) is
  'Replace a branch''s pickup windows (branch_pickup_hours) with p_windows, a JSON array of {day_of_week 0-6, opens_at, closes_at}, in one transaction. Needs branch.settings at the branch (P0001 forbidden). The switch itself is settings.pickup_hours_enabled (patch_branch_settings). The twin of set_branch_delivery_hours.';

-- ---------------------------------------------------------------------------------------------
-- 3. public.is_pickup_available: is_delivery_available, renamed, the switch read as = 'true'
-- ---------------------------------------------------------------------------------------------

-- Evaluated in the BRANCH's timezone, as is_delivery_available and is_branch_open do. A window
-- whose close <= open crosses midnight and is matched on both sides.
create or replace function public.is_pickup_available(p_branch_id uuid, p_at timestamptz default now())
returns boolean language plpgsql stable security definer set search_path to 'public','pg_temp' as $$
declare
  v_enabled boolean;
  v_tz      text;
  v_local   timestamp;
  v_dow     smallint;
  v_time    time;
begin
  select coalesce(b.settings->>'pickup_hours_enabled' = 'true', false), coalesce(b.timezone, 'UTC')
    into v_enabled, v_tz
    from public.branches b where b.id = p_branch_id;

  if v_enabled is null then return false; end if;   -- unknown branch
  if not v_enabled then return true; end if;        -- feature off => opening hours alone decide

  v_local := p_at at time zone v_tz;
  v_dow   := extract(dow from v_local)::smallint;
  v_time  := v_local::time;

  return exists (
    select 1 from public.branch_pickup_hours h
     where h.branch_id = p_branch_id
       and (
         (h.closes_at > h.opens_at and h.day_of_week = v_dow
          and v_time >= h.opens_at and v_time < h.closes_at)
         or (h.closes_at <= h.opens_at and h.day_of_week = v_dow and v_time >= h.opens_at)
         or (h.closes_at <= h.opens_at and h.day_of_week = ((v_dow + 6) % 7)::smallint
             and v_time < h.closes_at)
       )
  );
end $$;

comment on function public.is_pickup_available(uuid, timestamptz) is
  'Is p_at inside one of the branch''s pickup windows (branch_pickup_hours, in the branch''s zone, overnight windows included)? True while "Set pickup hours" (settings.pickup_hours_enabled) is off, false for an unknown branch. Pickup''s windows only: is_branch_open_for(branch, ''pickup'', at) is the full rule. The twin of is_delivery_available.';

-- Exactly the delivery twins' grants, copied from their ACLs (as section 1 does for the table).
do $grants$
declare
  v_grantee text;
begin
  revoke all on function public.set_branch_pickup_hours(uuid, jsonb)
    from public, anon, authenticated, service_role;
  for v_grantee in
    select case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end
      from pg_proc p
     cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = 'public.set_branch_delivery_hours(uuid, jsonb)'::regprocedure
       and a.privilege_type = 'EXECUTE'
       and a.grantee <> p.proowner
  loop
    execute format('grant execute on function public.set_branch_pickup_hours(uuid, jsonb) to %s', v_grantee);
  end loop;

  revoke all on function public.is_pickup_available(uuid, timestamptz)
    from public, anon, authenticated, service_role;
  for v_grantee in
    select case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end
      from pg_proc p
     cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = 'public.is_delivery_available(uuid, timestamptz)'::regprocedure
       and a.privilege_type = 'EXECUTE'
       and a.grantee <> p.proowner
  loop
    execute format('grant execute on function public.is_pickup_available(uuid, timestamptz) to %s', v_grantee);
  end loop;
end $grants$;

-- ---------------------------------------------------------------------------------------------
-- 4. public.is_branch_open_for (live body; the pickup block added)
-- ---------------------------------------------------------------------------------------------

create or replace function public.is_branch_open_for(p_branch_id uuid, p_channel text, p_at timestamptz default now())
returns boolean
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_delivery_hours boolean;
  v_pickup_hours boolean;
begin
  if p_channel = 'delivery' then
    -- is_delivery_available's reading of the switch. No row (an unknown branch) leaves it null,
    -- and is_branch_open below answers false for it.
    select coalesce((b.settings->>'delivery_hours_enabled')::boolean, false)
      into v_delivery_hours
      from public.branches b
     where b.id = p_branch_id;

    if v_delivery_hours then
      -- R2: the delivery windows are delivery's own hours, so opening hours are not asked. A
      -- hidden or paused branch, or a closure, still stops it, with is_branch_open's expressions.
      return exists (select 1 from public.branches b
                      where b.id = p_branch_id
                        and b.is_active
                        and not coalesce((b.settings->>'orders_paused')::boolean, false))
         and not exists (select 1 from public.branch_closures
                          where branch_id = p_branch_id
                            and p_at between starts_at and ends_at)
         and public.is_delivery_available(p_branch_id, p_at);
    end if;
  end if;

  if p_channel = 'pickup' then
    -- is_pickup_available's reading of the switch (20261212170000): on only for a JSON true or the
    -- string "true". No row (an unknown branch) leaves it null, and is_branch_open answers false.
    select coalesce(b.settings->>'pickup_hours_enabled' = 'true', false)
      into v_pickup_hours
      from public.branches b
     where b.id = p_branch_id;

    if v_pickup_hours then
      -- The pickup windows are pickup's own hours, as delivery's are above: opening hours are not
      -- asked, and a hidden or paused branch, or a closure, still stops it. A pickup rung up at
      -- the till is not asked this question (it is asked is_branch_open by place-order and by
      -- tg_enforce_scheduled_time).
      return exists (select 1 from public.branches b
                      where b.id = p_branch_id
                        and b.is_active
                        and not coalesce((b.settings->>'orders_paused')::boolean, false))
         and not exists (select 1 from public.branch_closures
                          where branch_id = p_branch_id
                            and p_at between starts_at and ends_at)
         and public.is_pickup_available(p_branch_id, p_at);
    end if;
  end if;

  -- R1 and R3: opening hours decide.
  return public.is_branch_open(p_branch_id, p_at);
end $function$;

comment on function public.is_branch_open_for(uuid, text, timestamptz) is
  'Can an order on p_channel be placed for p_at? Delivery while "Set delivery hours" (settings.delivery_hours_enabled) is on, or pickup while "Set pickup hours" (settings.pickup_hours_enabled = ''true'') is on: the branch is active and not paused, no closure covers p_at, and p_at is inside one of that channel''s windows (is_delivery_available / is_pickup_available); opening hours do not apply. Every other case: is_branch_open(p_branch_id, p_at). An unknown branch is false. A pickup rung up at the till (counter, POS) is judged by is_branch_open instead, by its callers.';

-- create or replace kept the ACL, which is is_branch_open's (copied by 20261116100000).

-- ---------------------------------------------------------------------------------------------
-- 5. public.tg_enforce_scheduled_time (live body; a till pickup asks opening hours)
-- ---------------------------------------------------------------------------------------------

create or replace function public.tg_enforce_scheduled_time()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.scheduled_for is null then return new; end if;

  -- Opening hours; for a delivery while delivery hours are on, its delivery windows instead, and
  -- for a diner's pickup while pickup hours are on, its pickup windows (a pause or a closure still
  -- closes either). A pickup rung up at the till (counter, POS) follows opening hours whatever its
  -- pickup hours say (20261212170000); place-order asks is_branch_open for it too.
  if not (case when new.channel::text = 'pickup' and coalesce(new.source, 'web') in ('counter', 'pos')
               then public.is_branch_open(new.branch_id, new.scheduled_for)
               else public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for)
          end) then
    raise exception 'branch_closed_at_scheduled_time' using errcode = 'P0001';
  end if;

  -- Staff surfaces are exempt from the bookable-window rule ONLY. It is a self-service
  -- policy for diners; a manager taking a phone booking at the till IS the override. They
  -- are not exempt from the open check above, which place-order already enforces for them.
  -- place-order applies the same exemption; if the two diverge, a counter booking passes
  -- there and dies here as an unexplained failure.
  if coalesce(new.source, 'web') in ('counter', 'pos') then return new; end if;

  -- The booking windows are delivery's ("Limit the times customers can book a delivery",
  -- 20261212110000). A booked pickup has been judged by the open check above (opening hours, or
  -- its pickup hours while those are on). place-order skips the same check for a pickup.
  if new.channel::text = 'pickup' then return new; end if;

  if not public.is_schedule_window_open(new.branch_id, new.scheduled_for) then
    raise exception 'outside_scheduling_window' using errcode = 'P0001';
  end if;

  return new;
end $function$;

-- As 20260908101000_branch_schedule_hours left it: a trigger function no API role calls.
revoke execute on function public.tg_enforce_scheduled_time() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 6. public.storefront_status (live body; pickup_hours_on, pickup_windows, pickup_open_now added)
-- ---------------------------------------------------------------------------------------------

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
      'schedule_slot_minutes', greatest(5, coalesce((b.settings->>'schedule_slot_minutes')::int, 15))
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
                        'schedule_slot_minutes', 15));
$function$;

-- create or replace keeps the grants live has; restated as 20261116100000 last wrote them (the
-- unsigned-in diner's storefront reads it; PUBLIC has had none since 20260830094233).
grant execute on function public.storefront_status(uuid) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. public.copy_branch_setup (live body; the pickup switch and windows copied with the settings)
-- ---------------------------------------------------------------------------------------------

create or replace function public.copy_branch_setup(p_source_branch_id uuid, p_target_branch_id uuid, p_copy_menu boolean, p_copy_hours boolean, p_copy_settings boolean, p_copy_look boolean default false, p_copy_loyalty boolean default false)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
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
      display_order, layout_config, slug, station, availability_schedule, requires_age_verification
    )
    select (v_item_map ->> i.id::text)::uuid, p_target_branch_id, (v_cat_map ->> i.category_id::text)::uuid,
           i.name, i.name_translations, i.description, i.description_translations,
           i.price, i.cost, i.image_url, i.image_urls, i.is_active, i.is_recommended, i.is_new, i.available_channels,
           false, i.low_stock_threshold, i.allergens, i.dietary_tags, i.prep_time_minutes, i.calories,
           i.display_order, i.layout_config, i.slug, i.station, i.availability_schedule, i.requires_age_verification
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
      id, branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order
    )
    select (v_group_map ->> g.id::text)::uuid, p_target_branch_id, g.name, g.name_translations, g.selection_type,
           g.is_required, g.min_select, g.max_select, g.display_order
      from public.modifier_groups g
     where g.branch_id = p_source_branch_id
       and g.owner_menu_item_id is null;
    get diagnostics v_groups = row_count;

    insert into public.modifier_groups (
      id, branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
      owner_menu_item_id, source_group_id
    )
    select (v_group_map ->> g.id::text)::uuid, p_target_branch_id, g.name, g.name_translations, g.selection_type,
           g.is_required, g.min_select, g.max_select, g.display_order,
           (v_item_map ->> g.owner_menu_item_id::text)::uuid, (v_group_map ->> s.id::text)::uuid
      from public.modifier_groups g
      left join public.modifier_groups s
        on s.id = g.source_group_id and s.owner_menu_item_id is null and s.branch_id = p_source_branch_id
     where g.branch_id = p_source_branch_id
       and g.owner_menu_item_id is not null;
    get diagnostics v_own_groups = row_count;
    v_groups := v_groups + v_own_groups;

    insert into public.modifier_options (group_id, name, name_translations, price_delta, is_default, is_active, display_order)
    select (v_group_map ->> o.group_id::text)::uuid, o.name, o.name_translations, o.price_delta,
           o.is_default, o.is_active, o.display_order
      from public.modifier_options o
      join public.modifier_groups g on g.id = o.group_id
     where g.branch_id = p_source_branch_id;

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

commit;
