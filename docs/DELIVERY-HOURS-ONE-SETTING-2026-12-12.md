# Delivery hours: one setting — 2026-12-12 (owner request)

> "คือตอนนี้มันมีทั้งการ์ดช่วงเวลาจอง และการ์ด Limit delivery to set hours ซึ่งมันสามารถทำรวมเป็นตัวเดียวกัน หมวดหมู่เดียวกัน
> เพื่อให้ตั้งค่าง่ายๆได้ไหม แบบนี้มันยากและสับสนมาก" — there is a booking-windows card and a "Limit delivery to set hours"
> card; can they be one setting in one place, so it is easy to set? As it is, it is very hard and confusing.

**See also:** docs/PICKUP-HOURS-2026-12-12.md (later the same day). Pickup now has hours of its own too ("Pickup
hours": "Same as opening hours" or "Set pickup hours", the same model as Delivery hours, in the card right under
Opening hours). Where this doc says pickup always follows opening hours, read: unless the branch sets its own pickup
hours. The till's pickups still follow opening hours.

## The confusion

Branch settings had two settings for when a delivery can be ordered, on two cards far apart:

| | Setting | Where it was | Stored as | What it did |
|---|---|---|---|---|
| (a) | **Limit delivery to set hours** ("จำกัดการจัดส่งตามช่วงเวลา") | The second "Delivery" card, under "Who delivers?" | `settings.delivery_hours_enabled` + table `branch_delivery_hours`, saved by `set_branch_delivery_hours` | On: delivery, for now **and** booked, runs only inside these windows, which may lie before opening or after closing (`is_branch_open_for`, docs/DELIVERY-HOURS-OUTSIDE-OPENING-2026-11-16.md). Off: delivery follows opening hours. |
| (b) | **Limit the times customers can book a delivery** ("จำกัดเวลาที่ลูกค้าจองจัดส่งได้") | Scheduled orders card | `settings.schedule_hours_enabled` + table `branch_schedule_hours`, saved by `set_branch_schedule_hours`, judged by `is_schedule_window_open` | A **booked** delivery also had to be inside these windows. Booked delivery = (b) **intersected with** (a): (b) could only narrow, never widen. |

What the owner hit: he set a booking window starting at **06:00**, and customers were offered **07:00**, because the delivery
hours (a) started at 07:00. Neither switch said that the other one also applied; only the Scheduled orders card's
"Customers will see" line and a warning on the Delivery card showed the result, each on a different card from the
setting that caused it. Pickup was never part of it: since 2026-12-12 a pickup, for now and booked, follows opening
hours (docs/PICKUP-SCHEDULING-2026-12-12.md).

## The decision (made, not reopened)

**One setting.** The delivery hours, (a), alone decide when a delivery can be ordered, **for now and booked**. The
booking windows, (b), are retired from the product: the admin no longer shows them, and every branch's switch is off.

The model a merchant now reads top to bottom:

1. **Opening hours** — when the shop is open. Pickup (for now and booked) always follows them, and delivery does too
   unless the branch sets its own delivery hours.
2. **Holiday hours / Closures** — stop pickup and delivery alike. So does "Pause new orders".
3. **Delivery hours** — "Same as opening hours", or "Set delivery hours": the branch's own windows (they may start
   before opening or end after closing). Stored exactly as before: `delivery_hours_enabled` + `branch_delivery_hours`.
   They apply to a delivery for now and a booked one alike.
4. **Scheduled orders** — "Accept ASAP delivery orders", "Accept scheduled orders", earliest booking, furthest booking,
   time slot size. Switches and numbers only; no hours.
5. **Who delivers** — FavorGo drivers or the shop's own staff.

| Order | Allowed when (unchanged apart from the booking windows) |
|---|---|
| Pickup, for now | Open now by opening hours; not inside a closure; not paused. |
| Pickup, booked for T | Open at T by opening hours; "Accept scheduled orders" on; lead time, horizon, slot size; not inside a closure; not paused. |
| Delivery, for now | Delivery on at the branch; inside delivery hours now; "Accept ASAP delivery orders" on; not inside a closure; not paused. |
| Delivery, booked for T | Delivery on at the branch; inside delivery hours at T; "Accept scheduled orders" on; lead time, horizon, slot size; not inside a closure; not paused. **No booking windows.** |

The 06:00 case now: the merchant chooses "Set delivery hours" on the **Delivery hours** card and starts them at 06:00,
in one place, and that is what customers are offered.

## Branch settings, before and after

Opening hours and Closures sit outside the locked fieldset (a manager may edit them); everything from Delivery hours
down needs `branch.settings`, as before.

| # | Before | After |
|---|---|---|
| 1 | Opening hours | Opening hours — unchanged, except its subtitle says it sets pickup and, unless Delivery hours says otherwise, delivery |
| 2 | Holiday hours / Closures | Holiday hours / Closures — unchanged |
| 3 | Scheduled orders — ASAP, accept, lead / horizon / slot, **and the booking windows** | **Delivery hours** (new card) — the hours half of the old second "Delivery" card, moved up next to opening hours |
| 4 | Delivery switch ("Delivery at this branch") | Scheduled orders — the booking-window section removed |
| 5 | Delivery settings (fees, radius, prep time, dispatch, pay, availability) | Delivery switch — unchanged |
| 6 | "Delivery" — Who delivers? **and** Limit delivery to set hours | Delivery settings — unchanged |
| 7 | Card payments, Payment methods, Service fee, Tips, Storefront layout | **Who delivers** (new card) — the `delivery_mode` half of the old card, at that card's old place |
| 8 | | Card payments, Payment methods, Service fee, Tips, Storefront layout — unchanged |

The admin half (`apps/admin/src/app/b/[branchId]/branch/_components/branch-settings.tsx`, the split of
`delivery-hours-card.tsx` into the hours card and a "Who delivers" card, `scheduled-orders-card.tsx`, and
`branchOps.json` / `branch.json` in en, es, th, vi) is made in the same request by its own change. The Scheduled orders card writes `schedule_hours_enabled: false` on every save,
so a branch saved from the new admin can never be left with the windows on.

## Data check

Read on live on 2026-12-12, before the decision (this change ran no query of its own):

- The **only** branch with `schedule_hours_enabled` on is the demo branch **Hamburger**
  (`44444444-4444-4444-4444-444444444444`, America/Chicago). Its booking windows **cover its delivery hours on every
  day**, so the intersection was already the delivery hours, and its **ASAP delivery is off**, so there is no ASAP case
  either. Turning the switch off changes no time any customer is offered.
- Every other branch has the switch off or no key. Thai Burrito (07:00–08:00 and 18:00–19:00) and Food Thai Thai
  (17:00–18:00) keep the windows they saved, switched off as they already were (docs/PICKUP-SCHEDULING-2026-12-12.md).

## The database: `20261212150000_retire_delivery_booking_windows`

- Sets `settings.schedule_hours_enabled` to JSON `false` on every branch that has the key with any value other than
  JSON `false` (JSON `true`, the string `"true"`, anything else); matched on the JSON value, never cast. A branch with
  no key keeps none. Idempotent.
- Re-comments `branch_schedule_hours` as retired, kept for history and rollback. The comment keeps the phrase "Never
  applied to a booked pickup", which `supabase/tests/pickup_bookings_follow_opening_hours.sql` matches.
- Triggers it fires: only `trg_bump_storefront_version` does any work (settings is in its column list), so each updated
  branch's storefront refetches once. The column-scoped triggers on `branches` do not fire for a settings-only update,
  and the BEFORE UPDATE guards (`branches_settings_key_rules`, `guard_branch_privileged_columns`,
  `branches_guard_identity_columns`) return at once for a write with no `auth.uid()`. Nothing validates the key.

Check after applying (read only; expect no rows):

```sql
select id, name from public.branches where settings->>'schedule_hours_enabled' = 'true';
```

## What stays in the server, and why

Nothing outside the database changes. Every reader already treats the switch off as "no booking windows":

| Reader | With `schedule_hours_enabled` false |
|---|---|
| `public.is_schedule_window_open` | Returns true at once ("feature off", 20260908101000). |
| `public.tg_enforce_scheduled_time` (BEFORE INSERT on orders) | Asks `is_schedule_window_open`, gets true, never raises `outside_scheduling_window`. The open check at `scheduled_for` stays. |
| `place-order` v11.13 (`bookingWindowsApply`, then the `is_schedule_window_open` RPC) | Gets true, never answers 409 `outside_scheduling_window`. |
| `public.branch_schedule_policy` → `apps/web` (`schedule-delivery.ts`, `checkout-view.tsx`, `order-timing.ts`) | Answers `schedule_hours_enabled: false`; the storefront passes `scheduleWindows: null`, so delivery slots are the delivery hours alone (`buildScheduleDays` in `apps/web/src/lib/schedule-slots.ts`, `effectiveBookableRanges` in `packages/shared/src/utils/schedule-windows.ts`). |
| `public.storefront_status` | Never read the key. |
| `public.copy_branch_setup` | Still copies the key and the windows; every source is now false or keyless, so the copy is off. |
| `private.default_branch_settings` | Already seeds false. |

Why leave it: no `place-order` or web deploy is needed, so the change is one migration plus the admin screen, and the
rollback is one flag. The table `branch_schedule_hours`, its rows and the RPCs (`set_branch_schedule_hours`,
`is_schedule_window_open`, `branch_schedule_policy`) are kept, not dropped.

## Deploy

The migration and the admin change, in either order; neither depends on the other, and no customer sees a difference
either way. An admin tab opened before the admin deploy can still save the old Scheduled orders card with the switch on,
so run the migration again after the admin is out if that may have happened (it is idempotent), then run the check above.

## Rollback

The windows were never touched. To bring them back for Hamburger:

```sql
update public.branches
   set settings = settings || jsonb_build_object('schedule_hours_enabled', true)
 where id = '44444444-4444-4444-4444-444444444444';
```

The server applies them again at once. Seeing or editing them again needs the admin from before this change (the new
admin writes false on the next Scheduled orders save).

## Follow-up (optional, later)

Remove the `schedule_hours_enabled` handling once nobody needs the rollback, clients first, then SQL:

1. `apps/web`: `bookingWindowsFor`, the `branch_schedule_policy` windows in `schedule-delivery.ts` and
   `checkout-view.tsx`, the `scheduleWindows` input of `buildScheduleDays` (`schedule-slots.ts`); `packages/shared`:
   the `bookable` argument of `effectiveBookableRanges` (`schedule-windows.ts`).
2. `place-order`: `bookingWindowsApply` and the `is_schedule_window_open` call, and the `outside_scheduling_window` error.
3. SQL: the window check in `tg_enforce_scheduled_time`, the copy in `copy_branch_setup`, the key in
   `default_branch_settings`; then drop `set_branch_schedule_hours`, `is_schedule_window_open`, `branch_schedule_policy`'s
   window fields and the table.

Until then the flag stays false everywhere.

## Superseded

The booking-window passages of these docs describe the model before this change; each now has a dated note at the top
pointing here: docs/PICKUP-SCHEDULING-2026-12-12.md, docs/DELIVERY-HOURS-OUTSIDE-OPENING-2026-11-16.md,
docs/ASAP-AND-SCHEDULING-2026-10-25.md. The merchant guide (docs/ADMIN-GUIDE-TH.md §7) is rewritten for the new model.
