# Pickup hours — 2026-12-12 (owner request)

> "ในเรื่องของการ set เวลาของ pick up มันควรอยู่ในหัวข้อของ opening hour แบบเซ็ทค่าแยกได้เหมือน Delivery hours อะ" —
> pickup times should be set under Opening hours, separately, the way Delivery hours are.

## Before

Opening hours decided pickup, for now and booked (`is_branch_open_for(branch, 'pickup', t)` was `is_branch_open(branch,
t)`). Delivery has had hours of its own since 2026-11-16 ("Set delivery hours", docs/DELIVERY-HOURS-OUTSIDE-OPENING-2026-11-16.md,
and one setting since docs/DELIVERY-HOURS-ONE-SETTING-2026-12-12.md), which may lie before opening or after closing.
Pickup had nothing like it: a shop open 09:00–21:00 that hands out pickups only 11:00–14:00, or from 08:00 before it
opens, could not say so.

## The decision (made, not reopened)

**Pickup mirrors delivery.** Under Opening hours, a **Pickup hours** card offers "Same as opening hours" (the default) or
"Set pickup hours": per-weekday windows, which may start before opening or end after closing. Stored like delivery's:
the switch `settings.pickup_hours_enabled` and the table `branch_pickup_hours`, saved by `set_branch_pickup_hours`.

The switch is on only when `settings->>'pickup_hours_enabled' = 'true'` (a JSON `true` or the string `"true"`); anything
else, or no key, is off. It is read that way, never cast, in SQL, in `place-order` (`closed-refusal.ts`) and in the apps.
No branch has the key, so **nothing changes for anyone until a merchant chooses "Set pickup hours"**.

| Order | Allowed when |
|---|---|
| A diner's pickup (web), pickup hours **on**, for now or booked for T | Branch active; not paused; no closure at T; T inside a pickup window (in the branch's zone, overnight windows included). **Opening hours are not asked.** Booked: also "Accept scheduled orders", lead time, horizon, slot size, as before. |
| A diner's pickup, pickup hours **off** | Opening hours, exactly as before. |
| A pickup rung up at the till (counter, POS) | **Opening hours, whatever the pickup hours say.** |
| Delivery, dine-in, QR | Unchanged. Pickup hours say nothing about them. |

A closure or "Pause new orders" stops pickup whatever its hours say, as it stops delivery. A day with no pickup window
takes no pickup while the switch is on (fail-closed, like delivery hours; unlike opening hours, where no rows at all
means "always open"). The retired booking windows are still never asked of a pickup.

### Why the till keeps opening hours

The counter sends a takeaway as channel `pickup` with source `counter`. Judged by the pickup windows, a shop open at
noon whose diners may collect only 08:00–09:00 and 18:00–19:00 would refuse its own cashier at noon with the customer
standing at the counter. Pickup hours are the diner's ordering times; the till is the shop itself, open when the shop
is open. Dine-in and QR were never affected (they follow opening hours), and a till **delivery** still meets delivery
hours, as since 2026-11-16.

A caller only gets the till's rule by sending `source: 'counter'` or `'pos'`, and `place-order` refuses such a caller
with 403 `not_staff_at_branch` unless they may ring up at that branch, right after the open check. Claiming the till
gains a diner nothing.

## The database: `20261212170000_pickup_hours`

New objects and grants:

| Object | What | Grants |
|---|---|---|
| table `public.branch_pickup_hours` | `branch_delivery_hours`' columns (`id`, `branch_id` → branches on delete cascade, `day_of_week` 0–6, `opens_at`, `closes_at`, `created_at`), index `branch_pickup_hours_branch_day_idx (branch_id, day_of_week)`, RLS on | Policies: `branch_pickup_hours_public_read` (select, anon + authenticated, `true`); `branch_pickup_hours_manage` (all, authenticated, `private.staff_has_capability(branch_id, 'branch.settings')`). Table privileges copied from `branch_delivery_hours`' ACL. Trigger `trg_bump_storefront_version` (after insert/update/delete, each row). |
| `public.set_branch_pickup_hours(p_branch_id uuid, p_windows jsonb) returns void` | `set_branch_delivery_hours`, table renamed: replaces the week in one transaction; P0001 `forbidden` without `branch.settings` | SECURITY DEFINER. EXECUTE copied from `set_branch_delivery_hours`: authenticated and service_role; not PUBLIC, not anon. |
| `public.is_pickup_available(p_branch_id uuid, p_at timestamptz default now()) returns boolean` | `is_delivery_available`, table renamed, switch read as `= 'true'`: unknown branch false, switch off true, on = inside a window | STABLE SECURITY DEFINER. EXECUTE copied from `is_delivery_available` (anon included). |

Re-created from their live bodies (ACLs kept or restated as before):

| Object | Change | Grants |
|---|---|---|
| `public.is_branch_open_for(uuid, text, timestamptz)` | A pickup block beside the delivery one: for `'pickup'` while the switch is on, active ∧ not paused ∧ no closure ∧ `is_pickup_available`. Otherwise `is_branch_open`, as before. | Unchanged (`create or replace` keeps them: is_branch_open's). |
| `public.tg_enforce_scheduled_time()` (BEFORE INSERT on orders, booked orders only) | A booked pickup from the till (`source` counter/pos) asks `is_branch_open(branch, scheduled_for)`; everything else `is_branch_open_for` as before. | Revoked from PUBLIC, anon, authenticated (as 20260908101000). |
| `public.storefront_status(uuid)` | Three keys, in the answer and the unknown-branch fallback: `pickup_hours_on` (the switch), `pickup_windows` (`delivery_windows`' shape: `[{day_of_week, opens_at 'HH24:MI', closes_at 'HH24:MI'}]`, listed while off too, `[]` when none), `pickup_open_now` (`is_branch_open_for(branch, 'pickup', now())`; no entitlement, pickup is not a sold feature). 19 keys now. | anon, authenticated, service_role. |
| `public.copy_branch_setup(uuid, uuid, bool ×5)` | With settings ticked: `pickup_hours_enabled` copied as an explicit boolean (a source without it is copied as `false`), and the target's pickup windows replaced by the source's. Answer keys unchanged. | Revoked from PUBLIC, anon; authenticated, service_role. |

Left as they are: `is_branch_open`, `is_delivery_available`, `tg_enforce_delivery_hours`, `set_branch_delivery_hours`,
`is_schedule_window_open`, `branch_schedule_policy`, `release_scheduled_orders`, `private.bump_storefront_version` (it
reads `branch_id` of any table it does not name), `patch_branch_settings` (takes the key like any `branch.settings` key;
`tg_branches_settings_key_rules` checks only the kitchen's keys), `private.default_branch_settings` (no seed: missing is
off, as for `delivery_hours_enabled`).

### No insert-time pickup trigger (on purpose)

Delivery has `tg_enforce_delivery_hours`, which re-judges every delivery insert. Pickup gets no twin:

- A **booked** pickup is judged at insert already: `tg_enforce_scheduled_time` asks `is_branch_open_for(branch,
  'pickup', scheduled_for)`, which is the pickup-hours rule while the switch is on.
- An **ASAP** pickup is judged by `place-order`, the only writer of orders (the public insert policy was dropped in
  20260908110000). Since v11.11 it asks the same of an ASAP delivery, so delivery's trigger no longer protects any
  insert `place-order` does not check; the rule for this change was to add the twin only if it would.
- 20260908101000 scoped the scheduled-time gate to booked orders on purpose (re-judging `now()` at insert could refuse
  at the closing minute), and a pickup gate would also need the till's exemption, which delivery's has not.

### Copying settings between branches

`copy_branch_setup` (the admin's "Copy from another branch", settings ticked) copies the switch and the windows
together. The switch is written as an explicit `true`/`false`: merged as it stood, a target with pickup hours on would
keep them on while its windows were replaced by a source's none, and take no pickup all week. (Delivery's copy has that
gap for `delivery_hours_enabled` when the source has no key; it is not changed here.)

## `place-order` v11.14

- The open check asks `is_branch_open` of a till pickup and `is_branch_open_for` of everything else (`openCheckRpc`).
- A refusal of a **diner's** pickup at a branch whose pickup hours are on and which is otherwise taking orders answers
  409 `pickup_not_available_at_that_time` (new), ASAP or booked. Everything else keeps `branch_closed` /
  `branch_closed_at_scheduled_time`; a paused or closed branch is closed for every channel; a till pickup's refusal is
  "closed" (it was asked opening hours).
- The rule lives in `supabase/functions/place-order/closed-refusal.ts` (`openCheckRpc`, `tillPickup`,
  `pickupHoursEnabled`, `closedRefusalCode` now taking `source`), pinned by `closed-refusal.test.ts`. No new file to
  pass in a Management API / MCP deploy. Details: `supabase/functions/place-order/CHANGELOG.md`.

## The apps (same request, their own changes)

- **Admin** — the Pickup hours card under Opening hours, before Delivery hours (one shared channel-hours card, saving
  through `patch_branch_settings` and `set_branch_pickup_hours`). It sits in the locked fieldset: it needs
  `branch.settings` (owner, admin), while a manager may edit Opening hours and Closures, which sit outside it.
- **Storefront** — reads `pickup_hours_on`, `pickup_windows`, `pickup_open_now` (treating missing keys as off, so it
  works against a database without them), offers pickup times from the windows while on, and explains
  `pickup_not_available_at_that_time`.
- **Counter / POS, dine-in / QR** — unchanged: opening hours.

## Deploy order

1. **Migration** `20261212170000_pickup_hours`. Alone it changes nothing anyone can reach: no branch has the switch, and
   for every other branch `is_branch_open_for(…, 'pickup', …)` and `is_branch_open` answer alike.
2. **`place-order` v11.14.** Safe in either order with the migration (it asks `is_branch_open`, which exists, and no
   branch has the switch).
3. **Web app.**
4. **Admin LAST** — it is what lets an owner switch pickup hours on. Switched on while v11.13 is still out, the till's
   pickups would be judged by the pickup windows (v11.13 asks `is_branch_open_for` of every source) and diners would be
   told "closed" instead of the pickup-hours sentence.

Check after the migration (read only):

```sql
select count(*) from public.branch_pickup_hours;                                -- 0
select count(*) from public.branches where settings ? 'pickup_hours_enabled';   -- 0
select public.storefront_status(id) ->> 'pickup_open_now', public.is_branch_open(id)
  from public.branches where is_active limit 5;                                 -- equal pairs
```

## Rollback

Turn the switch off everywhere first; pickup follows opening hours again at once, and the saved windows stay, inert:

```sql
update public.branches set settings = settings - 'pickup_hours_enabled'
 where settings ? 'pickup_hours_enabled';
```

With the switch off, every re-created function answers what it answered before, so the rest can stay. To remove it all,
see the ROLLBACK paragraph of the migration's header (re-run the previous bodies, then drop the two functions and the
table, in that order). `place-order` v11.14 keeps working after a rollback.

## Tests

- `supabase/tests/pickup_hours.sql` — rolled back, small (two users, one restaurant, two branches). Section 0 pins the
  table and both new functions against their delivery twins (columns, constraints, indexes, policies, grants, trigger,
  owner, settings, EXECUTE), the two new bodies, and every re-created body against the one before it with the pickup
  parts taken out. Then: switch off = opening hours, on = windows only (before opening, after closing, overnight; only
  JSON `true` or `"true"` counts), the same answers as `is_delivery_available` on the same windows, closure / pause /
  hidden / empty week, delivery, dine-in and QR unchanged, the owner's switch via `patch_branch_settings`,
  `storefront_status`' new keys, orders through the BEFORE INSERT gates (diner vs till, ASAP not judged there),
  `set_branch_pickup_hours` and the table answering as their delivery twins, and `copy_branch_setup`. Run it on a local
  stack, not on live.
- `supabase/functions/place-order/closed-refusal.test.ts` (`deno test`, with an isolated config: see the memory note on
  `deno check`).
- Older suites that pinned what the migration changes were updated with it and pass before and after it is applied:
  `pickup_bookings_follow_opening_hours.sql` section 0 (`tg_enforce_scheduled_time`'s body and `is_branch_open_for`'s
  md5, compared with the pickup changes put back), `delivery_hours_outside_opening.sql` section 0 (`storefront_status`'
  and `tg_enforce_scheduled_time`'s bodies, likewise) and section 4 (the storefront keys, now 19),
  `stripe_connect_payments.sql` section 1 (the same 19 keys).

## Related

docs/DELIVERY-HOURS-ONE-SETTING-2026-12-12.md · docs/DELIVERY-HOURS-OUTSIDE-OPENING-2026-11-16.md ·
docs/PICKUP-SCHEDULING-2026-12-12.md · docs/ADMIN-GUIDE-TH.md §7 ("เวลาเปิดร้าน เวลารับเองที่ร้าน เวลาจัดส่ง และออร์เดอร์ล่วงหน้า").
