-- Booked pickups follow opening hours, not the booking windows (decided for the owner on 2026-12-12,
-- docs/PICKUP-SCHEDULING-2026-12-12.md). A pickup can be booked for later since place-order v11.13
-- and the storefront of the same day; this is the database half of which hours it is booked on.
--
-- WHY. "Limit the times customers can book" (settings.schedule_hours_enabled + branch_schedule_hours,
-- judged by public.is_schedule_window_open) was made on 2026-09-08 (20260908101000), when only a
-- delivery could be booked, and the owner's own branches use it that way: as DELIVERY booking times,
-- outside opening hours. Read live on 2026-12-12 (America/Chicago):
--   Hamburger (44444444-...)  open 09:00-17:00, booking windows ON 07:00-08:30 and 18:00-20:30
--                             every day, delivery hours on with the same windows;
--   Thai Burrito              open 09:00-17:30, 07:00-08:00 and 18:00-19:00 saved (switch off
--                             today), delivery hours on;
--   Food Thai Thai            open 10:00-21:00, 17:00-18:00 saved (switch off).
-- A booked pickup is collected while the shop is open (is_branch_open_for(b, 'pickup', t) is
-- is_branch_open(b, t): opening hours, closures, pause). The windows have no channel, so applied to
-- a pickup too they left Hamburger with no pickup time at all, and would do the same to Thai Burrito
-- the day it switches them back on.
--
-- THE RULE (decided 2026-12-12):
--   R1  A diner's (web) booked PICKUP: the open check at scheduled_for, nothing else here. The
--       booking windows are not asked. "Accept scheduled orders", the earliest and furthest booking
--       and the slot size are place-order's and the storefront's and apply to it as to a delivery.
--   R2  A diner's booked DELIVERY (and any other channel but pickup): unchanged. The open check at
--       scheduled_for (its delivery hours while those are on, else opening hours) and, while the
--       windows are on, inside one of them (409 outside_scheduling_window).
--   R3  Counter and POS (staff): unchanged. The open check, never the windows.
--   R4  An order with no scheduled_for: unchanged, not judged here.
-- place-order v11.13 applies the same rule before the insert (bookingWindowsApply in
-- supabase/functions/place-order/order-timing.ts); the storefront builds a pickup's slots from
-- opening hours alone and a delivery's as before; the admin's Scheduled orders card labels the
-- windows "Limit the times customers can book a delivery".
--
-- 1. public.tg_enforce_scheduled_time() is re-created from its live definition (pg_get_functiondef,
--    2026-12-12: as 20261116100000 left it) with one change: after the staff exemption, a pickup
--    returns before is_schedule_window_open is asked. The open check, the error codes and the staff
--    exemption are as live. Owner postgres, SECURITY DEFINER, search_path public, pg_temp, as live;
--    create or replace keeps the ACL, which is live's (EXECUTE for postgres and service_role only),
--    and the revoke below is the one 20260908101000 and 20261116100000 state.
--
-- 2. LEFT AS THEY ARE. tg_enforce_scheduled_time is the only function that applies the windows to an
--    order (read live on 2026-12-12: the others that name them, default_branch_settings,
--    copy_branch_setup, set_branch_schedule_hours and branch_schedule_policy, seed, copy, save or
--    hand them to the storefront, which now reads them for deliveries only).
--    is_schedule_window_open still answers "is p_at inside a booking window" with no channel; whom it
--    applies to is its callers' to decide. is_branch_open_for, is_branch_open, tg_enforce_delivery_hours
--    and release_scheduled_orders are untouched. No settings key is added: one switch, now
--    described as delivery's.
--
-- 3. The table's comment says the windows are never applied to a pickup.
--
-- No row is written. What changes for whom at deploy: only booked web pickups, which the place-order
-- before v11.13 refuses before the insert (pickup_is_asap_only), so nothing reachable changes until
-- v11.13 is out. Read live on 2026-12-12: the 3 pickups on record with a scheduled_for are web
-- orders of 2026-08-10, 08-16 and 09-15 (before pickup_is_asap_only), none of them held; a BEFORE
-- INSERT trigger never judges them again.
--
-- Deploy: this migration FIRST, then place-order v11.13, then web. place-order v11.13 before the
-- migration lets a pickup outside the windows through and this trigger refuses it at insert (409
-- outside_scheduling_window), and only the new storefront sends one.
--
-- Rolled-back checks: supabase/tests/pickup_bookings_follow_opening_hours.sql. Its section 0 pins
-- this body against the live one; supabase/tests/delivery_hours_outside_opening.sql pins the
-- 2026-11-16 body, so its "tg_enforce_scheduled_time: the live body with one change" check reports
-- FAIL once this is applied (its order checks still pass).

begin;

-- tg_enforce_scheduled_time as live, with the windows skipped for a pickup (section 1).
create or replace function public.tg_enforce_scheduled_time()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.scheduled_for is null then return new; end if;

  -- Opening hours; for a delivery while delivery hours are on, its delivery windows instead (a
  -- pause or a closure still closes it).
  if not public.is_branch_open_for(new.branch_id, new.channel::text, new.scheduled_for) then
    raise exception 'branch_closed_at_scheduled_time' using errcode = 'P0001';
  end if;

  -- Staff surfaces are exempt from the bookable-window rule ONLY. It is a self-service
  -- policy for diners; a manager taking a phone booking at the till IS the override. They
  -- are not exempt from the open check above, which place-order already enforces for them.
  -- place-order applies the same exemption; if the two diverge, a counter booking passes
  -- there and dies here as an unexplained failure.
  if coalesce(new.source, 'web') in ('counter', 'pos') then return new; end if;

  -- The booking windows are delivery's ("Limit the times customers can book a delivery",
  -- 20261212110000). A booked pickup is collected while the shop is open, and the open check above
  -- has judged it by opening hours. place-order skips the same check for a pickup.
  if new.channel::text = 'pickup' then return new; end if;

  if not public.is_schedule_window_open(new.branch_id, new.scheduled_for) then
    raise exception 'outside_scheduling_window' using errcode = 'P0001';
  end if;

  return new;
end $function$;

-- As 20260908101000_branch_schedule_hours left it: a trigger function no API role calls.
revoke execute on function public.tg_enforce_scheduled_time() from public, anon, authenticated;

-- Section 3.
comment on table public.branch_schedule_hours is
  'Per-weekday windows a diner may SCHEDULE a delivery inside ("Limit the times customers can book a delivery"). Narrows the branch''s delivery hours (branch_hours, or branch_delivery_hours on their own while settings.delivery_hours_enabled is true: is_branch_open_for), never extends them. Never applied to a booked pickup, which opening hours decide (tg_enforce_scheduled_time, 20261212110000). Inert unless branches.settings.schedule_hours_enabled is true.';

commit;
