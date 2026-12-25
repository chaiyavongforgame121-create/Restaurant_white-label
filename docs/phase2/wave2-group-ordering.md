# Wave 2 spec: group ordering, party rounds, kitchen production and printing

Status: build spec, 2026-12-16. Area G of `docs/PHASE-2-ANALYSIS-2026-12-16.md` (owner requests A1 group
core, A3 production summary and printing, A4 group ordering, A5 party ordering). Binding answers:
`docs/PHASE-2-DECISIONS-2026-12-16.md` (Q2, Q4, Q5, Q7, Q8, Q13, Q14, Q20 and the default lists).
Words follow `GLOSSARY.md`: **Group Order**, **Organizer**, **Host**, **Participant** (never "shared
cart", "guest", "member", "admin", "sponsor" in code, copy or comments).

Builds on, never edits outside its own slots: `docs/phase2/wave0-foundation.md` (F),
`docs/phase2/wave1-modifiers-v2.md` (M), `docs/phase2/wave1-favorites-links-units.md` (L). Money
(per-person holds, capture, host settlement, split to the cent) belongs to the wave-2 money spec (area
M of the analysis, "money spec" below); section 6 is the seam between the two.

Engineers who have not read the analysis can build from this file alone. Every table, column and
function named as existing was checked against `packages/database/src/types.ts` and the migrations in
`supabase/migrations/` on 2026-12-16.

---

## 0. What ships, in one table

| Requirement (owner) | Where it is met |
|---|---|
| Organizer creates a group with date, time, service period (round), pickup or delivery, cutoff | `create_group_order` RPC (§4.4), setup page `/group/new` (§9.2) |
| Invite by link and QR | share token on `group_orders`, organizer page share panel with Copy, Share, QR (§9.3) |
| Invite by email, reminders, after-cutoff note, ready note | 8 catalog entries in `notify-catalog-group.ts` through the wave-0 catalog and worker; every message also has a copy/share fallback (§8) |
| Participant joins without an account, name only (email only for the pickup person or a payer) | `join_group_order` RPC with a hashed per-participant token (§4.4), invite page `/g/[token]` (§9.4) |
| Organizer orders on someone's behalf by name; one dish for many | `manage_group_order` `add_participant`; edge `save_lines` with organizer JWT; edge `assign_many` (§7) |
| Live roster with budget bar | `get_group_roster` RPC, polled every 5 s while visible (§9.3) |
| Budgets per person and per group; menu limits (e.g. Party Set only) | `group_orders.budget_*`, `group_order_rounds.allowed_*` (§3), checked in the edge function and again under a row lock in SQL (§4.5) |
| Lock, unlock (reopen until the order goes to the kitchen), cancel, close early | `manage_group_order` actions `lock`, `reopen`, `cancel`, `send_now` (§4.4, §5) |
| Cutoff turns the group into one kitchen order, lines grouped by name | cron `group-orders-tick` locks; edge `submit_due` calls place-order's internal group mode (LANE-G, §7.4) once per round; `order_items.recipient_name` |
| Uses the money spec's state machine | four stub hooks and the pay-policy columns written here; `20261222100000_group_payments.sql` (G1 step 2, wave 3, money spec §19) replaces the stubs and adds the triggers (§6) |
| Stock taken at kitchen release; per-order prep time | migration G2 (§4.7): held lines take no stock; release takes it; `orders.prep_minutes` |
| Booked pickup on the storefront | already live (place-order v11.13/v11.14, `branch_pickup_hours`): reused as is |
| Pickup person named on the ticket | `group_orders.pickup_person_name`, kitchen ticket header (§10.1) |
| Party ordering: several rounds, each with its own menu and time | `group_order_rounds` (1 round = plain group; up to 10 = party, needs `party_orders_enabled`) |
| Host orders for everyone, per-person pay links, paid tracking | organizer picks for each name; per-person personal link (copy/share); `group_participants.paid_at` set by the organizer (cash) or by the money spec (card) (§6, §9.3) |
| Production summary per day / round / event by station, open groups marked not final | `get_branch_production` RPC (§4.6), page `/b/[branchId]/production` (§10.2) |
| Browser printing: prep sheets, pack lists per drop point, 3x2 name stickers (plus 4x6, Letter Avery 5163) | `print-html.ts` on the production page (§10.3) |
| Owner extras: same as last time, veg/allergy filter, remind unpicked, close early, download list, one ticket split by name | `clone`, filter chips, `remind`, `send_now`, CSV, kitchen grouping (§9, §10) |
| Gate | key `group_ordering` plus branch switch `group_orders_enabled` (opt-out), party also `party_orders_enabled` (opt-in) (§2.2) |

Not built here (one line each, so nobody looks for them): card holds, capture, refunds, tips, fee split
and pay pages (money spec); corporate budgets (corporate wave); catering menus and quotes (wave 3/4);
ESC/POS printing of group tickets (browser printing only, owner decision); Realtime for the roster
(polling instead, §9.3); per-participant budget overrides; SMS (Q14).

---

## 1. Decisions this spec applies

| Decision | Applied as |
|---|---|
| Q2 / F2: new features off for every restaurant except demo 3333 | `group_ordering` is a preview key; F1's `20261217100100_phase2_demo_feature_grants.sql` grants it to 3333 only |
| Q5: everything in the $49 plan, no new paid services | Supabase Free, Brevo free email (owner adds key), no SMS, no new vendor |
| Q7: hold when each Participant confirms, capture at cutoff, Host guarantee hold, release on cancel, Host gets 15 min via link if a hold fails, then cancel all | money spec, through the seam in §6. Until it lands the group pays at pickup (cash) |
| Q8: shared costs split proportional to food, cents exact, remainder to Host | money spec's `splitOrderCharges`; the roster shows food per person until it lands |
| Q13: Organizer signs in; Participants give a name only, plus email if they pay or are the pickup person; "save to my account"; no marketing for people who are not signed in | §4.4 join; no `customers` row is ever created for a Participant |
| Q14: guests reached by email when Brevo is on, always by copy/share link | §8.5 |
| Q20: money features off for real stores | nothing here charges a card |
| Defaults: cutoff 60 min before service, never less than kitchen prep + 15; reminder 15 min before cutoff; after cutoff the Organizer can reopen until the order goes to the kitchen; no minimum order by default | `private.group_settings` (§4.3), tick (§4.6), `reopen` (§5) |
| Defaults: staff print in the printing user's language; customer documents in the recipient's language | print words come from the admin's next-intl locale; notifications use `group_participants.language` / `customers.preferred_language` |
| Printing via browser, main size 3x2 in, plus 4x6 and Letter (Avery 5163) | §10.3 |
| Speed rules: no new browser round trips on hot paths; `FUNCTION_REGION_QUERY` on edge calls; realtime only where needed | one RPC per page load, one edge call per confirm, polling paused when hidden |
| Testing: no Docker, no local stack; one rolled-back dry run per migration; Stripe E2E impossible | pure functions with unit tests (§12); dry runs check catalog facts only (§12.3) |

---

## 2. Facts relied on (checked 2026-12-16)

### 2.1 Code and live schema

| Fact | Source |
|---|---|
| `orders` has `held boolean`, `scheduled_for`, `customer_id`, `customer_name`, `customer_phone`, `status order_status`, `source`, `kitchen_notes`; no group columns | `types.ts` |
| `order_items` has `stock_taken jsonb`, `station`, `modifiers jsonb`, `combo_contents`, `combo_id` (→ `combo_sets`), `menu_item_id`, `prep_status` | `types.ts` |
| Stock is taken by BEFORE INSERT `order_items_decrement_stock_trg` → `public.order_items_decrement_stock()` through `private.order_line_stock_components` and `private.take_stock_for_sale`; a cancel gives back `stock_taken` and empties non-null records to `'[]'`; an un-cancel takes again only for lines whose record is `'[]'`; NULL means "never accounted" | `20260918170000_stock_integrity.sql` |
| `private.tg_order_items_stock_taken_read_only` refuses `stock_taken` changes when `current_user in ('anon','authenticated')`; SECURITY DEFINER code runs as the owner and passes | same |
| `private.release_scheduled_orders()` releases held orders when `scheduled_for − private.branch_kitchen_lead_min(settings) <= now()`, sets `held=false`, queues an `order_released` staff in-app row; cron `release-scheduled-orders` every minute. Only it (and its 20260830 ancestor) ever sets `held=false` | `20261025100000_scheduling_release.sql` |
| `private.branch_kitchen_lead_min(jsonb)` = least(prep_time_min (default 15) + busy_extra_prep_min (default 0), 10080). TS copies: `supabase/functions/place-order/kitchen-lead.ts`, `packages/shared/src/utils/kitchen-lead.ts` (exported through `export *` in `packages/shared/src/utils/index.ts`), shared cases `supabase/functions/place-order/kitchen-lead.cases.ts` | `20261116200000_kitchen_lead_is_prep_time.sql` |
| place-order (v11.14, v12.0/v12.1 in wave 1) is `verify_jwt=false`, resolves the caller with `userClient.auth.getUser()`, requires a signed-in diner and `customer_phone`, applies the payment matrix `settings.payment_methods.{asap,scheduled}.{cash,card}` (only an explicit `false` blocks), computes `held = scheduled − now > kitchenLeadMin(settings)`, takes `next_order_number`, consolidates equal lines (`consolidateLines`, moved to `_shared/order-pricing.ts` by LANE-1) | `supabase/functions/place-order/index.ts` |
| `public.tg_enforce_scheduled_time` refuses a booked order outside opening / pickup / delivery hours (`branch_closed_at_scheduled_time`) and a delivery outside booking windows (`outside_scheduling_window`) | `20261212170000_pickup_hours.sql` |
| `public.is_branch_open_for(p_branch_id, p_channel, p_at)`, `public.is_schedule_window_open(branch, at)`, `public.get_or_create_my_customer(p_branch_id) returns uuid`, `public.check_rate_limit(p_bucket_key, p_max_count, p_window_seconds) returns jsonb {allowed}` exist | `types.ts`, migrations |
| `notifications_outbox`: CHECKs channel in (push, sms, email, in_app), recipient_type in (customer, staff, driver), status in (pending, sending, sent, failed, skipped); staff read policy `notifications_staff_read` (reports.view) | F §1, `20261016110000_roles_sensitive_reads.sql` |
| notify-worker derives `storefront_name`/`storefront_path` from the row's `branch_id` (never from variables) and finds email addresses only from DB rows, never from `variables` | `supabase/functions/notify-worker/index.ts` (`enrichVars`, `customerEmail`) |
| Cron-to-edge pattern: `private.get_setting('notify_worker_url')`, `private.get_setting('notify_worker_secret')` → `net.http_post(... 'x-worker-secret' ...)`; nothing happens while the URL is unset; a failure is only a warning | `20261006100000_dispatch_fixes.sql` §8 |
| Storefront short addresses (`/r/<public_slug>/...`) are rewritten with their sub-path kept (`shortStorefrontRewrite` → `pathAfter(path, 1)`), so `/r/<slug>/g/<token>` reaches `/r/[restaurant]/[branch]/g/[token]` | `packages/database/src/storefront-path.ts` |
| `FUNCTION_REGION_QUERY = 'forceFunctionRegion=us-east-1'` exported by `@favornoms/database/env` | `packages/database/src/env.ts` |
| Web cart: `createCartStore(branchId)`, `getCartStore`, `CartProvider({branchId})`, storage key `favornoms-cart-v2:<branchId>`, `add` refuses lines of another branch; `cartLineTotal(line)`; `orderLinesFromCart(lines)` in `checkout/_components/cart-order-lines.ts` maps cart lines to place-order items/combos | `apps/web/src/store/cart.ts` |
| `MenuItemSheet` / `ComboSheet` add through `useCart(s => s.add)` (no callback prop) | `apps/web/src/app/r/[restaurant]/[branch]/_components/menu-item-sheet.tsx` |
| Slot picker: `buildScheduleDays(input)`, `bookedTimeLabel` | `apps/web/src/lib/schedule-slots.ts` |
| `qrcode.react ^4.2.0` is a dependency of admin and driver, not web | `apps/*/package.json` |
| Admin sidebar items take `feature` and `capability` (string or array) | `apps/admin/src/components/sidebar.tsx` |
| Admin branch settings cards use `patchBranchSettings` / `useSettingsPatch` → `patch_branch_settings` (branch.settings) | `apps/admin/src/app/b/[branchId]/branch/_components/patch-settings.ts` |
| Browser print precedent: `printReceiptViaBrowser` opens a window, writes HTML, calls `print()` | `packages/ui/src/printer/html-fallback.ts` |
| Capabilities: `orders.view`, `kitchen.access`, `reports.view`, `branch.settings`, `menu.manage` | `apps/admin/src/lib/capabilities.ts` |
| `private.staff_branch_ids_with_capability(cap)` and `private.staff_has_capability(branch, cap)` are used in RLS policies today | `20261016110000_roles_sensitive_reads.sql`, `20260918170000_stock_integrity.sql` |
| `cart_shares` and `recurring_orders` exist and are unused | `types.ts` (left untouched) |

### 2.2 Names from wave 0 and wave 1 used here (do not rename)

| Name | From | Used for |
|---|---|---|
| feature key `group_ordering`; branch switch `group_orders_enabled` (on unless exactly `false`); `party_orders_enabled` (boolean, opt-in, validated by `branches_settings_valid`) | F §2 | gate |
| `private.branch_feature_on(branch, key)`, `private.branch_switch_on(settings, key)` | F1 | every SQL gate |
| `storefront_status(...).features.group_ordering`, `getStorefrontStatus` → `status.features` | F1, F9 | storefront entry button |
| `hasFeature(ent, key)`, `branchFeatureOn`, `LockedFeature`, `getEntitlementsForBranch` | F2, existing | admin gates |
| `edgeHasFeature`, `edgeBranchSwitchOn`, `featureNotEntitledBody(key)` | F2 | place-order group mode |
| `supabase/functions/_shared/notify-catalog.ts` (`CATALOG`, `CatalogEntry`, `NOTIFY_LOCALES`, `renderNotification`, `notifyLink`), reserved keys `group_order_invite`, `group_order_reminder`, `group_order_locked`, `group_order_placed`; later waves add `notify-catalog-<area>.ts` spread into `CATALOG` with one import line | F8 | §8 |
| worker `RecipientProfile`, `SkipError('email_off')`, `EMAIL_PROVIDER=brevo`, `WEB_ORIGIN` | F8 | §8 |
| `customers.preferred_language` (en/es/vi/th), `set_my_language` | F1 | organizer language |
| `formatMoney`, `currencySymbol` | F3 | UI and print |
| `_shared/order-pricing.ts`: `r2`, `unitPrice4`, `lineTotal`, `sumMoney`, `lineNotes`, `consolidateLines`, `checkSelection`, `priceSelection`, `picksOf`, `CoreGroup`, `RuleRow`, `MAX_OPTION_QUANTITY` | LANE-1 | edge validation and pricing |
| place-order wire `items[].modifier_selections [{option_id, quantity}]`, refusal `modifier_selection_invalid` | LANE-1 | group lines and submit |
| `order_items.modifiers` entries `{group_id, option_id, name, price_delta, option_name, unit_price_delta, quantity, free_quantity}` | LANE-1 | `group_order_lines.modifiers` uses the same shape |
| `listBranchModifierTree(supabase, branchId): ModifierTree`, `MenuItemSheet` prop `modifierTree` | M-CORE, W-MENU | participant menu |
| `orderLinesFromCart` emitting `modifier_selections` | W-CART step 1 | edge request lines |
| Rule F10: nobody edits `types.ts` until a slice Z; new RPCs via `supabase.rpc('fn' as never, args as never)`, new tables via `from('t' as never)`, new columns via narrow local types | F | all client code here |

---

## 3. Data model

All additive. No column of an existing table is changed or dropped. The pay-policy columns (§3.1) are written
here so `create_group_order` takes them from day one; they do nothing until wave 3 (§6). Shares are never
stored: they are recomputed from lines (money spec §19.3).

### 3.1 `public.group_orders` (one per Group Order)

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk default `gen_random_uuid()` | |
| `branch_id` | uuid not null → `branches(id)` on delete cascade | |
| `kind` | text not null default `'group'` | check in (`group`, `party`) |
| `organizer_user_id` | uuid not null → `auth.users(id)` on delete cascade | the signed-in Organizer |
| `organizer_customer_id` | uuid → `customers(id)` on delete set null | from `get_or_create_my_customer(branch)` at create; notification recipient |
| `organizer_name` | text not null | 1–80 chars trimmed |
| `title` | text not null | 1–80 chars trimmed |
| `channel` | text not null | check in (`pickup`, `delivery`) |
| `saved_address_id` | uuid → `customer_addresses(id)` on delete set null | required for delivery; must belong to `organizer_customer_id` |
| `contact_phone` | text not null | 7–20 chars; the Organizer's phone, sent as `customer_phone` |
| `pickup_person_name` | text not null | 1–80; defaults to `organizer_name` |
| `pickup_participant_id` | uuid → `group_participants(id)` on delete set null (FK added after that table) | who gets `group_order_ready` |
| `budget_per_person` | numeric(10,2) | null or > 0; applies per round |
| `budget_total` | numeric(10,2) | null or > 0; applies per round |
| `pay_mode` | text not null default `'pay_at_pickup'` | check in (`pay_at_pickup`, `each_pays`, `host_covers_per_person`, `host_pays_all`); card modes only for `kind = 'group'` (one round); `host_covers_per_person` uses `budget_per_person` as the cap (Q8) |
| `tip_percent` | smallint not null default 0 | 0–30; the group tip, same for everyone (Q8) |
| `host_covers_shared` | boolean not null default false | "I pay delivery, fees and tip for everyone" (Q8) |
| `notes` | text | ≤ 500; sent as `customer_notes` |
| `share_token` | text not null unique | 64 hex chars (two `gen_random_uuid()` without dashes); stored plain because the Organizer shows it again and again; staff can read it (they are the merchant) |
| `cancelled_at` | timestamptz | set when every round is cancelled |
| `created_at`, `updated_at` | timestamptz not null default `now()` | |

Index: `(branch_id)`, `(organizer_user_id)`. The group's status is derived from its rounds (§5.3); there is
no group status column to drift.

### 3.2 `public.group_order_rounds` (one per service time; a plain group has exactly one)

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `group_order_id` | uuid not null → `group_orders(id)` on delete cascade | |
| `position` | smallint not null default 1 | 1–10; unique (`group_order_id`, `position`) |
| `name` | text | 1–60 or null ("Lunch", "Dinner") |
| `service_at` | timestamptz not null | when food is ready (pickup) or due (delivery); sent as `scheduled_for` |
| `cutoff_at` | timestamptz not null | check `cutoff_at < service_at` |
| `allowed_item_ids` | uuid[] | null = no item limit |
| `allowed_combo_ids` | uuid[] | null = no combo limit |
| `allowed_category_ids` | uuid[] | null = no category limit |
| `status` | text not null default `'open'` | check in (`open`, `locked`, `submitted`, `cancelled`) |
| `locked_at`, `reminder_sent_at`, `submitting_at`, `submitted_at` | timestamptz | |
| `submit_error` | text | last refusal code from place-order or the submit checks |
| `cancel_reason` | text | `organizer`, `expired`, `empty`, `payment`, or a money-spec code |
| `created_at` | timestamptz not null default `now()` | |

Menu limit rule (one function in TS, mirrored in SQL nowhere): when all three arrays are null the whole menu
is allowed; otherwise a dish is allowed when its id is in `allowed_item_ids` or its `category_id` is in
`allowed_category_ids`, and a combo when its id is in `allowed_combo_ids`. "Party Set only" is
`allowed_combo_ids = {<party set id>}` with the other two empty arrays.

Index: `(group_order_id)`; partial `(status, cutoff_at) where status in ('open','locked')` for the tick.

### 3.3 `public.group_participants`

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `group_order_id` | uuid not null → `group_orders(id)` on delete cascade | |
| `display_name` | text not null | 1–60 trimmed; unique per group among non-removed rows, case-insensitive (partial unique index on `(group_order_id, lower(btrim(display_name))) where status <> 'removed'`) |
| `email` | text | null or ≤ 254 and `like '%_@_%'`; asked only of the pickup person, a payer, or someone who ticks "Email me updates" |
| `language` | text not null default `'en'` | check in (`en`, `es`, `vi`, `th`); the invite page's locale at join |
| `drop_point` | text | ≤ 40 ("Floor 3"); pack lists group by it |
| `token_hash` | text unique | `encode(sha256(convert_to(token,'UTF8')),'hex')`; null = nobody holds this person's link yet (added by name, invited by email, or cloned) |
| `user_id` | uuid → `auth.users(id)` on delete set null | set when a signed-in person joins or taps "Save to my account" |
| `is_organizer` | boolean not null default false | exactly one per group, created with the group |
| `added_by_organizer` | boolean not null default false | |
| `status` | text not null default `'joined'` | check in (`invited`, `joined`, `removed`) |
| `confirmed_at` | timestamptz | last successful save of picks (null when the person has no lines) |
| `paid_at` | timestamptz | paid tracking (§6) |
| `paid_via` | text | null or in (`manual`, `card`) |
| `created_at` | timestamptz not null default `now()` | |

Index: `(group_order_id)`. Raw tokens are returned once (join, `personal_link`) and never stored or logged.

### 3.4 `public.group_order_lines` (a Participant's picks in one round)

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `group_order_id` | uuid not null → `group_orders(id)` on delete cascade | denormalized for RLS |
| `round_id` | uuid not null → `group_order_rounds(id)` on delete cascade | |
| `participant_id` | uuid not null → `group_participants(id)` on delete cascade | |
| `menu_item_id` | uuid → `menu_items(id)` on delete cascade | exactly one of `menu_item_id`, `combo_id` |
| `combo_id` | uuid → `combo_sets(id)` on delete cascade | |
| `item_name` | text not null | snapshot for display and print |
| `quantity` | smallint not null | 1–99 |
| `modifier_selections` | jsonb not null default `'[]'` | the place-order v12 wire shape `[{option_id, quantity}]` |
| `modifiers` | jsonb not null default `'[]'` | priced entries, the `order_items.modifiers` shape, for display |
| `notes` | text | ≤ 200 |
| `unit_price` | numeric(10,2) not null | snapshot at save (§7.3); place-order re-prices at submit |
| `line_total` | numeric(10,2) not null | snapshot `lineTotal(unit, modDelta, qty)` |
| `position` | smallint not null default 0 | order in the person's list |
| `created_at` | timestamptz not null default `now()` | |

Check `(menu_item_id is null) <> (combo_id is null)`. Index: `(round_id, participant_id)`, `(group_order_id)`.
Limits (enforced in `save_group_lines`): 30 lines per person per round, 500 lines per round.

### 3.5 Columns on existing tables

| Column | Type | Note |
|---|---|---|
| `orders.group_order_id` | uuid → `group_orders(id)` on delete set null | migration G1; partial index `where group_order_id is not null`; the one FK, so PostgREST can embed `group:group_orders(...)` on kitchen tickets |
| `orders.group_round_id` | uuid, no FK (soft reference; comment says so) | migration G1; partial unique index `orders_group_round_live_uniq (group_round_id) where group_round_id is not null and status <> 'cancelled'` makes a second submit of the same round fail with 23505 |
| `orders.prep_minutes` | integer, check `prep_minutes is null or prep_minutes between 0 and 10080` (constraint `orders_prep_minutes_range`) | migration G2; per-order prep time; null = branch lead |
| `order_items.group_participant_id` | uuid, no FK | migration G1; soft reference so the 60-day purge never scans `order_items` |
| `order_items.recipient_name` | text, check `recipient_name is null or char_length(recipient_name) <= 60` | migration G1; the name the line is for: kitchen grouping, labels, pack lists |

`notifications_outbox.recipient_type` gains `group_participant` (§4.8).

### 3.6 Branch settings keys (read with clamps; no CHECK change)

Written by the settings card through the existing `patch_branch_settings`. Readers clamp, so no change to
`private.branch_settings_valid` (one less cross-wave conflict; F §7 C stays as wave 0 wrote it).

| Key | Default | Clamp | Meaning |
|---|---|---|---|
| `group_orders_enabled` | on (opt-out) | boolean (validated by wave 0) | branch switch |
| `party_orders_enabled` | off (opt-in) | boolean (validated by wave 0) | more than one round allowed |
| `group_default_cutoff_min` | 60 | 0–10080 | default minutes between cutoff and service |
| `group_max_people` | 100 | 2–100 | joined Participants per group |
| `group_min_order` | 0 | ≥ 0 (dollars) | minimum food subtotal per round at submit |
| `large_order_extra_min` | 15 | 0–240 | extra prep minutes when an order has more than 10 portions |

---

## 4. Migrations

Two migrations, both after every wave 0/1 migration and before any money-spec migration that references
`orders.group_order_id` or the group tables:

- **G1** `supabase/migrations/20261219100000_group_orders_core.sql`
- **G2** `supabase/migrations/20261219110000_kitchen_release_stock.sql`

Both single-transaction, idempotent (`if not exists`, `create or replace`, `drop ... if exists` only on
objects they create), additive. Every new `public` function: `revoke all ... from public, anon,
authenticated` first (Supabase grants execute to API roles by default), then the grants listed. Every
`private` function: revoked from `public, anon, authenticated` unless a policy calls it.

Errors: `raise exception '<code>' using errcode = 'P0001'`, and `detail` is a JSON text when a value
travels (`{"minutes":75}`, `{"limit":15.00,"total":18.50}`). Clients map `error.message` to
`group.errors.<code>`.

### 4.1 G1 part A: tables and columns

```sql
create table if not exists public.group_orders ( ...§3.1... );
create table if not exists public.group_order_rounds ( ...§3.2... );
create table if not exists public.group_participants ( ...§3.3... );
create table if not exists public.group_order_lines ( ...§3.4... );
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'group_orders_pickup_participant_fk') then
    alter table public.group_orders add constraint group_orders_pickup_participant_fk
      foreign key (pickup_participant_id) references public.group_participants(id) on delete set null;
  end if;
end $$;
create unique index if not exists group_participants_name_uniq
  on public.group_participants (group_order_id, lower(btrim(display_name))) where status <> 'removed';
create index if not exists group_order_rounds_due_idx
  on public.group_order_rounds (status, cutoff_at) where status in ('open','locked');

alter table public.orders add column if not exists group_order_id uuid
  references public.group_orders(id) on delete set null;
alter table public.orders add column if not exists group_round_id uuid;
comment on column public.orders.group_round_id is
  'The group round this order was sent for (group_order_rounds.id). Soft reference: no FK, so purging a group never touches orders beyond group_order_id.';
create index if not exists orders_group_order_idx on public.orders (group_order_id) where group_order_id is not null;
create unique index if not exists orders_group_round_live_uniq on public.orders (group_round_id)
  where group_round_id is not null and status <> 'cancelled';
alter table public.order_items add column if not exists group_participant_id uuid;
alter table public.order_items add column if not exists recipient_name text;
-- named check constraints added in a do-block guarded by pg_constraint (idempotent)
```

`updated_at` on `group_orders` is set by the RPCs (no trigger).

### 4.2 G1 part B: RLS and grants

All reads by the storefront and the organizer page go through SECURITY DEFINER RPCs; the only direct
table read is the kitchen board's embed `group:group_orders(...)`. So:

```sql
alter table public.group_orders        enable row level security;
alter table public.group_order_rounds  enable row level security;
alter table public.group_participants  enable row level security;
alter table public.group_order_lines   enable row level security;
revoke all on public.group_orders, public.group_order_rounds, public.group_participants,
              public.group_order_lines from anon, authenticated;
grant select on public.group_orders, public.group_order_rounds, public.group_participants,
                public.group_order_lines to authenticated;
grant all on ... to service_role;

create or replace function private.can_read_group(p_group_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.group_orders g where g.id = p_group_id and (
    g.organizer_user_id = auth.uid()
    or g.branch_id in (select private.staff_branch_ids_with_capability('orders.view'))
    or g.branch_id in (select private.staff_branch_ids_with_capability('kitchen.access'))));
$$;
grant execute on function private.can_read_group(uuid) to authenticated; -- policies run as the caller

create policy group_orders_read       on public.group_orders       for select to authenticated using (private.can_read_group(id));
create policy group_rounds_read       on public.group_order_rounds for select to authenticated using (private.can_read_group(group_order_id));
create policy group_participants_read on public.group_participants for select to authenticated using (private.can_read_group(group_order_id));
create policy group_lines_read        on public.group_order_lines  for select to authenticated using (private.can_read_group(group_order_id));
```

No insert, update or delete policy: every write is an RPC. `anon` reads nothing directly.

### 4.3 G1 part C: private helpers

| Function | Returns | Body |
|---|---|---|
| `private.group_settings(p_settings jsonb)` | jsonb | `{cutoff_default_min, max_people, min_order, large_extra_min, lead_min, floor_min, max_days, scheduling_on, pay_at_pickup}` with the clamps of §3.6; `lead_min = private.branch_kitchen_lead_min(p_settings)`; `floor_min = greatest(lead_min + 15, greatest(0, coalesce((p_settings->>'schedule_min_lead_min')::int, 15)))`; `max_days = greatest(0, coalesce((p_settings->>'schedule_max_days')::int, 14))`; `scheduling_on = coalesce((p_settings->>'scheduling_enabled')::boolean, true)`; `pay_at_pickup = (p_settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false'`. Immutable, plpgsql (casts guarded by regex like `branch_kitchen_lead_min`) |
| `private.group_new_token()` | text | `replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')` (64 hex, 244 random bits; no extension) |
| `private.group_token_hash(p text)` | text | `encode(sha256(convert_to(p, 'UTF8')), 'hex')` |
| `private.group_check_round(p_branch uuid, p_settings jsonb, p_channel text, p_service timestamptz, p_cutoff timestamptz)` | void | raises in this order: `scheduling_off`; `too_soon` (service < now + floor + 5 min, detail minutes); `too_far_ahead` (service > now + max_days); `closed_at_service_time` (not `public.is_branch_open_for(p_branch, p_channel, p_service)`, or a delivery and not `public.is_schedule_window_open(p_branch, p_service)`); `cutoff_past` (cutoff < now + 5 min); `cutoff_too_late` (cutoff > service − floor, detail minutes = floor) |
| `private.group_payments_ready(p_round_id uuid)` | text | **stub, returns `'ready'`**; replaced in wave 3 (§6) |
| `private.group_can_reopen(p_round_id uuid)` | boolean | **stub, returns true**; replaced in wave 3 |
| `private.group_payment_method(p_round_id uuid)` | text | **stub, returns `'cash'`**; replaced in wave 3 |
| `private.group_card_pay_ready(p_branch_id uuid)` | boolean | **stub, returns false** (no card modes until wave 3); replaced in wave 3 |
| `private.queue_group_note(p_template text, p_branch uuid, p_type text, p_recipient uuid, p_channel text, p_vars jsonb)` | void | one `notifications_outbox` insert, status `pending`, `scheduled_for now()`; skips when `p_recipient` is null |
| `private.group_vars(p_round_id uuid)` | jsonb | `{group_title, organizer, service_at (ISO), cutoff_at (ISO), timezone (branch tz, default America/New_York), group_rel ('/g/' || share_token), host_rel ('/group/' || group id), order_number (live order's, if any)}` |
| `private.cancel_group_round(p_round_id uuid, p_reason text)` | text | locks the round; `open`/`locked` → `cancelled`; `submitted` → cancels the live order only if `held` and status in (`pending`,`confirmed`) (`update orders set status='cancelled', cancellation_reason='group_' \|\| p_reason`), else returns `already_in_kitchen` and changes nothing; sets `cancel_reason`; queues `group_order_cancelled` to every non-removed Participant with an email; sets `group_orders.cancelled_at` when no round is left alive; returns `cancelled`. Used by `cancel`, the tick's expiry, empty rounds, and the money spec |

### 4.4 G1 part D: public RPCs for the storefront

| RPC | Grant | Behaviour |
|---|---|---|
| `group_order_setup(p_branch_id uuid) returns jsonb` | anon, authenticated | `{enabled, party_enabled, cutoff_default_min, floor_min, max_days, max_people, min_order, pay_at_pickup, card_pay, delivery}`. `enabled = private.branch_feature_on(id,'group_ordering')`; `card_pay = private.group_card_pay_ready(id)`; `party_enabled = enabled and settings->>'party_orders_enabled' = 'true'`; `delivery = coalesce(private.branch_has_feature(id,'delivery'), false)`. Unknown branch → `{enabled:false}` |
| `create_group_order(p_branch_id uuid, p_group jsonb) returns jsonb` | authenticated | input `{kind, title, organizer_name, contact_phone, language, channel, saved_address_id?, pickup?:{name, email?}, budget_per_person?, budget_total?, notes?, pay?:{mode, tip_percent, host_covers_shared}, rounds:[{name?, service_at, cutoff_at?, allowed_item_ids?, allowed_combo_ids?, allowed_category_ids?}]}`. Refuses: `not_signed_in`; `rate_limited` (`check_rate_limit('group_create:'\|\|uid, 20, 86400)`); `group_ordering_off`; `party_off` (kind party or more than 1 round without `party_enabled`); `invalid_input` (detail names the field); rounds 1 (group) or 1–10 (party); per round `private.group_check_round` with `cutoff_at` defaulting to `service_at − greatest(cutoff_default_min, floor_min)`; pay (default `{mode:'pay_at_pickup', tip_percent:0, host_covers_shared:false}`): `pay_at_pickup_off` when the mode is `pay_at_pickup` and the branch's `pay_at_pickup` is false; `card_pay_unavailable` when a card mode and not `private.group_card_pay_ready(p_branch_id)` (always, until wave 3); `card_pay_single_round` when a card mode with kind `party` or more than one round; `budget_required` when `host_pays_all` has neither budget or `host_covers_per_person` has no `budget_per_person`; `invalid_input` for an unknown mode or a tip outside 0–30; delivery: `delivery_off` unless `delivery`, `address_not_found` unless the address's `customer_id` is the Organizer's customer; `menu_limit_invalid` unless every id is a dish / combo / category of this branch. Writes the group (`share_token = private.group_new_token()`, `organizer_customer_id = public.get_or_create_my_customer(p_branch_id)`), its rounds, the Organizer's participant row (`is_organizer`, `user_id = auth.uid()`, `display_name = organizer_name`, `language`), and, when `pickup.name` differs from the Organizer, a pickup participant (`added_by_organizer`, `email`); sets `pickup_person_name`, `pickup_participant_id`. Returns `{group_id, share_token}` |
| `get_group_order(p_share_token text, p_participant_token text default null) returns jsonb` | anon, authenticated | for the invite page and its 10 s poll. Unknown token → `group_not_found`; feature off → `{available:false}`. Returns `{group:{id, kind, title, organizer_name, channel, pickup_person_name, budget_per_person, budget_total, notes, cancelled, branch_id, timezone, max_people}, rounds:[{id, position, name, service_at, cutoff_at, status, allowed_item_ids, allowed_combo_ids, allowed_category_ids, round_total, picked_count, order_number, order_status}], me: null \| {id, display_name, email, language, drop_point, is_organizer, is_pickup, user_linked, lines:[{id, round_id, menu_item_id, combo_id, item_name, quantity, modifier_selections, modifiers, notes, unit_price, line_total}]}, roster:[{display_name, picked, status}], joined_count}`. Never returns other people's emails, lines or tokens, nor `contact_phone` |
| `join_group_order(p_share_token text, p_name text, p_email text default null, p_language text default 'en', p_drop_point text default null, p_participant_token text default null) returns jsonb` | anon, authenticated | Refuses `group_not_found`, `group_closed` (cancelled, or no round `open`), `group_ordering_off`. (1) With a token of this group: update name, email, language, drop point (`name_taken` on a clash), set `user_id = auth.uid()` when signed in, return the same token. (2) Else a non-removed row with the same `lower(btrim(name))` and `token_hash is null` is **claimed**: new token, status `joined`, email/language/drop point/user_id filled. (3) Else same name with a token → `name_taken`. (4) Else new row: `group_full` when joined rows ≥ `max_people`; `rate_limited` when `check_rate_limit('group_join:'\|\|group_id, 150, 3600)` or `check_rate_limit('group_join_ip:'\|\|ip, 30, 600)` says no (ip = first entry of `current_setting('request.headers', true)::json->>'x-forwarded-for'`, skipped when absent). Returns `{participant_id, participant_token}`; the token is shown nowhere else |
| `get_my_group_orders(p_branch_id uuid) returns jsonb` | authenticated | groups at this branch where the caller is the Organizer or a participant with `user_id = auth.uid()`, newest service first, last 60 days: `[{id, title, role:'organizer'\|'participant', share_token, next_service_at, status}]` |
| `get_group_roster(p_group_id uuid) returns jsonb` | authenticated | Organizer or `private.can_read_group` staff, else `forbidden`. Everything the organizer page needs in one read: group (all columns but nothing secret beyond `share_token`), rounds (+ `order_id`, `order_number`, `order_status`, `held` of the live order), participants (all columns except `token_hash`, plus `has_link = token_hash is not null`), lines of every participant, per-round totals and per-person totals |
| `manage_group_order(p_group_id uuid, p_action text, p_args jsonb default '{}') returns jsonb` | authenticated | Organizer only (`forbidden`), group not cancelled (`group_closed`). Returns `get_group_roster(p_group_id)` merged with `{result}`, so every action is one round trip. Actions below |

`manage_group_order` actions:

| Action | Args | Effect / refusals |
|---|---|---|
| `update` | `title?, notes?, pickup_person_name?, pickup_participant_id?, contact_phone?, budget_per_person?, budget_total?` | null clears a budget; `budget_below_picks` when an open round already has a person or a total above the new cap |
| `update_round` | `round_id, name?, service_at?, cutoff_at?, allowed_*?` | round must be `open`; `private.group_check_round`; menu ids checked as in create |
| `add_round` | round fields | party only (`party_off`), at most 10 |
| `lock` | `round_id?` (all open rounds when absent) | `open` → `locked`, `locked_at = now()`; picks stop; the round is sent at its `cutoff_at` by the tick unless reopened |
| `send_now` | `round_id` | `open`/`locked` → `locked`, `cutoff_at = least(cutoff_at, now())`, `submit_error = null`; the web then calls the edge `send_now` (§7.2) |
| `reopen` | `round_id, cutoff_at` | `locked` → `open`; `submitted` → `open` only when `private.group_can_reopen(round)` and the live order is `held` with status `pending`/`confirmed`, which is cancelled (`cancellation_reason = 'group_reopened'`); else `already_in_kitchen`. New cutoff checked by `private.group_check_round`; clears `submit_error`, `reminder_sent_at`, `locked_at` |
| `cancel` | `round_id?` | `private.cancel_group_round(..., 'organizer')` for that round or every live round; `already_in_kitchen` when nothing could be cancelled |
| `add_participant` | `display_name, email?, drop_point?` | `added_by_organizer`, no token; `name_taken`, `group_full` |
| `remove_participant` | `participant_id` | not the Organizer (`forbidden`); status `removed`; deletes its lines in `open`/`locked` rounds; clears `pickup_participant_id` if it was them |
| `personal_link` | `participant_id` | new token for that row (an old device of that person stops working); `{result:{participant_token}}` |
| `set_paid` | `participant_id, paid` | `paid_at = now()`/null, `paid_via = 'manual'`/null; refused `paid_by_card` when `paid_via = 'card'` |
| `invite` | `emails[]` (≤ 50, deduplicated, lower-cased) | per address not already a participant: row with `status 'invited'`, `display_name` = the address's local part (suffix ` 2`, ` 3` on a clash), `email`, `language` = Organizer's; `group_order_invite` email row. Result `{invited: n}` |
| `remind` | `round_id` | `group_order_reminder` email to every non-removed participant with an email and no line in that open round; result `{reminded: n}` |
| `rotate_link` | — | new `share_token`; personal tokens keep working |
| `clone` | `service_at, cutoff_at?` | new group of the same kind and settings; rounds shifted by `service_at − first round's service_at`, each checked; participants copied (name, email, drop point, language; no token, status `joined`; the Organizer row linked to the caller); lines copied only for dishes and combos still active at the branch (modifier rules are re-checked at the next save or at submit). Result `{group_id, share_token}` |

### 4.5 G1 part E: RPCs only the `group-orders` function calls (grant `service_role` only)

| RPC | Behaviour |
|---|---|
| `group_lines_context(p_share_token text, p_participant_token text, p_group_id uuid, p_participant_id uuid, p_round_id uuid) returns jsonb` (grant **anon, authenticated**; it only reads) | Participant mode (share + participant token) or Organizer mode (`p_group_id`, `p_participant_id`, `organizer_user_id = auth.uid()`). Checks the round belongs to the group, feature on (`group_ordering_off`), status `open` (Organizer mode also `locked`) else `round_closed`, participant not removed. Returns `{branch_id, group_order_id, round:{id, status, allowed_item_ids, allowed_combo_ids, allowed_category_ids, service_at}, channel, participant_id, by_organizer, budget_per_person, budget_total}` |
| `save_group_lines(p_round_id uuid, p_participant_id uuid, p_lines jsonb, p_append boolean default false, p_by_organizer boolean default false) returns jsonb` | `select ... for update` on the round. Status `open` (or `locked` when `p_by_organizer`) else `round_closed`. Replaces (or appends to) the person's lines in the round from `p_lines` (`[{menu_item_id, combo_id, item_name, quantity, modifier_selections, modifiers, notes, unit_price, line_total}]`); refuses `too_many_lines` (30 per person, 500 per round), `over_budget` (person total > `budget_per_person`), `over_group_budget` (round total > `budget_total`), detail `{limit, total}`. Sets `confirmed_at = now()` (null when the person now has no lines). Returns `{my_total, round_total}` |
| `claim_group_round_submit(p_round_id uuid) returns jsonb` | Locks the round. A live order for the round already exists → marks it `submitted` and returns `{state:'already', order_id}` (repairs a lost finish). Status not `locked` → `{state:'not_locked'}`. `submitting_at` within 5 min → `{state:'busy'}`. No lines → `private.cancel_group_round(round, 'empty')`, `{state:'empty'}`. Money: `private.group_payments_ready(round)` = `waiting` → `{state:'waiting'}`; `failed` → `{state:'failed'}` (money cancels). Otherwise sets `submitting_at = now()` and returns `{state:'ready', payment_method: private.group_payment_method(round), min_order, round:{id, service_at}, group:{id, branch_id, channel, saved_address_id, organizer_user_id, organizer_name, contact_phone, notes}, lines:[{menu_item_id, combo_id, quantity, modifier_selections, notes, participant_id, display_name, line_total}]}` (lines ordered by participant name, then position) |
| `finish_group_round_submit(p_round_id uuid, p_order_id uuid, p_error text) returns void` | Success (`p_order_id`): `submitted`, `submitted_at`, `submitting_at = null`, `submit_error = null`; queues `group_order_placed` (push) to `organizer_customer_id`. Failure: `submit_error = left(p_error, 200)`, `submitting_at = null`; queues `group_order_problem` (push and email) to `organizer_customer_id` |
| `group_rounds_due() returns setof uuid` | rounds `locked`, `cutoff_at <= now()`, `submit_error is null`, `submitting_at` null or older than 5 min, group not cancelled; limit 20 |

### 4.6 G1 part F: tick, purge, ready trigger, production

**`private.tick_group_orders()`**, cron `group-orders-tick` every minute. Each step writes only when it has
rows (the quiet-writes rule of `20261216110000_quiet_background_writes.sql`):

1. Lock due rounds: `open` and `cutoff_at <= now()` (group not cancelled) → `locked`, `locked_at`. For each,
   `group_order_locked` email to every participant with an email and at least one line in the round
   (variable `items` = `string_agg(quantity || '× ' || item_name, ', ')`, cut to 200 chars).
2. Reminders: `open`, `cutoff_at` within the next 15 min, `reminder_sent_at is null` → set it; queue
   `group_order_unpicked` (push) to the Organizer with `unpicked` = joined people with no line, when > 0;
   queue `group_order_reminder` emails to people with an email and no line.
3. Expiry: `open`/`locked` rounds with `service_at <= now()` → `private.cancel_group_round(id, 'expired')`
   and `group_order_problem` to the Organizer.
4. Kick: when `exists (select 1 from public.group_rounds_due())`, one `net.http_post` exactly as
   `private.notify_offer_kick()` does, to
   `regexp_replace(private.get_setting('notify_worker_url'), '/notify-worker(\?.*)?$', '/group-orders\1')`
   with body `{"action":"submit_due"}` and `x-worker-secret` when `notify_worker_secret` is set.
   `-- shortcut: the URL is derived from notify_worker_url; add a group_orders_url setting if the functions ever live apart.`
   Any error is a `raise warning`, never a failure.

**`private.purge_group_orders()`**, cron `group-orders-purge` daily at `41 9 * * *` (after wave 0's 09:17
purge): deletes groups whose every round's `service_at` is older than 60 days, and groups with no line
created more than 30 days ago. Cascades remove rounds, participants and lines; `orders.group_order_id`
becomes null; `order_items.recipient_name` keeps the names.

```sql
select cron.unschedule(jobid) from cron.job where jobname in ('group-orders-tick','group-orders-purge');
select cron.schedule('group-orders-tick',  '* * * * *',  $$select private.tick_group_orders()$$);
select cron.schedule('group-orders-purge', '41 9 * * *', $$select private.purge_group_orders()$$);
```

**Ready trigger** `private.tg_orders_group_ready()`, AFTER UPDATE OF status ON `orders` FOR EACH ROW WHEN
`(new.group_order_id is not null and new.status = 'ready' and old.status is distinct from 'ready' and
new.channel = 'pickup')`: queues `group_order_ready` email to `pickup_participant_id` when that row has an
email and is not the Organizer (the Organizer is the order's customer and gets what every diner gets).

**`public.get_branch_production(p_branch_id uuid, p_from timestamptz, p_to timestamptz) returns jsonb`**
(authenticated). `private.staff_has_capability(p_branch_id,'kitchen.access') or ...('reports.view')`
else `forbidden` (42501); `range_too_long` when the range is over 8 days. Returns:

```json
{
  "lines": [{
    "source": "order", "final": true, "due_at": "…", "order_id": "…", "order_number": "A123",
    "held": true, "group_order_id": "…|null", "round_id": "…|null", "event": "Sales lunch|null",
    "round_name": "Lunch|null", "menu_item_id": "…", "combo_id": null, "combo_contents": null,
    "item_name": "Pad Thai", "quantity": 2, "modifiers": [], "notes": null, "station": "wok",
    "recipient_name": "Ann", "drop_point": "Floor 3", "allergens": ["peanut"]
  }],
  "stock": [{ "menu_item_id": "…", "name": "Pad Thai", "stock_quantity": 25, "low_stock_threshold": 5 }]
}
```

Order lines: orders of the branch with status in (`pending`,`confirmed`,`preparing`,`ready`) and
`coalesce(scheduled_for, created_at)` in `[p_from, p_to)`, `final = true`. Group lines: rounds `open`
(`final = false`) or `locked` (`final = true`) of non-cancelled groups with `service_at` in the range,
`source = 'group'`, `station` from `menu_items.station`, `recipient_name = display_name`. `drop_point`
via `order_items.group_participant_id` / `participant_id` → `group_participants.drop_point` (null after
purge). `allergens` from `menu_items.allergens`. `stock`: tracked dishes (`track_stock`) among the lines.

### 4.7 G2: stock at kitchen release and per-order prep time

1. `alter table public.orders add column if not exists prep_minutes integer;` plus
   `orders_prep_minutes_range` check (guarded do-block).
2. `private.order_lead_min(p_prep integer, p_settings jsonb) returns integer` immutable:
   `case when p_prep between 0 and 10080 then p_prep else private.branch_kitchen_lead_min(p_settings) end`.
   An explicit per-order prep time replaces the branch lead, Busy extra included (a big order's time was
   set on purpose).
3. `public.order_items_decrement_stock()` re-created from its `20260918170000` body with one change: the
   order read becomes `select o.branch_id, o.held into v_branch_id, v_held`, and
   `if v_held then new.stock_taken := null; return new; end if;` before the loop. **New meaning of
   NULL on a held order's line: "not taken yet; release takes it".** Legacy NULL lines belong to old,
   never-held orders and are never released. The give-back (`stock_taken is not null`) and take-again
   (`= '[]'`) branches of `private.tg_orders_restore_stock_on_cancel` already skip NULL lines, so a held
   order cancelled and un-cancelled moves no stock; it is not re-created.
4. `private.take_stock_for_order(p_order_id uuid) returns void`: locks the dishes the order's NULL lines
   draw from in id order (as the take-again branch does), then per line (`order by created_at, id`) runs
   the same component loop as the trigger and writes `stock_taken` (`'[]'` when nothing was tracked).
5. `private.release_scheduled_orders()` re-created from its `20261025100000` body: the due test becomes
   `o.scheduled_for - make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)) <= now()`;
   in the loop `perform private.take_stock_for_order(r.id)` before `update ... set held = false`.
6. `private.tg_orders_release_on_progress()`, BEFORE UPDATE OF status ON `orders`, WHEN `(new.held and
   new.status in ('preparing','ready','out_for_delivery','completed') and old.status is distinct from
   new.status)`: `perform private.take_stock_for_order(new.id); new.held := false;`. A booked order staff
   start or complete early has gone to the kitchen; without this its stock would never be taken.
7. `public.release_order_now(p_order_id uuid) returns void` (authenticated): `forbidden` unless
   `private.staff_has_capability(order.branch_id, 'kitchen.access')`; `not_held` unless held and status in
   (`pending`,`confirmed`); then take stock, `held = false`, and the same `order_released` staff in-app row
   the cron writes.
8. `public.set_order_prep_minutes(p_order_id uuid, p_minutes integer) returns void` (authenticated):
   same capability; `not_held` unless held; `invalid_prep_time` outside 0–10080; null clears. The next
   tick releases it if the new time is already due.

TS copies (G2, same commit): `supabase/functions/place-order/kitchen-lead.ts` and
`packages/shared/src/utils/kitchen-lead.ts` gain

```ts
export const LARGE_ORDER_PORTIONS = 10;          // more than this many portions is a big order
export const LARGE_ORDER_EXTRA_DEFAULT_MIN = 15;
export function orderLeadMin(prepMinutes: number | null | undefined, settings: unknown): number;
/** Branch lead + large_order_extra_min (0–240, default 15) when portions > 10; null otherwise. */
export function groupPrepMinutes(settings: unknown, portions: number): number | null;
```

and `kitchen-lead.cases.ts` gains `ORDER_LEAD_CASES` and `GROUP_PREP_CASES`, run by both
`kitchen-lead.test.ts` files.

### 4.8 G1 part G: outbox recipient type

```sql
do $$ declare c text; begin
  for c in select conname from pg_constraint
            where conrelid = 'public.notifications_outbox'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%recipient_type%' loop
    execute format('alter table public.notifications_outbox drop constraint %I', c);
  end loop;
  alter table public.notifications_outbox add constraint notifications_outbox_recipient_type_check
    check (recipient_type in ('customer','staff','driver','group_participant')) not valid;
  alter table public.notifications_outbox validate constraint notifications_outbox_recipient_type_check;
end $$;
```

`recipient_id` = `group_participants.id`. Only email rows are ever queued for this type.

---

## 5. State machines

### 5.1 Round (`group_order_rounds.status`)

| From | Event | To | Who | Side effects |
|---|---|---|---|---|
| — | create / `add_round` | `open` | Organizer | |
| `open` | `cutoff_at` passes | `locked` | tick | `group_order_locked` to people with email and lines |
| `open` | `lock` | `locked` | Organizer | none (sent at `cutoff_at`) |
| `open`/`locked` | `send_now` | `locked` (`cutoff_at = now`) | Organizer | edge submits at once |
| `locked` | `reopen` (new cutoff) | `open` | Organizer | |
| `locked` | claim: payments `waiting` | `locked` | edge | retried each tick |
| `locked` | claim: no lines | `cancelled` (`empty`) | edge | `group_order_problem` |
| `locked` | place-order 201 | `submitted` | edge | `group_order_placed` |
| `locked` | place-order refusal | `locked` + `submit_error` | edge | `group_order_problem`; the tick skips it until the Organizer fixes and sends again |
| `submitted` | `reopen`, order still held and pending/confirmed, `group_can_reopen` | `open` | Organizer | held order cancelled `group_reopened` |
| `open`/`locked` | `cancel` | `cancelled` | Organizer, money (payment failed), tick (`service_at` passed) | `group_order_cancelled` |
| `submitted` | `cancel`, order still held and pending/confirmed | `cancelled` | Organizer, money | order cancelled; else `already_in_kitchen` |
| `submitted` | order released, ready, completed | `submitted` | kitchen | the order row tells; `group_order_ready` to the pickup person |

"Reopen until the order goes to the kitchen" (owner default) is exactly the `submitted → open` row: allowed
while the order is held, refused once released.

### 5.2 Participant (`group_participants.status`)

| From | Event | To |
|---|---|---|
| — | `invite` | `invited` (no token) |
| — | `add_participant`, create (Organizer, pickup person), `clone` | `joined` (no token) |
| — | `join` (new name) | `joined` (token) |
| `invited`/`joined` without token | `join` with the same name | `joined` (token; claimed) |
| any | `personal_link` | same status, new token |
| `invited`/`joined` | `remove_participant` | `removed` (lines in live rounds deleted) |

`confirmed_at` set on every non-empty save. `paid_at` independent of status.

### 5.3 Group (derived, never stored)

`cancelled` when `cancelled_at` is set; else `open` when any round is `open`; else `sending` when any
round is `locked`; else `sent` when every live round is `submitted`. The UI names: `status.open`,
`status.locked`, `status.submitted`, `status.cancelled`.

### 5.4 Order (existing machine, unchanged)

A submitted round is one `orders` row: `held = true` until `service_at − order_lead_min(prep_minutes)`,
then released by the cron, by `release_order_now`, or by staff moving it to `preparing` or later. From
then on it is an ordinary order (board, ready, completed, cancel and refund flows).

---

## 6. Seam with the money spec

The money spec (another wave-2 team) owns every card movement. This spec provides the places it plugs in
and never calls Stripe.

| Moment | This spec | Money spec |
|---|---|---|
The wiring itself is specified once, in the money spec §19 (cross-check, 2026-12-16): migration
`20261222100000_group_payments.sql` (G1 step 2), `group-orders` step 2 (G3), place-order v12.3 (LANE-GP),
the pay UI and keys (G4 step 2). Wave 3, after both wave-2 halves are live.

| Moment | This spec (wave 2) | Wave 3 (money spec §19) |
|---|---|---|
| Group creation | `create_group_order` stores `pay`; card modes refused while `group_card_pay_ready` is the stub | stub replaced; the setup page places the Host guarantee hold (`hold` action) before showing the share link |
| A Participant confirms picks | `save_group_lines` sets `confirmed_at`, totals returned to the page | the `save_lines` answer carries the hold to confirm (no extra round trip); `hold`, `hold_status` actions |
| Cutoff (`open → locked`) | status change on `group_order_rounds` | nothing at lock; holds are captured after submit |
| Submit | asks `private.group_payments_ready(round)`: `ready` → place-order; `waiting` → retry next tick; `failed` → nothing (the function has cancelled the round) | card groups submit with `payment_plan: 'split'`, then `planSettlement` → `lockSplitPayments` |
| After submit | `orders.group_order_id`, `orders.group_round_id`, `order_items.group_participant_id` | payments rows attached to the order (several per order) |
| Reopen after submit | asks `private.group_can_reopen(round)` | false once any share is captured |
| Leave / remove / cancel before submit | participant `removed`, round `cancelled` (trigger-visible) | triggers release holds and refund early captures |
| Paid tracking | roster shows `paid_at`; Organizer toggles `manual` | a trigger sets `paid_at`, `paid_via = 'card'`; the Host's settlement link (`/r/[restaurant]/[branch]/pay/[token]`) shows on the organizer page with Copy |
| Per-person amounts | roster shows food per person (`sum(line_total)`) | `splitOrderCharges` from `@favornoms/shared` (`packages/shared/src/utils/group-money.ts`, slice MC1) |

Until wave 3, every group pays at pickup or on delivery with cash (`payment_method: 'cash'`), and only
where the branch's payment matrix allows cash for booked orders. Group ordering is on for demo 3333 only,
so no real restaurant is exposed to unpaid groups.

---

## 7. Edge function `group-orders` and the place-order lane slot

### 7.1 Files and deploy

`supabase/functions/group-orders/index.ts` (I/O), `group-rules.ts` (pure; imports only
`../_shared/order-pricing.ts`), `group-rules.test.ts` (Deno). Deployed `verify_jwt=false` (as place-order;
participants call with the publishable key, the worker with `x-worker-secret` only). Management API file
list: `index.ts`, `group-rules.ts`, `../_shared/order-pricing.ts`. Callers append `FUNCTION_REGION_QUERY`
(`supabase.functions.invoke(\`group-orders?${FUNCTION_REGION_QUERY}\`, { body })`).

Identity is decided by Postgres, not by an Auth API call: the function builds a client with the caller's
`Authorization` header and the anon key and calls `group_lines_context`; a forged or expired JWT fails
there. Writes use the service-role client.

### 7.2 Actions

| Action | Body | Who | Steps | Answer |
|---|---|---|---|---|
| `save_lines` | `{share_token, participant_token, round_id, lines}` or `{group_id, participant_id, round_id, lines}` | Participant / Organizer | context RPC → one `Promise.all` of `menu_items` (id, branch_id, name, price, is_active, category_id, available_channels, out_of_stock, sold_out_until), `combo_sets` (id, branch_id, name, total_price, is_active, archived_at) and the dish groups read (LANE-1 select, M §5.4) → `priceGroupLines` → per-person budget pre-check → `save_group_lines` | 200 `{lines, my_total, round_total}` |
| `assign_many` | `{group_id, round_id, participant_ids[], line}` | Organizer | the one line validated and priced once; `save_group_lines(..., p_append => true, p_by_organizer => true)` per person (stops at the first refusal and reports who) | 200 `{added, refused?:{participant_id, error}}` |
| `send_now` | `{group_id, round_id}` | Organizer | `manage_group_order(group, 'send_now', {round_id})` with the caller's client (proves the Organizer), then **submit** | 200 `{state:'submitted', order_id, order_number}`, 202 `{state:'waiting'}`, 409 `{error:'submit_failed', reason}` |
| `submit_due` | `{}` + `x-worker-secret` when `NOTIFY_WORKER_SECRET` is set | tick | `group_rounds_due()`, then **submit** each, one at a time | 200 `{submitted, failed, waiting}` |

**submit(round)**: `claim_group_round_submit` → unless `state = 'ready'`, stop. `sumMoney(line_total)` <
`min_order` → finish with `below_minimum`. Body = `placeOrderBody(claim)` (pure, §7.3). `fetch` place-order
`?${FUNCTION_REGION_QUERY}` with `Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}` (dispatch-driver was
called the same way). 201 → `finish(round, order_id, null)`. 409 `group_already_submitted` → nothing to write
(`waiting`: another send has the round; the next claim finds its order). Any other status → `finish(round, null, error_code[:item_id])`. A network failure leaves
`submitting_at` set; the claim's repair path or the 5-minute lease covers it.

Refusals (JSON `{error, ...}`): 400 `bad_request`, `too_many_lines`; 403 `forbidden`,
`group_ordering_off`; 404 `group_not_found`; 409 `round_closed`, `item_unavailable {item_id}`,
`not_on_group_menu {item_id}`, `modifier_selection_invalid {item_id, ...refusal}`, `over_budget {limit,
total}`, `over_group_budget {limit, total}`; 429 `rate_limited` (the edge adds
`check_rate_limit('group_save:'||participant_id, 60, 600)`).

### 7.3 `group-rules.ts` (pure)

```ts
export interface RoundLimits { allowed_item_ids: string[] | null; allowed_combo_ids: string[] | null; allowed_category_ids: string[] | null }
export function allowedOnRound(line: { menu_item_id?: string; combo_id?: string; category_id?: string | null }, r: RoundLimits): boolean;
export interface GroupLineIn { menu_item_id?: string; combo_id?: string; quantity: number; notes?: string; modifier_selections?: unknown }
export type GroupLineRefusal = { error: 'item_unavailable' | 'not_on_group_menu' | 'modifier_selection_invalid' | 'bad_request' | 'too_many_lines'; item_id?: string; [k: string]: unknown };
/** Validates and prices with order-pricing.ts (picksOf, checkSelection, priceSelection, unitPrice4, lineTotal). */
export function priceGroupLines(lines: GroupLineIn[], menu: MenuLookup, channel: 'pickup' | 'delivery', limits: RoundLimits, now: Date):
  { ok: true; lines: PricedGroupLine[]; total: number } | { ok: false; refusal: GroupLineRefusal };
export function budgetRefusal(total: number, perPerson: number | null): { error: 'over_budget'; limit: number; total: number } | null;
export function portionsOf(lines: { quantity: number }[]): number;
/** The internal place-order body; dishes and combos split; each line tagged with its person. */
export function placeOrderBody(claim: SubmitClaim): Record<string, unknown>;
```

Availability, the same rules as place-order: active, branch matches, `available_channels` empty or
including the channel, not `out_of_stock`, `sold_out_until` not in the future; combos active and not
archived. `MenuLookup.groupsOf(menuItemId)` comes from `coreGroupsOf(rows, branchId)` (LANE-G extracts it
from place-order, so both build `CoreGroup[]` one way).

`placeOrderBody(claim)`:

```ts
{
  branch_id, channel, source: 'web',
  customer_name: organizer_name, customer_phone: contact_phone,      // the Organizer's own customer record
  saved_address_id /* delivery only */, customer_notes: notes ?? undefined,
  payment_method, scheduled_for: round.service_at,
  items:  dishLines.map(l => ({ menu_item_id, quantity, notes, modifier_selections, group_participant_id: l.participant_id, recipient_name: l.display_name })),
  combos: comboLines.map(l => ({ combo_id, quantity, notes, group_participant_id: l.participant_id, recipient_name: l.display_name })),
  group_order_id: group.id, group_round_id: round.id, acting_user_id: group.organizer_user_id,
}
```

The pickup person is not sent as `customer_name` (place-order writes it onto the Organizer's customer
row); the ticket shows it from the group embed.

### 7.4 LANE-G: place-order v12.2 (the lane agent's slot)

Files: `supabase/functions/place-order/index.ts`, `CHANGELOG.md`, `supabase/functions/_shared/order-pricing.ts`,
`order-pricing.cases.ts`, `order-pricing.test.ts`. No new file, so the Management API list does not grow.

1. `order-pricing.ts`: export `coreGroupsOf(rows, branchId): Map<string, CoreGroup[]>` (the "build
   `CoreGroup[]` per dish" code from M §5.4, moved, behaviour unchanged); `consolidateLines` keys gain
   `|${group_participant_id ?? ''}|${recipient_name ?? ''}` for items and combos, and the merged line
   keeps both fields. Ordinary orders carry neither, so their keys are unchanged. Cases: two people's equal
   lines stay apart; one person's equal lines merge.
2. `index.ts`, request type: `group_order_id?`, `group_round_id?`, `acting_user_id?`;
   `items[].group_participant_id?`, `items[].recipient_name?`, the same on `combos[]`.
3. `const internal = !!SERVICE_ROLE_KEY && req.headers.get('authorization') === \`Bearer ${SERVICE_ROLE_KEY}\`;`
   Any group field without `internal` → 403 `{error:'internal_only'}`. `internal` without
   `group_order_id` → 400 `internal_needs_group`.
4. Internal: `authedUserId = acting_user_id` (uuid check), no `getUser`, `staffPlaced = false`, no IP or
   phone rate limit; `reward_id`, `promo_code`, `gift_card_code`, `discount_percent`, `table_*`,
   `session_id`, `customer_lookup_phone` → 400 `group_field_refused`.
5. Gate: `edgeHasFeature(ent,'group_ordering') && edgeBranchSwitchOn(settings,'group_ordering')` else
   403 `featureNotEntitledBody('group_ordering')`.
6. Round read: `group_order_rounds` (`id, group_order_id, status, service_at, group_orders!inner(branch_id,
   organizer_user_id)`) must match the branch, the acting user and status `locked`, else 409
   `group_round_not_locked`; `scheduled_for` is taken from the round.
7. `prepMinutes = groupPrepMinutes(settings, portions)`; `held = scheduled − now >
   orderLeadMin(prepMinutes, settings) × 60 000` (for every order; `orderLeadMin(null, s)` is today's
   `kitchenLeadMin(s)`, so ordinary orders are unchanged).
8. `orders` insert adds `group_order_id`, `group_round_id`, `prep_minutes`; `order_items` insert adds
   `group_participant_id`, `recipient_name` (trimmed, ≤ 60).
9. 23505 on `orders_group_round_live_uniq` → 409 `{error:'group_already_submitted', order_id}` (read back).
10. CHANGELOG `v12.2`: owner request (A1/A4), migrations G1 and G2, the internal mode, the new refusals,
    deploy order (§13.3).

---

## 8. Notifications

### 8.1 Catalog file

New `supabase/functions/_shared/notify-catalog-group.ts` (pure, imports nothing):

```ts
export const GROUP_CATALOG: Record<string, CatalogEntry-shaped object>;     // 8 entries below; wave 3 adds group_order_hold_renew (money §19.5)
export function groupLinkPath(vars: Record<string, unknown>): string;      // storefront_path + group_rel / host_rel
export function groupTimeVars(vars: Record<string, unknown>, locale: 'en'|'es'|'vi'|'th'): { service_time?: string; cutoff_time?: string };
```

`groupLinkPath` accepts only `/g/<64 hex>` (`group_rel`) and `/group/<uuid>` (`host_rel`); otherwise
`storefront_path ?? '/'`. `groupTimeVars` formats `service_at` / `cutoff_at` with
`Intl.DateTimeFormat(locale, { timeZone: vars.timezone, weekday: 'short', hour: 'numeric', minute: '2-digit' })`
(falls back to the UTC zone on a bad zone, never throws).

Edits in wave 0's files:

- `notify-catalog.ts` (made by registry step **R-3**, money spec §20.2, the only wave 2-3 owner of that file):
  `import { GROUP_CATALOG, groupLinkPath } from './notify-catalog-group.ts';`,
  `...GROUP_CATALOG` in `CATALOG`, and first line of `notifyLink`:
  `if (template.startsWith('group_order_')) return { app: 'web', path: groupLinkPath(vars) };`
- `notify-worker/index.ts` (G3): recipient profile for `group_participant` reads
  `group_participants.select('email, language, status')` (removed → `SkipError('participant_removed')`;
  push → `SkipError('no_push')`); before rendering a `group_order_*` row,
  `Object.assign(vars, groupTimeVars(vars, locale))`. The address comes from the row, never from
  `variables`, as for customers.

CTA: wave 0's generic "open" CTA key (if `CtaKey` has none, R-3 adds `open` to `COMMON.cta` with the lines above:
en "Open", es "Abrir", vi "Mở", th "เปิด").

### 8.2 Entries (title / body), recipients and channels

Variables: `{group_title}`, `{organizer}`, `{storefront}` (worker), `{service_time}`, `{cutoff_time}`
(worker, §8.1), `{order_number}`, `{unpicked}`, `{items}`; links from `group_rel` (Participants) or
`host_rel` (Organizer).

| Key | To, channel, link | en | es | vi | th |
|---|---|---|---|---|---|
| `group_order_invite` | invited Participant, email, `group_rel` | You're invited to a group order / {organizer} invited you to {group_title} at {storefront}. Pick your food by {cutoff_time}. | Te invitaron a un pedido en grupo / {organizer} te invitó a {group_title} en {storefront}. Elige tu comida antes de {cutoff_time}. | Bạn được mời đặt món theo nhóm / {organizer} mời bạn tham gia {group_title} tại {storefront}. Hãy chọn món trước {cutoff_time}. | คุณได้รับเชิญให้สั่งอาหารแบบกลุ่ม / {organizer} ชวนคุณร่วม {group_title} ที่ {storefront} เลือกอาหารก่อน {cutoff_time} |
| `group_order_reminder` | Participant with email and no picks, email, `group_rel` | Picks close soon / Picks for {group_title} close at {cutoff_time}. Add yours now. | Se cierra pronto / Las elecciones para {group_title} cierran a las {cutoff_time}. Agrega la tuya ahora. | Sắp hết giờ chọn món / Hạn chọn món cho {group_title} là {cutoff_time}. Hãy chọn ngay. | ใกล้ปิดรับแล้ว / {group_title} ปิดรับรายการเวลา {cutoff_time} เลือกของคุณตอนนี้เลย |
| `group_order_unpicked` | Organizer (customer), push, `host_rel` | Some people haven't picked / {unpicked} people haven't picked for {group_title}. Picks close at {cutoff_time}. | Faltan personas por elegir / {unpicked} personas aún no eligen para {group_title}. Se cierra a las {cutoff_time}. | Còn người chưa chọn món / {unpicked} người chưa chọn món cho {group_title}. Hạn chót {cutoff_time}. | ยังมีคนไม่ได้เลือก / ยังมี {unpicked} คนที่ยังไม่เลือกใน {group_title} ปิดรับเวลา {cutoff_time} |
| `group_order_locked` | Participant with email and picks, email, `group_rel` | Picks are closed / {group_title} is closed. Your order: {items}. | Se cerraron las elecciones / {group_title} está cerrado. Tu pedido: {items}. | Đã chốt món / {group_title} đã chốt. Món của bạn: {items}. | ปิดรับรายการแล้ว / {group_title} ปิดรับแล้ว รายการของคุณ: {items} |
| `group_order_placed` | Organizer, push, `host_rel` | Group order sent / {group_title} went to {storefront} as order {order_number} for {service_time}. | Pedido en grupo enviado / {group_title} se envió a {storefront} como pedido {order_number} para {service_time}. | Đã gửi đơn nhóm / {group_title} đã gửi tới {storefront}, đơn {order_number} lúc {service_time}. | ส่งออเดอร์กลุ่มแล้ว / {group_title} ส่งถึง {storefront} แล้ว ออเดอร์ {order_number} เวลา {service_time} |
| `group_order_problem` | Organizer, push and email, `host_rel` | Your group order needs you / We couldn't send {group_title}. Open it to fix it before {service_time}. | Tu pedido en grupo necesita atención / No pudimos enviar {group_title}. Ábrelo para arreglarlo antes de {service_time}. | Đơn nhóm cần bạn xử lý / Chưa gửi được {group_title}. Mở để sửa trước {service_time}. | ออเดอร์กลุ่มต้องให้คุณจัดการ / ส่ง {group_title} ไม่สำเร็จ เปิดเพื่อแก้ไขก่อน {service_time} |
| `group_order_ready` | pickup person (not the Organizer), email, `group_rel` | Ready for pickup / {group_title} (order {order_number}) is ready at {storefront}. | Listo para recoger / {group_title} (pedido {order_number}) está listo en {storefront}. | Đã sẵn sàng để lấy / {group_title} (đơn {order_number}) đã sẵn sàng tại {storefront}. | อาหารพร้อมรับแล้ว / {group_title} (ออเดอร์ {order_number}) พร้อมรับที่ {storefront} แล้ว |
| `group_order_cancelled` | Participants with email, email, `group_rel` | Group order cancelled / {group_title} at {storefront} was cancelled. | Pedido en grupo cancelado / {group_title} en {storefront} fue cancelado. | Đơn nhóm đã bị hủy / {group_title} tại {storefront} đã bị hủy. | ยกเลิกออเดอร์กลุ่มแล้ว / {group_title} ที่ {storefront} ถูกยกเลิกแล้ว |

Every entry has all four languages and the same placeholders in each (wave 0's catalog test applies to
spread entries too). Participants never get push (they have no subscription).

### 8.3 Email budget

Brevo free is 300 a day, shared with sign-in mail. Emails go only to people who gave an address (invited
by email, pickup person, payers, "Email me updates"). A 30-person office group where nobody gives an
address sends 0 Participant emails; the worst case (everyone invited by email) is about 3 emails a person.

### 8.4 Language

Participant rows: `group_participants.language`. Organizer rows: `customers.preferred_language` (wave 0
profile). Staff print in their own UI locale (§10.3).

### 8.5 Link fallback (always on, email or not)

Organizer page: Copy link, Share (`navigator.share`, falls back to copy), QR, "Copy reminder" text
(`group.host.reminderText`), per-person "Copy {name}'s link", and the money spec's pay link when present.
The invite page shows the group's state on every open, so a person who misses every message still sees
"Picks closed", "Sent", "Ready".

---

## 9. Storefront (apps/web)

### 9.1 Routes and data loads

| Route | Load (server, one `Promise.all`) | Client calls |
|---|---|---|
| menu page (existing) | `status.features.group_ordering` (F9) | — |
| `/r/[restaurant]/[branch]/group` | `getUser()`; `get_my_group_orders` | — |
| `/r/[restaurant]/[branch]/group/new` | `getUser()` (else redirect to `sign-in?next=`); `group_order_setup`; the storefront status and schedule-policy reads the checkout page already does; menu categories, dishes and combos (the storefront page's loaders); the Organizer's saved addresses (the checkout's query); the Organizer's customer name and phone | `create_group_order` |
| `/r/[restaurant]/[branch]/group/[groupId]` | `getUser()`; `get_group_roster`; menu + `listBranchModifierTree` (for "Pick for") | poll `get_group_roster` 5 s; `manage_group_order`; edge `save_lines`, `assign_many`, `send_now` |
| `/r/[restaurant]/[branch]/g/[token]` | `get_group_order(token, null)` (the participant token lives in the browser, so the server render is the public view); menu + `listBranchModifierTree` | `get_group_order(token, ptoken)` on mount, then every 10 s; `join_group_order`; edge `save_lines` |

Polls run only while `document.visibilityState === 'visible'`, one request in flight, stopped when every
round is `submitted` or `cancelled` and its order is ready or done. No Realtime channel (Free plan: 200
concurrent connections; the roster changes at human speed).

Participant token: `localStorage['favornoms-group:' + shareToken]`. A personal link carries the token in
the fragment (`/g/<share>#p=<token>`), never in the query string or server logs; the page moves it to
localStorage and clears the fragment.

### 9.2 Setup `/group/new`

Phone: one column, sticky "Create group order" at the bottom. Tablet (≥ 768 px): centered card, max
width 42 rem, time and cutoff side by side, rounds as tabs.

Fields: presets ("Office lunch" = pickup, next 12:00 slot the slot list offers, cutoff default; "Custom");
group name (default `setup.nameDefault`); Pickup / Delivery (delivery only when `setup.delivery`; then a
saved-address select, `setup.addressNone` and a link to Account > Addresses when there is none); time
(`buildScheduleDays` with the checkout's inputs for that channel); "Picks close" select from
`cutoffChoices`; budget per person and group budget (optional, `formatMoney` placeholders); menu "Whole
menu / Only these" (categories, then combos and dishes, searchable checkboxes); who picks it up (Me /
someone else: name, email); your phone (prefilled); note; "Add another round" when `party_enabled`
(each round: name, time, cutoff, menu limit); payment line `setup.payAtPickup` / `setup.payOnDelivery`
(wave 3 replaces it with the pay choices of money spec §19.6 when `card_pay`). Server refusals show inline next to their field.

After create: `router.replace('/group/<id>?new=1')`; the share panel opens expanded.

### 9.3 Organizer page `/group/[groupId]`

Phone: header (title, status pill, countdown to the next cutoff, food time); share panel; round tabs
(party); group budget bar; roster as cards; sticky action bar (`Send to restaurant now`, overflow menu with
Stop picks / Reopen, Cancel, Download list, Order this again). Tablet: two columns, roster left (60 %),
share panel, budget and actions right (sticky).

Roster row: name, drop point, picked tick or dash, items summary (`2× Pad Thai, Iced tea`), food total
(`formatMoney`), over-budget badge, Paid toggle (manual) or "Paid by card" (money), overflow: Pick for
{name}, Copy {name}'s link (`personal_link`, then copy `.../g/<share>#p=<token>`), Remove. Buttons:
Add a person, Same dish for several people (dish sheet, then a checklist of names → `assign_many`).

"Pick for {name}" opens the same picker as the invite page (§9.4) in Organizer mode (`CartProvider`
scope `group:<groupId>:<participantId>`), confirm calls `save_lines` with `{group_id, participant_id}`.

After submit: "Sent to the restaurant · order {number}" linking to `/orders/<number>` (the Organizer's own
order page). Problem banner (`submit_error` → `group.errors.*` via `submitErrorKey`) with "Try again"
(`send_now`). Download list: CSV built in the browser (`rosterCsv`, UTF-8 BOM, columns Name, Drop point,
Round, Items, Food total, Paid), file `group-<title>-<date>.csv`.

### 9.4 Invite page `/g/[token]` (Participants, and the Organizer's own picks)

Not joined: card with `join.invited`, title, food time, `status.closesAt`, name field, email field
(labelled `join.emailPickup` when the share link was opened by the named pickup person's claim, else
`join.email` optional), drop point (delivery groups), Join. Signed-in visitors get their name prefilled and
are linked (`user_id`).

Joined: restricted menu (`group-menu.tsx`: category headers, rows of allowed dishes and combos, tap opens the
existing `MenuItemSheet` / `ComboSheet` with `modifierTree`); filter chips Vegetarian, Vegan, Gluten-free
(`dietary_tags`) and "No {allergen}" for each allergen present (`allergens`). The page is wrapped in
`<CartProvider branchId={branchId} scope={\`group:${shareToken}:${roundId}\`}>`, so the existing sheets add
to a cart of their own without touching the diner's cart. Phone: sticky bottom bar with the budget bar
(`pick.budget`) and "My picks (n)" opening a sheet; tablet: menu left, "My picks" panel right. My picks:
lines with steppers and notes, `pick.unsent` while the local cart differs from the saved lines, "Confirm my
picks" → edge `save_lines` (lines from `orderLinesFromCart`), then `pick.confirmed`. Server lines seed an
empty local cart on load (`cartLinesFromGroupLines`). "Save to my account" when signed in and not linked
(re-calls join with the token). Roster strip `host.picked`. Closed rounds read-only with `pick.closedYour`;
submitted rounds show order number and `status.ready` when the order is ready.

### 9.5 Entry points

- Menu page: a "Group order" button (`entry.start`, Users icon) beside the order-type control, only when
  `status.features.group_ordering === true`; it links to `/group/new`.
- Account page: "My group orders" row linking to `/group` (made by registry step R-4 in `account-view.tsx`).

### 9.6 Client code

| File | Contents |
|---|---|
| `apps/web/src/lib/group-api.ts` | thin wrappers: `getGroupSetup`, `createGroup`, `getGroup`, `joinGroup`, `getRoster`, `manageGroup`, `getMyGroups` (`supabase.rpc('…' as never, … as never)`), `saveLines`, `assignMany`, `sendNow` (`functions.invoke` with `FUNCTION_REGION_QUERY`); errors returned as `{code, detail}` |
| `packages/shared/src/utils/group-order.ts` | pure: `cutoffChoices(serviceAt, setup, now)`, `nextOfficeLunch(days, now)`, `budgetState(spent, budget)`, `submitErrorKey(code)`, `rosterCsv(roster, words)`, `cartLinesFromGroupLines(lines, branchId)` |
| `apps/web/src/store/cart.ts` | `createCartStore(branchId, scope = branchId)`, `getCartStore(branchId, scope?)`, `CartProvider({branchId, scope?})`: the store cache key and `cartStorageKey(scope)` use `scope`; the branch check on `add` still uses `branchId`. Ordinary carts are unchanged (scope defaults to the branch) |

---

## 10. Admin (apps/admin)

### 10.1 Kitchen board

- `KITCHEN_ORDER_SELECT` gains `group_order_id, prep_minutes, group:group_orders(title, kind, organizer_name, pickup_person_name)` and `order_items(..., recipient_name)`; `Order`/`OrderItem` types the same (narrow local types, F10). `page.tsx` and the view's `reload()` keep selecting the same constant.
- Ticket header for a group order: `group.badge`, `group.pickupBy`, `group.bigOrder` when `portionsOf(order) > LARGE_ORDER_PORTIONS`.
- Lines grouped by person: `linesByRecipient(order)` → `[{name, lines}]` (names in first-appearance order;
  lines without a name under `group.noName`); each group keeps menu order inside (`linesInMenuOrder`).
  Station filtering applies inside each group; a group with no line at the selected station is hidden.
- Ticket lead uses the order's prep time: `(o) => orderLeadMin(o.prep_minutes, opsSettings) * 60_000` as the
  `TicketLead`, and the Scheduled drawer's `minutesToRelease` uses the same per order.
- Scheduled drawer row: prep time stepper (−5 / +5, `scheduled.prepMin`, Save → `set_order_prep_minutes`)
  and "Send to kitchen now" (confirm → `release_order_now`). Both shown when the board's user has
  `kitchen.access` (the whole board requires it).
- Header link `header.production` to `/b/<branchId>/production` when `hasFeature(ent, 'group_ordering')`
  and the user can see back-office pages.

### 10.2 Production page `/b/[branchId]/production`

Server: `getBranchAccess` with capability `kitchen.access` or `reports.view`; `hasFeature(ent,
'group_ordering')` else `LockedFeature`; reads `get_branch_production(branch, dayStart, dayEnd)` (branch
time zone) and `listKitchenStations`. URL state: `?day=YYYY-MM-DD&event=<orderId|roundId>&station=<key>`.

Phone: day chips (Today + next 6 days), event select, station pills; summary as cards per station
(dish + options, quantity, "not final" part in amber with `notFinalHint`); stock warnings banner; events list
with print buttons. Tablet: summary table left (station → dish → qty final / not final), events right.

`production-model.ts` (pure): `productionSummary(lines, {station, event})` (combos exploded into their
parts via `combo_contents` for order lines; group combo lines stay one row; options key = sorted option
names with quantities), `stockWarnings(lines, stock)` (booked = held order lines + group lines, warn when
booked > `stock_quantity`), `eventsOf(lines)` (orders and rounds with due time, title, people, portions,
final), `prepSheet(lines, event)`, `packList(lines, event)` (drop point → name → lines; no drop point
last), `labelsOf(lines, event)` (one label per portion, `n of total` per line).

### 10.3 Printing (browser)

`apps/admin/src/app/b/[branchId]/production/_components/print-html.ts` (pure HTML builders, all text
escaped like `html-fallback.ts`'s `esc`) and one `printHtml(html, words)` that opens a window, writes,
`print()`s (pop-up blocked → `popupBlocked`).

| Document | Page CSS | Content |
|---|---|---|
| Prep sheet | `@page { size: letter; margin: 0.5in }` (A4 prints too) | event header (title, round, due time, order number, final / not final), per station: dish + options, total qty, notes listed under |
| Pack list | same | per drop point: names, each with their lines and an empty check box |
| Labels 3x2 | `@page { size: 3in 2in; margin: 0 }`, one label per page | name (24 pt bold), dish and options, `nOfTotal`, allergens line, drop point, event title + round, order number, `packedAt` (print time, branch zone) |
| Labels 4x6 | `@page { size: 4in 6in; margin: 0 }` | same, larger |
| Letter sheet (Avery 5163) | `@page { size: letter; margin: 0.5in 0.156in }`, grid 2 × 5 of 4in × 2in, column gap 0.188in, `break-inside: avoid`, page break every 10 | same as 3x2 |

Fonts: `system-ui` stack plus `'Sarabun'` (as the receipt), so Thai and Vietnamese print correctly (the
reason the owner chose browser printing). Words come from the printing user's admin locale.

### 10.4 Settings card and sidebar

- `branch/_components/group-orders-card.tsx`: switch `group_orders_enabled` (shown on unless `false`),
  switch `party_orders_enabled`, number fields for `group_default_cutoff_min` (0–10080), `group_max_people`
  (2–100), `large_order_extra_min` (0–240), `group_min_order` (≥ 0, `({symbol})` label); saves through
  `useSettingsPatch`. Locked (`LockedFeature`) when `!hasFeature(ent,'group_ordering')`. Mounted by one line in
  `branch-settings.tsx`; `branch/page.tsx` passes `groupOrdering={hasFeature(entitlements,'group_ordering')}`.
- Sidebar (made by registry step R-5 after G6 merges, money spec §20.2): `{ href: \`${base}/production\`, label: t('nav.production'), icon: ClipboardList, feature: 'group_ordering', capability: ['kitchen.access','reports.view'] }` next to Kitchen display.
- `sections.ts`: `'production'` added to `BACKOFFICE_NAMESPACES` (registry step R-1).

---

## 11. i18n

New namespaces: web `group`, admin `production` (registered in `scripts/i18n/namespaces.json`, both
`messages.ts` regenerated by `node scripts/i18n/scaffold.mjs` in registry step R-1, money spec §20.2).
Existing files gain keys: admin `kitchen.json` (G5), `branch.json` (G6), `shell.json` (`nav.production`, R-5).
Every key below in all four languages; ICU placeholders identical across languages (the catalog test
enforces it). Wave 3 adds the `pay.*` and payment `errors.*` keys of money spec §19.7 to `group.json`
(G4 step 2), which also cover the `create_group_order` refusals `card_pay_unavailable`,
`card_pay_single_round` and `budget_required`.

### 11.1 web `group.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| entry.start | Group order | Pedido en grupo | Đặt theo nhóm | สั่งแบบกลุ่ม |
| list.title | My group orders | Mis pedidos en grupo | Đơn nhóm của tôi | ออเดอร์กลุ่มของฉัน |
| list.empty | No group orders yet | Aún no hay pedidos en grupo | Chưa có đơn nhóm nào | ยังไม่มีออเดอร์กลุ่ม |
| setup.title | Start a group order | Crear un pedido en grupo | Tạo đơn nhóm | เริ่มออเดอร์กลุ่ม |
| setup.signIn | Sign in to start a group order | Inicia sesión para crear un pedido en grupo | Đăng nhập để tạo đơn nhóm | เข้าสู่ระบบเพื่อเริ่มออเดอร์กลุ่ม |
| setup.officeLunch | Office lunch | Almuerzo de oficina | Bữa trưa văn phòng | มื้อกลางวันที่ออฟฟิศ |
| setup.custom | Custom | Personalizado | Tùy chỉnh | กำหนดเอง |
| setup.name | Group name | Nombre del grupo | Tên nhóm | ชื่อกลุ่ม |
| setup.nameDefault | {name}'s group | Grupo de {name} | Nhóm của {name} | กลุ่มของ {name} |
| setup.pickup | Pickup | Recoger | Tự đến lấy | รับเอง |
| setup.delivery | Delivery | Entrega | Giao hàng | จัดส่ง |
| setup.address | Deliver to | Entregar en | Giao đến | ส่งที่ |
| setup.addressNone | Add a delivery address in your account first. | Primero agrega una dirección en tu cuenta. | Hãy thêm địa chỉ giao hàng trong tài khoản trước. | เพิ่มที่อยู่จัดส่งในบัญชีของคุณก่อน |
| setup.when | Food ready at | Comida lista a las | Món sẵn sàng lúc | อาหารพร้อมเวลา |
| setup.closes | Picks close | Cierre de elecciones | Hạn chọn món | ปิดรับรายการ |
| setup.closesBefore | {minutes} min before ({time}) | {minutes} min antes ({time}) | Trước {minutes} phút ({time}) | ก่อน {minutes} นาที ({time}) |
| setup.budgetPerPerson | Budget per person | Presupuesto por persona | Ngân sách mỗi người | งบต่อคน |
| setup.budgetTotal | Group budget | Presupuesto del grupo | Ngân sách cả nhóm | งบทั้งกลุ่ม |
| setup.optional | Optional | Opcional | Không bắt buộc | ไม่บังคับ |
| setup.menuAll | Whole menu | Todo el menú | Toàn bộ thực đơn | ทั้งเมนู |
| setup.menuSome | Only these | Solo estos | Chỉ những món này | เฉพาะรายการเหล่านี้ |
| setup.pickupPerson | Who picks it up | Quién lo recoge | Ai đến lấy | ใครเป็นคนไปรับ |
| setup.pickupMe | Me | Yo | Tôi | ฉันเอง |
| setup.pickupName | Their name | Su nombre | Tên người đó | ชื่อคนรับ |
| setup.pickupEmail | Their email (we tell them when it's ready) | Su correo (le avisamos cuando esté listo) | Email của họ (chúng tôi báo khi món xong) | อีเมลของเขา (เราจะแจ้งเมื่ออาหารพร้อม) |
| setup.phone | Your phone | Tu teléfono | Số điện thoại của bạn | เบอร์โทรของคุณ |
| setup.note | Note for the restaurant | Nota para el restaurante | Ghi chú cho nhà hàng | หมายเหตุถึงร้าน |
| setup.addRound | Add another round | Agregar otra ronda | Thêm lượt khác | เพิ่มอีกรอบ |
| setup.roundName | Round name (e.g. Lunch) | Nombre de la ronda (p. ej. Almuerzo) | Tên lượt (vd. Bữa trưa) | ชื่อรอบ (เช่น มื้อกลางวัน) |
| setup.payAtPickup | Pay when you pick up | Paga al recoger | Thanh toán khi đến lấy | จ่ายตอนรับอาหาร |
| setup.payOnDelivery | Pay on delivery | Paga al recibir | Thanh toán khi nhận hàng | จ่ายตอนได้รับอาหาร |
| setup.create | Create group order | Crear pedido en grupo | Tạo đơn nhóm | สร้างออเดอร์กลุ่ม |
| host.invite | Invite people | Invitar personas | Mời mọi người | ชวนคนอื่น |
| host.copyLink | Copy link | Copiar enlace | Sao chép liên kết | คัดลอกลิงก์ |
| host.copied | Copied | Copiado | Đã sao chép | คัดลอกแล้ว |
| host.share | Share | Compartir | Chia sẻ | แชร์ |
| host.qr | Show QR code | Mostrar código QR | Hiện mã QR | แสดง QR โค้ด |
| host.inviteEmail | Invite by email (one per line) | Invitar por correo (uno por línea) | Mời qua email (mỗi dòng một địa chỉ) | ชวนทางอีเมล (บรรทัดละหนึ่งอีเมล) |
| host.inviteSend | Send invites | Enviar invitaciones | Gửi lời mời | ส่งคำเชิญ |
| host.emailHint | If someone doesn't get the email, send them the link. | Si alguien no recibe el correo, envíale el enlace. | Nếu ai đó không nhận được email, hãy gửi liên kết cho họ. | ถ้าใครไม่ได้รับอีเมล ส่งลิงก์ให้เขาแทน |
| host.reminderText | Pick your food for {title} by {time}: {link} | Elige tu comida para {title} antes de las {time}: {link} | Chọn món cho {title} trước {time}: {link} | เลือกอาหารสำหรับ {title} ก่อน {time}: {link} |
| host.copyReminder | Copy reminder | Copiar recordatorio | Sao chép lời nhắc | คัดลอกข้อความเตือน |
| host.remind | Remind people who haven't picked | Recordar a quienes no han elegido | Nhắc người chưa chọn món | เตือนคนที่ยังไม่เลือก |
| host.reminded | {count, plural, =0 {No one to email} one {Emailed # person} other {Emailed # people}} | {count, plural, =0 {Nadie a quien escribir} one {Se escribió a # persona} other {Se escribió a # personas}} | {count, plural, =0 {Không có ai để gửi email} other {Đã gửi email cho # người}} | {count, plural, =0 {ไม่มีใครให้ส่งอีเมล} other {ส่งอีเมลถึง # คนแล้ว}} |
| host.picked | {picked} of {total} picked | {picked} de {total} eligieron | {picked}/{total} người đã chọn | เลือกแล้ว {picked} จาก {total} คน |
| host.addPerson | Add a person | Agregar persona | Thêm người | เพิ่มคน |
| host.pickFor | Pick for {name} | Elegir para {name} | Chọn món cho {name} | เลือกให้ {name} |
| host.sameDish | Same dish for several people | Mismo plato para varias personas | Cùng một món cho nhiều người | เมนูเดียวกันให้หลายคน |
| host.sameDishWho | Who gets this? | ¿Quién lo recibe? | Ai nhận món này? | ใครได้เมนูนี้บ้าง |
| host.personalLink | Copy {name}'s link | Copiar el enlace de {name} | Sao chép liên kết của {name} | คัดลอกลิงก์ของ {name} |
| host.remove | Remove | Quitar | Xóa | ลบ |
| host.paid | Paid | Pagado | Đã trả | จ่ายแล้ว |
| host.paidByCard | Paid by card | Pagado con tarjeta | Đã trả bằng thẻ | จ่ายด้วยบัตรแล้ว |
| host.sendNow | Send to restaurant now | Enviar al restaurante ahora | Gửi cho nhà hàng ngay | ส่งให้ร้านตอนนี้ |
| host.stopPicks | Stop picks | Cerrar elecciones | Dừng chọn món | หยุดรับรายการ |
| host.reopen | Reopen picks | Reabrir elecciones | Mở lại chọn món | เปิดรับรายการอีกครั้ง |
| host.cancel | Cancel group order | Cancelar pedido en grupo | Hủy đơn nhóm | ยกเลิกออเดอร์กลุ่ม |
| host.cancelConfirm | Cancel this group order for everyone? | ¿Cancelar este pedido en grupo para todos? | Hủy đơn nhóm này cho mọi người? | ยกเลิกออเดอร์กลุ่มนี้สำหรับทุกคน? |
| host.download | Download list | Descargar lista | Tải danh sách | ดาวน์โหลดรายชื่อ |
| host.repeat | Order this again | Pedir esto de nuevo | Đặt lại như lần trước | สั่งแบบนี้อีกครั้ง |
| host.sent | Sent to the restaurant · order {number} | Enviado al restaurante · pedido {number} | Đã gửi nhà hàng · đơn {number} | ส่งให้ร้านแล้ว · ออเดอร์ {number} |
| host.problem | We couldn't send this round: {reason} | No pudimos enviar esta ronda: {reason} | Chưa gửi được lượt này: {reason} | ส่งรอบนี้ไม่สำเร็จ: {reason} |
| host.tryAgain | Try again | Intentar de nuevo | Thử lại | ลองอีกครั้ง |
| host.groupTotal | Group total {total} | Total del grupo {total} | Tổng cả nhóm {total} | ยอดรวมกลุ่ม {total} |
| host.overBudget | Over budget | Excede el presupuesto | Vượt ngân sách | เกินงบ |
| csv.name / csv.dropPoint / csv.round / csv.items / csv.total / csv.paid | Name / Drop point / Round / Items / Food total / Paid | Nombre / Punto de entrega / Ronda / Platos / Total comida / Pagado | Tên / Điểm giao / Lượt / Món / Tổng tiền món / Đã trả | ชื่อ / จุดส่ง / รอบ / รายการ / ยอดอาหาร / จ่ายแล้ว |
| status.open | Taking picks | Recibiendo elecciones | Đang nhận món | กำลังรับรายการ |
| status.locked | Picks closed | Elecciones cerradas | Đã chốt món | ปิดรับรายการแล้ว |
| status.submitted | Sent | Enviado | Đã gửi | ส่งแล้ว |
| status.cancelled | Cancelled | Cancelado | Đã hủy | ยกเลิกแล้ว |
| status.ready | Ready for pickup | Listo para recoger | Sẵn sàng để lấy | พร้อมรับแล้ว |
| status.closesAt | Picks close at {time} | Se cierra a las {time} | Chốt món lúc {time} | ปิดรับเวลา {time} |
| join.invited | {organizer} invited you | {organizer} te invitó | {organizer} đã mời bạn | {organizer} ชวนคุณ |
| join.name | Your name | Tu nombre | Tên của bạn | ชื่อของคุณ |
| join.email | Email me updates (optional) | Envíame novedades (opcional) | Gửi cập nhật qua email (không bắt buộc) | ส่งอัปเดตทางอีเมล (ไม่บังคับ) |
| join.emailPickup | Your email (we tell you when it's ready) | Tu correo (te avisamos cuando esté listo) | Email của bạn (chúng tôi báo khi món xong) | อีเมลของคุณ (เราจะแจ้งเมื่ออาหารพร้อม) |
| join.dropPoint | Where to drop it (e.g. Floor 3) | Dónde dejarlo (p. ej. Piso 3) | Giao đến đâu (vd. Tầng 3) | จุดส่ง (เช่น ชั้น 3) |
| join.button | Join | Unirme | Tham gia | เข้าร่วม |
| pick.vegetarian | Vegetarian | Vegetariano | Món chay | มังสวิรัติ |
| pick.vegan | Vegan | Vegano | Thuần chay | วีแกน |
| pick.glutenFree | Gluten-free | Sin gluten | Không gluten | ไม่มีกลูเตน |
| pick.hideAllergen | No {allergen} | Sin {allergen} | Không có {allergen} | ไม่มี {allergen} |
| pick.myPicks | My picks | Mis elecciones | Món tôi chọn | รายการของฉัน |
| pick.empty | Nothing picked yet | Aún no eliges nada | Chưa chọn món nào | ยังไม่ได้เลือก |
| pick.budget | {spent} of {budget} | {spent} de {budget} | {spent} / {budget} | {spent} จาก {budget} |
| pick.confirm | Confirm my picks | Confirmar mis elecciones | Xác nhận món của tôi | ยืนยันรายการของฉัน |
| pick.confirmed | Confirmed at {time} | Confirmado a las {time} | Đã xác nhận lúc {time} | ยืนยันแล้วเวลา {time} |
| pick.unsent | Changes not sent yet | Cambios sin enviar | Thay đổi chưa được gửi | ยังไม่ได้ส่งการเปลี่ยนแปลง |
| pick.saveToAccount | Save to my account | Guardar en mi cuenta | Lưu vào tài khoản | บันทึกไว้ในบัญชีของฉัน |
| pick.closedYour | Picks are closed. Your order: | Las elecciones cerraron. Tu pedido: | Đã chốt món. Món của bạn: | ปิดรับรายการแล้ว รายการของคุณ: |
| errors.group_not_found | This link doesn't work anymore. Ask the organizer for a new one. | Este enlace ya no funciona. Pide uno nuevo al organizador. | Liên kết này không còn dùng được. Hãy xin người tổ chức liên kết mới. | ลิงก์นี้ใช้ไม่ได้แล้ว ขอลิงก์ใหม่จากผู้จัด |
| errors.group_closed | This group order is closed. | Este pedido en grupo está cerrado. | Đơn nhóm này đã đóng. | ออเดอร์กลุ่มนี้ปิดแล้ว |
| errors.round_closed | Picks for this round are closed. | Las elecciones de esta ronda cerraron. | Lượt này đã chốt món. | รอบนี้ปิดรับรายการแล้ว |
| errors.group_full | This group is full. | Este grupo está lleno. | Nhóm đã đủ người. | กลุ่มนี้เต็มแล้ว |
| errors.name_taken | Someone in this group already uses that name. Add an initial. | Alguien del grupo ya usa ese nombre. Agrega una inicial. | Trong nhóm đã có người dùng tên này. Hãy thêm chữ viết tắt. | มีคนในกลุ่มใช้ชื่อนี้แล้ว เติมอักษรย่อต่อท้าย |
| errors.rate_limited | Too many tries. Wait a few minutes. | Demasiados intentos. Espera unos minutos. | Quá nhiều lần thử. Hãy đợi vài phút. | ลองบ่อยเกินไป รอสักครู่ |
| errors.over_budget | That's over the budget of {budget} per person. | Supera el presupuesto de {budget} por persona. | Vượt ngân sách {budget} mỗi người. | เกินงบคนละ {budget} |
| errors.over_group_budget | The group budget is used up. | Se acabó el presupuesto del grupo. | Ngân sách nhóm đã hết. | งบของกลุ่มหมดแล้ว |
| errors.not_on_group_menu | {item} isn't on this group's menu. | {item} no está en el menú de este grupo. | {item} không có trong thực đơn của nhóm. | {item} ไม่อยู่ในเมนูของกลุ่มนี้ |
| errors.item_unavailable | {item} isn't available right now. | {item} no está disponible ahora. | {item} hiện không có. | {item} ไม่มีจำหน่ายตอนนี้ |
| errors.modifier_selection_invalid | Check the options for {item}. | Revisa las opciones de {item}. | Hãy kiểm tra lựa chọn của {item}. | ตรวจตัวเลือกของ {item} อีกครั้ง |
| errors.too_many_lines | That's too many dishes for one order. | Son demasiados platos para un pedido. | Quá nhiều món cho một đơn. | จำนวนรายการมากเกินไปสำหรับหนึ่งออเดอร์ |
| errors.group_ordering_off | This restaurant isn't taking group orders right now. | Este restaurante no acepta pedidos en grupo ahora. | Nhà hàng hiện không nhận đơn nhóm. | ร้านนี้ยังไม่รับออเดอร์กลุ่มตอนนี้ |
| errors.party_off | This restaurant takes one round per group. | Este restaurante acepta una ronda por grupo. | Nhà hàng chỉ nhận một lượt mỗi nhóm. | ร้านนี้รับกลุ่มละหนึ่งรอบ |
| errors.pay_at_pickup_off | This restaurant doesn't take pay-at-pickup for booked orders. | Este restaurante no acepta pago al recoger en pedidos programados. | Nhà hàng không nhận thanh toán khi lấy cho đơn đặt trước. | ร้านนี้ไม่รับจ่ายตอนรับสำหรับออเดอร์จองล่วงหน้า |
| errors.delivery_off | This restaurant isn't delivering right now. | Este restaurante no está entregando ahora. | Nhà hàng hiện không giao hàng. | ร้านนี้ยังไม่จัดส่งตอนนี้ |
| errors.scheduling_off | This restaurant isn't taking booked orders. | Este restaurante no acepta pedidos programados. | Nhà hàng không nhận đơn đặt trước. | ร้านนี้ไม่รับออเดอร์จองล่วงหน้า |
| errors.too_soon | Pick a time at least {minutes} min from now. | Elige una hora al menos {minutes} min desde ahora. | Hãy chọn giờ cách bây giờ ít nhất {minutes} phút. | เลือกเวลาที่ห่างจากตอนนี้อย่างน้อย {minutes} นาที |
| errors.too_far_ahead | That's too far ahead. | Es demasiado adelante. | Thời gian đó quá xa. | ไกลเกินไป |
| errors.cutoff_too_late | Picks must close at least {minutes} min before the food is ready. | Las elecciones deben cerrar al menos {minutes} min antes. | Phải chốt món ít nhất {minutes} phút trước giờ lấy. | ต้องปิดรับรายการก่อนเวลาอาหารพร้อมอย่างน้อย {minutes} นาที |
| errors.cutoff_past | Pick a closing time in the future. | Elige una hora de cierre futura. | Hãy chọn giờ chốt trong tương lai. | เลือกเวลาปิดรับที่ยังไม่ผ่านไป |
| errors.closed_at_service_time | The restaurant is closed at that time. | El restaurante está cerrado a esa hora. | Nhà hàng đóng cửa vào giờ đó. | ร้านปิดในเวลานั้น |
| errors.address_not_found | Pick one of your saved addresses. | Elige una de tus direcciones guardadas. | Hãy chọn một địa chỉ đã lưu. | เลือกที่อยู่ที่บันทึกไว้ |
| errors.menu_limit_invalid | Some dishes in the menu limit are gone. Pick again. | Algunos platos del límite ya no existen. Elige de nuevo. | Một số món trong giới hạn không còn. Hãy chọn lại. | บางเมนูที่เลือกไว้ไม่มีแล้ว เลือกใหม่อีกครั้ง |
| errors.already_in_kitchen | The kitchen has started this order, so it can't change now. | La cocina ya empezó este pedido; ya no se puede cambiar. | Bếp đã bắt đầu làm đơn này nên không thể thay đổi. | ครัวเริ่มทำออเดอร์นี้แล้ว แก้ไขไม่ได้ |
| errors.budget_below_picks | Someone has already picked more than that. | Alguien ya eligió más que eso. | Đã có người chọn vượt mức đó. | มีคนเลือกเกินจำนวนนั้นแล้ว |
| errors.below_minimum | The group needs at least {minimum} in food. | El grupo necesita al menos {minimum} en comida. | Nhóm cần đặt ít nhất {minimum}. | กลุ่มต้องสั่งอาหารอย่างน้อย {minimum} |
| errors.empty | Nobody picked anything. | Nadie eligió nada. | Chưa ai chọn món. | ยังไม่มีใครเลือกอะไร |
| errors.generic | Something went wrong. Try again. | Algo salió mal. Inténtalo de nuevo. | Đã có lỗi. Hãy thử lại. | เกิดข้อผิดพลาด ลองอีกครั้ง |

`submitErrorKey(code)`: `branch_closed_at_scheduled_time`, `outside_scheduling_window` →
`closed_at_service_time`; `payment_method_not_accepted` → `pay_at_pickup_off`; `feature_not_entitled` →
`group_ordering_off`; `item_unavailable`, `item_inactive`, `out_of_stock`, `combo_unavailable` →
`item_unavailable`; `modifier_selection_invalid`, `below_minimum`, `empty` → themselves; anything else →
`generic`.

### 11.2 admin

| File / key | en | es | vi | th |
|---|---|---|---|---|
| kitchen `group.badge` | Group · {title} | Grupo · {title} | Nhóm · {title} | กลุ่ม · {title} |
| kitchen `group.pickupBy` | Pickup: {name} | Recoge: {name} | Người lấy: {name} | ผู้รับ: {name} |
| kitchen `group.bigOrder` | Big order · {portions} portions | Pedido grande · {portions} porciones | Đơn lớn · {portions} phần | ออเดอร์ใหญ่ · {portions} ที่ |
| kitchen `group.noName` | Everyone | Todos | Chung | ส่วนกลาง |
| kitchen `scheduled.prep` | Prep time | Tiempo de preparación | Thời gian chuẩn bị | เวลาเตรียม |
| kitchen `scheduled.prepMin` | {minutes} min | {minutes} min | {minutes} phút | {minutes} นาที |
| kitchen `scheduled.prepSave` | Save | Guardar | Lưu | บันทึก |
| kitchen `scheduled.sendNow` | Send to kitchen now | Enviar a cocina ahora | Gửi vào bếp ngay | ส่งเข้าครัวตอนนี้ |
| kitchen `scheduled.sendNowConfirm` | Send this order to the kitchen now? | ¿Enviar este pedido a la cocina ahora? | Gửi đơn này vào bếp ngay? | ส่งออเดอร์นี้เข้าครัวตอนนี้? |
| kitchen `header.production` | Production | Producción | Sản xuất | สรุปการผลิต |
| shell `nav.production` | Production | Producción | Sản xuất | สรุปการผลิต |
| production `title` | Production | Producción | Sản xuất | สรุปการผลิต |
| production `today` | Today | Hoy | Hôm nay | วันนี้ |
| production `allEvents` | All orders and groups | Todos los pedidos y grupos | Tất cả đơn và nhóm | ทุกออเดอร์และกลุ่ม |
| production `allStations` | All stations | Todas las estaciones | Tất cả quầy | ทุกสถานี |
| production `dish` | Dish | Plato | Món | เมนู |
| production `qty` | Qty | Cant. | SL | จำนวน |
| production `final` | Final | Final | Đã chốt | ยืนยันแล้ว |
| production `notFinal` | Not final | No final | Chưa chốt | ยังไม่สรุป |
| production `notFinalHint` | Groups still taking picks. These numbers can change. | Grupos que aún reciben elecciones. Las cifras pueden cambiar. | Nhóm vẫn đang nhận món. Số lượng có thể thay đổi. | กลุ่มที่ยังรับรายการอยู่ ตัวเลขอาจเปลี่ยน |
| production `stockWarn` | {dish}: booked {booked}, in stock {stock} | {dish}: reservado {booked}, en stock {stock} | {dish}: đã đặt {booked}, tồn kho {stock} | {dish}: จองแล้ว {booked} มีในสต็อก {stock} |
| production `events` | Orders and groups | Pedidos y grupos | Đơn và nhóm | ออเดอร์และกลุ่ม |
| production `people` | {count, plural, one {# person} other {# people}} | {count, plural, one {# persona} other {# personas}} | {count, plural, other {# người}} | {count, plural, other {# คน}} |
| production `printPrep` | Prep sheet | Hoja de preparación | Phiếu chuẩn bị | ใบเตรียม |
| production `printPack` | Pack list | Lista de empaque | Danh sách đóng gói | ใบแพ็ก |
| production `printLabels` | Labels | Etiquetas | Nhãn | สติกเกอร์ |
| production `labelSize` | Label size | Tamaño de etiqueta | Cỡ nhãn | ขนาดสติกเกอร์ |
| production `size3x2` | 3 × 2 in | 3 × 2 pulg | 3 × 2 in | 3 × 2 นิ้ว |
| production `size4x6` | 4 × 6 in | 4 × 6 pulg | 4 × 6 in | 4 × 6 นิ้ว |
| production `sizeLetter` | Letter sheet (Avery 5163) | Hoja carta (Avery 5163) | Giấy Letter (Avery 5163) | กระดาษ Letter (Avery 5163) |
| production `nOfTotal` | {n} of {total} | {n} de {total} | {n}/{total} | {n} จาก {total} |
| production `allergens` | Allergens: {list} | Alérgenos: {list} | Dị ứng: {list} | สารก่อภูมิแพ้: {list} |
| production `packedAt` | Packed {time} | Empacado {time} | Đóng gói {time} | แพ็กเวลา {time} |
| production `dropPoint` | Drop point | Punto de entrega | Điểm giao | จุดส่ง |
| production `noDropPoint` | No drop point | Sin punto de entrega | Không có điểm giao | ไม่ระบุจุดส่ง |
| production `order` | Order {number} | Pedido {number} | Đơn {number} | ออเดอร์ {number} |
| production `empty` | Nothing booked for this day. | Nada reservado para este día. | Không có đơn đặt cho ngày này. | ไม่มีการจองในวันนี้ |
| production `popupBlocked` | Allow pop-ups to print. | Permite ventanas emergentes para imprimir. | Hãy cho phép cửa sổ bật lên để in. | อนุญาตป๊อปอัปเพื่อพิมพ์ |
| branch `groupOrders.title` | Group orders | Pedidos en grupo | Đơn nhóm | ออเดอร์กลุ่ม |
| branch `groupOrders.on` | Take group orders | Aceptar pedidos en grupo | Nhận đơn nhóm | รับออเดอร์กลุ่ม |
| branch `groupOrders.party` | Several rounds in one group (party) | Varias rondas en un grupo (fiesta) | Nhiều lượt trong một nhóm (tiệc) | หลายรอบในกลุ่มเดียว (งานเลี้ยง) |
| branch `groupOrders.cutoff` | Close picks this many minutes before | Cerrar elecciones estos minutos antes | Chốt món trước bao nhiêu phút | ปิดรับรายการก่อนกี่นาที |
| branch `groupOrders.maxPeople` | Largest group (people) | Grupo más grande (personas) | Nhóm lớn nhất (người) | กลุ่มใหญ่สุด (คน) |
| branch `groupOrders.bigExtra` | Extra prep for big orders (min) | Preparación extra para pedidos grandes (min) | Thêm thời gian cho đơn lớn (phút) | เวลาเตรียมเพิ่มสำหรับออเดอร์ใหญ่ (นาที) |
| branch `groupOrders.bigHint` | A big order has more than 10 portions. | Un pedido grande tiene más de 10 porciones. | Đơn lớn là trên 10 phần. | ออเดอร์ใหญ่คือมากกว่า 10 ที่ |
| branch `groupOrders.minOrder` | Minimum group order ({symbol}) | Pedido mínimo del grupo ({symbol}) | Đơn nhóm tối thiểu ({symbol}) | ยอดขั้นต่ำของกลุ่ม ({symbol}) |

---

## 12. Tests

### 12.1 Unit tests (Vitest unless noted)

| File | Cases |
|---|---|
| `packages/shared/src/utils/group-order.test.ts` | `cutoffChoices`: never later than service − floor, never before now + 5 min, default selected, empty when nothing fits; `nextOfficeLunch`: today's 12:00 when still bookable, else the next day offering 12:00, skips closed days, branch zone not device zone; `budgetState` (no budget, under, at, over); `submitErrorKey` table; `rosterCsv`: BOM, quotes and commas escaped, Thai names intact, totals; `cartLinesFromGroupLines` round-trips `orderLinesFromCart` |
| `apps/web/src/store/cart.test.ts` (W-CART's file, G4 adds cases) | a scoped store uses its own storage key; `add` still refuses another branch's item; default scope unchanged |
| `supabase/functions/group-orders/group-rules.test.ts` (Deno) and `packages/shared/src/utils/group-rules-edge.test.ts` (Vitest pin, the `format-edge.test.ts` pattern) | `allowedOnRound` (null limits, item id, category, combo, empty arrays = nothing); `priceGroupLines`: inactive, wrong branch, channel not offered, sold out until later, combo archived, required option missing (`modifier_selection_invalid`), quantity 0/100, 31 lines; prices equal place-order's for the same cart (`lineTotal`, free option units); `budgetRefusal`; `portionsOf`; `placeOrderBody`: dishes and combos split, every line tagged, names trimmed, delivery adds `saved_address_id`, pickup omits it, no promo/reward fields |
| `supabase/functions/_shared/order-pricing.test.ts` (LANE-G adds) | `consolidateLines` keeps two people's equal lines apart, merges one person's; `coreGroupsOf` equals the v12.0 inline builder on the shared case rows |
| `kitchen-lead.test.ts` (both copies, shared cases) | `orderLeadMin` (null → branch lead incl. Busy; 0; 10080; 10081 and −1 → branch lead); `groupPrepMinutes` (10 portions → null; 11 → lead + 15; custom extra; extra clamped) |
| `packages/shared/src/i18n/notify-catalog-group-edge.test.ts` | 8 entries × 4 locales present; same placeholders per locale; `groupLinkPath` accepts only the two shapes (rejects `//evil`, `https://…`, `/g/short`); `groupTimeVars` in each locale and zone, bad zone does not throw |
| `kitchen-model.test.ts` (G5 adds) | `linesByRecipient` order and the no-name group; big-order threshold; ticket lead with `prep_minutes` |
| `production-model.test.ts` | summary by station and options; final vs not-final split; combo explosion for order lines only; `stockWarnings` counts held and group lines only; `packList` groups by drop point, nulls last; `labelsOf` one per portion with `n of total` |
| `print-html.test.ts` | each size's `@page` rule; Avery sheet = 10 labels a page; text escaped; words come from the passed dictionary |

### 12.2 What unit tests cannot reach

RLS, token claims, row locks and the stock trigger are SQL. They are covered by (a) the dry run below for
"objects exist with the right grants", and (b) one end-to-end run on demo store 3333 after deploy, done by
the owner or with the owner's explicit go (creating a group writes live rows; the no-live-test-edits rule
applies). Stripe is never exercised here.

### 12.3 One rolled-back dry run per migration

`supabase/tests/group_orders_core.sql` and `supabase/tests/kitchen_release_stock.sql`: the migration body
inside `begin; ... do $$ begin <asserts>; raise exception 'dry_run_ok'; end $$; rollback;`. Asserts only
read the catalog (no inserts into live tables, so no index or WAL growth): tables and columns exist; RLS
enabled; `has_function_privilege('anon', 'public.save_group_lines(uuid,uuid,jsonb,boolean,boolean)',
'execute') = false`; anon can execute `get_group_order` and `join_group_order`; both cron jobs exist;
`notifications_outbox_recipient_type_check` accepts `group_participant` (`pg_get_constraintdef`);
`private.order_lead_min(30, '{}') = 30`, `private.order_lead_min(null, '{}') = 15`;
`private.group_settings('{}')->>'floor_min' = '30'`; `private.group_card_pay_ready(<3333 branch>)` is
false and `group_orders.pay_mode` defaults to `'pay_at_pickup'` (`pg_attrdef`). Run once on live with the owner's go, after the
database is under 500 MB.

---

## 13. Slices, ownership and order

At most four agents at once, counted across all wave 2-3 specs. Each file below has exactly one owner
across waves 2-3; shared registry files (`namespaces.json`, both `messages.ts`, `sections.ts`,
`utils/index.ts`, `notify-catalog.ts`, `account-view.tsx`, `sidebar.tsx`, `shell.json`, web `package.json`)
belong to the registry slice R. The batches, wait conditions and the full file → slice table are in the
money spec §20 (cross-check, 2026-12-16); this section describes the group slices only.

### 13.1 Wave 2 (backend; runs beside the money core team)

| Slice | Files (only these) | Waits for |
|---|---|---|
| **G1** Group database, step 1 | `supabase/migrations/20261219100000_group_orders_core.sql`, `supabase/tests/group_orders_core.sql` | F1 live (`private.branch_feature_on`, `branch_switch_on`); every wave 0/1 migration applied; DB under 500 MB |
| **G2** Kitchen release and prep time | `supabase/migrations/20261219110000_kitchen_release_stock.sql`, `supabase/tests/kitchen_release_stock.sql`, `supabase/functions/place-order/kitchen-lead.ts`, `supabase/functions/place-order/kitchen-lead.cases.ts`, `supabase/functions/place-order/kitchen-lead.test.ts`, `packages/shared/src/utils/kitchen-lead.ts`, `packages/shared/src/utils/kitchen-lead.test.ts` | wave 0/1 migrations applied (runs in parallel with G1; no shared object) |
| **G3** group-orders function and notifications, step 1 | `supabase/functions/group-orders/index.ts`, `group-rules.ts`, `group-rules.test.ts`; `packages/shared/src/utils/group-rules-edge.test.ts`; `supabase/functions/_shared/notify-catalog-group.ts`; `packages/shared/src/i18n/notify-catalog-group-edge.test.ts`; `supabase/functions/notify-worker/index.ts` (`group_participant` profile, `groupTimeVars` call). The `notify-catalog.ts` lines of §8.1 are made by R-3. | G1's names (this spec; code can start at once, deploy after G1 is applied); F8 merged (catalog and worker); LANE-1 (`order-pricing.ts`); LANE-G's `coreGroupsOf` for the final commit |
| **LANE-G** place-order v12.2 (lane agent) | `supabase/functions/place-order/index.ts`, `CHANGELOG.md`, `supabase/functions/_shared/order-pricing.ts`, `order-pricing.cases.ts`, `order-pricing.test.ts` | LANE-2 (v12.1) live; G1 and G2 applied; G2's `orderLeadMin`, `groupPrepMinutes` merged |

### 13.2 Wave 3 (experience and the group payment wiring of money spec §19)

| Slice | Files (only these) | Waits for |
|---|---|---|
| **G1** step 2 | `supabase/migrations/20261222100000_group_payments.sql`, `supabase/tests/group_payments.sql` (money spec §19.1, §19.2) | wave 2 closed (Z2); G1 step 1 and `20261221100000_money_core.sql` applied |
| **G3** step 2 | same files as step 1 except `notify-worker/index.ts`: `hold`, `hold_status`, the `save_lines` hold, the split submit (money §19.3), `group_order_hold_renew` (money §19.5) | MC3 merged; G1 step 2 names; LANE-GP answer shape |
| **LANE-GP** place-order v12.3 (lane agent) | the LANE files above (money §19.4) | LANE-G live; MC1 merged (`groupTipCents`) |
| **G4** Storefront | step 1a: `packages/shared/src/utils/group-order.ts`, `group-order.test.ts` (R-4 then adds the `export *` line and the account row). Step 1b: `apps/web/src/app/r/[restaurant]/[branch]/g/[token]/page.tsx` and `_components/*`; `.../group/page.tsx`; `.../group/new/page.tsx` and `_components/*`; `.../group/[groupId]/page.tsx` and `_components/*`; `.../_components/group-menu.tsx` (new); `apps/web/src/lib/group-api.ts`; `apps/web/src/store/cart.ts`, `cart.test.ts`; `.../_components/menu-view.tsx` (entry button only); `apps/web/messages/{en,es,vi,th}/group.json` (content; R-1 created the empty files and registered the namespace; R-1 also added `qrcode.react ^4.2.0` to the web `package.json`). Step 2: the pay UI and keys of money §19.6-19.7 (`group-pay.tsx`, `group-pay-model.ts` + test, new) | step 1: G1 applied, G3 step 1 and LANE-G deployed; F9 (`status.features`); W-MENU step 1 (`MenuItemSheet` with `modifierTree`); W-CART step 1 (`orderLinesFromCart` with `modifier_selections`); M-CORE (`listBranchModifierTree`). Step 2: MC5 (`StripeCardForm captureMethod`), R-2 (`group-money` export from MC1, for per-person amounts incl. tax and fees), G3 step 2 and G1 step 2 contracts |
| **G5** Kitchen board | `apps/admin/src/app/kitchen/[branchId]/page.tsx`, `_components/kitchen-model.ts`, `kitchen-model.test.ts`, `kitchen-view.tsx`; `apps/admin/messages/{en,es,vi,th}/kitchen.json` | G1 and G2 applied; G2's shared `orderLeadMin`; F9 done with the same files |
| **G6** Production, printing, settings | `apps/admin/src/app/b/[branchId]/production/page.tsx` and `_components/{production-view.tsx, production-model.ts, production-model.test.ts, print-html.ts, print-html.test.ts}`; `apps/admin/src/app/b/[branchId]/branch/_components/group-orders-card.tsx` (new), `branch-settings.tsx` (mount line), `branch/page.tsx` (prop); `apps/admin/messages/{en,es,vi,th}/production.json` (content), `branch.json`. The sidebar item and `nav.production` are made by R-5, `sections.ts` by R-1. | G1 applied (`get_branch_production`); R-1 (namespace registered); F6 merged |

Run order: money spec §20.4. Wave 2 batches 2-A (G1, G2), 2-B (LANE-G), 2-C (G3); wave 3 batches 3-A (G1
step 2, LANE-GP, G3 step 2, G4 step 1) and 3-B (G4 step 2, G5, G6).

### 13.3 Live deploy order

1. G1, then G2 (dry run each, owner's go, database under 500 MB).
2. place-order v12.2 (LANE-G). Ordinary orders behave as before (`orderLeadMin(null)` = today's lead).
3. notify-worker (G3's lines) and group-orders (`verify_jwt=false`).
4. Check `private.app_settings.notify_worker_url` is set (the tick derives its URL from it); if not, the
   cutoff still locks rounds but sending waits for "Send to restaurant now".
5. Web (G4) and admin (G5, G6).
6. Wave 3: `20261222100000_group_payments.sql` (G1 step 2) after the money migration is live and the
   owner has set the payments worker settings (it replaces the four stubs; card pay stays off until both
   worker settings exist), then place-order v12.3, `group-orders` step 2, web.
7. Nothing to switch: 3333 already has `group_ordering` from F1's grant migration (when the owner ran it).

### 13.4 Contracts

| Contract | Made by | Used by |
|---|---|---|
| Tables §3, RPC names and JSON shapes §4.4–4.6, error codes | G1 | G3, G4, G6, money spec |
| `orders.prep_minutes`, `release_order_now`, `set_order_prep_minutes`, `orderLeadMin`, `groupPrepMinutes` | G2 | LANE-G, G5 |
| place-order internal group mode (§7.4) | LANE-G | G3 |
| `coreGroupsOf` in `order-pricing.ts` | LANE-G | G3 |
| edge actions §7.2 | G3 | G4 |
| stubs `group_payments_ready`, `group_can_reopen`, `group_payment_method`, `group_card_pay_ready`; pay-policy columns; `cancel_group_round`; `paid_at`/`paid_via` | G1 step 1 | G1 step 2, G3 step 2 |
| `createHold`, `refreshIntent`, `requestRelease`, `updateHoldAmount`, `planSettlement`, `lockSplitPayments` | MC1, MC3 | G3 step 2 |
| `splitOrderCharges`, `participantPayState` (web copy `group-money.ts`) | MC1 (export line R-2) | G4 step 2 |
| place-order split mode (v12.3) | LANE-GP | G3 step 2 |
| namespaces `group` (web), `production` (admin) | R-1 | G4, G6 |

---

## 14. Edge cases

| Case | Behaviour |
|---|---|
| Someone joins after every round closed | `group_closed`; the page shows the read-only state |
| Party: one round closed, another open | join allowed; the closed round is read-only |
| Two people pick the same name | `name_taken`; case and spaces ignored |
| Same person on a second device | the page asks for a name; their own name is `name_taken` (their row has a token); the Organizer's "Copy {name}'s link" moves them over (the old device stops working) |
| Someone types a name the Organizer added (no token yet) | claims that row with its picks; intended for "Host orders for everyone" and clones; the Organizer sees it in the roster |
| Dish sold out or deactivated after someone picked it | the next save refuses it; at submit place-order refuses → `submit_error`, Organizer notified; the Organizer edits that person's picks (allowed while locked) and sends again |
| Price changes between pick and cutoff | place-order prices at submit (truth); the roster's snapshot may differ by the change; budgets are checked on snapshots |
| Restaurant closes that day (closure added) | submit refused `branch_closed_at_scheduled_time` → problem; Organizer cancels or moves time (reopen, `update_round`) |
| Feature switched off with live groups | join and save refused; tick still locks; submit refused → problem; Organizer cancels |
| Nobody picked | round cancelled `empty`, Organizer told |
| Below the store's minimum | `below_minimum` → problem; Organizer adds food or cancels |
| "Send now" twice, or Send now while the tick submits | claim lease + `orders_group_round_live_uniq`; the second gets `busy` or `already` |
| place-order succeeded but the finish call was lost | next claim finds the live order and marks the round `submitted` |
| Reopen after the kitchen released the order | `already_in_kitchen` |
| Staff start or complete a booked order early | `tg_orders_release_on_progress` takes the stock and clears `held` |
| Booked orders exceed stock | nothing is reserved; production page warns "booked vs stock"; the kitchen's oversold alert still fires at release |
| Organizer deletes their account | group cascades away; any placed order stays (customer row kept), `orders.group_order_id` null |
| Pickup person removed | `pickup_participant_id` cleared; ticket still shows `pickup_person_name` |
| Very large group | 100 people, 30 lines each, 500 lines per round, 99 per line |
| Delivery address out of range at submit | place-order refuses → problem |
| Email off (no Brevo key) | email rows end `skipped` (`email_off`); every screen has the copy/share fallback |
| Branch time zone differs from the viewer's | every time is shown in the branch zone with its abbreviation |
| Token leaked publicly | strangers can join until `group_full`; Organizer removes people, locks, or `rotate_link`; join rate limits per group and per IP |

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Database size: live was purged from 642 MB to about 40 MB on 2026-12-16 (nightly purge job since) | the under-500 MB gate still applies to each apply; small tables; 60-day purge; no Participant auth rows; dry runs read only the catalog |
| Cash-only until the money spec lands: no-shows on big unpaid groups | only demo 3333 has the key; money spec's holds replace it |
| Stock moved to release: booked orders no longer hold stock at booking | production page warning; oversold alert at release; this applies to every booked order (owner's decision) |
| The tick's kick depends on `notify_worker_url` | §13.3 step 4; "Send now" works without it |
| `NOTIFY_WORKER_SECRET` unset: anyone can call `submit_due` | it only submits rounds already due (same as the cron); documented like the worker |
| place-order internal mode trusts the service-role key | compared in code, never logged; only the platform holds it |
| Email cap 300/day shared with sign-in mail | emails only to people who gave an address; link fallback |
| Name claim lets someone in the group take another person's unclaimed row | group-internal, visible to the Organizer, who can remove and re-add |
| Re-created functions (`order_items_decrement_stock`, `release_scheduled_orders`) drift from live if someone changed them by hand | G2 is written from the repo bodies; the dry run diffs `pg_get_functiondef` before replacing (abort when it differs from the last migration) |
| Three waves edit place-order | the lane agent owns it; this spec only asks for one slot |

Owner summary (Thai):

- ระบบสั่งแบบกลุ่มเปิดเฉพาะร้านทดลอง 3333 ก่อน ร้านจริงยังไม่เห็น
- ก่อนระบบเงินเสร็จ กลุ่มจ่ายตอนรับอาหารหรือตอนได้รับอาหารเท่านั้น ยังไม่ตัดบัตร
- ตัดสต็อกตอนออเดอร์เข้าครัวทุกออเดอร์จองล่วงหน้า ไม่ใช่ตอนจอง หน้าสรุปการผลิตจะเตือนถ้ายอดจองเกินสต็อก
- คนในกลุ่มไม่ต้องมีบัญชี ใส่ชื่ออย่างเดียว อีเมลเฉพาะคนไปรับหรือคนจ่าย ทุกข้อความมีลิงก์ให้คัดลอกส่งเองได้เสมอ
- ฐานข้อมูลถูกล้างจาก 642 MB เหลือประมาณ 40 MB แล้วเมื่อ 2026-12-16 (มีงานล้างอัตโนมัติทุกคืน) ทีมยังตรวจว่าต่ำกว่า 500 MB ก่อนเพิ่มตารางใหม่ทุกครั้ง
- การทดสอบจริงบนร้าน 3333 จะสร้างข้อมูลจริง ต้องให้เจ้าของอนุญาตก่อน

---

## 16. Skipped on purpose

Realtime roster (polling); per-participant budget override; ESC/POS group tickets; SMS; staff in-app
notice per submitted group (the existing `order_released` row covers the kitchen); "same as last time"
per Participant (the whole group repeats instead); a group-level status column; editing
`private.branch_settings_valid` (readers clamp); `cart_shares` and `recurring_orders` (left unused).
