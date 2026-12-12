# Booked pickup — 2026-12-12 (owner request)

> **Superseded 2026-12-12 (booking windows only):** later the same day the booking windows ("Limit the times customers
> can book a delivery", `schedule_hours_enabled` + `branch_schedule_hours`) were retired. Delivery hours alone now decide
> when a delivery can be ordered, for now and booked; the switch is off on every branch and the admin no longer shows
> it. Where this doc says a booked delivery is also narrowed by the booking windows, read it as history. Booked pickup
> itself is unchanged. See [DELIVERY-HOURS-ONE-SETTING-2026-12-12.md](DELIVERY-HOURS-ONE-SETTING-2026-12-12.md).

> **See also (2026-12-12, later the same day):** a branch can now give pickup hours of its own ("Set pickup hours").
> While it does, a diner's pickup, for now and booked, follows those hours instead of opening hours; the till's pickups
> still follow opening hours. Where this doc says a booked pickup is judged by opening hours, read: unless the branch
> sets its own pickup hours. See [PICKUP-HOURS-2026-12-12.md](PICKUP-HOURS-2026-12-12.md).

> "ตอนนี้ schedule มีแค่ใน delivery ให้เราเอามาใช้กับ pickup ด้วย" — scheduling only exists for delivery; let pickup
> use it too.

Until now a pickup was always "now": the storefront never offered a time for one, and `place-order` refused a web
pickup with a `scheduled_for` (409 `pickup_is_asap_only`, docs/ASAP-AND-SCHEDULING-2026-10-25.md §1: "pickup is always
now"). That decision is reversed. A diner can now book a pickup for a later time, at the same quality as a booked
delivery: the same slot picker, the same settings, the same refusals, the same hold and release.

## The rule

| # | Order | Allowed when |
|---|-------|--------------|
| P1 | Pickup for now (ASAP) | Unchanged: the branch open now by opening hours (`is_branch_open`), orders not paused, and a payment method in the **asap** column. No merchant switch — "Accept ASAP delivery orders" (`asap_delivery_enabled`) governs delivery only. |
| P2 | Pickup booked for time T | The branch open at T by **opening hours** (`is_branch_open_for(b, 'pickup', T)` = `is_branch_open(b, T)`); "Accept scheduled orders" on (`scheduling_enabled`, missing = on); T no sooner than the minimum lead time and no further than the horizon, on the slot size; not inside a closure; orders not paused; a payment method in the **scheduled** column. **Not** the booking windows (see "Booking windows are delivery's" below). |
| P3 | Delivery, now or booked | Unchanged (docs/ASAP-AND-SCHEDULING-2026-10-25.md, docs/DELIVERY-HOURS-OUTSIDE-OPENING-2026-11-16.md). A booked delivery keeps delivery's own hours and, for a diner, the booking windows when those are on; a booked pickup reads neither. |
| P4 | Dine-in and QR table orders | Always now. **New:** a table order with a `scheduled_for` from anyone but staff is refused with 400 `scheduling_not_for_channel`. Before, it was taken and held off the kitchen board until its kitchen time while the diner sat at the table. |

**What the booked time means:** "ready for collection at". The kitchen gets the order at `scheduled_for − (Prep time +
busy mode)` through the existing hold and release (`kitchenLeadMin`, `private.release_scheduled_orders()`), exactly as a
booked delivery — so the food is ready when the diner arrives.

**One switch, decided (not reopened):** there is no separate "accept booked pickups" setting. "Accept scheduled
orders", the minimum lead, maximum days, slot size and closures govern pickup and delivery alike. Every branch that takes
booked deliveries today offers booked pickups as soon as the web app deploys (`scheduling_enabled` is on when the key is
missing, and new branches are seeded on). A per-branch opt-in would be its own migration: a
`pickup_scheduling_enabled` key in `patch_branch_settings`, `default_branch_settings`, `copy_branch_setup` and
`storefront_status`, a `place-order` check and a checkbox.

**Booking windows are delivery's (decided 2026-12-12, after the first cut):** "Limit the times
customers can book" (`settings.schedule_hours_enabled` + `branch_schedule_hours`, judged by `is_schedule_window_open`)
governs **delivery** bookings only, and is relabelled "Limit the times customers can book a delivery". A booked pickup
follows opening hours. Why: the windows were made when only a delivery could be booked (20260908101000), and the
owner's own branches use them as delivery-only times outside opening hours. Read live on 2026-12-12 (America/Chicago):
Hamburger (`44444444-…`) opens 09:00–17:00 and books 07:00–08:30 and 18:00–20:30 with the switch on; Thai Burrito opens
09:00–17:30 and has 07:00–08:00 and 18:00–19:00 saved (switch off today). The first cut applied the windows to pickup too
(they have no channel), which left Hamburger with no pickup time at all. Now:

- `tg_enforce_scheduled_time` skips `is_schedule_window_open` when `new.channel = 'pickup'`
  (migration `20261212110000_pickup_bookings_follow_opening_hours`); the open check at `scheduled_for` stays for every
  channel, and counter / POS stay exempt from the windows as before.
- `place-order` asks the windows only when `bookingWindowsApply({ channel, source })` (new in `order-timing.ts`): not
  staff, not a pickup.
- The storefront builds a pickup's slots from opening hours alone (`scheduleWindows: null`, `deliveryWindows: null`);
  a delivery's are unchanged.
- The admin's Scheduled orders card says the switch limits delivery bookings, and a day's pickup line is that day's
  opening hours.

Consequences the merchant should know (from the map's pitfalls):

- **Booking windows do not narrow pickup.** A branch whose booking windows lie outside opening hours (Hamburger, Thai
  Burrito) books deliveries in its windows and pickups across its opening hours. A merchant who wanted pickup bookings
  only at certain hours has no setting for that; "Accept scheduled orders", lead time, horizon, slot size, closures and
  pause are the levers. A booking window with no day set ("armed with none") now stops delivery bookings only.
- **The payment matrix's "scheduled" column now covers booked pickups.** `place-order` derives the mode from
  `scheduled_for`; a branch that turned cash off for booked deliveries has turned it off for booked pickups too.
- **Happy-hour prices and per-item availability** are judged when the order is placed, not at the booked time — true of
  booked deliveries already.

## Where it lives

### place-order v11.13 (`supabase/functions/place-order/`)

- `order-timing.ts` (new, pure, no imports): `timingRefusal({ channel, scheduled, staffPlaced, asapDeliveryOn })` — the
  new 400 `scheduling_not_for_channel` for a table order with a time, and v11.9's 409 `delivery_must_be_scheduled`
  (hint `invalid_channel`) unchanged. Staff are exempt. `bookingWindowsApply({ channel, source })` — whether a booked
  order is judged by the booking windows: false for counter / POS and for a pickup, true otherwise (the trigger's rule).
  Pinned by `order-timing.test.ts`.
- `index.ts`: the `pickup_is_asap_only` refusal is gone; `timingRefusal` is asked right after the caller is resolved;
  the web-only `is_schedule_window_open` call is made only when `bookingWindowsApply` says so. Nothing else changes —
  the open check, the rest of the scheduling policy, the payment-matrix mode and the hold never read the channel. See
  `CHANGELOG.md` v11.13.

### Storefront (`apps/web`)

- `src/lib/schedule-delivery.ts`: `canSchedulePickup` on the resolver's state — "Accept scheduled orders" on, not
  paused, and at least one slot left inside **opening hours** (`buildScheduleDays` with `scheduleWindows: null` and
  `deliveryWindows: null`), the same closures, lead time and horizon. Independent of delivery: a branch that does not
  deliver can take booked pickups. `canScheduleDelivery` is now built on its own whenever delivery hours or booking
  windows are on (it used to reuse the pickup answer while delivery hours were off).
- `src/lib/order-timing.ts` (new, pure): `deriveOrderTiming()` — what each way to order needs now and booked, the ASAP
  tick, the booked time sent as `scheduled_for`, the payment column and whether the When block is drawn — plus
  `slotWindowsFor()` (a pickup's slots never read delivery windows), `bookingWindowsFor()` (nor the booking windows:
  they narrow a delivery only), `timingCopy()` (pickup's own sentences: "the time you
  collect your order") and `pickupNotNowKey()` (why a pickup cannot be had for now, pointing at a pickup booking first,
  then a delivery). Pinned by `order-timing.test.ts`, including a check that every key it names exists in all four
  languages.
- `checkout/_components/checkout-view.tsx`: reads the module. Two slot lists (pickup on opening hours alone, delivery on
  its own hours narrowed by the booking windows; one list when neither delivery hours nor booking windows are on); the
  When block (ASAP box + Day/Time pickers) renders for pickup; the Pickup radio is live while a pickup can be
  had now **or** booked; changing the order type clears the time, the day and the ASAP choice, for both directions
  (pickup and delivery are booked on different hours, so a carried time would be re-pointed at a slot the diner never
  chose); validation, the stale-slot refresh, the closed guard, the reason lines and the button's disabled state are per
  channel; a pickup refused as `branch_closed` while ASAP was ticked turns the page to the pickers. The pickup ASAP box is
  drawn only while a pickup can be had now: when the shop is closed the pickers stand alone under "This restaurant is
  closed right now — you can still book a pickup for later."
- `checkout/_components/order-errors.ts`: `scheduling_not_for_channel`; a pickup's refusals are never re-worded into a
  delivery's; `branch_closed` on an ASAP pickup that can be booked says so. `pickupIsAsapOnly` stays for a stale tab
  against the old function.
- `_components/order-type-gate.tsx`, `_components/menu-view.tsx` (+ `[branch]/page.tsx`, `cart/page.tsx`,
  `checkout/page.tsx` pass `canSchedulePickup`): the Pickup tile says a pickup can be booked, and the closed banner names
  every booking on offer ("you can still book a pickup or a delivery for later").
- Order tracking: `getOrderByNumber` (`packages/database/src/queries/orders.ts`) selects `scheduled_for, held`; the page
  shows "Pickup booked for {time}" / "Delivery booked for {time}" in the branch's zone (`bookedTimeLabel()` in
  `src/lib/schedule-slots.ts`, the pickers' own words) and, while held, "The kitchen starts on it closer to that time."
- Copy in en, es, th, vi: `checkout.json` (pickup variants of the schedule errors, `schedule.nonePickup` /
  `hintPickup`, `orderType.pickupClosedCanBook` / `pickupNoPaymentCanBook`), `orderType.json` (`pickupHintCanBook`,
  `pickupHintClosedCanBook`), `storefront.json` `closed.*` (pickup and both-ways variants), `errors.json`
  (`closedAtScheduledTime` and `schedulingDisabled` no longer say "delivery"; `schedulingNotForChannel`,
  `branchClosedPickupCanBook`), `help.json` `scheduleLater`, `tracking.json` (`bookedPickup`, `bookedDelivery`,
  `bookedHeld`).

### Back office (`apps/admin`, another change in the same request)

Relabelling the Scheduled orders card and the payment matrix's "scheduled" column for pickup, a per-day "Customers
will see" pickup line, and the dashboard / kitchen "ready" timers for a booked pickup finished early (counted from the
later of ready and the booked time) are made separately in `apps/admin`. Nothing in the storefront or `place-order`
depends on them.

With the windows made delivery's, the Scheduled orders card (`scheduled-orders-card.tsx`, `delivery-hours-model.ts`,
`branchOps.json` in en, es, th, vi): the switch reads "Limit the times customers can book a delivery" and its hint says
pickup is not limited by it; a day's pickup line is `pickupBookingPreview(opening, day)` = that day's opening hours
(`effectiveBookableRanges(opening, null, day, null)`), shown on a day with no window too ("No delivery bookings this
day" above it); the `pickupOutsideOpening` warning is gone, and `outsideOpeningFix` / `armedButEmpty` say pickups are
not affected. The Delivery card's "not bookable" warning quotes the new label.

### Database

`20261212110000_pickup_bookings_follow_opening_hours`: `public.tg_enforce_scheduled_time()` re-created from its live
definition (owner postgres, SECURITY DEFINER, `search_path public, pg_temp`, EXECUTE for postgres and service_role only,
all as live) with one line added after the staff exemption: a pickup returns before `is_schedule_window_open` is asked.
The open check (`is_branch_open_for(branch, channel, scheduled_for)`, opening hours for a pickup) stays for every channel.
The table comment on `branch_schedule_hours` says the windows are never applied to a pickup. Nothing else in SQL applies
the windows to an order (read live: `default_branch_settings`, `copy_branch_setup`, `set_branch_schedule_hours` and
`branch_schedule_policy` only seed, copy, save or hand them out); the release job and `private.branch_kitchen_lead_min`
read no channel. Rolled-back checks: `supabase/tests/pickup_bookings_follow_opening_hours.sql` (21 checks; one
rolled-back dry run on live with the migration, 21 passed, nothing kept). Its section 0 supersedes the
`tg_enforce_scheduled_time` body check in `supabase/tests/delivery_hours_outside_opening.sql`, which pins the
2026-11-16 body and reports FAIL once this migration is applied.

## Deploy order

1. **Migration `20261212110000_pickup_bookings_follow_opening_hours` first.** Alone it changes nothing reachable: the
   `place-order` before v11.13 refuses every web pickup with a time before the insert, and counter / POS were never
   judged by the windows.
2. **Then `place-order` v11.13** (Management API / MCP deploys pass `order-timing.ts` with the other sibling files;
   see the CHANGELOG). Before the migration it would let a pickup outside the windows through and the trigger would
   refuse it at insert (409 `outside_scheduling_window`). The storefront before this change never sends a time with a
   pickup, so it is unaffected.
3. **Then the web app.** The new storefront against the old function would offer pickup times and every one would be
   refused with `pickup_is_asap_only`.
4. The admin's relabelled settings can go out with any of them.
