-- One setting for delivery times: the delivery booking windows are retired (owner request
-- 2026-12-12, docs/DELIVERY-HOURS-ONE-SETTING-2026-12-12.md). The owner found Branch settings' two
-- delivery-time settings "very hard and confusing" and asked for one.
--
-- WHY. Two switches decided when a delivery could be ordered:
--   (a) "Limit delivery to set hours" (the Delivery card): settings.delivery_hours_enabled +
--       branch_delivery_hours, saved by set_branch_delivery_hours. On: a delivery, for now and
--       booked, runs only inside those windows, which may lie outside opening hours
--       (is_branch_open_for, 20261116100000). Off: delivery follows opening hours (branch_hours).
--   (b) "Limit the times customers can book a delivery" (the Scheduled orders card):
--       settings.schedule_hours_enabled + branch_schedule_hours, saved by set_branch_schedule_hours,
--       judged by is_schedule_window_open. A booked delivery had to be inside (a) AND (b): (b) only
--       ever narrowed. The owner set a booking window from 06:00 and customers were offered 07:00,
--       because (a) started at 07:00, and neither card said which one won.
--
-- THE RULE (decided 2026-12-12): one setting. Delivery hours, (a), alone decide when a delivery can
-- be ordered, for now and booked. The booking windows, (b), are retired from the product: the admin
-- no longer shows them, and every branch's switch is off. Pickup, for now and booked, follows opening
-- hours, as since 20261212110000. "Accept ASAP delivery orders", "Accept scheduled orders", the
-- earliest and furthest booking, the slot size, closures and the pause are unchanged.
--
-- 1. settings.schedule_hours_enabled becomes false on every branch that has the key with any value
--    but JSON false: JSON true (as the admin wrote it), the string "true" (which SQL's ::boolean
--    reads as on and the storefront's `=== true` as off), or anything else. Matched on the JSON
--    value, never cast, so no stray value can make the update throw. A branch with no key keeps
--    none: a missing key reads as off everywhere. Idempotent: a second run matches nothing.
--    Every reader skips the windows on false:
--      is_schedule_window_open    returns true at once ("feature off => opening hours alone decide",
--                                 20260908101000, unchanged since), so
--      tg_enforce_scheduled_time  never raises outside_scheduling_window (its body as 20261212110000
--                                 left it: after the open check, staff and pickup return, everything
--                                 else asks is_schedule_window_open), and
--      place-order                (v11.13: bookingWindowsApply, then the is_schedule_window_open RPC)
--                                 never answers 409 outside_scheduling_window;
--      branch_schedule_policy     answers schedule_hours_enabled false, and the storefront
--                                 (apps/web schedule-delivery.ts and checkout-view.tsx read
--                                 `=== true`) builds delivery slots with no booking windows: delivery
--                                 hours alone (buildScheduleDays in apps/web schedule-slots.ts, then
--                                 effectiveBookableRanges in packages/shared with bookable null);
--      storefront_status          does not read the key at all (scheduling_enabled and the lead,
--                                 horizon and slot numbers only), so nothing changes there.
--
-- 2. The comment on branch_schedule_hours says the table is retired. It keeps the phrase
--    "Never applied to a booked pickup", which supabase/tests/pickup_bookings_follow_opening_hours.sql
--    matches, so that suite still passes.
--
-- WHAT THE UPDATE FIRES (every trigger on public.branches in supabase/migrations, read 2026-12-12).
-- It sets settings only, so the column-scoped triggers (update of is_active, timezone,
-- brand_id / restaurant_id, slug, public_slug) do not fire. The BEFORE UPDATE triggers that fire on
-- any column return at once for a write with no auth.uid(), which a migration is:
-- branches_settings_key_rules (private.tg_branches_settings_key_rules) and
-- private.guard_branch_privileged_columns; branches_guard_identity_columns finds the logo and icon
-- columns unchanged and returns. Nothing validates the key schedule_hours_enabled on any path (the
-- key rules check orders_paused and busy_extra_prep_min only). The AFTER trigger
-- trg_bump_storefront_version (settings is in its column list) bumps storefront_versions for each
-- branch updated, so its open storefronts refetch once: expected and harmless.
--
-- LEFT AS THEY ARE, on purpose:
--   * branch_schedule_hours and every row in it (no drop, no delete), for history and for rollback.
--   * set_branch_schedule_hours, is_schedule_window_open, branch_schedule_policy,
--     tg_enforce_scheduled_time, place-order, the storefront (apps/web) and packages/shared still
--     honour the switch. With it false everywhere they narrow nothing, and nothing but the database
--     changes, so no function or web deploy is needed. Removing that handling is a later, optional
--     step.
--   * copy_branch_setup still copies schedule_hours_enabled and the windows. Every source is now
--     false or has no key, so a copy carries false or leaves the target's own, which is false.
--   * private.default_branch_settings already seeds false for a new branch.
--   * patch_branch_settings still accepts the key. The admin's Scheduled orders card, which no longer
--     shows the windows, writes false on every save.
--
-- WHO SEES A CHANGE: no customer. Read on live on 2026-12-12, before the decision: the only branch
-- with the switch on is the demo branch Hamburger (44444444-4444-4444-4444-444444444444). Its
-- booking windows cover its delivery hours on every day and its ASAP delivery is off, so the times
-- it offers were already its delivery hours, and stay so. Every other branch has the switch off or
-- no key (Thai Burrito and Food Thai Thai keep their saved windows, switched off as they were).
--
-- DEPLOY. This migration and the admin change (one "Delivery hours" card, no windows on the
-- Scheduled orders card), in either order. An admin tab opened before the admin deploy can still
-- save the old Scheduled orders card with the switch on; run this file again after the admin is out
-- if that may have happened (it is idempotent).
--
-- CHECK after applying (read only; expect no rows):
--   select id, name from public.branches where settings->>'schedule_hours_enabled' = 'true';
--
-- ROLLBACK. The windows were never touched, so setting the flag back brings them back at once:
--   update public.branches
--      set settings = settings || jsonb_build_object('schedule_hours_enabled', true)
--    where id = '44444444-4444-4444-4444-444444444444';
-- (and the table comment from 20261212110000, if wanted). The admin before this change is needed
-- to see or edit the windows again.

begin;

-- Section 1.
update public.branches b
   set settings = b.settings || jsonb_build_object('schedule_hours_enabled', false)
 where jsonb_typeof(b.settings) = 'object'
   and b.settings ? 'schedule_hours_enabled'
   and (b.settings -> 'schedule_hours_enabled') is distinct from 'false'::jsonb;

-- Section 2.
comment on table public.branch_schedule_hours is
  'RETIRED 2026-12-12 (20261212150000_retire_delivery_booking_windows, docs/DELIVERY-HOURS-ONE-SETTING-2026-12-12.md); kept for history and rollback. Nothing in the product turns branches.settings.schedule_hours_enabled on any more, and that migration set it false on every branch, so these rows narrow nothing. Delivery hours alone decide when a delivery can be ordered or booked: branch_hours, or branch_delivery_hours while settings.delivery_hours_enabled is true (is_branch_open_for). Was: per-weekday windows a diner could SCHEDULE a delivery inside, narrowing the delivery hours, read by is_schedule_window_open only while schedule_hours_enabled is true. Never applied to a booked pickup, which opening hours decide (tg_enforce_scheduled_time, 20261212110000).';

commit;
