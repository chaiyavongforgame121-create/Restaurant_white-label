# Wave 4: Catering (A6) and Meal Plans / Pinto (A8)

2026-12-16 · Spec for the wave 4 agents. Builds on `wave0-foundation.md` (F), `wave1-modifiers-v2.md` (M),
`wave1-favorites-links-units.md` (L), `wave2-money-core.md` (MC), `wave2-group-ordering.md` (G) and
`wave2-ai-import-signage.md`. Those teams own their files; this spec names the few lines it needs in them and gives
each file one owner. Runs beside `wave4-insights.md` (its `20261223100000_customer_map` sorts first and its
`20261223140000_ai_analyst` last; the registry slice R and Z4 are shared). The cross-check (2026-12-16) fixed the
versions and the lane slot and appended **§18, the implementation order for waves 4-5** (all four wave 4-5 specs): it
wins over §14-§16 and over the other specs' order sections where they differ.

---

## 0. Scope and decisions

### 0.1 Owner decisions applied

| Source | Decision | Effect here |
|---|---|---|
| Q1 = ค, Q5 = ข | No new paid service; everything inside the $49 plan | Free Supabase (500 MB), Vercel Hobby, Brevo free. New tables are small; purge jobs (§5.8, §6.7). No SMS. |
| Q2 ★ | New features off for every restaurant except demo 3333 | Keys `catering`, `meal_plans` (F registry, granted to 3333 only) + branch switches `catering_enabled`, `meal_plans_enabled` |
| Q9 ★ | Quote valid 7 days; 25 % deposit at acceptance; balance 3 days before; refunds ≥ 7 days 100 %, 3-7 days 50 %, < 3 days 0 %; staff confirm every refund; restaurant absorbs Stripe fees, optional disclosed processing deduction | §3.1 math, §5 SQL, money core schedule (MC §7.4) |
| Q10 ★ | Optional % service charge, off by default, taxed unless the store turns tax off, labelled "not a tip"; tip optional on its own line; delivery and setup fee on their own lines | `orders.service_charge`; setup fee = a custom quote line |
| Q11 ★ | Paid credits never expire, bonus credits may; skip before the cutoff = move (free), credit or card refund at the per-day price paid; a plan can turn card refunds off; after the cutoff only staff; auto-renew needs an explicit tick, a reminder 3 days before the charge and a one-click cancel (California AB 2863) | §2.4 ledger, §4.4 day machine, §6 |
| Q13 ★ | Storefront keeps sign-in before ordering | Catering requests and plan purchases need a signed-in diner; no guest tokens |
| Q14 = ข | Brevo free (~300 a day, shared), no SMS | Few emails, push first, every page has the state without email (§8.3) |
| Q15 ★ | One menu; category scope normal / catering / both; Catering tab | `menu_categories.menu_scope`, `menu_items.sell_unit/serves/min_qty/lead_hours` |
| Q20 | No lawyer yet; money features (deposits, auto-renew, invoices) off for every store until the owner switches them on | They ride on keys only the owner can grant (§0.2 D6); all legal text is a marked draft (`legal.*` keys) the owner replaces |
| Q21 ★ | Stores switch catering and meal plans on themselves after the pilot | Branch settings cards (§10.4) |
| Defaults list | Guest-count calculator; PDF quote with logo keeping every version; work order with equipment list; daily event limit; copy an old event in one click; nutrition on the menu and the meal plan calendar; meal plan delivery: radius check at purchase, fee in the plan price or per day, several people in one office = one drop | §3, §9, §10 |
| Speed rules | No new browser round trip on menu, item sheet, checkout, kitchen, till; edge calls append `FUNCTION_REGION_QUERY`; no `getUser()` in middleware; one RPC per heavy screen; no Realtime | §9.1 |

### 0.2 Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | **One catering path.** The Catering tab always sends a request. It becomes an **instant quote** (status `sent`, the customer can accept at once) when the branch does not require a quote, every line is a catering menu line, every `min_qty` and `lead_hours` is met and the delivery address is in range. Otherwise it waits for staff (`requested`). | "Direct checkout when the event is beyond every lead time" without a second checkout path through place-order |
| D2 | **Accepted quotes and meal-plan days become orders through one SQL helper**, `private.insert_order_from_lines` (§5.4): trusted prices from the database, one transaction, idempotent callers. place-order is not used for them. | Prices must come from the stored quote, never the client; the daily plan job is a cron with no browser |
| D3 | **Money only through the money core.** Catering: `payments_create_schedule` (feature `catering`, subject `order`): deposit `blocks_release`, balance 3 days before. Meal plans: subject `meal_plan_subscription`, order-less `charge` / `renewal` installments. First links come from `createPayLink`. Catering refunds: staff through `stripe-refund` with `payment_id`; meal plan refunds: `payments.refund_due` (worker step 4). | No new Stripe code (MC §13.3) |
| D4 | **Pay at the event** when the branch cannot take cards (no `card_payment` key or Stripe account not ready): no deposit, the order gets a pending cash payment like a place-order cash order, and no refunds apply. | Stores without Stripe can still cater; demo 3333 can test the flow with no Stripe keys |
| D5 | **One append-only meal credit ledger.** Plan money is credit **earmarked** for its subscription; each day's order spends it; skips move it to **general** credit or refund it; checkout spends general credit. The liability report is the ledger balance. | Q11 credits, refunds and the liability report from one source |
| D6 | **Gating.** Catering: `private.branch_feature_on(branch,'catering')`. Meal plans: `...'meal_plans'`. Automatic card charges (catering balance `auto_card`, meal plan auto-renew) also need the `saved_cards` key. All three keys are granted only by the platform owner (`platform_set_feature_override`). | Q2 and Q20: a real store gets deposits or auto-charges only when the owner grants the key (owner step §16) |
| D7 | Every new table: RLS on, no policies, no grants to `anon`/`authenticated`; all access through `security definer` RPCs and edge functions (the MC §7 E pattern). | One access rule, no policy drift |
| D8 | Catering settings live in `branches.settings`, read with clamps by `private.catering_settings` and `cateringSettings` (same table §2.6); `private.branch_settings_valid` is not changed. Meal plan rules live on the plan row. | The group spec's pattern; no CHECK re-creation |
| D9 | **Meal plan dishes have no option picks.** A plan may only list dishes without required modifier groups. `fixed` and `choose` plans both have a default dish per day; `choose` lets the customer swap dishes from the plan's list before the cutoff. | No empty day, no modifier engine in the cron |
| D10 | **One order per subscription per date**, lines tagged with the member's name (`order_items.recipient_name`, G1). | "Several people in one office = one drop point"; the kitchen groups by name (G5), labels per person (G6) |
| D11 | Hot paths: the menu and checkout read `status.features` (F9); the checkout's credit balance is one extra read inside the page's existing server `Promise.all`, only when `features.meal_plans` is true. | Zero cost for every branch without meal plans |

### 0.3 Not in this wave (one line each)

Staff-created quotes for customers without an account; editing an accepted quote (cancel at 100 % and send a new quote);
card service fee on catering orders (the restaurant absorbs it); happy-hour prices on catering lines; changing members
mid-term; merging different subscriptions at one address; meal-plan dishes with option picks; credit packs that
auto-renew; corporate billing of catering or plans (wave 5); SMS; a staff in-app inbox.

---

## 1. Facts checked (types.ts, code, earlier specs; 2026-12-16)

| Fact | Where |
|---|---|
| `menu_categories`: no scope column. `menu_items`: `calories`, `allergens`, `dietary_tags`, `station`, `track_stock`, `stock_quantity`, `price`, `available_channels`, no catering fields. Nutrition columns `serving_size`, `protein_g`, `carbs_g`, `fat_g`, `sodium_mg`, `sugar_g` come from `20261218090000_modifiers_v2.sql` (in repo). | types.ts, M §2.1 |
| `orders`: `service_fee` is the **card surcharge** (`cardServiceFeeOf`), there is no service charge column; `held`, `scheduled_for`, `delivery_fee`, `tip_amount`, `discount_amount`, `customer_notes`, `kitchen_notes`, `awaiting_payment`, `source`. `prep_minutes` (G2), `payment_plan` (MC2), `group_order_id` (G1) arrive in waves 2-3. | types.ts, G §4.7, MC §7 |
| `order_items`: `menu_item_id` nullable, `item_name` required, positions filled by `private.tg_order_items_menu_position` (writers do not set them); `recipient_name` arrives with G1. | types.ts, `20260922120000_order_lines_menu_order.sql` |
| `customers` are per branch (`branch_id`, `restaurant_id`, `user_id`, `preferred_language`). `public.get_or_create_my_customer(p_branch_id)` exists. | types.ts, G §2 |
| place-order: gift card credit is capped at the taxable food base; `reserve_order_credits` takes points, promo, gift card in one transaction; any later failure calls `release_order_credits` and deletes the order; a payments row only when `total > 0`; a `deliveries` row for delivery (pickup point from branch geo, drop-off lat/lng); `next_order_number(uuid)` is granted to `service_role`. | `place-order/index.ts` 1250-1450 |
| `tg_enforce_scheduled_time`: opening hours at `scheduled_for` (pickup windows / delivery windows when on); booking windows for delivery; exempt only `counter`/`pos`. `schedule_max_days` is enforced only in place-order and the client. | `20261212170000_pickup_hours.sql` |
| `release_scheduled_orders` ignores `awaiting_payment`; the admin board keeps `awaiting_payment` orders off the board ("unpaid"). | `20261025100000`, `action-model.test.ts` |
| `quote_delivery(branch, lat, lng)` → `{deliverable, fee, distance_km, eta_min, reason}`. | `20260904120000_quote_delivery...sql` |
| notify-worker emails staff through `staff_members.user_id` (`recipient_type 'staff'`, `recipient_id` = staff member id). Staff `in_app` rows have no reader in the admin today. Staff links go to `/b/<branch>/orders` unless `notifyLink` says otherwise. | `notify-worker/index.ts` 595-605, `notify-catalog.ts` 364 |
| Capabilities in use: `orders.view`, `orders.cancel`, `orders.refund`, `payments.decide`, `menu.manage`, `reports.view`, `branch.settings`, `kitchen.access`. `private.staff_has_capability` reads `auth.uid()`. | migrations |
| `branch_payment_accounts.charges_enabled`. | types.ts |
| `listCategories` is used by the storefront page and by the admin menu and import pages (they need every category). | `packages/database/src/queries/menu.ts` |
| Money core: `payments_create_schedule(p_schedule, p_installments)` (service role; checks the feature, Σ = `orders.total`, `auto_card` needs `payer_user_id`; sets `payment_plan = 'schedule'`); installment `link_sent` → link expires → `failed`, "the owning feature decides"; `createPayLink(d, {purpose:'installment', ...})`; pay-link `view` asks to save the card when the schedule has an unpaid `auto_card` installment; worker step 4 refunds `refund_due` on any row, order or not, with key `refundDueIdempotencyKey(paymentId, cents)`. | MC §6.4, §7.4, §8.1, §8.2, §8.4 |
| Group spec: `get_branch_production` reads orders by `coalesce(scheduled_for, created_at)` (held included); `print-html.ts` exports `printHtml(html, words)`; G2 `private.order_lead_min(prep, settings)`; `CartProvider({branchId, scope})` (G4). | G §4.6, §4.7, §9.6, §10.3 |
| Wave 0 reserved notification keys: `catering_request_received`, `catering_quote_sent`, `catering_confirmed`, `meal_plan_upcoming`, `meal_plan_paused`. | F §5 |
| `recurring_orders` (unused) is left untouched. | analysis M |

---

## 2. Data model

### 2.1 Menu columns (migration 1, part A)

| Table | Column | Type, default | Check |
|---|---|---|---|
| `menu_categories` | `menu_scope` | `text not null default 'regular'` | `in ('regular','catering','both')` |
| `menu_items` | `sell_unit` | `text not null default 'item'` | `in ('item','piece','box','tray','set','per_person')` |
| `menu_items` | `serves` | `smallint` null | `1..1000` |
| `menu_items` | `min_qty` | `smallint not null default 1` | `1..999` |
| `menu_items` | `lead_hours` | `smallint not null default 0` | `0..720` |
| `modifier_options` | `serves` | `smallint` null | `1..1000` (a size option: "Half tray" serves 10, "Full tray" 20) |

`min_qty` and `lead_hours` apply wherever the dish is sold (place-order v12.4 enforces them for diners, not for staff).
Defaults are today's behaviour.

### 2.2 Order columns (migration 1 adds `service_charge`, migration 2 adds `meal_credit_amount`)

| Column | Type | Meaning |
|---|---|---|
| `orders.service_charge` | `numeric(10,2) not null default 0`, `>= 0` | Q10 catering service charge, its own line, "not a tip". In `total`. |
| `orders.meal_credit_amount` | `numeric(10,2) not null default 0`, `>= 0` | Meal credit spent on the order, taken off `total` like gift card credit. |

`total = subtotal − discount_amount + service_charge + delivery_fee + service_fee + tip_amount + tax_amount − gift card credit − meal_credit_amount`
(the gift card part stays as place-order has it).

### 2.3 Catering tables (migration 1, part C)

`public.catering_quotes` — one row per event request.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid pk | |
| `branch_id` | uuid not null → branches on delete cascade | |
| `customer_id` | uuid → customers on delete set null | the requester's row at this branch |
| `requester_user_id` | uuid → auth.users on delete set null | identity for every customer RPC |
| `status` | text not null default `'requested'` | `requested, sent, accepted, declined, expired, cancelled` (§4.1) |
| `event_name` | text not null | 1-80 chars |
| `event_at` | timestamptz not null | when the event starts |
| `ready_at` | timestamptz not null | food ready (pickup) or leaving (delivery); the order's `scheduled_for`; default `event_at − 30 min` |
| `guests` | integer not null | 1-5000 |
| `channel` | text not null | `pickup`, `delivery` |
| `saved_address_id` | uuid → customer_addresses on delete set null | |
| `event_address` | jsonb | `orders.delivery_address` shape; required for delivery |
| `dropoff_lat`, `dropoff_lng` | double precision | from the saved address |
| `onsite_contact_name` | text | ≤ 80 |
| `onsite_contact_phone` | text | ≤ 30 |
| `customer_notes` | text | ≤ 1000 |
| `staff_notes` | text | ≤ 2000, never shown to the customer |
| `equipment` | jsonb not null default `'[]'` | array of strings (≤ 40 × 80 chars): chafing dishes, sternos, serving spoons |
| `current_version` | smallint | latest sent version; null until first sent |
| `accepted_version` | smallint | |
| `expires_at` | timestamptz | set on every send |
| `reminder_sent_at` | timestamptz | 24 h reminder sent |
| `tip_amount` | numeric(10,2) not null default 0 | chosen at acceptance |
| `order_id` | uuid → orders on delete set null | unique when not null |
| `cancel_reason` | text | ≤ 300 |
| `cancelled_by` | text | `customer`, `restaurant`, `system` |
| `cancelled_at` | timestamptz | |
| `refund_suggestion` | jsonb | `{percent, deduction_percent, deposit_paid_cents, other_paid_cents, days_before, by}` frozen at cancel time; cents computed in TS (§3.1) |
| `created_at`, `updated_at` | timestamptz | |

Checks: `channel <> 'delivery' or event_address is not null`; `ready_at <= event_at`. Indexes: `(branch_id, event_at)`;
`(requester_user_id, branch_id)`; unique `(order_id) where order_id is not null`; partial `(expires_at) where status = 'sent'`;
partial `(branch_id) where status = 'accepted'`.

`public.catering_quote_versions` — every saved version; sent versions are never changed (the "PDF that keeps every
edited version").

| Column | Type | Notes |
|---|---|---|
| `id` | uuid pk | |
| `quote_id` | uuid not null → catering_quotes on delete cascade | |
| `version` | smallint not null | 1-50, unique per quote |
| `lines` | jsonb not null | 1-100 `QuoteLine` (§3.1) |
| `totals` | jsonb not null | `QuoteTotals` (§3.1) |
| `message` | text | ≤ 1000, note to the customer |
| `created_by` | uuid | staff user; null = the customer's request |
| `created_at` | timestamptz | |
| `sent_at` | timestamptz | null = draft |

Unique `(quote_id, version)`; unique partial `(quote_id) where sent_at is null` (one draft at a time).

### 2.4 Meal plan tables (migration 2, part B)

`public.meal_plans` — what a restaurant sells.

| Column | Type | Notes |
|---|---|---|
| `id`, `branch_id` | uuid | branch on delete cascade |
| `kind` | text not null | `fixed`, `choose`, `credit_pack` |
| `name`, `description` | text | 1-80 / ≤ 1000 |
| `name_translations`, `description_translations` | jsonb not null default `'{}'` | as `menu_items` |
| `image_url` | text | |
| `is_active` | boolean not null default true | |
| `meal_price` | numeric(10,2) | per person per delivery day, before tax; ≥ 0.50 for meal kinds |
| `days_per_cycle` | smallint | 1-31 delivery days per cycle |
| `weekdays` | smallint[] | delivery weekdays, subset of 0-6 (0 = Sunday), not empty |
| `term_cycles` | smallint not null default 1 | 1-12 cycles bought per payment: 1 = pay each cycle, more = prepaid |
| `service_time` | time | food ready / delivered at, branch time |
| `channel` | text | `pickup`, `delivery` |
| `delivery_fee_mode` | text not null default `'included'` | `included` (in `meal_price`) or `per_day` (the branch delivery fee for the address, once per delivery date, added at purchase) |
| `max_members` | smallint not null default 10 | 1-50 people per subscription |
| `picks_per_meal` | smallint not null default 1 | 1-5 dishes per person per day |
| `allowed_item_ids` | uuid[] not null default `'{}'` | `choose`: the dishes a customer may pick |
| `default_menu` | jsonb not null default `'[]'` | `[{day: 1..days_per_cycle, items: [menu_item_id, ...]}]`, 1-`picks_per_meal` dish ids per day (a dish may repeat; each entry is one portion), one entry per day for meal kinds |
| `deadline_mode` | text not null default `'day_before_at'` | or `hours_before` |
| `deadline_time` | time not null default `'18:00'` | for `day_before_at` |
| `deadline_hours` | smallint not null default 24 | 1-168, for `hours_before` |
| `allow_card_refund` | boolean not null default true | Q11: a plan can turn card refunds off |
| `auto_renew_allowed` | boolean not null default false | |
| `pack_price`, `pack_credit` | numeric(10,2) | `credit_pack`: pay `pack_price` (≥ 0.50), get `pack_credit` (≥ `pack_price`); the difference is bonus |
| `bonus_days` | smallint | bonus credit expiry in days (null = never) |
| `created_at`, `updated_at` | timestamptz | |

Check: `(kind = 'credit_pack' and pack_price >= 0.50 and pack_credit >= pack_price) or (kind <> 'credit_pack' and
meal_price >= 0.50 and days_per_cycle is not null and cardinality(weekdays) between 1 and 7 and service_time is not null
and channel is not null)`. Index `(branch_id) where is_active`.

`public.meal_plan_subscriptions`

| Column | Type | Notes |
|---|---|---|
| `id`, `branch_id` | uuid | |
| `plan_id` | uuid not null → meal_plans on delete restrict | |
| `customer_id` | uuid not null → customers on delete cascade | |
| `user_id` | uuid → auth.users on delete set null | |
| `status` | text not null default `'pending'` | `pending, active, paused, ended, cancelled, completed` (§4.3) |
| `plan_snapshot` | jsonb not null | the plan row at purchase (rules, prices, menu); renewals use it |
| `term_no` | smallint not null default 0 | terms paid so far |
| `term_start`, `term_end` | date | dates of the current term's first and last delivery |
| `next_term_start` | date | first allowed date after `term_end` |
| `term_amounts` | jsonb not null | `termAmounts` at purchase: `{meals, days, food, tax, delivery, total}`. Every term of this subscription costs this (price locked while it lives); each paid `charge`/`renewal` installment of the subscription activates exactly one term |
| `delivery_address` | jsonb | `orders.delivery_address` shape |
| `dropoff_lat`, `dropoff_lng` | double precision | |
| `delivery_fee_per_day` | numeric(10,2) not null default 0 | `per_day` plans |
| `auto_renew` | boolean not null default false | |
| `auto_renew_consent_at`, `auto_renew_consent_version` | timestamptz, text | set when the customer ticks the box |
| `renewal_reminded_at` | timestamptz | the 3-day reminder for the open renewal was queued |
| `paused_at`, `cancelled_at` | timestamptz | |
| `created_at`, `updated_at` | timestamptz | |

Indexes: `(customer_id)`; `(branch_id, status)`.

`public.meal_plan_members`: `id`, `subscription_id` (cascade), `name` (1-60), `note` (≤ 200, allergies), `position`
(1-50, unique per subscription).

`public.meal_plan_days` — one row per member per delivery date.

| Column | Type | Notes |
|---|---|---|
| `id`, `branch_id` | uuid | |
| `subscription_id` | uuid not null → subscriptions on delete cascade | |
| `member_id` | uuid not null → members on delete cascade | |
| `term_no` | smallint not null | |
| `service_date` | date not null | |
| `service_at` | timestamptz not null | `service_date + service_time` in the branch zone |
| `deadline_at` | timestamptz not null | change cutoff, `private.meal_day_deadline` (§6.2) |
| `items` | jsonb not null | `[{menu_item_id, name}]`, 1-`picks_per_meal` entries, one portion each |
| `status` | text not null default `'scheduled'` | `scheduled, paused, credited, refunded, ordered` (§4.4) |
| `food_amount`, `tax_amount` | numeric(10,2) not null | this meal's share of the term payment |
| `payment_id` | uuid → payments on delete set null | the term's payment (card refunds go to it) |
| `order_id` | uuid → orders on delete set null | |
| `error` | text | ≤ 200, why the cron could not make the order |
| `changed_at`, `created_at` | timestamptz | |

Indexes: partial `(deadline_at) where status = 'scheduled' and order_id is null and error is null` (the cron);
`(subscription_id, service_date)`.

`public.meal_credit_ledger` — append-only (no update or delete except by cascade).

| Column | Type | Notes |
|---|---|---|
| `id`, `branch_id` | uuid | |
| `customer_id` | uuid not null → customers on delete cascade | |
| `subscription_id` | uuid → subscriptions (default `no action`: a subscription with ledger rows is never deleted) | not null = **earmarked** for that plan; null = **general** credit |
| `amount` | numeric(10,2) not null, `<> 0` | + credit, − debit |
| `kind` | text not null | `purchase, bonus, meal, skip, refund, redeem, return, expire, adjust` (§4.5) |
| `expires_at` | timestamptz | only on general credit rows (`amount > 0`); null = never (all paid credit) |
| `lot_id` | uuid → meal_credit_ledger | the lot an `expire` row closes |
| `order_id` | uuid → orders on delete cascade | a deleted order (place-order failure) takes its redeem row with it |
| `day_id` | uuid → meal_plan_days on delete set null | |
| `payment_id` | uuid → payments on delete set null | source payment of a purchase (card refunds go to it) |
| `note` | text | ≤ 200 |
| `created_by` | uuid | staff user for staff rows |
| `created_at` | timestamptz not null default now() | |

Checks: `expires_at is null or (amount > 0 and subscription_id is null)`; `kind <> 'expire' or lot_id is not null`.
Indexes: `(customer_id, created_at)`; partial `(expires_at) where expires_at is not null`; unique partial `(lot_id) where
kind = 'expire'`; `(order_id) where order_id is not null`.

### 2.5 Sizes

A quote with 40 lines and 5 versions is about 25 KB. A 5-person, 20-day plan term is 100 day rows (~30 KB) and ~120
ledger rows. 3333 alone stays under 1 MB. Purges: §5.8, §6.7.

### 2.6 Catering settings (`branches.settings`, read with clamps; absent = default)

| Key | Type | Default | Clamp (out of range or wrong type → default) |
|---|---|---|---|
| `catering_enabled` | boolean | off (F switch) | |
| `catering_require_quote` | boolean | false | |
| `catering_min_lead_hours` | int | 24 | 1-720 |
| `catering_max_days_ahead` | int | 180 | 7-365 |
| `catering_deposit_percent` | int | 25 | 0-100 |
| `catering_balance_days` | int | 3 | 0-30 |
| `catering_quote_days` | int | 7 | 1-30 |
| `catering_refund_tiers` | array of `{min_days, percent}` | `[{7,100},{3,50},{0,0}]` | 1-5 tiers, `min_days` 0-365, `percent` 0-100, one tier must have `min_days = 0`; otherwise default |
| `catering_processing_deduction_percent` | number | 0 | 0-10 |
| `catering_service_charge_percent` | number | 0 (off) | 0-30 |
| `catering_service_charge_taxed` | boolean | true | |
| `catering_max_events_per_day` | int | 0 (no limit) | 0-50 |
| `catering_prep_minutes` | int | 60 | 0-10080 (the order's `prep_minutes`, G2) |

Meal plans have only the branch switch `meal_plans_enabled`; every other rule is on the plan.

---

## 3. Pure modules

Every money figure is computed in TypeScript in one place and stored; SQL stores, sums and checks, and does only the
four small pure calculations of §6.2 (each pinned by the dry run). Deno files import nothing outside `_shared`; the web
copies follow the `group-money.ts` pattern (a copy in `packages/shared`, a Vitest `*-edge.test.ts` that runs the same
case table against both).

### 3.1 `supabase/functions/_shared/catering-math.ts` and `packages/shared/src/utils/catering.ts`

Imports: `roundHalfUp`, `rateOfCents`, `lineTotal`, `sumMoney`, `cateringLineRefusal` from `./order-pricing.ts`;
`refundPercentFor`, `customerCancelRefundCents`, `DEFAULT_REFUND_TIERS` from `./payment-policy.ts`.

```ts
export type SellUnit = 'item' | 'piece' | 'box' | 'tray' | 'set' | 'per_person';
export interface QuoteLine {
  kind: 'menu' | 'custom';
  menu_item_id?: string;              // menu lines
  name: string;                        // 1-80; menu lines: the dish name + size, custom: free text ("Setup fee")
  quantity: number;                    // 1-999
  unit_price: number;                  // base unit price (staff may override); 0-99999.99
  modifier_total: number;              // per unit, priced picks (0 for custom)
  modifiers: unknown[];                // priced picks snapshot, the order_items.modifiers shape
  modifier_selections?: { option_id: string; quantity: number }[];
  sell_unit?: SellUnit; serves?: number | null;  // display and calculator
  notes?: string;                      // ≤ 200
  line_total: number;                  // lineTotal(unit_price, modifier_total, quantity)
}
export interface QuoteTotals {
  subtotal: number; discount: number;
  service_charge: number; service_charge_percent: number; service_charge_taxed: boolean;
  delivery_fee: number; tax: number; tax_rate: number; total: number;   // total excludes tip
  serves_total: number | null;         // Σ serves × quantity where known
}
export interface CateringSettings {
  requireQuote: boolean; minLeadHours: number; maxDaysAhead: number; depositPercent: number; balanceDays: number;
  quoteDays: number; refundTiers: { minDays: number; percent: number }[]; deductionPercent: number;
  serviceChargePercent: number; serviceChargeTaxed: boolean; maxEventsPerDay: number; prepMinutes: number;
}
export function cateringSettings(settings: unknown): CateringSettings;   // §2.6 clamps, mirrors private.catering_settings

export function quoteTotals(lines: readonly QuoteLine[], o: {
  taxRate: number; discount: number; deliveryFee: number; serviceChargePercent: number; serviceChargeTaxed: boolean;
}): QuoteTotals;
// Worked in whole cents (c(x) = roundHalfUp(x × 100)); dollars only in the answer (cents / 100). No float product
// decides a cent: a float r2(1.775) gives 1.77, half-up gives 1.78.
// subC = c(sumMoney(line_total)); discC = min(subC, max(0, c(discount)));
// serviceC = rateOfCents(subC − discC, pct / 100);
// taxC = rateOfCents(subC − discC + (taxed ? serviceC : 0), taxRate)   (taxRate as place-order's taxOf reads sales_tax_rate);
// totalC = subC − discC + serviceC + c(delivery_fee) + taxC. Delivery is not taxed (as place-order).

export function tipLimit(subtotal: number): number;                     // rateOfCents(c(subtotal), 0.30) / 100; SQL checks p_tip <= round(subtotal * 0.30, 2), the same cent

export interface PlannedInstallment { seq: number; kind: 'deposit' | 'balance' | 'charge'; amount: number; due_at: string; collect: 'link' | 'auto_card'; blocks_release: boolean }
export function cateringInstallments(i: {
  totalCents: number; depositPercent: number; balanceDays: number; eventAtMs: number; nowMs: number;
  cardReady: boolean; autoCard: boolean;    // autoCard = saved_cards key on and the payer is signed in
}): PlannedInstallment[];
```

`cateringInstallments` rules, first match wins (cents throughout, amounts returned as dollars):

1. `!cardReady` → `[]` (pay at the event, D4).
2. `balanceDue = eventAtMs − balanceDays × 86 400 000`; `depositCents = roundHalfUp(totalCents × depositPercent / 100)`.
3. `depositPercent = 100`, or `balanceDue <= nowMs + 3 600 000`, or `0 < depositCents < 50`, or
   `0 < totalCents − depositCents < 50` → one `{1, 'charge', total, now + 1 h, 'link', blocks_release: true}`.
4. `depositCents = 0` → one `{1, 'balance', total, balanceDue, 'link', false}` (no card is saved before it, so never
   `auto_card`).
5. Else `[{1, 'deposit', deposit, now + 1 h, 'link', true}, {2, 'balance', total − deposit, balanceDue,
   autoCard ? 'auto_card' : 'link', false}]`.

The first installment's `due_at` is one hour ahead so the payments worker never claims it before the edge function has
sent its own link (§7.1 accept step 4); if the function dies first, the worker sends the link at that hour.

```ts
export function cateringRefundSuggestion(s: { percent: number; deductionPercent: number; depositPaidCents: number; otherPaidCents: number }): number;
// customerCancelRefundCents(depositPaid, percent, deduction) + (percent > 0 ? otherPaid : 0)
// (a balance paid early is returned in full in any refunding tier; under 3 days nothing is returned).
export function splitRefund(payments: readonly { id: string; refundableCents: number; createdAt: string }[], cents: number): { id: string; cents: number }[];
// newest payment first, each part ≤ its refundable remainder; parts under 50 cents are merged into the previous part.

export function suggestQuantity(item: { sell_unit: SellUnit; serves: number | null; min_qty: number }, guests: number, sizeServes?: number | null): number | null;
// per_person → max(min_qty, guests); serves S (the chosen size option's serves wins) → max(min_qty, ceil(guests / S)); else null.

export type CateringRefusal = { error: 'not_on_catering_menu' | 'item_unavailable' | 'modifier_selection_invalid' | 'below_min_qty' | 'needs_lead_time' | 'bad_request'; item_id?: string; [k: string]: unknown };
```

`cateringLineRefusal` is defined in `order-pricing.ts` (LANE-CM, §7.3) because place-order needs it too.

### 3.2 `supabase/functions/_shared/meal-plan-math.ts` and `packages/shared/src/utils/meal-plan.ts`

Imports: `roundHalfUp`, `rateOfCents` from `./order-pricing.ts`.

```ts
export interface PlanRules {
  kind: 'fixed' | 'choose' | 'credit_pack'; meal_price: number | null; days_per_cycle: number | null; weekdays: number[];
  term_cycles: number; service_time: string | null;  // 'HH:MM'
  deadline_mode: 'day_before_at' | 'hours_before'; deadline_time: string; deadline_hours: number;
  delivery_fee_mode: 'included' | 'per_day'; pack_price: number | null; pack_credit: number | null; bonus_days: number | null;
}
export function termAmounts(p: PlanRules, members: number, taxRate: number, deliveryFee: number):
  { meals: number; days: number; food: number; tax: number; delivery: number; total: number };
// meal kinds, in whole cents (c(x) = roundHalfUp(x × 100)), dollars in the answer: days = days_per_cycle × term_cycles;
// meals = days × members; foodC = c(meal_price) × meals; taxC = rateOfCents(foodC, taxRate);
// deliveryC = per_day ? c(deliveryFee) × days : 0; totalC = foodC + taxC + deliveryC.
// credit_pack: {meals: 0, days: 0, food: pack_price, tax: 0, delivery: 0, total: pack_price} (untaxed at purchase, Q11).
export function allocateEven(totalCents: number, n: number): number[];
// base = floor(total / n); the first (total − base × n) entries get one cent more. Mirrors private.allocate_even_cents.
export function termDates(startDate: string, weekdays: readonly number[], count: number): string[];   // 'YYYY-MM-DD'
export function nextServiceDates(fromDate: string, weekdays: readonly number[], count: number, taken: ReadonlySet<string>): string[];
export function dayDeadline(date: string, p: Pick<PlanRules, 'service_time' | 'deadline_mode' | 'deadline_time' | 'deadline_hours'>, timeZone: string): Date;
// day_before_at: (date − 1 day) at deadline_time in timeZone; hours_before: (date at service_time in timeZone) − hours.
// Local-to-UTC through Intl with the zone offset of that local time (DST-correct); mirrors private.meal_day_deadline.
export function firstStartDate(todayInZone: string, p: PlanRules, timeZone: string, nowMs: number): string;
// first allowed weekday whose deadline is more than 1 h ahead.

export interface CreditRow { id: string; amount: number; kind: string; expires_at: string | null; created_at: string; subscription_id: string | null }
export interface CreditLot { id: string; amount: number; left: number; expires_at: string | null; kind: string }
export function creditLots(rows: readonly CreditRow[], nowMs: number): { lots: CreditLot[]; available: number };
// General rows only (subscription_id null). Lots = positive rows ordered by (expires_at nulls last, created_at, id);
// spent = −Σ negative rows; lot i keeps clamp(cum_i − spent, 0, amount_i); available = Σ left of lots not expired.
// Mirrors private.meal_credit_lots (§6.2).

export type DayAction = 'pick' | 'move' | 'skip_credit' | 'skip_refund' | 'pause';
export function dayActionAllowed(d: { status: string; deadline_at: string; order_id: string | null },
  a: DayAction, who: 'customer' | 'staff', o: { nowMs: number; refundAllowed: boolean; planKind: string }):
  { ok: true } | { ok: false; reason: 'deadline_passed' | 'not_scheduled' | 'refund_not_allowed' | 'not_choose_plan' };
// §4.4 in code form; the SQL RPCs apply the same table.
export function dayNutrition(items: readonly { quantity: number; calories?: number | null; protein_g?: number | null; carbs_g?: number | null; fat_g?: number | null; sodium_mg?: number | null; sugar_g?: number | null }[]):
  { calories: number | null; protein_g: number | null; carbs_g: number | null; fat_g: number | null; sodium_mg: number | null; sugar_g: number | null };
// sums × quantity; a field is null when no dish has it.
export const MEAL_PLAN_RENEW_CONSENT_VERSION = 'meal_renew_v1';
```

### 3.3 `supabase/functions/_shared/order-pricing.ts` additions (LANE-CM)

```ts
/** A diner's line against the dish's catering rules. null = fine. Staff orders skip it. */
export function cateringLineRefusal(line: { item_id: string; quantity: number }, item: { min_qty?: number | null; lead_hours?: number | null },
  serviceAtMs: number | null, nowMs: number):
  { error: 'below_min_qty'; item_id: string; min_qty: number } | { error: 'needs_lead_time'; item_id: string; lead_hours: number } | null;
// below_min_qty when quantity < min_qty; needs_lead_time when lead_hours > 0 and (serviceAtMs ?? nowMs) < nowMs + lead_hours × 3 600 000.
/** Meal credit that can go on an order: r2(min(available, max(0, taxableBase − giftCardCredit + tax + deliveryFee))).
 *  Only sums and a min of whole-cent amounts (no rate), so r2 is exact here. Web copy in meal-plan.ts (MP2). */
export function mealCreditOf(available: number, taxableBase: number, giftCardCredit: number, tax: number, deliveryFee: number): number;
/** cents × rate to a whole cent, half-up. The rate is read to 6 decimals, so cents × ppm is an exact integer and the
 *  one division cannot misplace a half cent (sales_tax_rate 0.08875 on $20.00 → 178, where r2 gives 177). */
export function rateOfCents(cents: number, rate: number): number;      // roundHalfUp(cents × Math.round(rate × 1e6) / 1e6)
```

The web copies (`packages/shared/src/utils/catering.ts`, `meal-plan.ts`) carry the same one-line `rateOfCents`
privately (the `group-money.ts` copy pattern); the shared case tables prove both give the same cents.

`orderTotalOf` gains an optional `mealCredit` (default 0, subtracted last; `r2(max(0, …))` unchanged). Tip and the
card service fee are never paid with credit.

---

## 4. State machines

### 4.1 Quote (`catering_quotes.status`)

| From | Event | To | Who | Side effects |
|---|---|---|---|---|
| — | request, not instant | `requested` | customer (edge `request`) | version 1 draft; `catering_request_received` email to staff |
| — | request, instant (D1) | `sent` | customer | version 1 sent; `expires_at = now + quote_days` |
| `requested` | save draft | `requested` | staff | draft version replaced |
| `requested`, `sent` | send | `sent` | staff | the draft becomes the current version; `expires_at` reset; `reminder_sent_at = null`; `catering_quote_sent` |
| `sent` | staff saves a new draft | `sent` | staff | the customer keeps seeing the current sent version until the next send |
| `sent` | 24 h before `expires_at` | `sent` | tick | `catering_quote_expiring`, `reminder_sent_at` |
| `sent` | `expires_at` passes | `expired` | tick | |
| `sent` | decline | `declined` | customer | |
| `requested`, `sent` | cancel | `cancelled` | customer or staff (`orders.cancel`) | |
| `sent` | accept (version = current, not expired, policy agreed) | `accepted` | customer (edge `accept`) | order + schedule (§7.1); pay-at-event: `catering_confirmed` at once |
| `accepted` | deposit (or `charge`) installment paid | `accepted` | money core | `catering_confirmed` (trigger §5.7) |
| `accepted` | first installment `failed` (link expired) or `ready_at` passed with it unpaid | `cancelled` (`system`, `deposit_unpaid`) | tick | order cancelled; `catering_cancelled` |
| `accepted` | cancel, order `pending`/`confirmed` and not yet released | `cancelled` | customer or staff | order cancelled; `refund_suggestion` frozen; customer cancel → `catering_customer_cancelled` to staff; staff cancel → `catering_cancelled` to the customer |
| `accepted` | cancel after the order was released or started | — | — | refused `already_in_kitchen` |
| `declined`, `expired` | "Ask again" / staff "Copy event" | — | | a new quote (§5.6 `duplicate_catering_quote`) |

### 4.2 Board status (derived in `get_catering_board`, never stored)

First match: quote `requested` → `inquiry`; `sent` → `quoted`; `declined`/`expired` → `closed`; `cancelled` → `cancelled`;
accepted with order `completed` → `completed`; order `cancelled`/`refunded` → `cancelled`; no schedule →
`billed` when a company pays by invoice (20261224140000_wave5_close), else `confirmed` (pay at event); first installment not `paid`/`waived` → `accepted` (deposit due), or `payment_due` when it is the whole amount; every installment
`paid`/`waived` → `paid`; balance `link_sent`/`retry`/`processing`/`failed` or `due_at <= now` → `balance_due`; else
`deposit_paid`.

### 4.3 Subscription (`meal_plan_subscriptions.status`)

| From | Event | To | Side effects |
|---|---|---|---|
| — | buy (edge) | `pending` | `term_amounts`; schedule with the `charge` (+ `renewal` when auto-renew) |
| `pending` | charge paid (trigger) or staff "record payment" | `active` (`completed` for a credit pack) | term days + earmarked purchase credit; credit pack: general purchase + bonus |
| `pending` | charge `failed` (link expired) | `cancelled` | tick |
| `active` | pause | `paused` | future scheduled days whose deadline is ahead → `paused`; open renewal cancelled; `meal_plan_paused` |
| `paused` | resume | `active` | paused days get new dates (`nextServiceDates`); renewal scheduled again when auto-renew |
| `active`, `paused` | cancel (credit or refund) | `cancelled` | every day still before its deadline → `credited`/`refunded`; open renewal cancelled; `meal_plan_cancelled` |
| `active` | renewal paid | `active` | next term days; next renewal when still auto-renew |
| `active` | `term_end` passed, no paid next term, no scheduled day left | `ended` | tick |
| `ended`, `active` | manual renew | same | a new schedule with one `charge` of `term_amounts.total`; days appear when paid |

### 4.4 Meal day (`meal_plan_days.status`)

| From | Event | To | Who / when | Ledger |
|---|---|---|---|---|
| `scheduled` | pick dishes (`choose`: ids in `allowed_item_ids`; `fixed`: staff only, any dish the branch can cook; ≤ `picks_per_meal`) | `scheduled` | customer before `deadline_at`; staff any time before the order | — |
| `scheduled` | move to an allowed weekday whose deadline is ahead | `scheduled` (new date, `service_at`, `deadline_at`) | customer before the old deadline; staff before the order | — |
| `scheduled`, `paused` | skip as credit | `credited` | customer before the deadline; staff any time before the order | `skip` −(food+tax) earmarked, `skip` +(food+tax) general (no expiry); plus the date's delivery fee when no other row of that date is left scheduled |
| `scheduled`, `paused` | skip as card refund | `refunded` | customer before the deadline when `allow_card_refund` and `payment_id` is a Stripe card payment; staff any time before the order | `refund` −amount earmarked; `payments.refund_due += amount` (§6.4) |
| `scheduled` | pause | `paused` | customer before the deadline | — |
| `paused` | resume | `scheduled` (new date) | customer | — |
| `scheduled` | `deadline_at` passes | `ordered` | tick (§6.6) | `meal` −(food+tax) earmarked per row, `meal` −fee for the date |
| `scheduled` | the order cannot be made (closed that day, branch off) | `scheduled` + `error` | tick | — ; staff move or skip the day (clears `error`) |
| `ordered` | order cancelled by staff | `ordered` | | `return` +order's credit as general credit (trigger §6.5) |

### 4.5 Ledger kinds

| Kind | Sign | Earmarked / general | Written by |
|---|---|---|---|
| `purchase` | + | earmarked (meal kinds) or general (credit pack) | term activation |
| `bonus` | + | general, may expire | credit pack activation; staff grant |
| `meal` | − | earmarked | daily order |
| `skip` | − earmarked then + general | both | skip as credit, cancel as credit |
| `refund` | − | either | skip or cancel as refund; staff "refund credit to card" |
| `redeem` | − | general | place-order v12.4 |
| `return` | + | general | order cancelled (credit back) |
| `expire` | − | general (`lot_id`) | tick, once per expired bonus lot |
| `adjust` | ± | general | staff, with a note |

Invariants (pure tests, §13): general available never below 0 (redeem locks the customer); an earmarked balance equals
the unspent meals of its subscription; Σ `food_amount + tax_amount` of a term's rows + Σ date fees = the term payment.

### 4.6 Money core transitions this wave adds

| Table | Transition | By |
|---|---|---|
| `payment_installments` | `scheduled` → `link_sent` | edge `accept`/`buy`/`renew`/`pay` right after `createPayLink` |
| `payment_installments` | `failed`/`retry` → `link_sent` (a new link for an unpaid installment) | edge `pay`; older open links of that installment get `cancelled_at` |
| `payment_installments` | any open → `paid` with a `cash`/`transfer` payments row | `record_installment_payment` (§5.6, staff `payments.decide`) |
| `payment_installments`, `payment_schedules`, `pay_links` | open → `cancelled` | meal plan pause/cancel/auto-renew off (renewal only) |
| `payment_installments` | `due_at`/`next_attempt_at` moved while `scheduled` | term activation re-times the first auto renewal |
| `payments.refund_due` | `+=` amount, capped at the refundable remainder | meal plan refunds (§6.4) |

---

## 5. Migration 1: `supabase/migrations/20261223120000_catering.sql`

One file, one transaction (`begin; … commit;`). Every function: `security definer`, `set search_path to 'public',
'pg_temp'`, `revoke all … from public, anon, authenticated`, then the grant named in its row. Errors:
`raise exception '<code>' using errcode = 'P0001'`. Every guarded constraint is in a `do $$ … if not exists (select 1
from pg_constraint where conname = …) $$` block. Needs on live: F1 (`branch_feature_on`, keys), M (modifiers v2
columns and copy bodies), G1/G2 (`recipient_name`, `prep_minutes`, `order_lead_min`, `queue_group_note`), MC
(`payments_create_schedule`, installments, `order_payment_outstanding`).

### 5.1 Part A: menu columns

```sql
alter table public.menu_categories add column if not exists menu_scope text not null default 'regular';
alter table public.menu_items
  add column if not exists sell_unit  text     not null default 'item',
  add column if not exists serves     smallint,
  add column if not exists min_qty    smallint not null default 1,
  add column if not exists lead_hours smallint not null default 0;
alter table public.modifier_options add column if not exists serves smallint;
-- guarded checks: menu_categories_menu_scope_check, menu_items_sell_unit_check, menu_items_serves_range,
-- menu_items_min_qty_range, menu_items_lead_hours_range, modifier_options_serves_range (§2.1)
```

Re-created from their **live** bodies (`select pg_get_functiondef(...)` in the dry-run step, never from older migration
files), each adding the new columns to its column lists and nothing else:
`public.copy_branch_setup` (categories `menu_scope`; items `sell_unit, serves, min_qty, lead_hours`; options `serves`),
`public.duplicate_menu_item` (item and option columns), `public.customize_item_modifier_group` (option `serves`).
The dry run asserts each copy keeps every column with a catalog check (`prosrc like '%menu_scope%'` etc.).

The admin writes the new columns through the existing table policies (`menu.manage`); no RPC.

### 5.2 Part B: orders

```sql
alter table public.orders add column if not exists service_charge numeric(10,2) not null default 0;
-- guarded: orders_service_charge_nonneg check (service_charge >= 0)
```

### 5.3 Part C: tables

`catering_quotes`, `catering_quote_versions` as §2.3. Then for each:

```sql
alter table public.<t> enable row level security;
revoke all on public.<t> from anon, authenticated;
grant all on public.<t> to service_role;
```

`updated_at` trigger: the existing `public.set_updated_at()` (used by other tables) on `catering_quotes`.

### 5.4 Part D: private helpers

| Function | Returns | Body |
|---|---|---|
| `private.catering_settings(p_settings jsonb)` | jsonb, immutable | §2.6 with clamps; keys in snake_case; the pure `cateringSettings` has the same table and test cases |
| `private.catering_staff_recipients(p_branch_id uuid)` | setof uuid | up to 5 `staff_members.id`, active, at the branch, whose role has `payments.decide`, ordered by role rank (owner, admin, manager) then `created_at` |
| `private.catering_note(p_quote public.catering_quotes, p_template text, p_vars jsonb)` | void | customer: `queue_group_note(template, branch, 'customer', quote.customer_id, 'push', vars)` and the same with `'email'`; `vars` always carries `quote_id`, `event_name`, `event_at` (ISO), `branch_id` |
| `private.catering_staff_note(p_quote public.catering_quotes, p_template text, p_vars jsonb)` | void | one `in_app` row (`recipient_id = branch_id`, as `order_released`) and one `email` row per `catering_staff_recipients` |
| `private.insert_order_from_lines(p_head jsonb, p_lines jsonb)` | uuid | below |

`private.insert_order_from_lines(p_head jsonb, p_lines jsonb) returns uuid` — the trusted order writer for catering and
meal plans (D2). Callers have already priced, gated and locked; it validates shape only.

1. `p_head` keys: `branch_id, customer_id, customer_name, customer_phone, channel ('pickup'|'delivery'),
   scheduled_for, prep_minutes, subtotal, discount_amount, service_charge, delivery_fee, tip_amount, tax_amount,
   meal_credit_amount, total, delivery_address, dropoff_lat, dropoff_lng, customer_notes, kitchen_notes,
   cash_payment (bool)`. Refuses `bad_request` unless `total = subtotal − discount + service_charge + delivery_fee +
   tip + tax − meal_credit_amount` (to the cent) and `total >= 0`.
2. `held := scheduled_for − make_interval(mins => private.order_lead_min(prep_minutes, b.settings)) > now()`.
3. Order number: `next_order_number(branch)`; insert in a sub-block `begin … exception when unique_violation` that
   retries once with a new number.
4. `insert into orders (..., status 'pending', source 'web', service_fee 0, awaiting_payment false, status_history
   jsonb_build_array(jsonb_build_object('status','pending','at',now(),'scheduled_for',scheduled_for,'held',held)))`.
   The opening-hours trigger runs as for any web order; its errors pass through to the caller.
5. `insert into order_items (order_id, menu_item_id, item_name, quantity, unit_price, modifier_total, modifiers,
   subtotal, notes, station, item_image_url, recipient_name)` from `p_lines` (`[{menu_item_id|null, name, quantity,
   unit_price, modifier_total, modifiers, line_total, notes, recipient_name}]`), `station` and `item_image_url` from
   `menu_items` by id. Positions come from the existing statement trigger. Stock: the existing line trigger and G2's
   release rule apply unchanged.
6. When `cash_payment` and `total > 0`: one `payments` row `(order_id, branch_id, amount total, method 'cash', status
   'pending')`, as place-order writes for cash.
7. When `channel = 'delivery'`: one `deliveries` row with the columns place-order writes (pickup point from
   `branches.geo_lat/geo_lng`, drop-off from `dropoff_lat/lng`, fee), written as the same EWKT points.
8. Returns the order id. `revoke all … from public, anon, authenticated` (private schema, called only by definer
   functions of this wave).

The place-order code that inserts `deliveries` is the reference for step 7 (column list copied at implementation time;
the dry run inserts one delivery order and checks the row, then rolls back).

### 5.5 Part E: customer RPCs (granted to `authenticated`; identity = `auth.uid()`)

Every one: the quote's branch must have `branch_feature_on(branch,'catering')` (else `feature_off`), and
`requester_user_id = auth.uid()` (else `not_found`, never `forbidden`, so ids cannot be probed).

| Function | Returns | Rules |
|---|---|---|
| `catering_setup(p_branch_id uuid)` | jsonb | anon too. `{enabled, require_quote, min_lead_hours, max_days_ahead, deposit_percent, balance_days, quote_days, refund_tiers, deduction_percent, service_charge_percent, service_charge_taxed, card_ready, channels: {pickup, delivery}}`. `card_ready = branch_has_feature(card_payment) and charges_enabled`. Unknown branch or off → `{enabled:false}` |
| `get_my_catering_quote(p_quote_id uuid, p_version smallint default null)` | jsonb | the quote (no `staff_notes`), the asked or current **sent** version (never a draft), `{versions: [{version, sent_at, total}]}`, the order number and status when accepted, the schedule's installments (`seq, kind, amount, due_at, status`) and `{policy}` frozen on the schedule; `settings` from `catering_settings` for an unaccepted quote |
| `list_my_catering_quotes(p_branch_id uuid)` | jsonb | the caller's quotes at the branch, newest first, 50 max: `{id, event_name, event_at, guests, status, board_status, total}` |
| `decline_catering_quote(p_quote_id uuid)` | void | `sent` → `declined`; else `not_open` |
| `cancel_my_catering_quote(p_quote_id uuid, p_reason text)` | jsonb | `requested`/`sent` → `cancelled` (`customer`). `accepted` → `private.cancel_catering(quote, 'customer', reason)`. Returns `{refund_suggestion}` |
| `catering_accept_context(p_quote_id uuid, p_version smallint)` | jsonb | read-only, for the edge `accept`: refuses `not_open` (status ≠ `sent`), `quote_expired` (`expires_at <= now()`), `version_changed` (≠ `current_version`), `event_too_soon` (`ready_at <= now() + 1 h`); returns the version, settings, `card_ready`, `saved_cards` (`branch_feature_on(branch,'saved_cards')`) and `payer_user_id` |

`private.cancel_catering(p_quote public.catering_quotes, p_by text, p_reason text) returns jsonb`:
order must be `pending` or `confirmed` and (`held` or `scheduled_for > now()`), else `already_in_kitchen`;
`days_before = floor(extract(epoch from (event_at − now())) / 86400)`; `percent` = first tier with
`min_days <= days_before` (tiers sorted by `min_days` desc) for `customer`, 100 for `restaurant`; paid cents per kind
from the schedule's paid installments (`payments.amount` of `installment.payment_id`); stores `refund_suggestion =
{percent, deduction_percent (0 when restaurant), deposit_paid_cents, other_paid_cents, days_before, by}`; sets the order
`cancelled` with `cancellation_reason = 'catering_' || p_by` and appends to `status_history` (the existing cancel path:
MC's `orders_money_on_cancel` cancels the schedule and links; the stock trigger gives stock back); quote `cancelled`.
Refund money is not moved here: staff confirm it in the admin (§10.2) through `stripe-refund`. Notes:
`catering_customer_cancelled` to staff, or `catering_cancelled` to the customer.

### 5.6 Part F: staff RPCs (granted to `authenticated`; capability through `private.staff_has_capability`)

| Function | Capability | Returns | Rules |
|---|---|---|---|
| `get_catering_board(p_branch_id uuid, p_from date, p_to date, p_status text default null)` | `orders.view` | jsonb | range ≤ 92 days; one row per quote: `{id, event_name, event_at, ready_at, guests, channel, customer_name, phone, board_status, total, paid, due_next {amount, due_at, status}, order_id, order_number, expires_at, refund_suggestion, refund_open}`, sorted by `event_at`; plus `counts` per board status and `events_per_day` for the range. `refund_open` = suggestion present and no `payment_refunds` row for the order since `cancelled_at`. One SQL statement with lateral joins; no N+1 |
| `get_catering_quote(p_quote_id uuid)` | `orders.view` | jsonb | the quote with `staff_notes`, every version (draft included), the order and installments, customer contact, `settings` |
| `catering_staff_context(p_quote_id uuid)` | `payments.decide` | jsonb | read-only, for the edge `save`: `{branch_id, status, customer_id, channel, dropoff_lat, dropoff_lng, settings}`; refuses `forbidden` |
| `save_catering_draft(p_quote_id uuid, p_staff_user uuid, p_lines jsonb, p_totals jsonb, p_message text, p_patch jsonb)` | **service role only** (the edge `save` prices the lines, §7.1) | smallint (draft version) | `p_patch` may set `event_name, event_at, ready_at, guests, channel, event_address, saved_address_id, dropoff_lat, dropoff_lng, onsite_contact_*, staff_notes, equipment`; status must be `requested` or `sent`; upserts the one draft (`version = coalesce(max,0)+1`, `created_by = p_staff_user`) |
| `send_catering_quote(p_quote_id uuid)` | `payments.decide` | jsonb | the draft must exist; checks the event (§5.9 `private.catering_event_check`); `sent_at = now()`, `current_version`, `expires_at = now() + quote_days`, `reminder_sent_at = null`, status `sent`; `catering_quote_sent` |
| `cancel_catering_quote(p_quote_id uuid, p_reason text)` | `orders.cancel` | jsonb | as the customer cancel with `p_by = 'restaurant'` (100 %) |
| `duplicate_catering_quote(p_quote_id uuid, p_event_at timestamptz)` | `payments.decide` | uuid | "copy an old event in one click": new quote `requested` for the same customer, event fields copied, `event_at`/`ready_at` moved, last sent version's lines re-priced later by `save` (copied as the draft) |
| `set_catering_quote_notes(p_quote_id uuid, p_staff_notes text, p_equipment jsonb)` | `orders.view` | void | kitchen staff may write the work-order notes and equipment list at any status |
| `catering_refund_done(p_quote_id uuid)` | `orders.refund` | void | marks the suggestion handled (`refund_suggestion = refund_suggestion || {done_at, done_by}`) when staff refund less or nothing |
| `record_installment_payment(p_installment_id uuid, p_method text)` | `payments.decide` | uuid | `p_method in ('cash','transfer')`; the installment must be open (`scheduled, link_sent, retry, failed`); inserts `payments (order_id from the schedule or null, installment_id, branch_id, amount, method, status 'completed', paid_at now(), confirmed_by auth.uid())`; installment `paid`, `payment_id`; open links `cancelled_at`; schedule `completed` when all paid. Shared by catering and meal plans (meal plans: the schedule's subject must be the branch's) |

### 5.7 Part G: triggers

| Trigger | On | Does |
|---|---|---|
| `catering_on_installment_paid` | AFTER UPDATE OF status ON `payment_installments` WHEN `new.status = 'paid' and old.status <> 'paid'` | schedule `feature = 'catering'` and `seq = 1` → `catering_confirmed` note to the customer, `catering_deposit_paid` in-app row for staff |

### 5.8 Part H: tick and cron

`private.catering_tick()` (pg_cron, hourly at minute 7: `select private.catering_tick()`), quiet when nothing is due,
`pg_try_advisory_xact_lock(hashtext('catering_tick'))`:

1. Reminders: `sent`, `reminder_sent_at is null`, `expires_at between now() and now() + 24 h` → `catering_quote_expiring`,
   stamp.
2. Expiry: `sent`, `expires_at <= now()` → `expired`.
3. Unpaid first installment: accepted quotes whose order is not cancelled and whose schedule's `seq = 1` installment is
   `failed` with `last_error = 'link_expired'`, or still unpaid when `ready_at <= now() + 1 h` → `private.cancel_catering
   (quote, 'system', 'deposit_unpaid')` with `percent 0` and no suggestion (nothing was paid).
4. Purge: `declined`/`expired`/`requested` with `updated_at < now() − 30 days`; `cancelled` with no order and
   `updated_at < now() − 90 days`. Versions go by cascade. Accepted quotes are kept (they back an order).

### 5.9 Part I: event checks and the daily limit

`private.catering_event_check(p_quote public.catering_quotes, p_lines jsonb) returns void`, called by `send`, by the
edge `request` (through `catering_create_request`) and by `catering_accept`:
`event_at` within `[now() + min_lead_hours, now() + max_days_ahead]` (`event_too_soon` / `event_too_far`);
`is_branch_open_for(branch, channel, ready_at)` (`branch_closed_at_ready_time`); for delivery the schedule window
check the order trigger uses; every menu line's `lead_hours` (`needs_lead_time`); when `max_events_per_day > 0`:
`pg_advisory_xact_lock(hashtext('catering_day:' || branch || ':' || local date))` then count accepted quotes with a
live order that day (local date of `event_at` in the branch zone) plus this one, `day_full` above the limit.

### 5.10 Part J: service-role RPCs for the edge function

| Function | Returns | Rules |
|---|---|---|
| `catering_create_request(p_user uuid, p_branch_id uuid, p_event jsonb, p_lines jsonb, p_totals jsonb, p_instant boolean)` | jsonb `{quote_id, status}` | `get_or_create`-style: the customer row for (branch, user) is found or created as `get_or_create_my_customer` does; rate limit 10 requests per user per branch per day (`too_many_requests`); event check; insert quote + version 1 (`sent_at = now()` and status `sent` when `p_instant`, else draft + `requested` + staff note `catering_request_received`) |
| `catering_accept(p_quote_id uuid, p_user uuid, p_tip numeric, p_head jsonb, p_lines jsonb, p_schedule jsonb, p_installments jsonb)` | jsonb `{order_id, order_number, installment_id}` | locks the quote `for update`; re-checks every `catering_accept_context` rule and the event check; `p_tip` 0..`round(subtotal * 0.30, 2)` (half-up, the same cent as `tipLimit`); `insert_order_from_lines` (`prep_minutes = catering_prep_minutes`, `cash_payment = installments empty`); when installments: `payments_create_schedule(p_schedule || {order_id}, p_installments)` then `update orders set awaiting_payment = private.order_payment_outstanding(id)`; quote `accepted`, `accepted_version`, `order_id`, `tip_amount`; when pay-at-event: `catering_confirmed` now. Returns the first installment id |
| `installment_mark_sent(p_installment_id uuid)` | void | `scheduled`/`failed`/`retry` → `link_sent`, `next_attempt_at = null`; refuses other states (`not_open`). Used after `createPayLink` and, with no link, for "pay at the counter" (meal plans at a branch without cards, §7.2): the worker leaves `link_sent` rows alone and staff record the payment |
| `catering_pay_context(p_quote_id uuid)` | jsonb | **authenticated** (requester = `auth.uid()`, used by the edge `pay` as its identity check): the first installment in `seq` order that is not `processing`/`paid`/`waived`/`cancelled`, else `nothing_due`; `{installment_id, amount, due_at, ready_at, payer_user_id}` |
| `catering_request_context(p_branch_id uuid)` | jsonb | **authenticated**, §7.1 |

Grants: `service_role` only, except the two rows marked authenticated.

### 5.11 Dry run: `supabase/tests/catering.sql`

Catalog-only asserts plus one rolled-back scenario on the demo branch inside `begin … rollback` (the only allowed live
test, F rule): columns and checks exist; RLS on and no grants to `anon`/`authenticated` on both tables; each copy
function's source names the new columns; `catering_settings('{}')` equals the defaults and clamps an out-of-range
deposit; `insert_order_from_lines` on a pickup and a delivery head writes one order, its lines (positions filled), a
cash payment row and a deliveries row; `catering_tick()` runs with nothing due and writes nothing. The run is one
`supabase db query --linked` call by the deploy owner, not by agents (no database CLI for spec agents).

---

## 6. Migration 2: `supabase/migrations/20261223130000_meal_plans.sql`

Same conventions as §5. Needs migration 1 (`insert_order_from_lines`, `installment_mark_sent`,
`record_installment_payment`).

### 6.1 Part A: orders column, tables

```sql
alter table public.orders add column if not exists meal_credit_amount numeric(10,2) not null default 0;
-- guarded: orders_meal_credit_nonneg check (meal_credit_amount >= 0)
```

Tables `meal_plans`, `meal_plan_subscriptions`, `meal_plan_members`, `meal_plan_days`, `meal_credit_ledger` as §2.4,
each: RLS on, `revoke all … from anon, authenticated`, `grant all … to service_role`. `updated_at` trigger on plans and
subscriptions. The ledger gets a `before update or delete` trigger raising `ledger_append_only` unless
`current_setting('favornoms.ledger_purge', true) = 'on'` (set by nobody today; `set_config` at runtime if a purge is ever
written, per the project rule against custom GUCs in function `SET`).

### 6.2 Part B: pure SQL helpers (each pinned by the dry run against the TS cases)

| Function | Returns | Body |
|---|---|---|
| `private.meal_day_deadline(p_date date, p_rules jsonb, p_tz text)` | timestamptz, immutable | `day_before_at`: `((p_date - 1) + (p_rules->>'deadline_time')::time) at time zone p_tz`; `hours_before`: `((p_date + (p_rules->>'service_time')::time) at time zone p_tz) - make_interval(hours => (p_rules->>'deadline_hours')::int)`. Postgres resolves DST from the zone |
| `private.allocate_even_cents(p_total bigint, p_n int)` | bigint[] | as `allocateEven` |
| `private.meal_service_dates(p_from date, p_weekdays smallint[], p_count int, p_taken date[])` | date[] | the first `p_count` dates `>= p_from` whose `extract(dow)` is in `p_weekdays` and not in `p_taken` (`generate_series` capped at 400 days) |
| `private.meal_credit_lots(p_customer_id uuid)` | table(`lot_id uuid, amount numeric, left_amount numeric, expires_at timestamptz`) | general rows of the customer; lots ordered by `(expires_at nulls last, created_at, id)`; `left = greatest(0, least(amount, cum − spent))` where `cum` is the running sum of lot amounts and `spent` the absolute sum of negative general rows. Mirrors `creditLots` |
| `private.meal_credit_available(p_customer_id uuid)` | numeric | Σ `left_amount` of lots with `expires_at is null or expires_at > now()` |
| `private.meal_rules(p_sub public.meal_plan_subscriptions)` | jsonb | `plan_snapshot` with `service_time, deadline_*` as the deadline function wants |

### 6.3 Part C: activation (trigger on the money core)

Trigger `meal_plans_on_installment_paid` AFTER UPDATE OF status ON `payment_installments` WHEN `(new.status = 'paid'
and old.status <> 'paid')`: when the schedule's `subject = 'meal_plan_subscription'`, `perform
private.meal_plan_term_paid(new.id)`.

`private.meal_plan_term_paid(p_installment_id uuid)`:

1. Lock the subscription `for update`. The installment amount must equal `term_amounts.total` (else stage `error` on
   the subscription's staff note `meal_plan_payment_mismatch` and stop; the money stays recorded and staff refund or
   credit it).
2. **Credit pack**: ledger `purchase` +`pack_price` general (`payment_id`), `bonus` +(`pack_credit − pack_price`) general
   with `expires_at = now() + bonus_days` when > 0; subscription `completed`, `term_no = 1`. Done.
3. Subscription `cancelled` (cancel raced a renewal charge): ledger `purchase` +total **general** (no expiry, kind
   `purchase`, note `paid_after_cancel`); staff note. Done.
4. `term_no += 1`; `start = greatest(coalesce(next_term_start, today in branch tz), first date whose deadline is more
   than 1 h ahead)`; `dates = meal_service_dates(start, weekdays, days, '{}')`.
5. For each date × member (by member position): a `meal_plan_days` row, `items` from `default_menu` entry
   `((day index − 1) % days_per_cycle) + 1` with names from `menu_items` (a dish since deleted or inactive is dropped
   from the default; an empty day takes the plan's first active dish), `food_amount`/`tax_amount` from
   `allocate_even_cents(food cents, meals)` / `(tax cents, meals)` in date-then-member order, `payment_id` =
   installment's `payment_id`, `service_at`, `deadline_at`.
6. Ledger `purchase` +total earmarked (`payment_id`).
7. `term_start`, `term_end`, `next_term_start = term_end + 1`, status `active` (from `pending` or `active`),
   `renewal_reminded_at = null`.
8. Re-time: an open (`scheduled`) `renewal` installment of this subscription's schedules gets `due_at =
   next_charge_at(sub)` and `next_attempt_at = due_at`, where `next_charge_at = (first date of the next term's deadline)
   − 24 h` computed from `meal_service_dates(next_term_start, …, 1)`.
9. Customer note: `meal_plan_started` (first term) or none (renewal; the money core already sent `payment_receipt`).

### 6.4 Part D: customer RPCs (`authenticated`; `meal_plans` feature on; `user_id = auth.uid()` else `not_found`)

| Function | Returns | Rules |
|---|---|---|
| `meal_plans_setup(p_branch_id uuid)` | jsonb | anon too. `{enabled, card_ready, saved_cards, plans: [{id, kind, name, description, translations, image_url, meal_price, days_per_cycle, weekdays, term_cycles, service_time, channel, delivery_fee_mode, max_members, picks_per_meal, deadline_mode, deadline_time, deadline_hours, allow_card_refund, auto_renew_allowed, pack_price, pack_credit, bonus_days, dishes: [{id, name, image_url, calories, protein_g, carbs_g, fat_g, sodium_mg, sugar_g, allergens, dietary_tags}]}]}`; only active plans; `dishes` = default menu ∪ `allowed_item_ids`, active dishes only. Off → `{enabled:false}` |
| `list_my_meal_subscriptions(p_branch_id uuid)` | jsonb | `{credit: {available, bonus_expiring: [{amount, expires_at}]}, subscriptions: [{id, plan_name, kind, status, term_start, term_end, next_date, auto_renew}]}` |
| `get_my_meal_subscription(p_subscription_id uuid)` | jsonb | subscription, members, day rows from today − 7 to the term end + the next term's days (≤ 400 rows), open installments (`seq, kind, amount, due_at, status, collect`), `plan` rules, dishes with nutrition, `refund_ok` (plan allows and the term payment is a completed Stripe card payment) |
| `meal_day_pick(p_day_id uuid, p_items uuid[])` | void | `choose` plans only (`not_choose_plan`); 1-`picks_per_meal` ids, each in `allowed_item_ids` and active (`item_not_allowed`); `deadline_passed` / `not_scheduled` per §4.4 |
| `meal_day_move(p_day_id uuid, p_date date)` | void | target weekday allowed, target deadline > now(), target ≤ `term_end + 60 days`, no other row of that member on that date (`date_taken`); updates date, `service_at`, `deadline_at` |
| `meal_day_skip(p_day_id uuid, p_mode text)` | jsonb `{credited \| refunded}` | `p_mode in ('credit','refund')`; §4.4 rules and ledger; refund needs `refund_ok` |
| `meal_plan_pause(p_subscription_id uuid)` | int (days paused) | `active` only; future `scheduled` rows with deadline > now() → `paused`; open renewal installments → `cancelled` (+ schedule, links), `auto_renew` kept; note `meal_plan_paused` |
| `meal_plan_resume(p_subscription_id uuid)` | int | `paused` only; paused rows get new dates via `meal_service_dates(first date with deadline > now() + 1 h, weekdays, n, taken)` per member, keeping order; `term_end`/`next_term_start` move to the last new date; status `active`; auto-renew renewals are created again by the tick |
| `meal_plan_cancel(p_subscription_id uuid, p_mode text)` | jsonb `{days, amount}` | `active`/`paused`/`pending`; every `scheduled`/`paused` row with deadline > now() → `credited`/`refunded` as `meal_day_skip`; open installments cancelled; `auto_renew = false`; status `cancelled` (`pending`: no money moved, just cancelled); note `meal_plan_cancelled` |
| `meal_plan_auto_renew(p_subscription_id uuid, p_on boolean, p_consent_version text)` | void | off: one click, no question (AB 2863): `auto_renew = false`, open `renewal` installments cancelled. On: needs `auto_renew_allowed`, `saved_cards` on, `p_consent_version = 'meal_renew_v1'`, and an active, unexpired saved card of (user, branch account) in `saved_payment_methods`; stamps consent |
| `my_meal_credit(p_branch_id uuid)` | jsonb | `{available, lots: [{amount, left, expires_at, kind}], history: [{at, amount, kind, order_number}] (last 50)}` |
| `my_meal_credit_available(p_branch_id uuid)` | numeric | for the checkout server read (D11); 0 when no customer row |

### 6.5 Part E: order cancel gives credit back

Trigger `meal_credit_on_order_cancel` AFTER UPDATE OF status ON `orders` FOR EACH ROW WHEN `(new.meal_credit_amount > 0
and new.status in ('cancelled','refunded') and old.status is distinct from new.status)`: unless a `return` row exists for
the order, insert `return` +`meal_credit_amount` general (no expiry) for `new.customer_id`. A meal-plan day order
cancelled by staff therefore becomes credit; staff can turn it into a card refund from the Credits tab (§10.5). An order
deleted by place-order's failure path takes its `redeem` row with it (`order_id … on delete cascade`).

### 6.6 Part F: the tick

`private.meal_plans_tick()`; pg_cron `*/15 * * * *`; `pg_try_advisory_xact_lock(hashtext('meal_plans_tick'))`; each step
does nothing (no write) when nothing is due:

1. **Daily orders.** Up to 200 `(subscription_id, service_date)` pairs with a `scheduled` row, `order_id is null`,
   `error is null`, `deadline_at <= now()`. Per pair, in its own `begin … exception` block,
   `private.meal_plan_make_order(sub, date)`:
   rows of that date with status `scheduled` (paused/credited rows are not cooked);
   `p_lines` = one line per row item (`recipient_name` = member name, `notes` = member note, `unit_price` = that item's
   share of the row's `food_amount` via `allocate_even_cents`, quantity 1);
   head: `subtotal = Σ food_amount`, `tax_amount = Σ tax_amount`, `delivery_fee = delivery_fee_per_day` (delivery),
   `meal_credit_amount = subtotal + tax + delivery_fee`, `total = 0`, `scheduled_for = service_at`, channel and address
   from the subscription, `prep_minutes = null` (branch lead), `cash_payment false`,
   `kitchen_notes = 'Meal plan: ' || plan name`;
   ledger `meal` −(food+tax) per row (`day_id`, `order_id`) and `meal` −fee once; rows `ordered`, `order_id`.
   On an exception: `error = left(sqlerrm, 200)` on those rows and one staff note `meal_plan_order_failed` (in-app +
   email to `catering_staff_recipients`). Staff clear it by moving or skipping the day (§10.5).
2. **Renewal set-up.** `active` subscriptions with `auto_renew`, no open renewal installment, and
   `now() >= next_charge_at(sub) − 3 days`: a schedule `{subject 'meal_plan_subscription', subject_id, feature
   'meal_plans', payer_user_id, saved_payment_method_id (latest of this subscription's schedules), policy {renewal:
   true}}` with one `{seq 1, kind 'renewal', amount term total, due_at next_charge_at, collect 'auto_card' when a saved
   card id exists else 'link', blocks_release false}` through `payments_create_schedule`.
3. **Renewal reminder (Q11).** Open `renewal` installments due within 3 days whose subscription has
   `renewal_reminded_at is null` → `meal_plan_upcoming` (push + email, amount, charge date, a one-click "Turn off"
   link to the subscription page) and stamp.
4. **Unpaid purchases.** `pending` subscriptions whose first installment is `failed` or `cancelled`, or older than 7
   days → `cancelled` (open installments cancelled).
5. **End of term.** `active` subscriptions with `term_end < today` (branch zone), no `scheduled`/`paused` row and no
   open installment → `ended`.
6. **Bonus expiry.** Lots from `meal_credit_lots` with `expires_at <= now()`, `left_amount > 0` and no `expire` row →
   `expire` −left (`lot_id`). Limited to 500 customers per tick (customers with an expired lot and no expire row).
7. **Purge.** `meal_plan_days` with `service_date < today − 180` and status in (`ordered`, `credited`, `refunded`)
   (ledger keeps the money, `day_id` set null). Subscriptions and ledger rows are kept (they are small and back the
   liability report).

### 6.7 Part G: staff RPCs (`authenticated`, capability checked)

| Function | Capability | Returns | Rules |
|---|---|---|---|
| `list_meal_plans_admin(p_branch_id uuid)` | `orders.view` | jsonb | every plan with active subscriber counts |
| `save_meal_plan(p_branch_id uuid, p_plan jsonb)` | `menu.manage` | uuid | insert or update by `p_plan.id`; validates the §2.4 checks with readable codes (`bad_price`, `bad_days`, `bad_menu`); every dish in `default_menu`/`allowed_item_ids` belongs to the branch and has no active required modifier group (`min_select > 0` or `kind = 'size'`) (`dish_needs_options`); `default_menu` has `days_per_cycle` entries (`bad_menu`); changes apply to new subscriptions only (existing ones keep `plan_snapshot`) |
| `set_meal_plan_active(p_plan_id uuid, p_active boolean)` | `menu.manage` | void | hiding a plan stops new sales; subscriptions continue |
| `get_meal_subscribers(p_branch_id uuid, p_status text, p_search text, p_limit int default 50, p_offset int default 0)` | `orders.view` | jsonb | subscription rows with customer name/phone, plan, next date, open installment, earmarked balance |
| `get_meal_plan_days(p_branch_id uuid, p_from date, p_to date)` | `orders.view` | jsonb | ≤ 31 days: per date: dish counts (scheduled + ordered), members with notes, order numbers, rows with `error`. The kitchen's look-ahead before the cutoff creates the orders; after it, G's production page has them |
| `staff_meal_day_action(p_day_id uuid, p_action text, p_args jsonb)` | `orders.refund` | jsonb | `pick`, `move`, `skip_credit`, `skip_refund` (Stripe card only), `skip_cash` (ledger `refund` with note, staff paid cash), any time before the order exists; clears `error` |
| `staff_meal_subscription_action(p_subscription_id uuid, p_action text, p_args jsonb)` | `orders.refund` | jsonb | `pause`, `resume`, `cancel_credit`, `cancel_refund`, `cancel_cash`, `auto_renew_off` (staff can never turn it on) |
| `adjust_meal_credit(p_customer_id uuid, p_amount numeric, p_note text, p_expires_at timestamptz)` | `orders.refund` | void | +: `bonus` (expiry optional, ≤ 2 years); −: `adjust`, ≤ available (`not_enough_credit`); note 1-200 required; ±0.01..10000 |
| `refund_meal_credit(p_customer_id uuid, p_amount numeric, p_payment_id uuid)` | `orders.refund` | void | general credit to a card: the payment must be a completed Stripe card payment of this customer's subscription at the branch; amount ≤ available and ≤ refundable remainder; ledger `refund` −amount general; `refund_due` as §6.8 |
| `meal_credit_liability(p_branch_id uuid, p_as_of timestamptz default now())` | `reports.view` | jsonb | one SQL: `{earmarked (Σ earmarked rows), general_paid (left of non-expiring lots), general_bonus (left of expiring lots not expired), expiring_30d, by_month: [{month, purchased, spent, refunded, expired}] (12 months), top_customers: [{customer_id, name, earmarked, general}] (50)}` as of `p_as_of` (rows with `created_at <= p_as_of`) |

### 6.8 Part H: card refunds through the money core

`private.meal_refund_due(p_payment_id uuid, p_amount numeric)`: locks the payments row; refuses `refund_not_allowed`
unless `method = 'card' and gateway = 'stripe' and status = 'completed'`; `room = amount − Σ payment_refunds.amount
(succeeded or pending) − coalesce(refund_due, 0)`; refuses `refund_too_large` when `p_amount > room`; sets `refund_due =
coalesce(refund_due, 0) + p_amount`. The payments worker step 4 sends it (one Stripe refund per tick per payment, key
fixed in §7.4).

### 6.9 Part I: cron

```sql
select cron.schedule('meal-plans-tick', '*/15 * * * *', $$select private.meal_plans_tick()$$);
-- (unschedule first when present, as the earlier cron migrations do)
```

### 6.10 Dry run: `supabase/tests/meal_plans.sql`

Catalog asserts (tables, RLS, no anon/authenticated grants, cron row, triggers on `payment_installments` and
`orders`); pure-function pins: `meal_day_deadline` for `2027-03-14` (US DST start) and `2027-11-07` (end) in
`America/Los_Angeles` with both modes equal to the TS case table; `allocate_even_cents(1000, 3) = {334,333,333}`;
`meal_service_dates` for a Mon/Wed/Fri plan across a month end; one rolled-back `meal_credit_lots` case on a temp
customer of demo 3333 (purchase 50, bonus 10 expiring, redeem 55 → left 0 / 5); `meal_plans_tick()` with nothing due
writes nothing (`pg_stat_user_tables.n_tup_ins` unchanged for the five tables within the transaction).

---

## 7. Edge functions

Both new functions follow G's pattern: deployed `--no-verify-jwt`; the caller's identity is proved by calling an
`authenticated` context RPC with a client built from the request's `Authorization` header (the RPC reads
`auth.uid()`; no `auth.getUser()` round trip); writes use the service-role client; callers append
`FUNCTION_REGION_QUERY` (`@favornoms/database/env`); CORS and JSON helpers as `place-order`. Gates use
`edgeHasFeature`/`edgeBranchSwitchOn` through the context RPC's answer (one read) and refuse with
`featureNotEntitledBody(key)` (403). Neither function calls Stripe: links come from `createPayLink` (database only);
charging and refunds stay in the money core (pay page, `payments-worker`, `stripe-refund`), which have the
`PAYMENTS_STRIPE_STUB` mode. **No vendor call is added by this wave.**

### 7.1 `supabase/functions/catering/` (new): `index.ts`, `logic.ts`, `catering.test.ts`

New authenticated RPC in migration 1 (add to §5.5): `catering_request_context(p_branch_id uuid) returns jsonb` →
`{user_id, customer_id (found or created as get_or_create_my_customer), enabled, settings, card_ready, saved_cards,
tax_rate, timezone, addresses: [{id, lat, lng, address}] (the caller's saved addresses)}`.

| Action | Body | Steps | Answer |
|---|---|---|---|
| `request` | `{branch_id, event: {name, event_at, ready_at?, guests, channel, address_id?, onsite_contact_name, onsite_contact_phone, notes}, lines: [{item_id, quantity, modifier_selections?, notes?}]}` | 1 `catering_request_context` (caller). 2 Load dishes (`id, name, price, is_active, category_id, sell_unit, serves, min_qty, lead_hours`) and their categories' `menu_scope` and groups (`coreGroupsOf`) with the service client in one `Promise.all`. 3 Per line: `cateringLineRefusal` (min/lead vs `ready_at`), scope `catering`/`both` (`not_on_catering_menu`), `checkSelection` + `priceSelection` (base price; no happy hour, no promo). 4 Delivery: the address must be the caller's; `quote_delivery` → `out_of_range` when not deliverable; fee from it. 5 `quoteTotals`. 6 `instant = !settings.requireQuote && every line ok && (channel = 'pickup' or deliverable)`. 7 `catering_create_request` (service). | 201 `{quote_id, status}`; 400 `bad_request`; 409 `below_min_qty`/`needs_lead_time`/`event_too_soon`/`event_too_far`/`branch_closed_at_ready_time`/`day_full`/`out_of_range`/`not_on_catering_menu`/`modifier_selection_invalid`; 429 `too_many_requests` |
| `save` (staff) | `{quote_id, lines: [{kind, item_id?, name?, quantity, unit_price?, modifier_selections?, notes?}], discount, delivery_fee?, message?, patch?}` | 1 `catering_staff_context` (caller; `payments.decide`). 2 Menu lines priced as `request` (min/lead **not** enforced for staff; `unit_price` given = staff override); custom lines need `name` and `unit_price`. 3 Delivery fee: given (0-500) or `quote_delivery`. 4 `quoteTotals` with the settings' service charge. 5 `save_catering_draft`. | 200 `{version, totals}` |
| `accept` | `{quote_id, version, tip, agree: true}` | 1 `catering_accept_context` (caller). `agree` must be true when installments exist (`policy_not_agreed`). 2 `tip` 0..`tipLimit` (`bad_tip`). 3 `cateringInstallments({totalCents: total + tip, depositPercent, balanceDays, eventAtMs, nowMs, cardReady, autoCard: saved_cards})`. 4 Head from the version (`prep_minutes = settings.prepMinutes`, `scheduled_for = ready_at`, `cash_payment = installments.length === 0`) and lines (`order_items.unit_price = unit_price`, `modifier_total`, `subtotal = line_total`). 5 Schedule `{subject 'order', feature 'catering', payer_user_id, branch_id, policy {refund_tiers, processing_deduction_percent, event_at, disclosed_at: now, consent: SCHEDULE_CONSENT_VERSION}}`. 6 `catering_accept` (service). 7 When an installment exists: `createPayLink({purpose 'installment', installmentId, amountCents, ttlMs: min(INSTALLMENT_LINK_TTL_MS, ready_at − now − 1 h), payerUserId})`, then `installment_mark_sent`. | 200 `{order_number, pay_path \| null}`; 409 `quote_expired`/`version_changed`/`not_open`/`event_too_soon`/`day_full`/`payment_unavailable` (pay-at-event while the branch's `payment_methods.scheduled.cash` is `false`) |
| `pay` | `{quote_id}` | `catering_pay_context` becomes `authenticated` (identity by `auth.uid()`); open links of that installment get `cancelled_at`; new link (TTL as above; for the balance `min(72 h, ready_at − now)`); `installment_mark_sent` (re-opens a `failed` balance). Max 5 links per installment per hour (`too_many_links`). | 200 `{pay_path}`; 409 `nothing_due` |

If step 7 of `accept` fails after the RPC committed, the answer is still 200 with `pay_path: null` and the page shows
"Pay deposit" (it calls `pay`); the worker would also send the link when the installment's `due_at` (now + 1 h) comes.

### 7.2 `supabase/functions/meal-plans/` (new): `index.ts`, `logic.ts`, `meal-plans.test.ts`

New RPCs in migration 2: `meal_plan_buy_context(p_plan_id uuid, p_address_id uuid)` (authenticated: `{user_id,
customer_id, plan, branch_id, enabled, tax_rate, timezone, today, card_ready, saved_cards, address {lat, lng,
address}, active_subscriptions_of_plan}`) and `meal_plan_pay_context(p_subscription_id uuid)` (authenticated: first open
installment); `meal_plan_create_subscription(p_user uuid, p_customer uuid, p_plan_id uuid, p_members jsonb,
p_address jsonb, p_delivery_fee numeric, p_term jsonb, p_auto_renew boolean, p_consent text, p_schedule jsonb,
p_installments jsonb)` (service: inserts the subscription `pending` with `plan_snapshot` and `term_amounts`, members,
then `payments_create_schedule`; returns `{subscription_id, installment_id}`).

| Action | Body | Steps | Answer |
|---|---|---|---|
| `buy` | `{plan_id, members: [{name, note?}], address_id?, auto_renew?, consent_version?, agree: true}` | 1 context. 2 Members 1..`max_members` (credit pack: none), names 1-60, unique. 3 Delivery plans: address required and `quote_delivery` deliverable (`out_of_range`); `per_day` → fee. 4 `termAmounts`. 5 Auto-renew only with `auto_renew_allowed && saved_cards && card_ready` and `consent_version = MEAL_PLAN_RENEW_CONSENT_VERSION` (`auto_renew_unavailable`). 6 Installments: card ready → `[{1,'charge',total, now+1h,'link',false}]` plus, with auto-renew, `{2,'renewal',total, now + term length,'auto_card',false}` (re-timed at activation, §6.3 step 8; its presence makes the pay page ask to save the card, MC §8.4); no card → one `charge` with `due_at = now + 7 days`. 7 `meal_plan_create_subscription`. 8 Card ready: `createPayLink` + `installment_mark_sent` → `pay_path`; no card: `installment_mark_sent` only ("pay at the counter"). | 201 `{subscription_id, pay_path \| null}` |
| `pay` | `{subscription_id}` | as catering `pay` | 200 `{pay_path}` |
| `renew` | `{subscription_id}` | manual renewal: status `active` with `term_end ≤ today + 14` or `ended`, no open installment; one `charge` of `term_amounts.total` in a new schedule; link as `buy` | 201 `{pay_path \| null}` |

### 7.3 place-order v12.4, lane slot LANE-CM (after LANE-GP)

Files: `place-order/index.ts`, `CHANGELOG.md`, `_shared/order-pricing.ts`, `order-pricing.cases.ts`,
`order-pricing.test.ts`, `packages/database/src/queries/orders.ts`. Two merges (§18.5): **LANE-CM a** = the pure
functions of §3.3 (`cateringLineRefusal`, `mealCreditOf`, `rateOfCents`) with their cases, no `index.ts` change, merged
first so CT2 and MP2 can import them; **LANE-CM b** = the steps below, merged only after CT1 and MP1 are applied (the
dish select reads `min_qty`/`lead_hours`, and a merge to `main` deploys).

1. Dish select gains `min_qty, lead_hours`. For non-staff callers, each consolidated line runs
   `cateringLineRefusal(line, item, scheduledForMs, now)`; the first refusal answers 409 with its body.
2. Body `use_meal_credit?: boolean` (`PlaceOrderInput.use_meal_credit?`). Only when true, the caller is a signed-in
   diner (not staff, not a table session) and `branch_feature_on(meal_plans)` (from the entitlements and settings it
   already loads): one service read `meal_credit_available(customer)` (RPC
   `meal_credit_available_for(p_customer_id uuid)`, service role, migration 2) → `mealCreditOf(available, taxableBase,
   giftCardCredit, tax, deliveryFee)`. `orderTotalOf` gets `mealCredit`. The order insert writes
   `meal_credit_amount`.
3. After `reserve_order_credits` succeeds and when the credit is > 0: `redeem_meal_credit(p_order_id, p_customer_id,
   p_amount)` (service role, migration 2: locks the customer row `for update`, recomputes `meal_credit_available`,
   refuses `meal_credit_changed` when below `p_amount`, inserts ledger `redeem`). On refusal: the existing failure path
   (`release_order_credits`, delete the order) and 409 `{error: 'meal_credit_changed', hint: STALE_CREDIT_HINT}`.
4. A total of 0 creates no payments row (existing rule) and the order goes to the kitchen.
5. CHANGELOG `v12.4`: "Catering minimums and lead times on every diner order; meal credit at checkout."

Test cases added to `order-pricing.cases.ts`: credit capped by the base, credit with gift card, credit never pays the
tip or card fee, `min_qty` and `lead_hours` refusals (ASAP and scheduled), staff skip; `rateOfCents(2000, 0.08875) =
178`, `rateOfCents(1005, 0.10) = 101`, `rateOfCents(5, 0.30) = 2`, `rateOfCents(0, 0.0725) = 0`, and a 2,000-case loop
against an integer-only reference (`Math.floor((2·c·ppm + 10⁶) / (2·10⁶))`).

### 7.4 Refund-due key (the money core is unchanged)

`refundDueIdempotencyKey(paymentId, cents)` stays `favornoms-refund-due:{paymentId}:{cents}`. This section used to add
the payment's refunded total to the key; the review of MP2 rejected that. The refunded total changes as soon as a refund
is recorded, so a run cut short between Stripe's answer and clearing `refund_due` would send the same due again under a
new key and refund twice.

What it was meant to solve (two separate $10 skip refunds on one payment within Stripe's 24 h window) the money core
already does. `refundDue()` in `_shared/stripe-payments.ts` adds the due's own tag to the key. The tag is stored in
`payments.gateway_metadata.refund_due_attempt` before Stripe is called and cleared in the same write as `refund_due`.
A second equal due gets a new tag, so it is a second refund; a retry of the same due keeps its tag, so Stripe replays the
first. While a tag is on the row, `private.meal_refund_due` (migration 2) refuses with `refund_in_progress`, so the
amount being sent never changes.

MP2 changed no key code: a comment on the function, and the case "a second equal due gets its own key, a run cut short
keeps its key" in `packages/shared/src/utils/payment-policy-edge.test.ts`. So the key needs no `payments-worker` deploy
and no check for a pending `refund_due`. Where §6.4, §13, §17.1 item 4 or §18 still speak of the key change, this
section wins.

### 7.5 Stub and test mode

No new vendor calls (§7). For demo 3333 without Stripe: catering runs **pay at the event** when the branch has no
ready Stripe account, and meal plans run **pay at the counter** with staff recording the payment
(`record_installment_payment`), so every state machine can be walked on live demo data through the product's own UI
without test keys and without editing rows by hand.

---

## 8. Notifications

New files `supabase/functions/_shared/notify-catalog-catering.ts` and `notify-catalog-meal-plans.ts` (pure, import
nothing but the type), spread into `CATALOG` by the registry step. `notifyLink` first lines (registry step):
`if (template.startsWith('catering_')) return cateringLink(template, vars, branchId);` and the same for `meal_plan_`.
Customer links: `${storefront_path}/catering/${quote_id}` and `${storefront_path}/account/meal-plans/${subscription_id}`
(uuid-checked, else `storefront_path ?? '/'`). Staff links: `/b/${branchId}/catering/${quote_id}` and
`/b/${branchId}/meal-plans`. CTA: `open` (G) for all; `pay` (MC) is used by the money templates already.

Dates: `eventTimeVars(vars, locale)` (exported by `notify-catalog-catering.ts`) formats `event_at` → `{event_time}`
and `charge_at` → `{charge_date}` with `Intl.DateTimeFormat(locale, {timeZone: vars.timezone, weekday:'short',
month:'short', day:'numeric', hour:'numeric', minute:'2-digit'})` (date only for `charge_date`), never throwing. One
line in `notify-worker/index.ts` next to G's `groupTimeVars` call: `if (/^(catering_|meal_plan_)/.test(row.template))
Object.assign(vars, eventTimeVars(vars, locale));`. Amounts use the worker's existing `total` money var.

| Template | Audience, channels | en title / body | es | vi | th |
|---|---|---|---|---|---|
| `catering_request_received` | staff, in-app + email | New catering request / {customer} asked for {guests} guests on {event_time}. | Nueva solicitud de catering / {customer} pidió para {guests} invitados el {event_time}. | Yêu cầu tiệc mới / {customer} đặt cho {guests} khách vào {event_time}. | มีคำขอจัดเลี้ยงใหม่ / {customer} ขอสำหรับ {guests} คน วันที่ {event_time} |
| `catering_quote_sent` | customer, push + email | Your catering quote is ready / {event_name} on {event_time}: {total}. Review and confirm. | Tu cotización está lista / {event_name} el {event_time}: {total}. Revísala y confirma. | Báo giá tiệc đã sẵn sàng / {event_name} vào {event_time}: {total}. Xem và xác nhận. | ใบเสนอราคาจัดเลี้ยงพร้อมแล้ว / {event_name} วันที่ {event_time} ยอด {total} ตรวจสอบและยืนยัน |
| `catering_quote_expiring` | customer, push + email | Your quote expires tomorrow / Confirm {event_name} before the quote expires. | Tu cotización vence mañana / Confirma {event_name} antes de que venza. | Báo giá hết hạn ngày mai / Hãy xác nhận {event_name} trước khi hết hạn. | ใบเสนอราคาหมดอายุพรุ่งนี้ / ยืนยัน {event_name} ก่อนหมดอายุ |
| `catering_confirmed` | customer, push + email | Your event is booked / {event_name} on {event_time} is confirmed. | Tu evento está reservado / {event_name} el {event_time} está confirmado. | Đã đặt tiệc / {event_name} vào {event_time} đã được xác nhận. | จองงานเรียบร้อย / {event_name} วันที่ {event_time} ได้รับการยืนยันแล้ว |
| `catering_cancelled` | customer, push + email | Your event was cancelled / {event_name} on {event_time} was cancelled. Open it to see any refund. | Tu evento fue cancelado / {event_name} el {event_time} fue cancelado. Ábrelo para ver el reembolso. | Tiệc đã bị hủy / {event_name} vào {event_time} đã bị hủy. Mở để xem hoàn tiền. | งานถูกยกเลิก / {event_name} วันที่ {event_time} ถูกยกเลิก เปิดเพื่อดูการคืนเงิน |
| `catering_customer_cancelled` | staff, in-app + email | Catering cancelled by the customer / {event_name} on {event_time}. Check the refund. | Catering cancelado por el cliente / {event_name} el {event_time}. Revisa el reembolso. | Khách đã hủy tiệc / {event_name} vào {event_time}. Kiểm tra hoàn tiền. | ลูกค้ายกเลิกงานจัดเลี้ยง / {event_name} วันที่ {event_time} ตรวจสอบการคืนเงิน |
| `catering_deposit_paid` | staff, in-app | Deposit paid / {event_name} on {event_time}. | Depósito pagado / {event_name} el {event_time}. | Đã đặt cọc / {event_name} vào {event_time}. | ชำระมัดจำแล้ว / {event_name} วันที่ {event_time} |
| `meal_plan_started` | customer, push + email | Your meal plan is on / {plan_name} starts {event_time}. Change days before each cutoff. | Tu plan de comidas está activo / {plan_name} empieza el {event_time}. Cambia días antes de cada cierre. | Gói bữa ăn đã bắt đầu / {plan_name} bắt đầu {event_time}. Đổi ngày trước mỗi hạn chót. | แพ็กเกจมื้ออาหารเริ่มแล้ว / {plan_name} เริ่ม {event_time} เปลี่ยนวันได้ก่อนเวลาปิดรับแต่ละวัน |
| `meal_plan_upcoming` | customer, push + email | Your plan renews soon / {plan_name} renews on {charge_date} for {total}. Turn off auto-renew anytime. | Tu plan se renueva pronto / {plan_name} se renueva el {charge_date} por {total}. Desactiva la renovación cuando quieras. | Gói sắp gia hạn / {plan_name} gia hạn ngày {charge_date}, {total}. Tắt tự gia hạn bất cứ lúc nào. | แพ็กเกจใกล้ต่ออายุ / {plan_name} จะต่ออายุวันที่ {charge_date} ยอด {total} ปิดการต่ออายุอัตโนมัติได้ทุกเมื่อ |
| `meal_plan_paused` | customer, push | Plan paused / {plan_name} is paused. Resume when you're ready. | Plan en pausa / {plan_name} está en pausa. Reanúdalo cuando quieras. | Đã tạm dừng gói / {plan_name} đang tạm dừng. Tiếp tục khi bạn sẵn sàng. | หยุดแพ็กเกจชั่วคราว / {plan_name} หยุดชั่วคราวแล้ว กลับมาใช้ได้เมื่อพร้อม |
| `meal_plan_cancelled` | customer, push + email | Plan cancelled / {plan_name} is cancelled. Remaining days: {total} back as {refund_kind}. | Plan cancelado / {plan_name} fue cancelado. Días restantes: {total} devueltos como {refund_kind}. | Đã hủy gói / {plan_name} đã hủy. Ngày còn lại: hoàn {total} dưới dạng {refund_kind}. | ยกเลิกแพ็กเกจแล้ว / {plan_name} ถูกยกเลิก วันที่เหลือคืน {total} เป็น{refund_kind} |
| `meal_plan_order_failed` | staff, in-app + email | Meal plan day not sent / {plan_name} for {customer} on {event_time} needs you: {error}. | Día del plan no enviado / {plan_name} de {customer} el {event_time} necesita atención: {error}. | Chưa gửi được ngày của gói / {plan_name} của {customer} vào {event_time} cần xử lý: {error}. | ส่งมื้อของแพ็กเกจไม่สำเร็จ / {plan_name} ของ {customer} วันที่ {event_time} ต้องจัดการ: {error} |
| `meal_plan_payment_mismatch` | staff, in-app + email | Meal plan payment needs a look / A payment for {customer}'s {plan_name} did not match the plan. | Pago de plan por revisar / Un pago del plan {plan_name} de {customer} no coincide. | Cần kiểm tra thanh toán gói / Khoản thanh toán {plan_name} của {customer} không khớp. | ต้องตรวจสอบการชำระแพ็กเกจ / การชำระ {plan_name} ของ {customer} ไม่ตรงกับแพ็กเกจ |

`{refund_kind}` is a word from the catalog's own table (`credit` / `card refund` in 4 languages), passed as a key.

Email budget (Brevo ~300/day shared): a catering event sends at most ~6 customer emails over its life; a meal plan ~2
per term. Push is queued alongside; every page shows the same state without email (Q14). Email is skipped
(`email_off`) until the Brevo key exists, as for every template.

---

## 9. Storefront UI (`apps/web`)

### 9.1 Speed

| Screen | Reads | Rule kept |
|---|---|---|
| Menu (`[branch]/page.tsx`) | unchanged `Promise.all`; `listCategories` returns `menu_scope` in the same select | no new round trip; catering-only categories and their dishes are filtered out in the page (`menuForScope`) |
| Item sheet | unchanged | badges read fields already on the item |
| Checkout | one more entry in the existing server `Promise.all` (`my_meal_credit_available`) only when `status.features.meal_plans` | zero cost for every other branch |
| Catering, quote, plans, calendar | one RPC per page (server component) + edge calls on button press | one RPC per screen; no Realtime (the pages refresh after an action) |

### 9.2 Routes (all under `apps/web/src/app/r/[restaurant]/[branch]/`; each page `notFound()` when its feature is off in `status.features`, and sends signed-out diners to sign-in with a return path, as checkout does)

| Route | Phone | Tablet (≥ 768 px) |
|---|---|---|
| `catering/page.tsx` → `catering/_components/catering-view.tsx` | Three steps, one per screen: **Event** (name, date, time, guests, pickup / delivery, saved address picker, on-site contact name and phone, notes) → **Menu** (catering categories only; "Suggest quantities for N guests" fills each dish's quantity from `suggestQuantity`; dish rows show unit, serves, minimum, lead time; the existing item sheet for sizes and options) → **Review** (lines, estimate from `quoteTotals`, "Delivery fee is confirmed in your quote", Send). Sticky bottom bar with the running total. | Two columns: event form left, menu right; review as a side sheet |
| `catering/[quoteId]/page.tsx` → `catering-quote-view.tsx` | Status banner (§4.2 wording); event card; lines; totals with "Service charge (not a tip)"; version picker (sent versions only, `get_my_catering_quote(p_quote_id, p_version)`); when `sent`: tip chips (none, 10, 15, 20 %, custom), payment plan ("Deposit $X today, balance $Y on DATE, charged to your saved card / sent as a link"), refund tiers in words, the policy text with an "I agree" checkbox, **Accept**, **Decline**; when accepted: installments with state and **Pay** for the open one, order link, **Cancel event** (dialog shows the refund estimate from `cateringRefundSuggestion` and "the restaurant confirms refunds"); **Print or save as PDF** (`window.print()`, print CSS shows the logo, address, lines, totals, version and date) | Same, details and totals side by side |
| `account/catering/page.tsx` | List of the diner's events (`list_my_catering_quotes`) with status chips, newest first; "Ask again" on expired/declined (prefills `catering` from the quote via `?from=<quoteId>`) | Table |
| `meal-plans/page.tsx` → `meal-plans/_components/plans-view.tsx` | Plan cards: name, image, price per meal, days and weekdays, "Order changes until 6:00 PM the day before", typical day's nutrition (`dayNutrition`); credit packs show "Pay $X, get $Y credit" | Grid, 2-3 columns |
| `meal-plans/[planId]/page.tsx` → `plan-buy-view.tsx` | Menu by day (dish, photo, nutrition per dish); people (1..max, name + allergy note); address (delivery); term total with tax and delivery lines; auto-renew tick (only when allowed and a saved card can be used) with the consent text and "turn it off anytime in one click"; terms checkbox; **Buy** → pay page or "Pay at the restaurant" note | Menu left, form right |
| `account/meal-plans/page.tsx` | Credit balance card (available, bonus expiring), subscriptions list | Same |
| `account/meal-plans/[subscriptionId]/page.tsx` → `meal-calendar.tsx` | **Day list**: one card per date, one row per person: dish name(s), nutrition chip, "Change until Tue 6:00 PM" or "Locked" or "Sent to the kitchen #A-2612-0042"; row menu: Change dish (choose plans), Move, Skip (credit / refund when offered), Pause from here. Example: a 7-day plan with 3 days delivered shows days 1-3 locked and days 4-7 editable until each cutoff. Header: status, term dates, **Pause/Resume**, **Cancel remaining** (dialog: N days, $X, credit or card refund), **Auto-renew** switch (off in one click; on asks for the consent tick), **Pay** / **Renew** when due | **Week grid**: 7 columns, one row per person, same actions in a popover; nutrition totals per day under each column |
| `menu-view.tsx` (changed) | "Catering" and "Meal plans" chips in the header when the features are on | same |
| `menu-item-sheet.tsx` (changed) | Badges "Serves 10", "Min 2", "Order 24 h ahead"; the quantity stepper starts and stops at `min_qty` | same |
| `checkout-view.tsx` (changed) | When credit is available: a switch "Use meal credit ($X available)" that sends `use_meal_credit`; the total preview uses `mealCreditOf`; 409 `meal_credit_changed` shows the stale-credit message and turns the switch off | same |
| `orders/[orderNumber]/receipt` (changed) | Rows "Service charge (not a tip)" and "Meal credit" when non-zero | same |
| `account/_components/account-view.tsx` (registry) | Rows "Catering events" and "Meal plans and credit" when the features are on | same |

Accessibility: every state is text, never colour alone; dialogs trap focus (house `Dialog`); the calendar's actions are
buttons with labels naming the person and date; touch targets ≥ 44 px.

---

## 10. Admin UI (`apps/admin`)

### 10.1 `/b/[branchId]/catering` (board): `page.tsx` + `_components/catering-board.tsx`

Server page: `can('orders.view')` else the usual denied page; `LockedFeature` when `catering` is not entitled. One RPC
(`get_catering_board`). Phone: status tabs with counts (Inquiry, Quoted, Deposit due, Deposit paid, Balance due, Paid,
Confirmed, Completed, Cancelled, Closed), cards sorted by event time with guests, total, paid, next due and red text
for a failed balance or an open refund. Tablet: table with the same columns and a 14-day strip of events per day (the
daily limit shown as "3 / 4"). Range picker (default today − 7 to + 60).

### 10.2 `/b/[branchId]/catering/[quoteId]`: `page.tsx` + `_components/catering-quote-editor.tsx`, `event-sheet.ts`

- Event fields (as the storefront), staff notes, equipment list (add/remove lines: "2 chafing dishes", "sternos").
- Lines editor: add a catering dish (picker of catering-scope dishes; size options of `kind = 'size'` groups shown as a
  select with their `serves`), quantity, price override, notes; add a custom line (name, price), e.g. "Setup fee";
  "Suggest quantities for N guests"; discount; delivery fee override; message to the customer.
- Buttons: **Save draft** (edge `save`), **Send quote** (RPC), **Copy event** (`duplicate_catering_quote` with a new
  date), **Cancel event** (`orders.cancel`), version history (every sent version read-only, "Print" per version).
- Accepted: order number link, installments with state; **Record cash payment** on an open installment
  (`payments.decide`); a failed balance shows "Card declined: ask the customer to pay from the event page, take cash,
  or cancel the event".
- Refund panel when `refund_suggestion` is set and not done (`orders.refund`): payments of the order, the suggested
  amount (from `cateringRefundSuggestion`), editable; **Refund** calls `stripe-refund` (`{order_id, payment_id,
  amount}`) once per part from `splitRefund`; **No refund / done** → `catering_refund_done`.
- **Print event sheet** (`printHtml(eventSheetHtml(quote, order, words), words)` from G's `print-html.ts`): event,
  times, address, on-site contact, guests, lines with sizes and serves, equipment checklist, staff notes; language of
  the printing staff member (decision list). Link **Production for this day** → `/b/[branchId]/production?day=<date>`.

### 10.3 Menu editor (changed files)

`category-manager.tsx`: "Shown on" select (Menu / Catering / Both). `menu-manager.tsx`: one line to render the new
`catering-item-fields.tsx` (Sold by, Serves, Minimum order, Lead time hours) inside the item form when
`hasFeature('catering')`. `item-modifier-editor.tsx` / `modifiers-manager.tsx`: an optional "Serves" number on options
of size groups. Strings in `menuExtras.json`.

### 10.4 Branch settings (changed)

`branch/_components/catering-card.tsx` (new, in `branch-settings.tsx` after the payment cards): switch
`catering_enabled`; require a quote; minimum lead hours; days ahead; deposit %; balance days; quote valid days;
refund tiers (3 editable rows: from N days, %); processing deduction % with the note "shown to the customer before
paying"; service charge % (0 = off) and "taxed"; max events per day; kitchen prep minutes. Saved through the existing
`patch-settings.ts`. `meal-plans-card.tsx` (new): switch `meal_plans_enabled` and a link to the meal plans page. Both
cards render `LockedFeature` when the key is not granted.

### 10.5 `/b/[branchId]/meal-plans`: `page.tsx` + `_components/meal-plans-view.tsx`, `meal-plan-editor.tsx`, `meal-subscribers.tsx`, `meal-days.tsx`, `meal-credits.tsx`

Tabs (phone: segmented control; tablet: side tabs):

- **Plans** (`menu.manage` to edit): list with active subscribers; editor sheet: kind, name, description, image,
  price per meal, delivery days per cycle, weekdays, cycles per payment (1 = pay each cycle), service time,
  pickup/delivery, delivery fee in price or per day, max people, dishes per person per day, default menu grid (day ×
  dish select; dishes needing options are not listed), allowed dishes (choose), cutoff (day before at time / hours
  before), card refunds allowed, auto-renew allowed; credit pack: price, credit, bonus expiry days. Error codes mapped
  to messages.
- **Subscribers** (`orders.view`; actions `orders.refund`, record payment `payments.decide`): search, status filter;
  row actions pause, resume, cancel (credit / card / cash), turn off auto-renew, record payment for "pay at the
  counter".
- **Days** (`orders.view`): date range ≤ 31 days; per date the dish counts and people (the look-ahead before orders
  exist), rows with an error first with Move / Skip actions; link to the production page per date.
- **Credits** (`reports.view` for the report; `orders.refund` for actions): liability report (earmarked, general
  paid, bonus, expiring in 30 days, 12-month table, top customers), CSV via the browser (client-side from the RPC
  answer, no new export kind); per customer: adjust credit, refund credit to card.

### 10.6 Sidebar (registry step)

`{ href: `${base}/catering`, label: tct('nav.catering'), icon: ChefHat, feature: 'catering', capability: 'orders.view' }`
and `{ href: `${base}/meal-plans`, label: tmp('nav.mealPlans'), icon: CalendarDays, feature: 'meal_plans',
capability: 'orders.view' }` in the orders group after Orders; `tct = useTranslations('catering')`, `tmp =
useTranslations('mealPlans')`; both pages contain `can('orders.view')` (sidebar test).

---

## 11. i18n

New namespaces (registry step adds them to `scripts/i18n/namespaces.json` and runs `node scripts/i18n/scaffold.mjs`;
admin client namespaces also go into `BACKOFFICE_NAMESPACES` in `apps/admin/src/i18n/sections.ts`): web `catering`,
`mealPlans`; admin `catering`, `mealPlans`. Files `apps/{web,admin}/messages/{en,es,vi,th}/{catering,mealPlans}.json`
are owned by the UI slices. `{x}` are ICU placeholders. Every legal text is a marked draft (Q20); the `[DRAFT]` prefix
stays until the owner replaces the text (owner step §16).

### 11.1 Web `catering`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | Catering | Catering | Đặt tiệc | จัดเลี้ยง |
| `chip` | Catering | Catering | Đặt tiệc | จัดเลี้ยง |
| `step.event` | Event | Evento | Sự kiện | งาน |
| `step.menu` | Menu | Menú | Thực đơn | เมนู |
| `step.review` | Review | Revisar | Xem lại | ตรวจสอบ |
| `event.name` | Event name | Nombre del evento | Tên sự kiện | ชื่องาน |
| `event.date` | Date | Fecha | Ngày | วันที่ |
| `event.time` | Start time | Hora de inicio | Giờ bắt đầu | เวลาเริ่มงาน |
| `event.guests` | Guests | Invitados | Số khách | จำนวนแขก |
| `event.pickup` | Pickup | Recoger | Tự đến lấy | รับเอง |
| `event.delivery` | Delivery | Entrega | Giao tận nơi | จัดส่ง |
| `event.address` | Event address | Dirección del evento | Địa chỉ sự kiện | สถานที่จัดงาน |
| `event.contactName` | On-site contact | Contacto en el lugar | Người liên hệ tại chỗ | ผู้ติดต่อหน้างาน |
| `event.contactPhone` | Contact phone | Teléfono de contacto | Số điện thoại liên hệ | เบอร์ผู้ติดต่อ |
| `event.notes` | Notes for the restaurant | Notas para el restaurante | Ghi chú cho nhà hàng | หมายเหตุถึงร้าน |
| `suggest` | Suggest quantities for {guests} guests | Sugerir cantidades para {guests} invitados | Gợi ý số lượng cho {guests} khách | แนะนำจำนวนสำหรับ {guests} คน |
| `unit.item` | each | c/u | mỗi phần | ต่อชิ้น |
| `unit.piece` | per piece | por pieza | mỗi miếng | ต่อชิ้น |
| `unit.box` | per box | por caja | mỗi hộp | ต่อกล่อง |
| `unit.tray` | per tray | por bandeja | mỗi khay | ต่อถาด |
| `unit.set` | per set | por set | mỗi bộ | ต่อชุด |
| `unit.per_person` | per person | por persona | mỗi người | ต่อคน |
| `badge.serves` | Serves {n} | Para {n} | Đủ cho {n} người | สำหรับ {n} คน |
| `badge.min` | Min {n} | Mín. {n} | Tối thiểu {n} | ขั้นต่ำ {n} |
| `badge.lead` | Order {n} h ahead | Pide con {n} h de anticipación | Đặt trước {n} giờ | สั่งล่วงหน้า {n} ชม. |
| `estimate` | Estimated total | Total estimado | Tổng tạm tính | ยอดประมาณ |
| `deliveryLater` | Delivery fee is confirmed in your quote | La tarifa de entrega se confirma en tu cotización | Phí giao hàng sẽ có trong báo giá | ค่าจัดส่งจะยืนยันในใบเสนอราคา |
| `send` | Send request | Enviar solicitud | Gửi yêu cầu | ส่งคำขอ |
| `status.inquiry` | Waiting for the restaurant | Esperando al restaurante | Đang chờ nhà hàng | รอร้านตอบ |
| `status.quoted` | Quote ready | Cotización lista | Đã có báo giá | ใบเสนอราคาพร้อม |
| `status.accepted` | Deposit due | Depósito pendiente | Chờ đặt cọc | รอชำระมัดจำ |
| `status.deposit_paid` | Deposit paid | Depósito pagado | Đã đặt cọc | ชำระมัดจำแล้ว |
| `status.balance_due` | Balance due | Saldo pendiente | Chờ thanh toán phần còn lại | รอชำระส่วนที่เหลือ |
| `status.paid` | Paid in full | Pagado | Đã thanh toán đủ | ชำระครบแล้ว |
| `status.confirmed` | Confirmed, pay at the event | Confirmado, paga en el evento | Đã xác nhận, trả khi nhận | ยืนยันแล้ว ชำระวันงาน |
| `status.completed` | Completed | Completado | Hoàn tất | เสร็จสิ้น |
| `status.cancelled` | Cancelled | Cancelado | Đã hủy | ยกเลิกแล้ว |
| `status.closed` | Closed | Cerrado | Đã đóng | ปิดแล้ว |
| `expires` | Valid until {date} | Válida hasta {date} | Hiệu lực đến {date} | ใช้ได้ถึง {date} |
| `version` | Version {n} | Versión {n} | Phiên bản {n} | ฉบับที่ {n} |
| `serviceCharge` | Service charge (not a tip) | Cargo por servicio (no es propina) | Phí dịch vụ (không phải tiền tip) | ค่าบริการ (ไม่ใช่ทิป) |
| `tip` | Tip (optional) | Propina (opcional) | Tiền tip (tùy chọn) | ทิป (ไม่บังคับ) |
| `tipNone` | No tip | Sin propina | Không tip | ไม่ให้ทิป |
| `plan.deposit` | Deposit {amount} today | Depósito de {amount} hoy | Đặt cọc {amount} hôm nay | มัดจำ {amount} วันนี้ |
| `plan.balanceCard` | Balance {amount} charged to your saved card on {date} | Saldo de {amount} cobrado a tu tarjeta guardada el {date} | Phần còn lại {amount} trừ vào thẻ đã lưu ngày {date} | ส่วนที่เหลือ {amount} ตัดบัตรที่บันทึกไว้วันที่ {date} |
| `plan.balanceLink` | Balance {amount} due on {date}; we will send a link | Saldo de {amount} el {date}; te enviaremos un enlace | Phần còn lại {amount} hạn {date}; chúng tôi sẽ gửi liên kết | ส่วนที่เหลือ {amount} ครบกำหนด {date} เราจะส่งลิงก์ให้ |
| `plan.full` | Pay {amount} now | Paga {amount} ahora | Thanh toán {amount} ngay | ชำระ {amount} ตอนนี้ |
| `plan.atEvent` | Pay {amount} at the event | Paga {amount} en el evento | Thanh toán {amount} khi nhận | ชำระ {amount} ในวันงาน |
| `tiers` | Cancel {days}+ days before: {percent}% of the deposit back | Cancela con {days}+ días: se devuelve el {percent}% del depósito | Hủy trước {days}+ ngày: hoàn {percent}% tiền cọc | ยกเลิกก่อน {days} วันขึ้นไป: คืนมัดจำ {percent}% |
| `deduction` | A processing fee of {percent}% is kept from refunds | Se retiene un {percent}% de procesamiento en reembolsos | Giữ lại phí xử lý {percent}% khi hoàn tiền | หักค่าดำเนินการ {percent}% จากเงินคืน |
| `agree` | I agree to the catering terms | Acepto los términos de catering | Tôi đồng ý với điều khoản đặt tiệc | ฉันยอมรับเงื่อนไขการจัดเลี้ยง |
| `accept` | Accept and pay deposit | Aceptar y pagar depósito | Chấp nhận và đặt cọc | ยอมรับและชำระมัดจำ |
| `acceptAtEvent` | Accept | Aceptar | Chấp nhận | ยอมรับ |
| `decline` | Decline | Rechazar | Từ chối | ปฏิเสธ |
| `pay` | Pay {amount} | Pagar {amount} | Thanh toán {amount} | ชำระ {amount} |
| `cancel` | Cancel event | Cancelar evento | Hủy sự kiện | ยกเลิกงาน |
| `cancelRefund` | Estimated refund {amount}. The restaurant confirms refunds. | Reembolso estimado {amount}. El restaurante confirma los reembolsos. | Dự kiến hoàn {amount}. Nhà hàng sẽ xác nhận. | คืนเงินประมาณ {amount} ร้านเป็นผู้ยืนยันการคืนเงิน |
| `print` | Print or save as PDF | Imprimir o guardar PDF | In hoặc lưu PDF | พิมพ์หรือบันทึกเป็น PDF |
| `askAgain` | Ask again | Pedir de nuevo | Yêu cầu lại | ขออีกครั้ง |
| `myEvents` | Catering events | Eventos de catering | Sự kiện đặt tiệc | งานจัดเลี้ยงของฉัน |
| `err.below_min_qty` | Order at least {min} of this dish. | Pide al menos {min} de este plato. | Đặt tối thiểu {min} phần món này. | ต้องสั่งอย่างน้อย {min} ที่ |
| `err.needs_lead_time` | This dish needs {hours} hours' notice. | Este plato requiere {hours} horas de anticipación. | Món này cần đặt trước {hours} giờ. | เมนูนี้ต้องสั่งล่วงหน้า {hours} ชม. |
| `err.event_too_soon` | That date is too soon for catering. | Esa fecha es muy pronto para catering. | Ngày này quá gần để đặt tiệc. | วันนั้นกระชั้นเกินไปสำหรับจัดเลี้ยง |
| `err.event_too_far` | That date is too far ahead. | Esa fecha está demasiado lejos. | Ngày này quá xa. | วันนั้นไกลเกินไป |
| `err.branch_closed_at_ready_time` | The restaurant is closed at that time. | El restaurante está cerrado a esa hora. | Nhà hàng đóng cửa vào giờ đó. | ร้านปิดในเวลานั้น |
| `err.day_full` | The restaurant is fully booked that day. | El restaurante está lleno ese día. | Nhà hàng đã kín lịch ngày đó. | ร้านรับงานเต็มแล้วในวันนั้น |
| `err.out_of_range` | That address is outside the delivery area. | Esa dirección está fuera del área de entrega. | Địa chỉ ngoài khu vực giao hàng. | ที่อยู่นี้อยู่นอกพื้นที่จัดส่ง |
| `err.quote_expired` | This quote has expired. Ask again for a new one. | Esta cotización venció. Pide una nueva. | Báo giá đã hết hạn. Hãy yêu cầu báo giá mới. | ใบเสนอราคาหมดอายุแล้ว ขอใหม่ได้ |
| `err.version_changed` | The restaurant updated this quote. Please review it again. | El restaurante actualizó la cotización. Revísala otra vez. | Nhà hàng đã cập nhật báo giá. Vui lòng xem lại. | ร้านแก้ไขใบเสนอราคาแล้ว กรุณาตรวจสอบอีกครั้ง |
| `err.already_in_kitchen` | The kitchen has started. Call the restaurant to cancel. | La cocina ya empezó. Llama al restaurante para cancelar. | Bếp đã bắt đầu nấu. Gọi nhà hàng để hủy. | ครัวเริ่มทำแล้ว โทรหาร้านเพื่อยกเลิก |
| `err.payment_unavailable` | This restaurant can't take this booking online. Please call them. | Este restaurante no puede aceptar esta reserva en línea. Llámalos. | Nhà hàng không nhận đặt online cho yêu cầu này. Vui lòng gọi điện. | ร้านรับการจองนี้ทางออนไลน์ไม่ได้ กรุณาโทรหาร้าน |
| `legal.policy` | [DRAFT] Catering terms: deposits, balances, cancellations and refunds as shown above. The restaurant replaces this text. | [BORRADOR] Términos de catering: depósitos, saldos, cancelaciones y reembolsos como se indica arriba. El restaurante reemplaza este texto. | [BẢN NHÁP] Điều khoản đặt tiệc: đặt cọc, thanh toán, hủy và hoàn tiền như trên. Nhà hàng sẽ thay nội dung này. | [ฉบับร่าง] เงื่อนไขการจัดเลี้ยง: มัดจำ ยอดคงเหลือ การยกเลิก และการคืนเงินตามที่แสดงด้านบน ร้านจะแทนที่ข้อความนี้ |

### 11.2 Web `mealPlans`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | Meal plans | Planes de comidas | Gói bữa ăn | แพ็กเกจมื้ออาหาร |
| `chip` | Meal plans | Planes | Gói bữa ăn | แพ็กเกจอาหาร |
| `kind.fixed` | Set menu | Menú fijo | Thực đơn cố định | เมนูตายตัว |
| `kind.choose` | You choose | Tú eliges | Tự chọn món | เลือกเอง |
| `kind.credit_pack` | Credit pack | Paquete de crédito | Gói tín dụng | แพ็กเครดิต |
| `perMeal` | {price} per meal | {price} por comida | {price} mỗi bữa | มื้อละ {price} |
| `days` | {n} days: {weekdays} | {n} días: {weekdays} | {n} ngày: {weekdays} | {n} วัน: {weekdays} |
| `cutoffDayBefore` | Change until {time} the day before | Cambia hasta las {time} del día anterior | Đổi trước {time} ngày hôm trước | เปลี่ยนได้ถึง {time} ของวันก่อนหน้า |
| `cutoffHours` | Change until {hours} h before | Cambia hasta {hours} h antes | Đổi trước {hours} giờ | เปลี่ยนได้ก่อน {hours} ชม. |
| `pack` | Pay {price}, get {credit} credit | Paga {price}, recibe {credit} de crédito | Trả {price}, nhận {credit} tín dụng | จ่าย {price} รับเครดิต {credit} |
| `bonusExpiry` | Bonus credit expires after {days} days | El crédito extra vence a los {days} días | Tín dụng thưởng hết hạn sau {days} ngày | เครดิตโบนัสหมดอายุใน {days} วัน |
| `people` | People | Personas | Người ăn | ผู้รับประทาน |
| `addPerson` | Add person | Agregar persona | Thêm người | เพิ่มคน |
| `personName` | Name | Nombre | Tên | ชื่อ |
| `personNote` | Allergies or notes | Alergias o notas | Dị ứng hoặc ghi chú | แพ้อาหารหรือหมายเหตุ |
| `termTotal` | Total for {days} days | Total por {days} días | Tổng {days} ngày | รวม {days} วัน |
| `autoRenew` | Renew automatically with my saved card | Renovar automáticamente con mi tarjeta guardada | Tự động gia hạn bằng thẻ đã lưu | ต่ออายุอัตโนมัติด้วยบัตรที่บันทึกไว้ |
| `autoRenewNote` | We remind you 3 days before each charge. Turn it off anytime in one click. | Te avisamos 3 días antes de cada cobro. Desactívalo cuando quieras con un clic. | Chúng tôi nhắc trước 3 ngày mỗi lần trừ tiền. Tắt bất cứ lúc nào chỉ một chạm. | เราจะแจ้งก่อนตัดเงิน 3 วันทุกครั้ง ปิดได้ทุกเมื่อในคลิกเดียว |
| `buy` | Buy plan | Comprar plan | Mua gói | ซื้อแพ็กเกจ |
| `payAtCounter` | Pay at the restaurant. Your plan starts when they confirm payment. | Paga en el restaurante. Tu plan empieza cuando confirmen el pago. | Thanh toán tại nhà hàng. Gói bắt đầu khi nhà hàng xác nhận. | ชำระที่ร้าน แพ็กเกจเริ่มเมื่อร้านยืนยันการชำระ |
| `myPlans` | Meal plans and credit | Planes y crédito | Gói bữa ăn và tín dụng | แพ็กเกจและเครดิต |
| `credit` | Meal credit: {amount} | Crédito de comidas: {amount} | Tín dụng bữa ăn: {amount} | เครดิตอาหาร: {amount} |
| `creditExpiring` | {amount} expires {date} | {amount} vence el {date} | {amount} hết hạn {date} | {amount} หมดอายุ {date} |
| `day.changeUntil` | Change until {time} | Cambia hasta {time} | Đổi trước {time} | เปลี่ยนได้ถึง {time} |
| `day.locked` | Locked | Cerrado | Đã khóa | ล็อกแล้ว |
| `day.sent` | Sent to the kitchen #{order} | Enviado a cocina #{order} | Đã gửi bếp #{order} | ส่งเข้าครัวแล้ว #{order} |
| `day.paused` | Paused | En pausa | Tạm dừng | หยุดชั่วคราว |
| `day.credited` | Skipped, credited | Omitido, acreditado | Đã bỏ qua, cộng tín dụng | ข้ามแล้ว ได้เครดิต |
| `day.refunded` | Skipped, refunded | Omitido, reembolsado | Đã bỏ qua, hoàn tiền | ข้ามแล้ว คืนเงิน |
| `day.change` | Change dish | Cambiar plato | Đổi món | เปลี่ยนเมนู |
| `day.move` | Move to another day | Mover a otro día | Dời sang ngày khác | ย้ายไปวันอื่น |
| `day.skipCredit` | Skip and keep as credit | Omitir y guardar como crédito | Bỏ qua và giữ tín dụng | ข้ามและเก็บเป็นเครดิต |
| `day.skipRefund` | Skip and refund to card | Omitir y reembolsar a la tarjeta | Bỏ qua và hoàn về thẻ | ข้ามและคืนเงินเข้าบัตร |
| `pause` | Pause plan | Pausar plan | Tạm dừng gói | หยุดแพ็กเกจชั่วคราว |
| `resume` | Resume plan | Reanudar plan | Tiếp tục gói | กลับมาใช้แพ็กเกจ |
| `cancelRemaining` | Cancel remaining days | Cancelar días restantes | Hủy các ngày còn lại | ยกเลิกวันที่เหลือ |
| `cancelSummary` | {days} days, {amount} back as | {days} días, {amount} devueltos como | {days} ngày, hoàn {amount} dưới dạng | {days} วัน คืน {amount} เป็น |
| `asCredit` | credit | crédito | tín dụng | เครดิต |
| `asRefund` | card refund | reembolso a la tarjeta | hoàn về thẻ | คืนเข้าบัตร |
| `renew` | Renew plan | Renovar plan | Gia hạn gói | ต่ออายุแพ็กเกจ |
| `nutrition` | {cal} kcal · P {p} g · C {c} g · F {f} g | {cal} kcal · P {p} g · C {c} g · G {f} g | {cal} kcal · Đạm {p} g · Tinh bột {c} g · Béo {f} g | {cal} กิโลแคลอรี · โปรตีน {p} ก. · คาร์บ {c} ก. · ไขมัน {f} ก. |
| `useCredit` | Use meal credit ({amount} available) | Usar crédito de comidas ({amount} disponible) | Dùng tín dụng bữa ăn (còn {amount}) | ใช้เครดิตอาหาร (มี {amount}) |
| `creditLine` | Meal credit | Crédito de comidas | Tín dụng bữa ăn | เครดิตอาหาร |
| `err.deadline_passed` | The cutoff for this day has passed. | Ya pasó el cierre de este día. | Đã quá hạn đổi cho ngày này. | เลยเวลาปิดรับของวันนี้แล้ว |
| `err.refund_not_allowed` | Card refunds aren't offered for this plan. | Este plan no ofrece reembolsos a la tarjeta. | Gói này không hoàn tiền về thẻ. | แพ็กเกจนี้ไม่คืนเงินเข้าบัตร |
| `err.date_taken` | That person already has a meal that day. | Esa persona ya tiene comida ese día. | Người này đã có bữa vào ngày đó. | คนนี้มีมื้ออาหารในวันนั้นแล้ว |
| `err.out_of_range` | That address is outside the delivery area. | Esa dirección está fuera del área de entrega. | Địa chỉ ngoài khu vực giao hàng. | ที่อยู่นี้อยู่นอกพื้นที่จัดส่ง |
| `err.meal_credit_changed` | Your meal credit changed. Review your total. | Tu crédito cambió. Revisa el total. | Tín dụng đã thay đổi. Vui lòng xem lại tổng. | เครดิตเปลี่ยนไป กรุณาตรวจสอบยอดรวม |
| `legal.terms` | [DRAFT] Meal plan terms: changes before each cutoff, credits, refunds and renewals as shown. The restaurant replaces this text. | [BORRADOR] Términos del plan: cambios antes de cada cierre, créditos, reembolsos y renovaciones como se indica. El restaurante reemplaza este texto. | [BẢN NHÁP] Điều khoản gói: thay đổi trước hạn chót, tín dụng, hoàn tiền và gia hạn như trên. Nhà hàng sẽ thay nội dung này. | [ฉบับร่าง] เงื่อนไขแพ็กเกจ: การเปลี่ยนก่อนเวลาปิดรับ เครดิต การคืนเงิน และการต่ออายุตามที่แสดง ร้านจะแทนที่ข้อความนี้ |
| `legal.autoRenew` | [DRAFT] I agree that {amount} is charged to my saved card every {days} days until I turn auto-renew off. | [BORRADOR] Acepto que se cobre {amount} a mi tarjeta guardada cada {days} días hasta que desactive la renovación. | [BẢN NHÁP] Tôi đồng ý trừ {amount} vào thẻ đã lưu mỗi {days} ngày cho đến khi tắt tự gia hạn. | [ฉบับร่าง] ฉันยอมรับให้ตัด {amount} จากบัตรที่บันทึกไว้ทุก {days} วันจนกว่าจะปิดการต่ออายุอัตโนมัติ |

### 11.3 Admin `catering` and `mealPlans` (labels in four languages; the cross-check added the rows after `catering.settings.maxPerDay` that §10 named without text)

| Namespace.key | en | es | vi | th |
|---|---|---|---|---|
| `catering.nav.catering` | Catering | Catering | Đặt tiệc | จัดเลี้ยง |
| `catering.board.title` | Catering events | Eventos de catering | Sự kiện đặt tiệc | งานจัดเลี้ยง |
| `catering.board.perDay` | {count} / {limit} events | {count} / {limit} eventos | {count} / {limit} sự kiện | {count} / {limit} งาน |
| `catering.editor.saveDraft` | Save draft | Guardar borrador | Lưu nháp | บันทึกฉบับร่าง |
| `catering.editor.send` | Send quote | Enviar cotización | Gửi báo giá | ส่งใบเสนอราคา |
| `catering.editor.copy` | Copy event | Copiar evento | Sao chép sự kiện | คัดลอกงาน |
| `catering.editor.customLine` | Custom line | Línea personalizada | Dòng tùy chỉnh | รายการกำหนดเอง |
| `catering.editor.equipment` | Equipment | Equipo | Dụng cụ | อุปกรณ์ |
| `catering.editor.staffNotes` | Staff notes | Notas internas | Ghi chú nội bộ | บันทึกของพนักงาน |
| `catering.editor.recordCash` | Record cash payment | Registrar pago en efectivo | Ghi nhận tiền mặt | บันทึกรับเงินสด |
| `catering.editor.balanceFailed` | Card declined: ask the customer to pay from the event page, take cash, or cancel the event. | Tarjeta rechazada: pide al cliente que pague desde la página del evento, cobra en efectivo o cancela. | Thẻ bị từ chối: nhờ khách thanh toán trên trang sự kiện, nhận tiền mặt, hoặc hủy. | บัตรถูกปฏิเสธ: ให้ลูกค้าชำระจากหน้างาน รับเงินสด หรือยกเลิกงาน |
| `catering.refund.title` | Refund to confirm | Reembolso por confirmar | Hoàn tiền cần xác nhận | การคืนเงินที่ต้องยืนยัน |
| `catering.refund.suggested` | Suggested by the policy: {amount} | Sugerido por la política: {amount} | Theo chính sách: {amount} | ตามนโยบาย: {amount} |
| `catering.refund.done` | No refund / done | Sin reembolso / listo | Không hoàn / xong | ไม่คืนเงิน / เสร็จแล้ว |
| `catering.sheet.print` | Print event sheet | Imprimir hoja del evento | In phiếu sự kiện | พิมพ์ใบงาน |
| `catering.sheet.production` | Production for this day | Producción de este día | Sản xuất trong ngày | รายการผลิตของวันนี้ |
| `catering.settings.title` | Catering | Catering | Đặt tiệc | จัดเลี้ยง |
| `catering.settings.requireQuote` | Always review requests before quoting | Revisar siempre antes de cotizar | Luôn xem yêu cầu trước khi báo giá | ตรวจคำขอก่อนเสนอราคาทุกครั้ง |
| `catering.settings.deposit` | Deposit % | % de depósito | % đặt cọc | มัดจำ % |
| `catering.settings.balanceDays` | Balance due days before the event | Días antes del evento para el saldo | Số ngày trước sự kiện để thu phần còn lại | เก็บส่วนที่เหลือก่อนงานกี่วัน |
| `catering.settings.tiers` | Refund tiers | Niveles de reembolso | Mức hoàn tiền | ขั้นการคืนเงิน |
| `catering.settings.deduction` | Processing deduction %, shown before paying | % de procesamiento, mostrado antes de pagar | % phí xử lý, hiển thị trước khi trả | หักค่าดำเนินการ % แสดงก่อนชำระ |
| `catering.settings.serviceCharge` | Service charge % (0 = off), not a tip | % de cargo por servicio (0 = no), no es propina | % phí dịch vụ (0 = tắt), không phải tip | ค่าบริการ % (0 = ปิด) ไม่ใช่ทิป |
| `catering.settings.taxed` | Charge tax on the service charge | Cobrar impuesto sobre el cargo | Tính thuế trên phí dịch vụ | คิดภาษีจากค่าบริการ |
| `catering.settings.maxPerDay` | Max events per day (0 = no limit) | Máx. eventos por día (0 = sin límite) | Tối đa sự kiện mỗi ngày (0 = không giới hạn) | งานสูงสุดต่อวัน (0 = ไม่จำกัด) |
| `catering.settings.enabled` | Take catering orders at this branch | Aceptar pedidos de catering en esta sucursal | Nhận đặt tiệc tại chi nhánh này | รับงานจัดเลี้ยงที่สาขานี้ |
| `catering.settings.minLeadHours` | Minimum notice (hours) | Aviso mínimo (horas) | Báo trước tối thiểu (giờ) | แจ้งล่วงหน้าอย่างน้อย (ชั่วโมง) |
| `catering.settings.daysAhead` | Bookable up to (days ahead) | Se puede reservar hasta (días antes) | Đặt trước tối đa (ngày) | จองล่วงหน้าได้สูงสุด (วัน) |
| `catering.settings.quoteDays` | Quote valid for (days) | Cotización válida por (días) | Báo giá có hiệu lực (ngày) | ใบเสนอราคามีอายุ (วัน) |
| `catering.settings.tierRow` | From {days} days before: {percent}% back | Desde {days} días antes: {percent}% de vuelta | Từ {days} ngày trước: hoàn {percent}% | ตั้งแต่ {days} วันก่อนงาน: คืน {percent}% |
| `catering.settings.prepMinutes` | Kitchen prep time (minutes) | Tiempo de preparación en cocina (minutos) | Thời gian bếp chuẩn bị (phút) | เวลาเตรียมของครัว (นาที) |
| `catering.status.inquiry` | Inquiry | Consulta | Yêu cầu mới | คำขอใหม่ |
| `catering.status.quoted` | Quoted | Cotizado | Đã báo giá | เสนอราคาแล้ว |
| `catering.status.accepted` | Deposit due | Depósito pendiente | Chờ đặt cọc | รอมัดจำ |
| `catering.status.deposit_paid` | Deposit paid | Depósito pagado | Đã đặt cọc | จ่ายมัดจำแล้ว |
| `catering.status.balance_due` | Balance due | Saldo pendiente | Chờ trả phần còn lại | รอยอดคงเหลือ |
| `catering.status.paid` | Paid | Pagado | Đã thanh toán | ชำระครบแล้ว |
| `catering.status.confirmed` | Confirmed (pay at event) | Confirmado (pago en el evento) | Đã xác nhận (trả tại sự kiện) | ยืนยันแล้ว (จ่ายวันงาน) |
| `catering.status.completed` | Completed | Completado | Hoàn tất | เสร็จสิ้น |
| `catering.status.cancelled` | Cancelled | Cancelado | Đã hủy | ยกเลิกแล้ว |
| `catering.status.closed` | Closed | Cerrado | Đã đóng | ปิดแล้ว |
| `catering.board.guests` | {count} guests | {count} invitados | {count} khách | แขก {count} คน |
| `catering.board.paidOf` | {paid} paid of {total} | {paid} pagado de {total} | Đã trả {paid} / {total} | จ่ายแล้ว {paid} จาก {total} |
| `catering.board.nextDue` | Next payment {date} | Próximo pago {date} | Lần trả tiếp theo {date} | ชำระงวดถัดไป {date} |
| `catering.board.empty` | No events in these dates. | No hay eventos en estas fechas. | Không có sự kiện trong khoảng này. | ไม่มีงานในช่วงวันที่นี้ |
| `catering.editor.addDish` | Add catering dish | Agregar plato de catering | Thêm món đặt tiệc | เพิ่มเมนูจัดเลี้ยง |
| `catering.editor.quantity` | Quantity | Cantidad | Số lượng | จำนวน |
| `catering.editor.price` | Price | Precio | Giá | ราคา |
| `catering.editor.suggest` | Suggest quantities for {count} guests | Sugerir cantidades para {count} invitados | Gợi ý số lượng cho {count} khách | แนะนำจำนวนสำหรับแขก {count} คน |
| `catering.editor.discount` | Discount ($) | Descuento ($) | Giảm giá ($) | ส่วนลด ($) |
| `catering.editor.deliveryFee` | Delivery fee ($) | Costo de entrega ($) | Phí giao hàng ($) | ค่าจัดส่ง ($) |
| `catering.editor.message` | Message to the customer | Mensaje para el cliente | Lời nhắn cho khách | ข้อความถึงลูกค้า |
| `catering.editor.cancel` | Cancel event | Cancelar evento | Hủy sự kiện | ยกเลิกงาน |
| `catering.editor.versions` | Sent versions | Versiones enviadas | Các phiên bản đã gửi | ฉบับที่ส่งแล้ว |
| `catering.editor.version` | Version {n} · {date} | Versión {n} · {date} | Phiên bản {n} · {date} | ฉบับที่ {n} · {date} |
| `catering.editor.payments` | Payments | Pagos | Các khoản thanh toán | งวดชำระ |
| `catering.refund.button` | Refund | Reembolsar | Hoàn tiền | คืนเงิน |
| `mealPlans.nav.mealPlans` | Meal plans | Planes de comidas | Gói bữa ăn | แพ็กเกจมื้ออาหาร |
| `mealPlans.tab.plans` | Plans | Planes | Gói | แพ็กเกจ |
| `mealPlans.tab.subscribers` | Subscribers | Suscriptores | Người đăng ký | สมาชิก |
| `mealPlans.tab.days` | Days | Días | Ngày | รายวัน |
| `mealPlans.tab.credits` | Credits | Créditos | Tín dụng | เครดิต |
| `mealPlans.report.earmarked` | Prepaid meals not yet served | Comidas prepagadas pendientes | Bữa trả trước chưa phục vụ | มื้อที่จ่ายล่วงหน้ายังไม่เสิร์ฟ |
| `mealPlans.report.general` | Customer credit (paid) | Crédito de clientes (pagado) | Tín dụng khách (đã trả) | เครดิตลูกค้า (ชำระแล้ว) |
| `mealPlans.report.bonus` | Bonus credit | Crédito extra | Tín dụng thưởng | เครดิตโบนัส |
| `mealPlans.report.expiring` | Expiring in 30 days | Vence en 30 días | Hết hạn trong 30 ngày | หมดอายุใน 30 วัน |
| `mealPlans.err.dish_needs_options` | This dish needs options; pick another for plans. | Este plato requiere opciones; elige otro. | Món này cần chọn tùy chọn; hãy chọn món khác. | เมนูนี้ต้องเลือกตัวเลือก กรุณาเลือกเมนูอื่น |
| `mealPlans.settings.enabled` | Sell meal plans at this branch | Vender planes de comidas en esta sucursal | Bán gói bữa ăn tại chi nhánh này | ขายแพ็กเกจมื้ออาหารที่สาขานี้ |
| `mealPlans.settings.open` | Open meal plans | Abrir planes de comidas | Mở gói bữa ăn | เปิดหน้าแพ็กเกจมื้ออาหาร |
| `mealPlans.kind.fixed` / `.choose` / `.credit_pack` | Set menu / You choose / Credit pack | Menú fijo / Tú eliges / Paquete de crédito | Thực đơn cố định / Tự chọn món / Gói tín dụng | เมนูตายตัว / เลือกเอง / แพ็กเครดิต |
| `mealPlans.editor.pricePerMeal` | Price per meal ($) | Precio por comida ($) | Giá mỗi bữa ($) | ราคาต่อมื้อ ($) |
| `mealPlans.editor.daysPerCycle` | Delivery days per cycle | Días de entrega por ciclo | Số ngày giao mỗi chu kỳ | จำนวนวันส่งต่อรอบ |
| `mealPlans.editor.weekdays` | Days of the week | Días de la semana | Các ngày trong tuần | วันในสัปดาห์ |
| `mealPlans.editor.termCycles` | Cycles per payment (1 = pay each cycle) | Ciclos por pago (1 = pagar cada ciclo) | Số chu kỳ mỗi lần trả (1 = trả từng chu kỳ) | จำนวนรอบต่อการชำระ (1 = จ่ายทุกรอบ) |
| `mealPlans.editor.serviceTime` | Ready at | Lista a las | Sẵn sàng lúc | พร้อมเวลา |
| `mealPlans.editor.deliveryIncluded` | Delivery fee in the price | Entrega incluida en el precio | Phí giao đã gồm trong giá | รวมค่าส่งในราคาแล้ว |
| `mealPlans.editor.deliveryPerDay` | Delivery fee per day | Costo de entrega por día | Phí giao mỗi ngày | ค่าส่งต่อวัน |
| `mealPlans.editor.maxPeople` | Most people per plan | Máximo de personas por plan | Số người tối đa mỗi gói | จำนวนคนสูงสุดต่อแพ็กเกจ |
| `mealPlans.editor.dishesPerDay` | Dishes per person per day | Platos por persona al día | Số món mỗi người mỗi ngày | จำนวนเมนูต่อคนต่อวัน |
| `mealPlans.editor.defaultMenu` | Menu by day | Menú por día | Thực đơn theo ngày | เมนูแต่ละวัน |
| `mealPlans.editor.allowedDishes` | Dishes to choose from | Platos para elegir | Các món được chọn | เมนูที่ให้เลือก |
| `mealPlans.editor.cutoffDayBefore` | Changes close the day before at | Los cambios cierran el día anterior a las | Hạn đổi: ngày hôm trước lúc | ปิดรับการเปลี่ยนวันก่อนหน้าเวลา |
| `mealPlans.editor.cutoffHours` | Changes close hours before | Los cambios cierran horas antes | Hạn đổi: trước bao nhiêu giờ | ปิดรับการเปลี่ยนก่อนกี่ชั่วโมง |
| `mealPlans.editor.refundsAllowed` | Allow card refunds for skipped days | Permitir reembolsos a la tarjeta por días omitidos | Cho hoàn tiền về thẻ khi bỏ ngày | อนุญาตคืนเงินเข้าบัตรเมื่อข้ามวัน |
| `mealPlans.editor.autoRenewAllowed` | Allow auto-renew | Permitir renovación automática | Cho phép tự gia hạn | อนุญาตต่ออายุอัตโนมัติ |
| `mealPlans.editor.packPrice` | Pack price ($) | Precio del paquete ($) | Giá gói ($) | ราคาแพ็ก ($) |
| `mealPlans.editor.packCredit` | Credit given ($) | Crédito que recibe ($) | Tín dụng nhận được ($) | เครดิตที่ได้ ($) |
| `mealPlans.editor.bonusDays` | Bonus credit expires after (days) | El crédito extra vence a los (días) | Tín dụng thưởng hết hạn sau (ngày) | เครดิตโบนัสหมดอายุใน (วัน) |
| `mealPlans.editor.hide` / `.show` | Stop selling / Sell again | Dejar de vender / Vender de nuevo | Ngừng bán / Bán lại | หยุดขาย / ขายอีกครั้ง |
| `mealPlans.subs.search` | Search name or phone | Buscar nombre o teléfono | Tìm tên hoặc số điện thoại | ค้นหาชื่อหรือเบอร์โทร |
| `mealPlans.subs.pause` / `.resume` | Pause / Resume | Pausar / Reanudar | Tạm dừng / Tiếp tục | หยุดชั่วคราว / กลับมาใช้ |
| `mealPlans.subs.cancelCredit` | Cancel, keep as credit | Cancelar, guardar como crédito | Hủy, giữ tín dụng | ยกเลิก เก็บเป็นเครดิต |
| `mealPlans.subs.cancelCard` | Cancel, refund to card | Cancelar, reembolsar a la tarjeta | Hủy, hoàn về thẻ | ยกเลิก คืนเงินเข้าบัตร |
| `mealPlans.subs.cancelCash` | Cancel, paid back in cash | Cancelar, devuelto en efectivo | Hủy, trả lại tiền mặt | ยกเลิก คืนเป็นเงินสด |
| `mealPlans.subs.autoRenewOff` | Turn off auto-renew | Desactivar renovación automática | Tắt tự gia hạn | ปิดการต่ออายุอัตโนมัติ |
| `mealPlans.subs.recordPayment` | Record payment | Registrar pago | Ghi nhận thanh toán | บันทึกการชำระ |
| `mealPlans.days.orderFailed` | Order not created: move or skip this day | Pedido no creado: mueve u omite este día | Chưa tạo được đơn: dời hoặc bỏ ngày này | สร้างออเดอร์ไม่สำเร็จ: ย้ายหรือข้ามวันนี้ |
| `mealPlans.credits.adjust` | Adjust credit | Ajustar crédito | Điều chỉnh tín dụng | ปรับเครดิต |
| `mealPlans.credits.refund` | Refund credit to card | Reembolsar crédito a la tarjeta | Hoàn tín dụng về thẻ | คืนเครดิตเข้าบัตร |
| `mealPlans.credits.note` | Note (required) | Nota (obligatoria) | Ghi chú (bắt buộc) | หมายเหตุ (จำเป็น) |
| `mealPlans.credits.expires` | Expires (optional) | Vence (opcional) | Hết hạn (không bắt buộc) | หมดอายุ (ไม่บังคับ) |
| `mealPlans.credits.csv` | Download CSV | Descargar CSV | Tải CSV | ดาวน์โหลด CSV |
| `mealPlans.err.bad_price` | Check the price. | Revisa el precio. | Kiểm tra lại giá. | ตรวจสอบราคา |
| `mealPlans.err.bad_days` | Pick the delivery days again. | Elige de nuevo los días de entrega. | Chọn lại ngày giao. | เลือกวันส่งใหม่ |
| `mealPlans.err.bad_menu` | Fill a dish for every day of the menu. | Pon un plato en cada día del menú. | Chọn món cho mọi ngày trong thực đơn. | ใส่เมนูให้ครบทุกวัน |
| `mealPlans.err.not_enough_credit` | That is more than the credit left. | Es más que el crédito disponible. | Số này lớn hơn tín dụng còn lại. | มากกว่าเครดิตที่เหลือ |
| `mealPlans.err.refund_too_large` | That is more than can be refunded on this payment. | Es más de lo que se puede reembolsar de este pago. | Lớn hơn số có thể hoàn từ khoản này. | มากกว่ายอดที่คืนได้จากการชำระนี้ |
| `mealPlans.err.refund_not_allowed` | Only card payments made online can be refunded here. | Solo los pagos con tarjeta en línea se reembolsan aquí. | Chỉ hoàn được khoản trả bằng thẻ online. | คืนเงินได้เฉพาะการชำระด้วยบัตรออนไลน์ |

Changed namespaces (owner per §18.3): web `menu` (CT3) `badge.serves`, `badge.min`, `badge.lead`, `chip.catering`,
`chip.mealPlans` (texts as in §11.1 and §11.2); web `checkout` (CK) `useMealCredit` (= `mealPlans.useCredit`) and
`mealCreditChanged` (= `mealPlans.err.meal_credit_changed`); web `orders` and admin `orders` (R4-1)
`receipt.serviceCharge` (= `catering.serviceCharge` text) and `receipt.mealCredit` (= `mealPlans.creditLine` text); web
`account` (R4-1) `rows.catering` (= `catering.myEvents` text), `rows.mealPlans` (= `mealPlans.myPlans` text). Admin
`menuExtras` (CT4):

| Key | en | es | vi | th |
|---|---|---|---|---|
| `scope.label` | Shown on | Se muestra en | Hiển thị ở | แสดงที่ |
| `scope.regular` | Menu | Menú | Thực đơn | เมนู |
| `scope.catering` | Catering | Catering | Đặt tiệc | จัดเลี้ยง |
| `scope.both` | Both | Ambos | Cả hai | ทั้งสองแบบ |
| `sellUnit.label` | Sold by | Se vende por | Bán theo | ขายเป็น |
| `sellUnit.item` / `.piece` / `.box` | Item / Piece / Box | Unidad / Pieza / Caja | Món / Cái / Hộp | รายการ / ชิ้น / กล่อง |
| `sellUnit.tray` / `.set` / `.per_person` | Tray / Set / Per person | Bandeja / Juego / Por persona | Khay / Phần / Mỗi người | ถาด / ชุด / ต่อคน |
| `serves` | Serves (people) | Rinde (personas) | Đủ cho (người) | สำหรับ (คน) |
| `minQty` | Minimum order | Pedido mínimo | Đặt tối thiểu | สั่งขั้นต่ำ |
| `leadHours` | Order ahead (hours) | Pedir con anticipación (horas) | Đặt trước (giờ) | สั่งล่วงหน้า (ชั่วโมง) |

A row with `a` / `.b` keys is one key per name, texts in the same order. Printer receipts (`escpos.ts`,
`html-fallback.ts`) are English-only today and stay so: rows "Service charge (not a tip)" and "Meal credit".

---

## 12. Edge cases

| Case | Behaviour |
|---|---|
| Customer accepts while staff are editing a new draft | The customer accepts the **current sent** version; `version_changed` only when staff have sent a newer one. An open staff draft is deleted at acceptance. |
| Two accepts at once (two tabs) | `catering_accept` locks the quote; the second gets `not_open`. |
| Accept on the day the limit fills | `day_full` under the per-day advisory lock; the quote stays `sent`. |
| Event within the balance window at acceptance | One `charge` installment for the whole amount (§3.1 rule 3). |
| Deposit link expires (72 h, or sooner near the event) | Installment `failed` (`link_expired`); the tick cancels the order and quote (`deposit_unpaid`, no refund: nothing was paid). The diner can press **Pay** before the tick runs (it re-opens the installment). |
| Balance card declined | MC retries, then `link_sent` + `payment_failed`; the board shows `balance_due` in red; staff take cash (`record_installment_payment`), or cancel at 100 % (`restaurant`). The order is released to the kitchen on time anyway (balance does not block release). |
| Customer cancels 5 days before with deposit $250 paid, tiers default, deduction 3 % | Suggestion = `customerCancelRefundCents(25000, 50, 3)` per MC (50 % then the deduction) = $121.25; staff confirm or change it. |
| Customer cancels 2 days before after paying the balance early | 0 % tier: nothing suggested, including the early balance. Staff may still refund any amount. |
| Restaurant cancels | 100 % of everything paid, no deduction. |
| Order released or started | `already_in_kitchen`; staff cancel through the normal order screen (refunds there). |
| Dish deleted or deactivated after the quote was sent | The accepted order keeps `menu_item_id` when the row exists (else null) and the name from the quote; station from the dish when it exists. Staff re-quote if they want. |
| Branch closed at `ready_at` (holiday set after sending) | `catering_accept` refuses `branch_closed_at_ready_time`; staff move the time and re-send. |
| Pay at the event while the branch forbids cash for scheduled orders | `payment_unavailable`; the quote page says to call the restaurant. |
| Service charge and tax | Service charge on (subtotal − discount); tax on (subtotal − discount + service charge when taxed); delivery and tip untaxed (as place-order). |
| Tip | 0-30 % of subtotal, at acceptance only; it is part of the installments (`total + tip`). |
| Meal plan bought at 5:30 PM with a 6 PM day-before cutoff | `firstStartDate` skips tomorrow (deadline less than 1 h away); the plan starts the next allowed day. |
| Pinto, 7 days, 3 delivered, customer changes days 4-7 at noon on day 3 | Days 4-7 have deadlines (day before 6 PM) still ahead: move, change dish, skip as credit or refund each, or cancel remaining (days 4-7 → credit/refund). Day 4's cutoff is day 3 at 6 PM: after that it is locked and the tick makes its order. |
| Skip after the cutoff | Customer: `deadline_passed`. Staff can still skip (credit/refund/cash) until the order exists; after that they cancel the order (credit returns by trigger). |
| Person-level skip of one of two people on a date | That row is credited; the date's delivery fee stays (the other person still gets food). Skipping the last row of a date also credits the fee. |
| Move onto a date where the restaurant is closed | Allowed (the RPC checks weekdays only); the tick's order insert fails `branch_closed_at_scheduled_time`, the row gets `error`, staff are told and move/skip it. Shortcut noted (§17). |
| DST change week | Deadlines are computed per date in the branch zone (`meal_day_deadline`), pinned by the dry run. |
| Auto-renew card expires | MC classifies the decline; after retries the installment becomes `link_sent` with a pay link (`payment_failed` email); unpaid → `failed`; the subscription ends at `term_end`. |
| Customer turns auto-renew off after the reminder | The open renewal installment is cancelled at once; no charge. |
| Renewal paid while the subscription was cancelled | Credited as general paid credit (§6.3 step 3); staff can refund it to the card. |
| Plan price changed by the restaurant | Existing subscriptions keep `plan_snapshot`/`term_amounts`; new buyers pay the new price. |
| Dish in a default menu later needs options or is deleted | Activation drops it from that day; an empty day takes the plan's first active dish; the editor blocks saving such a plan. |
| Credit at checkout with a gift card | Gift card first (capped at the taxable base), then meal credit up to base − gift + tax + delivery; tip and card fee are paid by card or cash. |
| Two checkouts spending the same credit | `redeem_meal_credit` locks the customer row; the second gets `meal_credit_changed` and its order is undone. |
| Order with meal credit cancelled | Credit returns as general paid credit (trigger), once. |
| Bonus credit expiring while partly spent | Only the unspent part expires (`left_amount`); FIFO spends expiring lots first. |
| Feature switched off with live subscriptions | New sales and changes stop (`feature_off`); paid days keep being made into orders by the tick (the money was taken); staff can still cancel/refund from the admin (staff RPCs check the capability, not the switch). |
| Branch without Stripe (demo 3333) | Catering: pay at the event (cash row). Meal plans: pay at the counter, staff record the payment, the trigger activates the term. |
| Database over 500 MB (read-only) | Migrations are not applied; nothing here runs (the under-500 MB gate; live was about 40 MB after the 2026-12-16 purge). |

---

## 13. Tests

No SQL test suites on live (project rule); pure functions carry the logic and are tested in CI; each migration has one
small rolled-back dry run (§5.11, §6.10).

| File | Runner | Cases |
|---|---|---|
| `supabase/functions/_shared/catering-math.test.ts` | Deno | `cateringSettings` clamps every key; `quoteTotals`: service charge off/on, taxed/untaxed, discount > subtotal, delivery untaxed, half-cent cases in whole cents (8.875 % tax on $20.00 = $1.78; 10 % service on $10.05 = $1.01; `tipLimit(0.05)` = 0.02); `cateringInstallments`: no card, deposit 0, 100 %, inside balance window, deposit < $0.50, remainder < $0.50, normal two parts, `auto_card` only with `autoCard`, Σ = total always (property loop over 500 random totals); `cateringRefundSuggestion` for each tier, deduction, restaurant 100 %; `splitRefund` newest first, small parts merged; `suggestQuantity` per unit kind, size override, `min_qty` floor |
| `supabase/functions/_shared/meal-plan-math.test.ts` | Deno | `termAmounts` fixed/choose/credit pack, per-day delivery, tax 8.875 % on $20.00 food = $1.78; `allocateEven` sums and spread; `termDates`/`nextServiceDates` across month and year ends, taken dates; `dayDeadline` both modes, DST start and end in `America/Los_Angeles` and `America/New_York` (same table as the SQL dry run); `firstStartDate` 1 h rule; `creditLots` FIFO with expiring, spent, expired lots; `dayActionAllowed` full §4.4 table; `dayNutrition` nulls |
| `supabase/functions/_shared/order-pricing.test.ts` (+ cases) | Deno | §7.3 cases |
| `packages/shared/src/utils/payment-policy-edge.test.ts` (MC1's file, + case) | Vitest | refund-due key §7.4 |
| `supabase/functions/catering/catering.test.ts` | Deno | `logic.ts`: request validation (shape, line count, quantity bounds, address ownership), instant vs requested decision, staff price override only for staff, accept body and installment building, error code mapping, link TTL near the event |
| `supabase/functions/meal-plans/meal-plans.test.ts` | Deno | `logic.ts`: members validation, auto-renew gate, installments for card / counter / auto-renew, renewal window |
| `packages/shared/src/i18n/notify-catalog-catering-edge.test.ts`, `notify-catalog-meal-plans-edge.test.ts` (Vitest beside wave 0's `notify-catalog-edge.test.ts`, so CI runs them) | Vitest | every template has 4 locales and only known placeholders; links (customer, staff, bad uuid fallback); `eventTimeVars` with a bad zone does not throw |
| `packages/shared/src/utils/catering-edge.test.ts`, `meal-plan-edge.test.ts` | Vitest | the web copies (including the private `rateOfCents` and `meal-plan.ts`'s `mealCreditOf`) give the same answers as the Deno cases (shared case tables imported from the `_shared` `.cases.ts` files, as `group-money`) |
| `packages/shared/src/utils/catering.test.ts` | Vitest | `menuForScope` (regular hides catering-only categories and their dishes, keeps uncategorised; catering keeps `catering` + `both`) |
| `apps/admin/.../catering/_components/event-sheet.test.ts` | Vitest | HTML escapes names and notes; equipment list; language words |
| `apps/admin/src/components/sidebar-capabilities.test.ts` | Vitest (existing) | passes with the two new pages |

---

## 14. Files

In §18.3 (one table for every wave 4-5 file). Changes from this spec's first draft: the checkout files move to the
storefront slice **CK** (step CK-1; corporate and couriers change them in wave 5); `packages/shared/src/types/index.ts`,
both `orders.json` and web `account.json` to registry step **R4-1**; `branch-settings.tsx` (the two cards' element
lines) to **R4-3**; `packages/shared/src/utils/index.ts` gains the `catering` and `meal-plan` exports in **R4-2**
(missing before: the web cannot import `menuForScope` without them); the catalog tests move to
`packages/shared/src/i18n/` so CI runs them.

---

## 15. Slices

In §18 (rules §18.1, registry steps §18.2, batches §18.4, waits §18.5). Waits on earlier waves (all inside GATE-4):
**F** (keys, switches, `LockedFeature`, formatters), **M** (modifiers v2 live; M-ADMIN and M-WEB merged), **G** (G1/G2
live: `recipient_name`, `prep_minutes`, `order_lead_min`, `queue_group_note`; G4 cart scope; G6 production page and
`print-html.ts`), **MC** (money core live: schedules, installments, links, worker, pay page, `stripe-refund`
`payment_id`), lane step **LANE-GP** merged.

---

## 16. Deploy order and owner steps

### 16.1 Order

In §18.6.

### 16.2 สิ่งที่เจ้าของต้องทำ (ภาษาไทย)

1. **อนุมัติ migration สองตัว** (`catering` และ `meal_plans`) เมื่อทีมรายงานผล dry run แล้ว ก่อนหน้านั้นห้ามรันบนฐานข้อมูลจริง
2. **เปิดใช้ที่ร้านเดโม 3333 เท่านั้น**: เข้าแอดมิน > สาขาของร้านเดโม > ตั้งค่าสาขา > การ์ด "จัดเลี้ยง" เปิดสวิตช์ และการ์ด "แพ็กเกจมื้ออาหาร" เปิดสวิตช์ (สิทธิ์ `catering` และ `meal_plans` ของร้าน 3333 ให้ไว้ตั้งแต่ wave 0 แล้ว)
3. **ทดลองแบบไม่ต้องใช้ Stripe**: ร้าน 3333 ที่ยังไม่ได้เชื่อม Stripe จะเป็น "จ่ายวันงาน" สำหรับจัดเลี้ยง และ "จ่ายที่ร้าน" สำหรับแพ็กเกจมื้ออาหาร พนักงานกด "บันทึกรับเงินสด" ในแอดมินเพื่อเริ่มแพ็กเกจ ทดลองด้วยบัญชีทดสอบผ่านหน้าเว็บตามปกติ ไม่ต้องแก้ข้อมูลในฐานข้อมูล
4. **ร้านจริงยังไม่เปิด** (Q2, Q20): อย่าให้สิทธิ์ `catering` กับร้านจริงจนกว่าพร้อม เพราะการเปิดจัดเลี้ยงที่ร้านที่มี Stripe = เปิดการเก็บมัดจำ และอย่าให้สิทธิ์ `saved_cards` ถ้ายังไม่ต้องการให้ระบบตัดบัตรอัตโนมัติ (ยอดคงเหลือจัดเลี้ยง และการต่ออายุแพ็กเกจอัตโนมัติ) การต่ออายุอัตโนมัติจะเกิดได้ก็ต่อเมื่อร้านติ๊ก "อนุญาตต่ออายุอัตโนมัติ" ในแพ็กเกจ และลูกค้าติ๊กยินยอมเอง
5. **ข้อความกฎหมายเป็นฉบับร่าง** (Q20 ยังไม่จ้างทนาย): ข้อความที่ขึ้นต้นด้วย [DRAFT] / [ฉบับร่าง] ในไฟล์ `catering.json` (`legal.policy`) และ `mealPlans.json` (`legal.terms`, `legal.autoRenew`) ทั้ง 4 ภาษา ต้องแทนที่ด้วยข้อความจริงก่อนเปิดให้ร้านจริง ส่งข้อความมาให้ทีมใส่ได้เลย
6. **สิ่งที่ต้องมีจาก wave เงิน** (money spec §17): ตั้งค่า worker secret แล้ว และร้านที่จะเก็บเงินด้วยบัตรต้องเชื่อม Stripe Connect เรียบร้อย
7. **อีเมล**: ถ้ายังไม่ได้ใส่ Brevo key อีเมลแจ้งเตือนจะถูกข้าม ลูกค้ายังเห็นสถานะทุกอย่างในหน้าเว็บ และได้ push ถ้าเปิดไว้
8. **ค่าใช้จ่าย**: ไม่มีบริการใหม่ที่ต้องจ่ายเงิน ทุกอย่างอยู่ในแพ็กเกจ $49 ข้อมูลใหม่เล็กมาก (ร้านเดโมไม่ถึง 1 MB) และมีงานลบข้อมูลเก่าอัตโนมัติ

---

## 17. Risks and what was skipped

### 17.1 Risks

1. **Two order writers.** `private.insert_order_from_lines` must stay in step with place-order's insert (columns,
   deliveries row, payment row, status history). A later place-order change that adds a required column or side table
   breaks catering and meal-plan orders. Mitigation: the dry run inserts a pickup and a delivery order; the lane
   CHANGELOG gets a line "also update `insert_order_from_lines`".
2. **Three copy functions re-created again** (`copy_branch_setup`, `duplicate_menu_item`,
   `customize_item_modifier_group`). They must be taken from the live bodies at implementation time; an older body
   would drop wave 1-3 columns. The dry run asserts the column names.
3. **No Stripe test keys.** Deposits, balances, auto-renew and card refunds are proven only by pure tests and MC's stub
   mode; the first real money run is a real store after the owner switches it on. Demo 3333 walks the same state
   machines through pay-at-event / pay-at-counter.
4. **Refund-due key collision in the money core** (§7.4) until MP2's fix ships; no meal-plan card refund may run
   before it.
5. **Q20: the `catering` key brings deposits.** Granting it to a real store with Stripe enables deposits; the owner
   step says so. `saved_cards` separately gates automatic charges.
6. **Staff in-app rows have no reader in the admin.** Staff learn of new requests by email (when Brevo is set) and by
   the board's counts; the in-app rows wait for a future inbox.
7. **Reports.** Meal-plan day orders have `total = 0` (paid by credit, like a gift card) while `subtotal` is gross;
   sales by `total` under-count them and the purchase appears only in payments. The service charge is inside `total`
   but has no line of its own in the sales report yet.
8. **Moving a meal day onto a closed date** is only caught at order time (staff are told). Shortcut: the RPC checks
   weekdays, not opening hours; upgrade when stores report it.
9. **Email budget.** Catering ~6 and meal plans ~2 customer emails per cycle on a shared ~300/day; a busy store could
   crowd others. Push goes first; pages show state without email.
10. **Database size.** Small tables with purges; the meal ledger is kept forever by design (liability).
11. **Money core claim rule.** The "pay at the counter" path relies on `payments_claim_installments` claiming only
   `scheduled`/`retry` rows (MC §7 says so); if MC ever claims `link_sent`, counter installments would get links. CT1's dry run asserts the live body (`prosrc` names only those two states).
12. **Shared registry files** with `wave4-insights.md` and the wave 5 specs (namespaces, sidebar, catalog, worker,
   sections, `branch-settings.tsx`, account rows): one owner, slice R (§18.2).

### 17.2 Skipped (one line each)

Staff-created quotes for walk-in customers; editing an accepted quote; a server-made PDF (browser print to PDF instead);
happy-hour or promo prices on catering; card fee on catering; changing people mid-term; option picks in meal plans;
auto-renewing credit packs; a staff notification inbox; a service-charge line in the sales report; SMS; per-person
delivery addresses within one subscription; meal-plan corporate billing (wave 5).

---

## 18. Implementation order for waves 4-5

Added by the cross-check (2026-12-16). It covers the four wave 4-5 specs: this file, `wave4-insights.md`,
`wave5-corporate.md` and `wave5-couriers-pos.md`. It replaces their order sections: insights §13.3-§13.4, this file
§14-§16.1, corporate §16-§17, and couriers §9-§10. Their other sections still describe what each slice builds.

### 18.1 Rules

**Ownership and batches**

- Every file in §18.3 has exactly one owner slice for waves 4-5. A slice with steps keeps its files across its steps;
  the slices with steps are R, LANE, CK, CT2, CT3, MP2 and MP3.
- A wave 0-3 file passes to its wave 4-5 owner only after its earlier owner has merged (GATE-4).
- At most 4 agents run at once, an R or CK step included. The orchestrator is not an agent slot; it runs the dry
  runs, applies, edge deploys and Z4/Z5. "A, then B" in a batch means one slot: B starts after A merges.
- A batch starts when every slice of the previous batch has merged, unless §18.5 lets a slice start earlier.

**A merge to `main` is a deploy**

Vercel builds web and admin from `main`, and `.github/workflows/deploy-functions.yml` deploys edge functions on
pushes under `supabase/functions/**`. So a slice whose code reads a new table, column or RPC merges only after that
migration is applied. Examples:

- LANE-CM b: the dish select reads `min_qty`.
- LANE-CO and LANE-CR: their insert columns are written unconditionally.
- RC: reads `meal_credit_amount`.
- CT3: reads `menu_scope`.
- CR4b: the kitchen select.

**Gates**

- **GATE-4**: waves 0-3 merged, their migrations applied, Z3 done.
- **GATE-5**: every wave 4 slice merged, every wave 4 migration applied, Z4 done.
- Every apply needs:
  - the database under 500 MB (about 40 MB since the 2026-12-16 purge; one read-only size query);
  - one rolled-back dry run;
  - the owner's go.
- The spec-local names "G0-4" and couriers' "Gate 0" are retired. G4-G6 are group slices, so gates are always
  spelled GATE-n.

**Names** (unique across waves 0-5)

| Area | Slices |
|---|---|
| Insights | IA1-IA3 |
| Customer map | CM1-CM2 |
| Catering | CT1-CT4 |
| Meal plans | MP1-MP4 |
| Receipts | RC |
| Corporate | CO1-CO5 |
| Couriers | CR0, CR1, CR2, CR3, CR4a, CR4b (were C0-C4b; C1-C3 belong to the analysis) |
| POS | POS0-POS3 (were P0-P3) |
| Registry | R: steps R4-1 to R5-3 |
| Storefront checkout and tracking | CK (new): steps CK-1 to CK-3 |
| Lane | LANE-CM a, LANE-CM b, LANE-CO, LANE-CR |
| Types (orchestrator) | Z4, Z5 |

The registry steps absorb the spec-local ones:

- insights' "R4-2" is now R4-2 plus R4-3;
- corporate's R5-2 is now R5-2 plus R5-3;
- couriers' "Z" is now R5-1 plus R5-3.

**Adding a storefront namespace** (since FU0 the root layout sends only `ROOT_NAMESPACES`, `apps/web/src/i18n/sections.ts`)

1. Register it (`scripts/i18n/namespaces.json`, `node scripts/i18n/scaffold.mjs`) and fill its four language files; server components can read it at once, always in the visitor's language: `request.ts` ignores the `locale` of `getTranslations({locale})`, so a page in another language (the company invoice) uses `createTranslator` with `messagesFor(locale)`, and gives its client components a `NextIntlClientProvider` in that language.
2. For client components, list it in the `layout.tsx` of the route folder that reads it: `<RouteMessages namespaces={['corporate']}>`, or only a group (`'corporate.checkout'`, read with `useTranslations('corporate.checkout')`) on a page every diner opens; it goes into `ROOT_NAMESPACES` only when the menu, the cart, the account page or a shared component reads it.
3. `apps/web/src/i18n/sections.test.tsx` fails with the key and the file when a route lacks a text; the wave 5 layouts already exist (`checkout`, `account/company`, `invoice`, `orders/[orderNumber]`, `group`, `g`, `catering`, `meal-plans`).

**Migration versions**

Each version is unique and later than `20261222100000_group_payments`. Apply them in this order:

| Version | Slice | Note |
|---|---|---|
| `20261223100000_customer_map` | CM1 | no dependency |
| `20261223120000_catering` | CT1 | |
| `20261223130000_meal_plans` | MP1 | uses CT1's helpers |
| `20261223140000_ai_analyst` | IA1 | last in wave 4: its tick starts at apply, so `notify-worker` must already know the insight templates (R4-2) |
| `20261224100000_corporate` | CO1 | needs MC and G |
| `20261224110000_couriers` | CR0 | |
| `20261224120000_corporate_links` | CO5 | needs CO1, G, CT and MP; LANE-CO live |
| `20261224130000_pos_integration` | POS0 | calls CR0's `integration_secret_*` |

**Lane versions**

| Step | Version | What |
|---|---|---|
| LANE-CM a | v12.4, part a | pure functions |
| LANE-CM b | v12.4, part b | `index.ts` |
| LANE-CO | v12.5 | corporate |
| LANE-CR | v12.6 | couriers |

**Tenant cache**

One bump in waves 4-5: `tenant-by-slug-v6`, by CR3.

**Crons** (each is quiet when nothing is due)

| Job | Schedule |
|---|---|
| `insights-tick` | `*/5 * * * *` |
| `catering-tick` | minute 7, hourly |
| `meal-plans-tick` | `*/15 * * * *` |
| `corporate-tick` | 13:05 |
| `courier-tick` | every 30 seconds |
| `courier-purge` | 09:23 |
| `pos-tick` | `*/5 * * * *` |
| `pos-reconcile` | 09:47 |

`courier-purge` and `pos-reconcile` were moved off 09:17 and 09:41, which the log purge and `group-orders-purge`
already use.

**Gating (checked)**

- Every new path checks `branch_feature_on` / `edgeHasFeature` with a key granted only to demo 3333
  (`20261217100100`), plus a branch switch that starts off.
- POS order push and DoorDash also need platform flags that default to off.
- The money features stay off for real stores until the owner grants the keys: catering deposits, auto-charges
  (`saved_cards`), invoices and credit limits, and courier charges.

### 18.2 Registry slice R (one agent with steps)

**R4-1.** When: GATE-4; first, alone.

- `scripts/i18n/namespaces.json`: add web `catering`, `mealPlans`; add admin `catering`, `customerMap`,
  `insights`, `mealPlans`.
- Run `node scripts/i18n/scaffold.mjs`. It regenerates `apps/{web,admin}/src/i18n/messages.ts` and creates the
  empty JSON files in 4 languages. Their content belongs to CT3, MP3, CT4, MP4, IA3 and CM2.
- `apps/admin/src/i18n/sections.ts`: add `catering`, `customerMap`, `insights`, `mealPlans` to
  `BACKOFFICE_NAMESPACES`.
- `packages/shared/src/types/index.ts`: `MenuCategory.menuScope` and `MenuItem.sellUnit/serves/minQty/leadHours`.
- Web and admin `orders.json`: `receipt.serviceCharge`, `receipt.mealCredit`.
- Web `account.json`: `rows.catering`, `rows.mealPlans`. All texts are in §11.3.

**R4-2.** When: IA2, CT2 and MP2 merged.

- `packages/shared/src/utils/index.ts`: `export * from './catering';` and `export * from './meal-plan';`.
- `supabase/functions/_shared/notify-catalog.ts`:
  - import and spread the insights, catering and meal-plan catalogs;
  - add the insights staff-page line (insights §5);
  - add the first `notifyLink` lines for `catering_` and `meal_plan_` (§8).
- `supabase/functions/notify-worker/index.ts`: the `eventTimeVars` import and line (§8).
- `packages/shared/src/i18n/notify-catalog-edge.test.ts`: link cases for insights, one catering template and one
  meal-plan template.

**R4-3.** When: IA3, CM2, CT3, CT4, MP3 and MP4 merged.

- `apps/admin/src/components/sidebar.tsx`: customer map and insights (insights §13.2); catering and meal plans
  (§10.6).
- Web `account/_components/account-view.tsx`: the two rows (§9.2).
- Admin `branch/_components/branch-settings.tsx`: the `CateringCard` and `MealPlansCard` elements (§10.4).

**R5-1.** When: GATE-5; first, alone.

- `namespaces.json`: add web `corporate`, `courier`; add admin `corporate`, `couriers`, `pos`.
- Run the scaffold. The empty files' content belongs to CO3, CR3, CO4, CR4a and POS3.
- `sections.ts`: add `corporate`, `couriers`, `pos` to `BACKOFFICE_NAMESPACES`; add `couriers` to
  `KITCHEN_NAMESPACES`.
- `types/index.ts`: `BranchSettings.courierMode?`.
- Admin `orders.json`: `paymentMethod.invoice` (corporate §13.3).

**R5-2.** When: CO2 merged.

- `utils/index.ts`: `export * from './corporate';`.
- `notify-catalog.ts`: the corporate import, spread and `notifyLink` line.
- `notify-worker/index.ts`: the `corporate_member` and `corporate_account` recipient branches, and the
  `corporateDateVars` line (corporate §10.1).
- Edge test: corporate link cases.

**R5-3.** When: CO3, CO4, CR2, CR4a, POS2 and POS3 merged.

- `sidebar.tsx` and `apps/admin/messages/*/shell.json`: the Companies entry (`nav.companies`) and the POS entry
  (`nav.pos`, couriers §3).
- `notify-catalog.ts`:
  - two imports and two spreads (`COURIER_CATALOG`, the POS catalog);
  - `notifyLink`: `courier_failed` and `pos_sync_failed` → `{app:'admin', path: localPath(vars.admin_path) ?? '/'}`;
  - `notifyLink`: `courier_assigned` → the web order.
- Web `account/page.tsx` (the prop) and `account-view.tsx` (the Company row), corporate §11.5.
- Admin `branch/page.tsx`: read `courier_connections` inside the existing parallel reads.
- `branch-settings.tsx`: `CourierCard` after `DeliveryModeCard`, with its props (couriers §3.1).
- Edge test: courier and POS link cases.

`pnpm -r type-check` reports a duplicate name between two `export *` lines (TS2308). When that happens, rename the
name in its module, never in the index.

### 18.3 File → slice

Path prefixes: `W/` = `apps/web/src/app/r/[restaurant]/[branch]/`, `A/` = `apps/admin/src/app/b/[branchId]/`,
`F/` = `supabase/functions/`. `*.json` under `messages` means all four languages.

| Slice | Files (owned in waves 4-5) |
|---|---|
| **R** | `scripts/i18n/namespaces.json`; `apps/web/src/i18n/messages.ts`; `apps/admin/src/i18n/messages.ts`; `apps/admin/src/i18n/sections.ts`; `packages/shared/src/types/index.ts`; `packages/shared/src/utils/index.ts`; `F/_shared/notify-catalog.ts`; `F/notify-worker/index.ts`; `packages/shared/src/i18n/notify-catalog-edge.test.ts`; `apps/admin/src/components/sidebar.tsx`; `apps/admin/messages/*/shell.json`; `W/account/page.tsx`; `W/account/_components/account-view.tsx`; `apps/web/messages/*/account.json`; `apps/web/messages/*/orders.json`; `apps/admin/messages/*/orders.json`; `A/branch/_components/branch-settings.tsx`; `A/branch/page.tsx` |
| **LANE** (steps: LANE-CM a, LANE-CM b = v12.4; LANE-CO = v12.5; LANE-CR = v12.6) | `F/place-order/index.ts`; `F/place-order/CHANGELOG.md`; the place-order test files; `F/_shared/order-pricing.ts`; `order-pricing.cases.ts`; `order-pricing.test.ts`; `packages/database/src/queries/orders.ts` (`getOrderByNumber`: LANE-CO adds `corporate_amount`, LANE-CR adds the deliveries courier columns); `F/stripe-create-payment-intent/index.ts` (LANE-CO) |
| **CK** (steps: CK-1 meal credit, CK-2 company bill, CK-3 courier quote) | `W/checkout/page.tsx`; `W/checkout/_components/checkout-view.tsx`; `apps/web/messages/*/checkout.json`; `W/orders/[orderNumber]/_components/order-tracking.tsx` |
| **CM1** | `supabase/migrations/20261223100000_customer_map.sql`; `supabase/tests/customer_map_dry_run.sql`; `A/customer-map/_lib/hex.ts`; `hex.test.ts` |
| **CM2** | `A/customer-map/page.tsx`; `_components/customer-map-view.tsx`; `zone-panel.tsx`; `apps/admin/messages/*/customerMap.json`; `apps/admin/src/lib/capabilities.ts`; `F/export-csv/index.ts` |
| **IA1** | `supabase/migrations/20261223140000_ai_analyst.sql`; `supabase/tests/ai_analyst_dry_run.sql` |
| **IA2** | `F/insights-report/index.ts`; `report-logic.ts`; `index.test.ts`; `apps/admin/src/lib/insights-report-edge.test.ts`; `F/_shared/notify-catalog-insights.ts`; `packages/shared/src/i18n/notify-catalog-insights-edge.test.ts` |
| **IA3** | `A/insights/page.tsx`; `_components/insights-view.tsx`; `action-card.tsx`; `_lib/insight-text.ts`; `insight-text.test.ts`; `apps/admin/src/app/platform/reports/page.tsx`; `_components/ai-costs.tsx`; `apps/admin/messages/*/insights.json` |
| **CT1** | `supabase/migrations/20261223120000_catering.sql`; `supabase/tests/catering.sql` |
| **CT2** (step 1, wave 4; step 2, wave 5: `bill_to` in `accept`) | `F/_shared/catering-math.ts`; `catering-math.cases.ts`; `catering-math.test.ts`; `F/catering/index.ts`; `logic.ts`; `catering.test.ts`; `F/_shared/notify-catalog-catering.ts`; `packages/shared/src/i18n/notify-catalog-catering-edge.test.ts`; `packages/shared/src/utils/catering.ts`; `catering.test.ts`; `catering-edge.test.ts` |
| **CT3** (step 1; step 2: "Bill to company" on the quote view) | `W/catering/**` (`page.tsx`, `[quoteId]/page.tsx`, `_components/catering-view.tsx`, `catering-quote-view.tsx`); `W/account/catering/page.tsx`; `W/page.tsx`; `W/_components/menu-view.tsx`; `menu-item-sheet.tsx`; `packages/database/src/queries/menu.ts`; `apps/web/messages/*/catering.json`; `menu.json` |
| **CT4** | `A/catering/**` (board, editor, `event-sheet.ts` and its test); `A/branch/_components/catering-card.tsx`; `meal-plans-card.tsx`; `A/menu/_components/catering-item-fields.tsx`; `category-manager.tsx`; `menu-manager.tsx`; `item-modifier-editor.tsx`; `A/menu/modifiers/_components/modifiers-manager.tsx`; `apps/admin/messages/*/catering.json`; `menuExtras.json` |
| **MP1** | `supabase/migrations/20261223130000_meal_plans.sql`; `supabase/tests/meal_plans.sql` |
| **MP2** (step 1; step 2: `bill_to` in `buy`) | `F/_shared/meal-plan-math.ts`; `meal-plan-math.cases.ts`; `meal-plan-math.test.ts`; `F/meal-plans/index.ts`; `logic.ts`; `meal-plans.test.ts`; `F/_shared/notify-catalog-meal-plans.ts`; `packages/shared/src/i18n/notify-catalog-meal-plans-edge.test.ts`; `packages/shared/src/utils/meal-plan.ts` (also the web `mealCreditOf`); `meal-plan-edge.test.ts`; `F/_shared/payment-policy.ts`; `packages/shared/src/utils/payment-policy-edge.test.ts`; `F/payments-worker/index.ts` (the key call) |
| **MP3** (step 1; step 2: "Bill to company" on the buy page) | `W/meal-plans/**`; `W/account/meal-plans/**`; `apps/web/messages/*/mealPlans.json` |
| **MP4** | `A/meal-plans/**`; `apps/admin/messages/*/mealPlans.json` |
| **RC** | `packages/ui/src/printer/escpos.ts`; `html-fallback.ts`; `A/orders/_components/receipt-input.ts`; `order-receipt-sheet.tsx`; `W/orders/[orderNumber]/receipt/page.tsx`; `receipt/_components/customer-receipt.tsx` |
| **CO1** | `supabase/migrations/20261224100000_corporate.sql`; `supabase/tests/corporate.sql` |
| **CO2** | `F/_shared/corporate-math.ts`; `corporate-math.cases.ts`; `corporate-math.test.ts`; `packages/shared/src/utils/corporate.ts`; `corporate-edge.test.ts`; `F/corporate/index.ts`; `corporate.test.ts`; `F/_shared/notify-catalog-corporate.ts`; `packages/shared/src/i18n/notify-catalog-corporate-edge.test.ts` |
| **CO3** | `W/checkout/_components/company-bill-card.tsx` and its test; `W/account/company/page.tsx`; `_components/company-view.tsx`; `company-people.tsx`; `company-statement.tsx`; `W/invoice/[token]/page.tsx`; `_components/invoice-document.tsx`; `invoice-pay-button.tsx`; `packages/database/src/queries/corporate.ts`; `packages/database/src/queries/index.ts` (1 line); `apps/web/messages/*/corporate.json` |
| **CO4** | `A/corporate/page.tsx`; `_components/corporate-view.tsx`; `company-form.tsx`; `invoices-table.tsx`; `corporate-report.tsx`; `A/corporate/[accountId]/page.tsx`; `_components/company-detail.tsx`; `office-form.tsx`; `record-payment-dialog.tsx`; `A/orders/_components/order-labels.ts`; `apps/admin/messages/*/corporate.json` |
| **CO5** | `supabase/migrations/20261224120000_corporate_links.sql`; `supabase/tests/corporate_links.sql`; `F/group-orders/group-rules.ts`; `group-rules.test.ts`; `W/group/new/page.tsx`; `W/group/new/_components/*`; `W/g/[token]/_components/*`; `W/group/[groupId]/_components/*` |
| **CR0** | `supabase/migrations/20261224110000_couriers.sql`; `supabase/tests/couriers.sql` |
| **CR1** | `F/_shared/courier-core.ts`; `courier-core.test.ts`; `webhook-verify.ts`; `webhook-verify.test.ts` |
| **CR2** | `F/_shared/courier-adapters.ts`; `courier-stub.ts`; `courier-adapters.test.ts`; `notify-catalog-couriers.ts`; `F/courier-quote/index.ts`; `F/courier-action/index.ts`; `F/courier-webhook/index.ts`; `F/courier-worker/index.ts` |
| **CR3** | `apps/web/src/lib/courier-quote.ts`; `W/orders/[orderNumber]/_components/courier-status-card.tsx` (new, rendered by CK-3); `packages/database/src/queries/tenant.ts` (`parseSettings`: `courierMode`); `apps/web/src/lib/tenant.ts` (cache key v6); `apps/web/messages/*/courier.json` |
| **CR4a** | `A/branch/_components/courier-card.tsx`; `courier-connect-sheet.tsx`; `courier-settings-model.ts`; `courier-settings-model.test.ts`; `apps/admin/messages/*/couriers.json` (every §5.1 key, board, kitchen and report keys included) |
| **CR4b** | `packages/database/src/queries/delivery.ts` (`LIVE_DELIVERY_SELECT`, `LiveDelivery`); `A/deliveries/_components/courier-actions.tsx`; `live-ops-view.tsx`; `live-ops-model.ts`; `live-ops-model.test.ts`; `A/deliveries/page.tsx`; `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-model.ts`; `kitchen-model.test.ts`; `kitchen-view.tsx`; `A/reports/_components/section-couriers.tsx`; `report-queries.ts`; `reports-view.tsx`; `A/reports/page.tsx` |
| **POS0** | `supabase/migrations/20261224130000_pos_integration.sql`; `supabase/tests/pos_integration.sql` |
| **POS1** | `F/_shared/pos-core.ts`; `pos-core.test.ts` |
| **POS2** | `F/_shared/pos-square.ts`; `pos-stub.ts`; `pos-square.test.ts`; `notify-catalog-pos.ts`; `F/pos-connect/index.ts`; `F/pos-webhook/index.ts`; `F/integration-sync/index.ts` (rewrite) |
| **POS3** | `A/pos/page.tsx`; `_components/pos-view.tsx`; `pos-model.ts`; `pos-model.test.ts`; `apps/admin/messages/*/pos.json`; `A/menu/import/_components/ai-import-review.tsx`; `ai-import-model.ts`; `ai-import-model.test.ts` (couriers §4.3 items 4-5); `packages/shared/src/utils/platform-settings.ts` and its test; `apps/admin/src/app/platform/settings/_components/platform-settings-view.tsx`; `apps/admin/messages/*/platformBilling.json` |
| **Z** (orchestrator: Z4 closes wave 4, Z5 wave 5) | `packages/database/src/types.ts` |

**No wave 4-5 slice edits:**

- middleware (web or admin);
- `F/_shared/entitlements.ts` and `packages/shared/src/utils/entitlements.ts` (`entitlements.ts` is deployed with
  the new functions, not edited);
- `F/_shared/stripe-payments.ts`, `stripe-stub.ts`, `money-split.ts`;
- `F/stripe-refund`, `F/pay-link`, `F/stripe-connect-webhook`, the pay page;
- `packages/shared/src/utils/money.ts`, `group-money.ts`, `modifiers.ts`;
- G6's production page and `print-html.ts`;
- `sidebar-capabilities.test.ts`, `sections.test.ts` (they must stay green);
- any wave 0-3 migration.

### 18.4 Batches

```
Wave 4 (GATE-4)
  4-0  R4-1                                     alone
  4-A  CM1 · CT1 · IA1 · LANE-CM a              orchestrator: dry runs CM1, CT1; applies with the owner's go
  4-B  IA2 · CM2 · CT2 · MP2
  4-C  MP1 · CT4 · IA3 · R4-2, then CT3         orchestrator: MP1 dry run + apply; notify-worker after R4-2;
                                                IA1 dry run + apply; IA3 merges after that
  4-D  LANE-CM b · MP3 · MP4 · RC
  4-E  CK-1 · R4-3                              then Z4
Wave 5 (GATE-5)
  5-0  R5-1                                     alone
  5-A  CO1 · CO2 · CR0 · CR1                    orchestrator: dry runs CO1, CR0; apply CO1, then CR0
  5-B  R5-2, then CO3 · CO4 · LANE-CO · CR2
  5-C  CO5 · CK-2 · POS0 · POS1                 orchestrator: dry runs CO5, POS0; apply CO5, then POS0
  5-D  LANE-CR · POS2 · CT2 step 2, then MP2 step 2 · CT3 step 2, then MP3 step 2
  5-E  CR3 · CR4a, then CR4b · POS3
  5-F  CK-3 · R5-3                              then Z5
```

### 18.5 Wait conditions

| Slice | Builds | Starts when | Merges / deploys when |
|---|---|---|---|
| R4-1 | §18.2 | GATE-4 | at once |
| CM1 | insights §7 | R4-1 merged | dry run after wave 0 is live; apply with the owner's go |
| CT1 | §5 | R4-1 merged | dry run after G and MC are live; apply with the owner's go |
| IA1 | insights §2, §3 | R4-1 merged | dry run just before its apply. Apply after MP1 is applied and `notify-worker` is redeployed with R4-2 |
| LANE-CM a | §3.3 functions + cases | GATE-4 (LANE-GP merged) | at once (pure; nothing calls the new functions yet) |
| IA2 | insights §4, §5 | IA1 merged (names) | merges at once; deploy `insights-report` (`--no-verify-jwt`) after IA1 is applied |
| CM2 | insights §8, §10.2 | CM1 merged | after CM1 is applied; then deploy `export-csv` |
| CT2 step 1 | §3.1, §7.1, §8 | LANE-CM a merged; CT1 merged (names) | merges at once; deploy `catering` after CT1 is applied |
| MP2 step 1 | §3.2, §7.2, §7.4, §8 | LANE-CM a merged; MP1 names from this spec | merges at once; deploy `meal-plans` after MP1 is applied; deploy `payments-worker` while no `refund_due` row is pending (§7.4) |
| MP1 | §6 | CT1 merged | dry run after CT1 is applied; apply with the owner's go |
| CT4 | §10.1-§10.4 | R4-1; CT1 and CT2 merged | after CT1 is applied |
| IA3 | insights §6, §10.1 | R4-1; IA1 and IA2 merged | after IA1 is applied |
| R4-2 | §18.2 | IA2, CT2, MP2 merged | at once; then the `notify-worker` redeploy |
| CT3 step 1 | §9 | R4-1, R4-2; CT2 merged | after CT1 is applied |
| LANE-CM b | §7.3 steps 1-5 | LANE-CM a; CT1 and MP1 merged | after CT1 and MP1 are applied; then deploy place-order v12.4 |
| MP3 step 1 | §9 (plan pages) | R4-1, R4-2; MP1 and MP2 merged | after MP1 is applied and `meal-plans` is deployed |
| MP4 | §10.5 | R4-1; MP1 merged | after MP1 is applied |
| RC | §9.2 receipt rows | R4-1 (keys); CT1 and MP1 merged | after CT1 and MP1 are applied |
| CK-1 | §9.2 checkout row (meal credit switch, server read) | MP1 and MP2 merged; R4-2 | after place-order v12.4 is live |
| R4-3 | §18.2 | IA3, CM2, CT3, CT4, MP3, MP4 merged | at once |
| Z4 | `types.ts` | every wave 4 migration applied, every slice merged | once |
| R5-1 | §18.2 | GATE-5 | at once |
| CO1 | corporate §3 | R5-1 merged | dry run, then apply with the owner's go |
| CO2 | corporate §5, §7, §10.1 | R5-1 merged | merges at once; deploy `corporate` after CO1 is applied |
| CR0 | couriers §2.3 | R5-1 merged | dry run, then apply after CO1 (version order) with the owner's go |
| CR1 | couriers §2.4-§2.7 pure core, `webhook-verify.ts` | R5-1 merged | at once |
| R5-2 | §18.2 | CO2 merged | at once; then the `notify-worker` redeploy |
| CO3 | corporate §11.3-§11.4, the bill card | R5-2 merged | after CO1 is applied |
| CO4 | corporate §12 | CO2 merged | after CO1 is applied |
| LANE-CO | corporate §8 | CO2 merged; LANE-CM b live | after CO1 is applied and `corporate` is deployed; then deploy place-order v12.5 and `stripe-create-payment-intent` |
| CR2 | couriers §2.5-§2.10 edge functions | CR0 and CR1 merged | merges at once; deploy the four functions after CR0 is applied |
| CO5 | corporate §4, §9 (group pages) | CO1 applied; LANE-CO live | dry run after CR0 is applied; apply with the owner's go; then deploy `group-orders` |
| CK-2 | corporate §11.1-§11.2 checkout and tracking | CO3 merged; LANE-CO live | at once |
| POS0 | couriers §4.2 | CR0 applied | dry run, then apply after CO5 (version order) with the owner's go |
| POS1 | couriers §4.4 | R5-1 merged | at once |
| LANE-CR | couriers §2.8 | CR0 applied; CR1 and LANE-CO merged | after `courier-quote` is deployed; then deploy place-order v12.6 |
| POS2 | couriers §4.5 | POS0 and POS1 merged; CR1 merged | merges at once; deploy after POS0 is applied |
| CT2 step 2, MP2 step 2 | corporate §4.2, §4.3 edge deltas | CO5 merged | after CO5 is applied; then deploy `catering` and `meal-plans` |
| CT3 step 2, MP3 step 2 | corporate §9 rows | CO3 merged; CT2 step 2 and MP2 step 2 merged | after those edges deploy |
| CR3 | couriers §3.5-§3.6 parts, tenant parse | R5-1; CR2 merged | after CR0 is applied |
| CR4a | couriers §3.1 | R5-1; CR2 merged | after CR0 is applied |
| CR4b | couriers §3.2-§3.4 | CR4a merged (keys); CR0 applied | at once |
| POS3 | couriers §4.3 items 4-5, §4.6 UI, flags | R5-1; POS0 and POS1 merged | after POS0 is applied |
| CK-3 | couriers §3.5-§3.6 in checkout and tracking | CR3 merged | after place-order v12.6 and `courier-quote` are live |
| R5-3 | §18.2 | CO3, CO4, CR2, CR4a, POS2, POS3 merged | at once; then the `notify-worker` redeploy |
| Z5 | `types.ts`; drop the wave 5 `as never` casts | every wave 5 migration applied, every slice merged | once |

### 18.6 Live order (orchestrator)

Dry runs are one at a time, once each, and each is followed by the owner's go. Every apply checks the size first.

**Wave 4**

1. Apply `20261223100000_customer_map`. Deploy `export-csv` once CM2 merges.
2. Apply `20261223120000_catering`. Deploy `catering` (`--no-verify-jwt`).
3. Deploy `notify-worker` after R4-2. It carries every new catalog file and `eventTimeVars`.
4. Apply `20261223130000_meal_plans`. Deploy:
   - `meal-plans` (`--no-verify-jwt`);
   - `payments-worker` with the key fix, after a read-only check that no `payments.refund_due` is set.
5. Deploy place-order v12.4 (LANE-CM b).
6. Apply `20261223140000_ai_analyst`; its tick starts. Deploy `insights-report` (`--no-verify-jwt`) together with
   `_shared/entitlements.ts`. The tick finds it through `notify_worker_url`, which live already has; no service key is
   stored. Within 5 minutes the demo branch has its reports.
7. Web and admin go out with the merges of CT3, CT4, IA3, MP3, MP4, RC, CK-1 and R4-3.
8. Z4. Then the owner steps: catering §16.2 and insights §14.

**Wave 5**

9. Apply `20261224100000_corporate`. Then:
   1. deploy `corporate` (`--no-verify-jwt`);
   2. deploy `notify-worker` (R5-2);
   3. deploy place-order v12.5 and `stripe-create-payment-intent` (LANE-CO).
10. Apply `20261224110000_couriers`. Deploy:
    - `courier-quote`;
    - `courier-action`;
    - `courier-webhook` (`verify_jwt=false`);
    - `courier-worker`.
11. Apply `20261224120000_corporate_links`. Then deploy:
    - `group-orders`;
    - `catering` (CT2 step 2);
    - `meal-plans` (MP2 step 2).
12. Apply `20261224130000_pos_integration`. Deploy:
    - `pos-connect` (`verify_jwt=false`);
    - `pos-webhook` (`verify_jwt=false`);
    - `integration-sync`.
13. Deploy place-order v12.6 (LANE-CR).
14. Web and admin go out with the merges of CO3, CO4, CK-2, CT3 and MP3 step 2, CR3, CR4a, CR4b, POS3, CK-3 and R5-3.
    Then deploy `notify-worker` again (couriers and POS catalogs).
15. Z5. Then the owner steps: corporate §18 and couriers §11.

### 18.7 สิ่งที่เจ้าของต้องทำ ตามลำดับ (ภาษาไทย)

1. อนุมัติ migration ทีละตัวตามลำดับนี้ หลังทีมรายงานผล dry run (ทดสอบแบบย้อนกลับครั้งเดียว ไม่เหลือข้อมูล):
   - wave 4: `customer_map` → `catering` → `meal_plans` → `ai_analyst`
   - wave 5: `corporate` → `couriers` → `corporate_links` → `pos_integration`
2. ฐานข้อมูลตอนนี้ประมาณ 40 MB (ล้างแล้วเมื่อ 2026-12-16) ทีมจะเช็กขนาดก่อนรันทุกครั้ง ไม่ต้องทำอะไรเพิ่ม
3. ฟีเจอร์ใหม่ทั้งหมดเปิดได้เฉพาะร้านเดโม 3333 เปิดสวิตช์ตามขั้นตอนของแต่ละสเปก:
   - จัดเลี้ยงและแพ็กเกจมื้ออาหาร: §16.2 ของไฟล์นี้
   - ผู้ช่วยวิเคราะห์ AI และแผนที่ลูกค้า: insights §14
   - บัญชีบริษัท: corporate §18
   - ไรเดอร์ภายนอกและ POS: couriers §11
4. อย่าให้สิทธิ์ฟีเจอร์เงินกับร้านจริงจนกว่าจะพร้อม: `catering`, `saved_cards`, `corporate`, `courier_delivery`
5. ข้อความกฎหมายทุกจุดยังเป็นฉบับร่าง [DRAFT] ต้องแทนที่ด้วยข้อความจริงก่อนเปิดให้ร้านจริง

### 18.8 Cross-spec risks found by the check

1. **Brevo:** the insights cap (150 emails a day) is half of the shared budget of about 300 a day. For the demo
   alone this is fine. Lower it, or share one cap across features, before real stores get `ai_analyst`.
2. **Four writers of order rows:** place-order (v12.4-v12.6) and `insert_order_from_lines` (CT1, re-created by CO5).
   Every lane step's CHANGELOG line repeats "also update `insert_order_from_lines`".
3. **Cron rows:** the 30-second `courier-tick` adds about 2,900 `cron.job_run_details` rows a day. The nightly
   `purge-cron-and-net-logs` removes them.
