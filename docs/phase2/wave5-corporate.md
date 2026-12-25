# Wave 5: Corporate accounts (A9)

2026-12-16 · Spec for the wave 5 agents. Builds on `wave0-foundation.md` (F), `wave2-money-core.md` (MC),
`wave2-group-ordering.md` (G) and `wave4-catering-meal-plans.md` (CT / MP). Those teams own their files; this spec
names the few lines it needs in them. Wave 5 starts after waves 0-4 are merged and live. The cross-check
(2026-12-16) assigned the versions (`20261224100000_corporate`, `20261224120000_corporate_links`), the lane slot
(v12.5) and one owner per file: `wave4-catering-meal-plans.md` §18 wins over this spec where they differ.

The reader needs nothing else: every table, column and function this spec uses was checked against
`packages/database/src/types.ts`, the code and the specs above (§1).

---

## 0. Scope and decisions

### 0.1 What this wave builds

A restaurant opens a **company account** for a business customer. The company has **departments**, **people**
(employees, Organizers, account managers) and **offices** (each with its own drop point and delivery times). An
employee signed in at the storefront can **bill an order to the company** up to a **daily allowance**; the department
has a **monthly budget**; the employee pays any excess by card. Group orders, catering and meal plans can be billed to
the company too. The company **pays later by invoice**: FavorNoms issues the invoices (Q12), one per branch per period,
numbered, printable in the browser, payable by card through the money core's pay links or recorded by staff as check
or transfer. A **credit limit** caps what is owed; an overdue invoice puts ordering on hold automatically. The company
sees its orders, invoices and spend in a **portal**; the restaurant sees totals per company across its branches.

### 0.2 Owner decisions applied

| Source | Decision | Effect here |
|---|---|---|
| Q1 = ค, Q5 = ข | No new paid service; everything inside the $49 plan | No PDF service (browser print), no SMS, Brevo free email only. Tables are tiny (one row per order, one per invoice). |
| Q2 ★ | New features off for every restaurant except demo 3333 | Key `corporate` (F registry, granted to 3333 by `20261217100100_phase2_demo_feature_grants.sql`) + branch switch `corporate_enabled` |
| Q12 ★ก | FavorNoms issues the invoices; pay link into the restaurant's own Stripe account by card (or ACH if the restaurant enables it); the restaurant can record check or transfer; net 15 by default; credit limit per company set by the restaurant; overdue blocks ordering automatically; the restaurant bears bad debt; no extra fee | §2-§7. One invoice per branch (each branch is its own Stripe account). No card service fee on corporate orders. Write-off status for bad debt. ACH: skipped in v1 with an upgrade path (§19.2). |
| Q14 = ข | Brevo free (~300 a day, shared), no SMS | Email only to the company (five templates); every page shows its state without email; invite links can be copied (§10, §11) |
| Q20 | No lawyer yet; invoices and credit lines off for real stores until the owner switches them on | The `corporate` key is granted only by the platform owner (D16). Invoice terms text is a marked `[DRAFT]` key the owner replaces. |
| Q21 ★ | Corporate accounts are a merchant opt-in | The branch switch sits on the new Companies page (§12.1) |
| Defaults list | "Company budget and group budget overlap: the lower one applies; the employee pays the excess by card" | Individual orders: excess by card (D3). Groups: per-person cap ≤ department allowance, picks above the cap are refused by G's existing `over_budget` (D4). |
| Defaults list | "Documents printed by staff are in the printer's language; documents sent to a customer or company are in the recipient's language" | Invoice page and emails in the account's `language`; staff print with `?lang=<their locale>` (D13) |
| Defaults list | "Meal plan delivery: several people in one office = one drop point" | Offices carry `drop_point`; the existing driver dispatch and G's pack lists per drop point serve them; no new merge logic |
| Speed rules | No new browser round trip on menu, item sheet, checkout, kitchen, till; `FUNCTION_REGION_QUERY` on edge calls; no `getUser()` in middleware; one RPC per heavy screen; Realtime only where needed | Checkout: one extra read inside the server page's existing `Promise.all`, only when the feature is on. place-order: the context read joins its first parallel batch. No Realtime. |

### 0.3 Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Accounts belong to the restaurant**, not a branch. Usable at a branch when `private.branch_feature_on(branch,'corporate')` (key + `corporate_enabled`). Restaurant-level checks use `private.restaurant_has_feature(restaurant,'corporate')`. | Companies order from several branches; the switch stays per branch (F pattern) |
| D2 | **One invoice per (account, branch, period).** | Q12: money goes into the restaurant's Stripe account, and every branch is its own connected account (`branch_payment_accounts` is per branch) |
| D3 | **Individual order split:** company share = min(total, allowance left that day, department left that month, credit left); the employee pays the rest **by card only** (owner default). When the card part would be 1-49 cents, the company share drops so the card part is 50 cents (Stripe minimum). Corporate orders carry **no card service fee** (Q12 "no extra fee"; the restaurant absorbs the card fee on the excess). | Owner defaults; card-only removes counter-cash and QR-transfer amount cases |
| D4 | **Group under a company:** the company is the Host and pays the whole group order. The Organizer must be an Organizer or account manager of the company; `budget_per_person` is required and may not exceed the department's daily allowance; G's existing `over_budget` refusal keeps each person within it. `shortcut: picks above the cap are refused instead of charged to the person's card, upgrade when group card holds (MC §19) are live and a company asks`. | "The lower budget applies" with no dependency on wave 3 card holds |
| D5 | **Catering and meal plans** are billed in full to the company; only Organizers and account managers may do it. No deposit, no auto-renew for company plans. | A team event is a company decision; invoices replace deposits |
| D6 | **Credit:** open balance = unpaid part of open/overdue invoices + uninvoiced charges. A charge that would pass the credit limit is refused at order time. An invoice past due + `grace_days` puts the account **on hold** (`blocked_reason = 'overdue'`) until it is paid; staff can lift a hold for 1-30 days (audit-logged). | Q12 + analysis defaults (grace 0) |
| D7 | **Invoice numbers** `CI-000001`, one counter per restaurant, taken inside the issuing transaction (no gaps), never reset; a void invoice keeps its number. Mirrors `issue_tax_invoice`'s counter upsert; does not reuse `tax_invoice_sequence`. | A restaurant-wide sequence reads well on statements across branches |
| D8 | **Invoice = an HTML page** `/r/[restaurant]/[branch]/invoice/[token]` printed with `window.print()` ("Save as PDF" in the print dialog). The view token is stored **raw** (64 hex) so reminders can repeat the link; staff can rotate it. | Q1 (no PDF service). Hashing would make every reminder break the earlier email's link; the token only reveals what staff and the company already see and lets someone pay the bill. |
| D9 | **Card payment through MC.** The invoice page's **Pay by card** asks the `corporate` edge function, which creates (or reuses) a one-installment schedule (subject `corporate_invoice`, feature `corporate`, `collect 'link'`) and a pay link on demand. A trigger on the installment turning `paid` records the payment on the invoice. Check, transfer and cash are recorded by staff. | One card path for the whole product; no Stripe code here |
| D10 | Every new table: RLS on, no policies, no grants to `anon`/`authenticated`; all access through `security definer` RPCs (MC §7 E, CT D7). One RPC per screen; management actions return the refreshed screen (G's `manage_group_order` pattern). | One access rule; one round trip per action |
| D11 | **Daily tick in TypeScript.** pg_cron calls `private.corporate_tick()` once a day; it posts to the `corporate` edge function only when something could be due. The edge reads one context RPC, runs the pure `planTick`, and writes through two service RPCs. | All date and money rules live in one tested pure module |
| D12 | **Email only, to two new recipient types** `corporate_member` (invites) and `corporate_account` (billing email). The notify-worker reads the address from those rows, never from variables (F rule). | Companies have no device for push; Q14 |
| D13 | Invoice page and company emails in `corporate_accounts.language`; staff opening an invoice from the admin add `?lang=<staff locale>`. | Defaults list |
| D14 | **Offices and drop times are set by restaurant staff** (served by the branch that creates them). Account managers see them and ask for changes. | Drop times are the restaurant's delivery promise and capacity |
| D15 | **Invoice method on payments.** The company's share of an order is one `payments` row, `method 'invoice'`, `status 'completed'`, so order screens say how the order was paid. `payment_plan` stays null for individual corporate orders: the existing `private.order_payment_outstanding` rule only looks at transfer and Stripe card rows, so it already ignores the invoice row. The money spec's note "Corporate: adds 'invoice' to orders_payment_plan_check" is therefore **not needed**. | Smallest change that keeps every existing payment rule correct |
| D16 | **Gating.** Everything needs `private.branch_feature_on(branch,'corporate')`. The `corporate` key is granted only by the platform owner (`platform_set_feature_override`); 3333 has it. Turning it on for a real store is the owner's money switch (Q20). | Q2, Q20 |
| D17 | **Invites:** a member row with a hashed token (`private.group_token_hash`, G), 14 days, sent by email and shown once for copying. Accepting needs a signed-in user; the member row then carries `user_id`. | Q13 keeps sign-in; Q14 copy fallback |
| D18 | **Charges ledger.** `corporate_charges` is the one source for allowance used, department spend, credit used and invoice lines. Cancelling a billed order voids its charge, or adds a negative adjustment when the charge is already invoiced. | One table answers every budget question in SQL |

### 0.4 Proposed GLOSSARY additions (for the domain owner; this spec does not edit `GLOSSARY.md`)

| Term | Meaning | Avoid |
|---|---|---|
| Company | A business customer of one restaurant (`corporate_accounts`) | client, corporate (as a noun) |
| Department | A part of a Company with its own allowance and monthly budget | team, cost centre |
| Account manager | The Company's person who manages its people, departments and invoices | admin, owner (those are restaurant roles) |
| Organizer | Unchanged (G): a person who runs a Group Order; in a Company, a member allowed to bill groups, catering and plans | |
| Office | A Company delivery place with a drop point and drop times | location, site |
| Allowance | What the Company pays per person per day on individual orders | stipend, budget (budget = department, per month) |
| Invoice | FavorNoms' bill to a Company for one branch and one period | bill, statement |
| Statement | All of a Company's invoices and payments across branches, with aging | |
| Credit limit | The most a Company may owe at once | |
| On hold | A Company that may not bill new orders (overdue or set by staff) | blocked (code only) |

---

## 1. Facts checked

| Fact | Source |
|---|---|
| `orders` has no corporate columns today; columns include `awaiting_payment, branch_id, channel, customer_id, delivery_address, scheduled_for, held, service_fee, status, tip_amount, total, order_number, source` | `types.ts` orders Row (line ~3540) |
| `payments` Row: `amount, branch_id, confirmed_at, confirmed_by, created_at, gateway, gateway_charge_id, gateway_metadata, id, method (text), order_id, paid_at, proof_image_url, status (payment_status enum: pending, completed, failed, refunded, voided)`. MC adds `installment_id`, nullable `order_id`, `payments_owner_present` | `types.ts` 3754; MC §5 B |
| `payments.method` is limited by `payments_method_check` (defined before the migrations folder starts; read the live definition) | `20260827193700_qr_transfer_payment_proofs.sql` comment |
| `private.sync_order_awaiting_payment` and `public.tg_block_unpaid_transfer_progress` only look at `method = 'transfer'` and `method = 'card' and gateway = 'stripe'` rows | `20260925100000_stripe_connect_payments.sql` |
| `private.tg_payments_stripe_server_only`: online card rows only from service role (`auth.uid() is null`) | same file |
| place-order: `payment_method` card/cash/transfer; `cardServiceFeeOf(...)`; order insert sets `awaiting_payment` at insert; `reserve_order_credits` failure deletes the order before items; item failure releases credits and deletes the order; payments row inserted at the end with `amount: total`; a failed card payment insert cancels the order and answers 500; `delivery_address` accepts `{line1, line2, city, state, postal_code, notes, lat, lng, dropoff_pref, dropoff_other, gate_code, room}` | `supabase/functions/place-order/index.ts` 121, 256, 1035, 1260-1486 |
| `stripe-create-payment-intent` `handleCreate` refuses `payment_mismatch` when `toCents(payment.amount) !== toCents(order.total)` | `stripe-create-payment-intent/index.ts` ~363 |
| `getOrderByNumber` selects `total` and `payments(id, method, status, proof_image_url, gateway_metadata)`; order tracking passes `Number(order.total)` to `OrderCardPayment` (`total` = what "refunded in full" is measured against) | `packages/database/src/queries/orders.ts` 150; `order-tracking.tsx` ~601; `apps/web/src/lib/card-payment.ts` 275 |
| Admin payment method words: `PAYMENT_METHODS = ['cash','card','transfer']`, unknown values are humanized | `apps/admin/src/app/b/[branchId]/orders/_components/order-labels.ts` |
| Payments report grid is fixed to `card, cash, transfer` (an `invoice` row is left out, which is right: it is not money received) | `20260925110000_payments_report_refunds.sql` 92 |
| Capabilities: owner all; admin all but `billing.manage`, `hq.view`; manager has `payments.view`, `payments.decide`, `orders.refund`, `reports.view`; cashier `payments.view`, `customers.view`. `private.staff_has_capability(branch, cap)`; admin `getBranchAccess(branchId, next)` returns `branch {id, restaurant_id, name, timezone, settings, address}` and `can(cap)` | `20260827202518_role_capabilities_matrix.sql`; `apps/admin/src/lib/capabilities.ts` |
| Sidebar entries: one line each `{ href: \`${base}/x\`, label: t('nav.x'), icon, feature?, capability }`, labels in `shell`; `sidebar-capabilities.test.ts` parses those lines | `apps/admin/src/components/sidebar.tsx` |
| Back-office client namespaces must be listed in `BACKOFFICE_NAMESPACES` | `apps/admin/src/i18n/sections.ts` |
| `patch_branch_settings` writes a branch settings key (needs `branch.settings`) | `20261212170000_pickup_hours.sql` comments |
| Checkout server page: `resolveTenant`, `resolveStorefrontStatus` (React `cache()`d), one `Promise.all` of the tax rate and `resolveScheduleDelivery` | `checkout/page.tsx` |
| Account page passes `base, brandName, branchId` to `AccountView` | `account/page.tsx` |
| Storefront links: `/r/<public_slug>` or `/r/<restaurant>/<branch>`; the notify-worker derives `storefront_path`, `storefront_name` from the row's `branch_id` and drops them from enqueued variables | `packages/database/src/storefront-path.ts`; `notify-worker/index.ts` 918-960 |
| `AddressAutofillInput` from `@favornoms/maps` (used by the counter's delivery form) | `packages/maps/src/address-autofill.tsx`; `counter-delivery.tsx` |
| Printable storefront page pattern: `print:` classes in `customer-receipt.tsx` | `orders/[orderNumber]/receipt/_components/customer-receipt.tsx` |
| Numbering pattern: `tax_invoice_sequence(branch_id, next_value, prefix)` upsert + `update ... returning next_value - 1` | `issue_tax_invoice` in `20260922120000_order_lines_menu_order.sql` |
| F: `private.branch_feature_on`, `private.restaurant_has_feature`, `storefront_status(...).features`, `hasFeature`, `branchFeatureOn`, `LockedFeature`, `getEntitlementsForBranch`, `edgeHasFeature`, `edgeBranchSwitchOn`, `featureNotEntitledBody`; notify catalog `CATALOG`, `CtaKey`, per-area `notify-catalog-<area>.ts`; reserved keys `corporate_invite`, `corporate_invoice_ready`; `formatMoney`; rule F10 (no `types.ts` edits until Z) | `wave0-foundation.md` |
| MC: `payment_schedules` (subject `corporate_invoice`, feature `corporate`, `order_id` nullable, `subject_id`), `payment_installments` (kind `charge`, collect `link`, statuses), `pay_links`, `payments_create_schedule(p_schedule, p_installments)` (amount ≥ 0.50, `branch_feature_on(branch, feature)`), `createPayLink`, `INSTALLMENT_LINK_TTL_MS` 72 h, worker leaves `link_sent` rows alone and fails them when their link expires, pay page `/r/[restaurant]/[branch]/pay/[token]`, `PAYMENTS_STRIPE_STUB=1` | `wave2-money-core.md` §5, §6.4, §7.4, §8 |
| G: `private.group_new_token()`, `private.group_token_hash(p)`, `private.queue_group_note(template, branch, type, recipient, channel, vars)`, outbox recipient type `group_participant` added by dropping and re-adding the CHECK; `create_group_order`, `claim_group_round_submit`, `group-rules.ts placeOrderBody`, `save_group_lines` `over_budget`; cron-to-edge kick derived from `notify_worker_url` | `wave2-group-ordering.md` §4.3-§4.8, §7 |
| CT/MP: `catering_accept(p_quote_id, p_user, p_tip, p_head, p_lines, p_schedule, p_installments)` with `cash_payment = installments empty`; catering edge `accept`; meal-plans edge `buy`; `meal_plans_on_installment_paid` trigger; place-order v12.4 is LANE-CM | `wave4-catering-meal-plans.md` §5, §7, §8 |
| `check_rate_limit(key, max, window_s)` | used by G §4.4 |

---

## 2. Data model

All money columns `numeric(10,2)`; all ids `uuid default gen_random_uuid()`; `created_at timestamptz not null default
now()`. Dates that are "a day" are `date` in the branch's timezone.

### 2.1 `corporate_accounts`

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `restaurant_id` | uuid not null → `restaurants` on delete cascade | |
| `name` | text not null | 1-80 chars trimmed; unique per restaurant on `lower(btrim(name))` |
| `legal_name` | text | ≤ 120 |
| `billing_email` | text not null | `~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'`, ≤ 254, stored lower-case |
| `billing_address` | text | ≤ 300 |
| `tax_id` | text | ≤ 40 |
| `language` | text not null default `'en'` | in (`en`,`es`,`vi`,`th`) |
| `credit_limit` | numeric(10,2) not null | 0-100000 |
| `net_terms_days` | smallint not null default 15 | 0-90 |
| `grace_days` | smallint not null default 0 | 0-60 |
| `cadence` | text not null default `'monthly'` | in (`monthly`,`weekly`) |
| `status` | text not null default `'active'` | in (`active`,`paused`,`closed`) |
| `blocked_reason` | text | null, `overdue` or `manual` |
| `unblocked_until` | timestamptz | the tick does not set `overdue` before this |
| `notes` | text | ≤ 1000, staff only |
| `created_by` | uuid → `auth.users` on delete set null | |
| `created_at`, `updated_at` | timestamptz | |

### 2.2 `corporate_departments`

`id`, `account_id` (→ accounts on delete cascade), `name` text not null (1-60, unique per account on lower), `daily_allowance`
numeric(10,2) null (0-1000; null = the company pays nothing on individual orders of this department), `monthly_budget`
numeric(10,2) null (≥ 0; null = no monthly cap), `is_default` boolean not null default false (one per account, partial
unique index), `archived_at` timestamptz, `created_at`.

### 2.3 `corporate_members`

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `account_id` | uuid not null → accounts on delete cascade | |
| `department_id` | uuid not null → departments on delete restrict | |
| `user_id` | uuid → `auth.users` on delete set null | set on accept |
| `email` | text not null | lower-case, same check as `billing_email` |
| `display_name` | text not null | 1-60 |
| `role` | text not null default `'employee'` | in (`employee`,`organizer`,`account_manager`) |
| `daily_allowance` | numeric(10,2) | null = the department's |
| `status` | text not null default `'invited'` | in (`invited`,`active`,`removed`) |
| `invite_token_hash` | text | `~ '^[0-9a-f]{64}$'`, null once accepted |
| `invite_expires_at` | timestamptz | |
| `invited_by` | uuid → auth.users on delete set null | |
| `joined_at`, `created_at`, `updated_at` | timestamptz | |

Indexes: unique `(account_id, lower(email)) where status <> 'removed'`; unique `(account_id, user_id) where status =
'active'`; `(user_id) where status = 'active'`; unique `(invite_token_hash) where invite_token_hash is not null`.

### 2.4 `corporate_offices`

`id`, `account_id` (→ accounts cascade), `branch_id` (→ branches cascade; the serving branch), `name` (1-60),
`address` jsonb not null (the `orders.delivery_address` shape: `line1` required, `line2, city, state, postal_code`,
numeric `lat`, `lng`), `drop_point` text (≤ 80), `drop_times` jsonb not null default `'{}'` (keys `'1'`..`'7'`, ISO
weekday, Monday = 1; each an array of up to 6 `'HH:MM'` strings; checked by `private.corporate_drop_times_valid`),
`is_active` boolean not null default true, `created_at`, `updated_at`.

### 2.5 `corporate_charges` (the ledger)

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `account_id` | uuid not null → accounts cascade | |
| `branch_id` | uuid not null → branches cascade | the invoice it lands on |
| `department_id` | uuid not null → departments restrict | |
| `member_id` | uuid → members on delete set null | the employee, or the Organizer for group/catering/plan |
| `kind` | text not null | in (`order`,`group`,`catering`,`meal_plan`,`adjustment`); only `order` counts against an allowance |
| `order_id` | uuid → `orders` on delete cascade | required for `order`, `group`, `catering`; one live charge per order (unique `(order_id) where kind <> 'adjustment'`) |
| `subscription_id` | uuid | meal plan; FK to `meal_plan_subscriptions` on delete set null added by migration 2 (§4) |
| `amount` | numeric(10,2) not null | `<> 0`; `> 0` unless `kind = 'adjustment'` |
| `service_date` | date not null | the order's local day (`coalesce(scheduled_for, now())` in the branch timezone) |
| `description` | text not null | 1-200 (`Order #A123`, `Catering: Board lunch`, staff text) |
| `member_name`, `office_name` | text | snapshots for invoice lines |
| `invoice_id` | uuid → invoices on delete set null | null = not invoiced yet |
| `voided_at` | timestamptz | only while `invoice_id is null` |
| `created_by` | uuid → auth.users on delete set null | staff adjustments |
| `created_at` | timestamptz | |

Indexes: `(account_id, service_date)`, `(member_id, service_date) where voided_at is null and kind = 'order'`,
`(department_id, service_date) where voided_at is null`, `(account_id, branch_id) where invoice_id is null and voided_at
is null`, `(invoice_id)`.

### 2.6 `corporate_invoices`, `corporate_invoice_payments`, `corporate_invoice_counters`

`corporate_invoices`:

| Column | Type | Rule |
|---|---|---|
| `id` | uuid pk | |
| `restaurant_id` | uuid not null → restaurants cascade | |
| `account_id` | uuid not null → accounts cascade | |
| `branch_id` | uuid not null → branches cascade | |
| `number` | text not null | `CI-` + 6+ digits; unique `(restaurant_id, number)` |
| `period_start`, `period_end` | date not null | `period_start <= period_end` |
| `issued_at` | timestamptz not null default now() | |
| `due_date` | date not null | |
| `total` | numeric(10,2) not null | `> 0` |
| `amount_paid` | numeric(10,2) not null default 0 | Σ live `corporate_invoice_payments` |
| `status` | text not null default `'open'` | in (`open`,`paid`,`overdue`,`void`,`written_off`) |
| `paid_at`, `voided_at`, `written_off_at` | timestamptz | |
| `close_reason` | text | ≤ 200, for void and write-off |
| `view_token` | text not null unique | `~ '^[0-9a-f]{64}$'` (D8) |
| `language` | text not null | snapshot of the account's |
| `bill_to` | jsonb not null | snapshot `{name, legal_name, billing_email, billing_address, tax_id}` |
| `reminders` | jsonb not null default `'[]'` | `[{kind, at}]`, kinds of §5.4 |
| `schedule_id` | uuid → `payment_schedules` on delete set null | the open card schedule, if any |
| `created_by` | uuid → auth.users on delete set null | null = the tick |

Indexes: `(account_id, status)`, `(branch_id, issued_at desc)`, `(status, due_date) where status in ('open','overdue')`.

`corporate_invoice_payments`: `id`, `invoice_id` (→ invoices cascade), `amount` numeric(10,2) `> 0`, `method` text in
(`card`,`check`,`transfer`,`cash`), `reference` text ≤ 80, `payment_id` uuid → `payments` on delete set null (card link
payments; unique where not null), `recorded_by` uuid → auth.users on delete set null, `created_at`, `voided_at`,
`void_reason` ≤ 200.

`corporate_invoice_counters`: `restaurant_id` uuid pk → restaurants cascade, `next_value` bigint not null default 1.

### 2.7 Changed tables

| Table | Change |
|---|---|
| `orders` | `corporate_account_id uuid references corporate_accounts(id) on delete set null`; `corporate_amount numeric(10,2) not null default 0 check (corporate_amount >= 0)`; partial index `(corporate_account_id, created_at desc) where corporate_account_id is not null` |
| `payments` | `payments_method_check` re-created with `'invoice'` added (D15) |
| `notifications_outbox` | recipient type CHECK re-created with `corporate_member`, `corporate_account` added (D12) |
| `group_orders` (migration 2) | `corporate_account_id uuid references corporate_accounts(id) on delete set null`, `corporate_department_id uuid references corporate_departments(id) on delete set null` |

Size: one charge and one payments row per corporate order, one invoice per company per branch per month. Demo 3333
stays well under 1 MB. Invoices, charges and payments are financial records and are never purged.

---

## 3. Migration 1: `supabase/migrations/20261224100000_corporate.sql` (slice CO1)

Needs MC (`20261221100000_money_core.sql`) and G (`20261219100000_group_orders_core.sql`, for `group_new_token`,
`group_token_hash`, `queue_group_note` and the `group_participant` recipient type) applied. One transaction.

### 3.1 Tables, columns, constraints

```sql
-- A. Tables (§2.1-§2.6), each followed by:
alter table public.corporate_accounts enable row level security;
revoke all on public.corporate_accounts from anon, authenticated;
-- ... the same two lines for corporate_departments, corporate_members, corporate_offices, corporate_charges,
--     corporate_invoices, corporate_invoice_payments, corporate_invoice_counters

-- B. orders
alter table public.orders
  add column if not exists corporate_account_id uuid references public.corporate_accounts(id) on delete set null,
  add column if not exists corporate_amount numeric(10,2) not null default 0 check (corporate_amount >= 0);
create index if not exists orders_corporate_account_idx on public.orders (corporate_account_id, created_at desc)
  where corporate_account_id is not null;

-- C. payments.method: the implementing agent reads the live list first (read-only):
--    select pg_get_constraintdef(oid) from pg_constraint where conname = 'payments_method_check';
--    and writes it back with 'invoice' added (keep every value MC or any later wave added).
alter table public.payments drop constraint payments_method_check;
alter table public.payments add constraint payments_method_check
  check (method in (/* live list */, 'invoice'));

-- D. Outbox recipient types: same drop/re-add as G §4.8; the live list (G added group_participant) plus two values.
alter table public.notifications_outbox drop constraint if exists notifications_outbox_recipient_type_check;
alter table public.notifications_outbox add constraint notifications_outbox_recipient_type_check
  check (recipient_type in (/* live list */, 'corporate_member', 'corporate_account'));
```

Check functions (immutable, plpgsql, never raise on bad input, return false):

- `private.corporate_drop_times_valid(p jsonb) returns boolean`: object; keys in `'1'..'7'`; each value an array of ≤ 6
  distinct strings matching `^([01][0-9]|2[0-3]):[0-5][0-9]$`.
- `private.corporate_address_valid(p jsonb) returns boolean`: object with non-empty `line1` (≤ 200), numeric `lat`
  (-90..90) and `lng` (-180..180).

### 3.2 Private helpers (security definer, `set search_path to 'public','pg_temp'`, revoked from public, anon, authenticated)

| Function | Returns | Body |
|---|---|---|
| `private.corporate_local_date(p_branch uuid, p_at timestamptz)` | date | `(p_at at time zone coalesce(b.timezone,'America/New_York'))::date` |
| `private.corporate_storefront_path(p_branch uuid)` | text | `'/r/' \|\| coalesce(b.public_slug, r.slug \|\| '/' \|\| b.slug)` |
| `private.corporate_usable(p_account uuid, p_branch uuid)` | text | null when usable, else the first of: `corporate_off` (account's restaurant ≠ branch's, or not `private.branch_feature_on(p_branch,'corporate')`), `account_closed`, `account_paused`, `account_blocked` (`blocked_reason is not null`) |
| `private.corporate_member_of(p_account uuid, p_user uuid)` | `corporate_members` | the `active` row or null |
| `private.corporate_allowance(p_member uuid)` | numeric | `coalesce(m.daily_allowance, d.daily_allowance, 0)` |
| `private.corporate_allowance_left(p_member uuid, p_day date)` | numeric | `greatest(0, allowance − Σ amount of live kind 'order' charges of the member on p_day)` |
| `private.corporate_dept_left(p_department uuid, p_day date)` | numeric \| null | null when `monthly_budget` is null; else `monthly_budget − Σ live charges of the department in p_day's month` (all kinds, adjustments included) |
| `private.corporate_open_balance(p_account uuid)` | numeric | Σ (`total − amount_paid`) over invoices `open`/`overdue` + Σ live uninvoiced charges ("live" = `voided_at is null`) |
| `private.corporate_charge(p jsonb)` | uuid | §3.3 |
| `private.corporate_invoice_payment_row(p_order_id uuid, p_installment_id uuid, p_branch uuid, p_amount numeric, p_account uuid, p_charge uuid)` | uuid | inserts `payments (order_id, installment_id, branch_id, amount, method 'invoice', status 'completed', paid_at now(), gateway null, gateway_metadata {corporate_account_id, charge_id})` |
| `private.corporate_release_order(p_order_id uuid)` | void | §3.6 |
| `private.corporate_issue(p_account uuid, p_branch uuid, p_period_end date, p_due date, p_by uuid)` | uuid \| null | §3.4 |
| `private.corporate_invoice_recompute(p_invoice uuid, p_paid numeric default null)` | void | §3.5 |
| `private.corporate_queue(p_template text, p_branch uuid, p_type text, p_recipient uuid, p_vars jsonb)` | void | `perform private.queue_group_note(p_template, p_branch, p_type, p_recipient, 'email', p_vars)` |
| `private.corporate_audit(p_action text, p_branch uuid, p_restaurant uuid, p_entity_type text, p_entity uuid, p_meta jsonb)` | void | one `audit_logs` row: `actor_id = auth.uid()`, `actor_type = case when auth.uid() is null then 'system' else 'staff' end`, `action = 'corporate.' \|\| p_action` |

### 3.3 `private.corporate_charge(p jsonb) returns uuid`

`p = {kind, account_id, branch_id, department_id, member_id, order_id?, subscription_id?, amount, service_date,
description?, office_id?}`. Raises `P0001` with the code as message and a JSON `detail` (`{left}`) so callers can show it.

1. `perform pg_advisory_xact_lock(hashtextextended('corporate:' || account_id, 0))` (serialises every budget check of
   one company; orders of different companies never wait on each other).
2. `private.corporate_usable(account, branch)` not null → raise it.
3. `amount > 0`, at most 2 decimals, else `invalid_amount`.
4. `kind = 'order'`: `amount > corporate_allowance_left(member, service_date)` → `corporate_allowance`.
5. `corporate_dept_left(department, service_date)` not null and `< amount` → `corporate_department_budget`.
6. `credit_limit − corporate_open_balance(account) < amount` → `corporate_credit_limit`.
7. Insert the charge: `description` default `'Order #' || orders.order_number`; `member_name` from the member;
   `office_name` from `office_id`.
8. When `order_id`: `update orders set corporate_account_id = account, corporate_amount = amount where id = order_id
   and (corporate_account_id is distinct from account or corporate_amount is distinct from amount)` (a no-op for
   place-order, which inserted both).
9. Return the charge id.

### 3.4 `private.corporate_issue(...)` (invoice issuing)

1. Advisory lock as in §3.3.
2. Rows = live charges of (account, branch) with `invoice_id is null` and `service_date <= p_period_end`. Σ `amount`
   `<= 0` or no rows → return null (credits carry forward to the next invoice).
3. `insert into corporate_invoice_counters (restaurant_id) values (r) on conflict (restaurant_id) do update set
   next_value = corporate_invoice_counters.next_value + 1 returning next_value` → `number = 'CI-' || lpad(n::text, 6,
   '0')` (7+ digits grow naturally). The first insert returns 1.
4. Insert the invoice: `period_start = min(service_date)`, `period_end = p_period_end`, `due_date = p_due`, `total`,
   `view_token = private.group_new_token()`, `language`, `bill_to` snapshot, `created_by = p_by`.
5. `update corporate_charges set invoice_id = new where id = any(rows)`.
6. `private.corporate_queue('corporate_invoice_ready', branch, 'corporate_account', account, {number, total, due_date,
   company, invoice_token})`.
7. `private.corporate_audit('invoice_issued', ...)`. Return the id.

### 3.5 `private.corporate_invoice_recompute(p_invoice uuid)`

`amount_paid = Σ live invoice payments`. Status (`void` stays `void`; `written_off` only moves to `paid` when the money
is recovered in full): `amount_paid >= total` → `paid`, `paid_at = coalesce(paid_at, now())`; when it **became** paid:
queue `corporate_invoice_paid` (`total` = `p_paid`, the payment just recorded) and, when `schedule_id` is still set,
cancel that schedule (open installments `cancelled`, open links `cancelled_at`, schedule `cancelled`, `schedule_id =
null`) so no card link can overpay. Else `overdue` when `due_date < local today`, else `open`; `paid_at = null`. Then,
when the account's `blocked_reason = 'overdue'` and no invoice of the account is `open`/`overdue` with `due_date +
grace_days < local today`: `blocked_reason = null` (a payment lifts the hold at once, not at the next tick).

### 3.6 Triggers

| Trigger | Body |
|---|---|
| `orders_corporate_release`, `after update of status on orders for each row when (new.corporate_account_id is not null and new.status in ('cancelled','refunded') and old.status not in ('cancelled','refunded'))` | `perform private.corporate_release_order(new.id)`: the order's live charge with `invoice_id is null` → `voided_at = now()`; with an invoice → insert a kind `adjustment` charge of `−amount` (same account, branch, department, member; `service_date` = local today; description `'Cancelled: Order #N'`); the order's `invoice` payments rows → `status 'voided'` |
| `payment_installments_corporate_paid`, `after update of status on payment_installments for each row when (new.status = 'paid' and old.status is distinct from 'paid')` | when the schedule's `subject = 'corporate_invoice'`: first `update corporate_invoices set schedule_id = null` (MC completes that schedule itself), then insert `corporate_invoice_payments (invoice_id = subject_id, amount = new.amount, method 'card', payment_id = new.payment_id)` (`on conflict do nothing` on `payment_id`), then `corporate_invoice_recompute(invoice, new.amount)`. A card payment landing on a `void` invoice is still recorded (the money arrived) and audit-logged `late_card_payment` so staff refund it in Stripe |
| `payments_invoice_server_only`, `before insert on payments for each row when (new.method = 'invoice')` | `if auth.uid() is not null then raise exception 'invoice_payment_server_only' using errcode = 'P0001'`. Only place-order and the service-role paths (§4) write them. Updates are not guarded (the release trigger runs as the staff member who cancels). |

### 3.7 Storefront RPCs (`security definer`)

| RPC | Grant | Behaviour |
|---|---|---|
| `corporate_checkout_context(p_branch_id uuid) returns jsonb` | anon, authenticated | `{accounts: []}` for anon. For `auth.uid()`: every `active` membership in accounts of the branch's restaurant: `[{account_id, account_name, member_id, role, unusable: corporate_usable(...)\|null, department: {id, name}, allowance, spent_by_day: [{day, amount}] (kind order, next 14 local days from today), dept_monthly_budget, dept_spent_by_month: [{month, amount}] (this and next month), credit_left, offices: [{id, name, address, drop_point, drop_times}] (active, served by this branch)}]`. Read-only, no rate row |
| `corporate_accept_invite(p_token text) returns jsonb` | authenticated | `check_rate_limit('corp_accept:'\|\|auth.uid(), 20, 3600)` → `rate_limited`. Row by `invite_token_hash = private.group_token_hash(p_token)`, `status 'invited'`, `invite_expires_at > now()`, else `invite_invalid`. The caller already active in that account → the invite row becomes `removed`, answer `{account_id, account_name, already: true}`. Else `user_id = auth.uid()`, `status 'active'`, `joined_at`, token cleared. Answer `{account_id, account_name}` |
| `corporate_portal(p_account_id uuid, p_month date default null) returns jsonb` | authenticated | Caller must be an active member (`forbidden`). `p_month` defaults to this month (account's first branch timezone; shortcut: one timezone per company view). Always: `{account: {id, name, status, blocked_reason, language}, me: {member_id, role, display_name, department, allowance, allowance_left_today}, my_orders: [≤ 50: order_number, branch_name, branch_path, created_at, total, corporate_amount, status]}`. Organizer adds `department_view: {name, monthly_budget, spent_this_month, orders: [≤ 100 of the department this month]}`. Account manager adds `spend: {by_department, by_office, by_branch}` for `p_month`, `invoices: [all open/overdue + last 24: id, number, branch_name, period_start, period_end, issued_at, due_date, total, amount_paid, status, view_token, invoice_path]`, `credit: {limit, open_balance, left}`, `orders: [≤ 200 this month]`, `members`, `departments`, `offices` (read-only, with serving branch name) |
| `corporate_portal_manage(p_account_id uuid, p_action text, p_args jsonb default '{}') returns jsonb` | authenticated | Account managers only (`forbidden`); account not `closed`. Returns `corporate_portal(p_account_id)` merged with `{result}`. Actions in §3.8 |
| `corporate_invoice_view(p_token text) returns jsonb` | anon, authenticated | null for an unknown token. `{number, status, issued_at, due_date, period_start, period_end, total, amount_paid, balance, bill_to, language, net_terms_days, restaurant_name, branch: {name, address, storefront_path}, lines: [{service_date, description, member_name, office_name, department, amount}] (by date), payments: [{created_at, method, amount}] (live), can_pay}`. `can_pay = status in (open, overdue) and balance >= 0.50 and the branch has a branch_payment_accounts row with charges_enabled` |

### 3.8 Portal and admin management actions

`corporate_portal_manage` actions (account manager) and the same names inside `corporate_admin_save` (staff, §3.9):

| Action | Args | Effect / refusals |
|---|---|---|
| `invite` | `emails[]` (1-50, lower-cased, deduplicated), `department_id`, `role` (portal: any; staff: any), `display_name?` (single address only) | per address not already a non-removed member: row `invited`, token = `private.group_new_token()`, `invite_token_hash`, `invite_expires_at = now() + 14 days`, `display_name` = the local part (suffix ` 2`, ` 3` on a clash), queue `corporate_invite` (`corporate_member`, vars `{company, invite_token}`). `check_rate_limit('corp_invite:'\|\|account, 200, 86400)`. Result `{invited: [{member_id, email, invite_token}]}` (shown once for Copy, D17) |
| `resend_invite` | `member_id` | still `invited`: new token and expiry, new email; result `{invite_token}` |
| `update_member` | `member_id, display_name?, department_id?, role?, daily_allowance?` (null = department's) | `last_manager` when the last active account manager would lose the role |
| `remove_member` | `member_id` | `removed`, token cleared; `last_manager` as above |
| `save_department` | `id?, name, daily_allowance?, monthly_budget?` | `name_taken` |
| `archive_department` | `id` | `department_in_use` while non-removed members are in it; `default_department` for the default |

### 3.9 Admin RPCs (`security definer`, grant authenticated; every one checks `private.staff_has_capability(p_branch_id, cap)` → `forbidden`, and that the account's `restaurant_id` is the branch's → `not_found`)

| RPC | Capability | Behaviour |
|---|---|---|
| `corporate_admin_list(p_branch_id uuid) returns jsonb` | `payments.view` | `{feature_on, switch_on, accounts: [{id, name, status, blocked_reason, credit_limit, open_balance, overdue_balance, uninvoiced, people, last_order_at}], invoices: [open/overdue of this branch + last 50: id, account_name, number, period, issued_at, due_date, total, amount_paid, status, view_token]}` |
| `corporate_admin_account(p_branch_id uuid, p_account_id uuid) returns jsonb` | `payments.view` | the account row (all columns), departments, members (no token hashes; `invite_pending`), offices (all, with `branch_name` and `editable = branch_id = p_branch_id`), invoices (all branches), uninvoiced charges of this branch (≤ 200), credit `{limit, open_balance, left}`, `audit: last 20 audit_logs of entity corporate_account/corporate_invoice for this account` |
| `corporate_admin_save(p_branch_id uuid, p_action text, p_args jsonb) returns jsonb` | `payments.decide` | Returns `corporate_admin_account(...)` merged with `{result}` (`corporate_admin_list` for `create_account`). Every action writes `private.corporate_audit`. Actions below plus §3.8's |
| `corporate_report(p_branch_id uuid, p_from date, p_to date, p_all_branches boolean default false) returns jsonb` | `reports.view`; `hq.view` when `p_all_branches` | per company: `orders` (count of kind order/group/catering charges), `billed` (Σ live charges by `service_date` in range), `paid` (Σ live invoice payments in range), `open_balance`, `overdue`; with `p_all_branches` also `by_branch: [{branch_id, branch_name, billed, paid}]`. `p_to − p_from` ≤ 366 days (`range_too_long`). One SQL statement over indexed rows |

`corporate_admin_save` actions (besides §3.8's):

| Action | Args | Effect / refusals |
|---|---|---|
| `create_account` | `name, legal_name?, billing_email, billing_address?, tax_id?, language, credit_limit, net_terms_days?, grace_days?, cadence?, notes?, first_department?` | `corporate_off` unless `private.restaurant_has_feature(restaurant,'corporate')`; `name_taken`. Creates the default department (`first_department` or `'General'`) |
| `update_account` | any account field above, `status` (`active`/`paused`) | lowering `credit_limit` below the open balance is allowed (new charges are refused until paid down) |
| `close_account` / `reopen_account` | `account_id` | close: `open_balance` unless `corporate_open_balance = 0` |
| `block` / `unblock` | `account_id`; unblock `days` 1-30 (default 7) | block: `blocked_reason = 'manual'`. Unblock: `blocked_reason = null`, `unblocked_until = now() + days` |
| `save_office` | `id?, account_id, name, address, drop_point?, drop_times, is_active` | `branch_id = p_branch_id` (an office of another branch → `other_branch`); `invalid_address`, `invalid_drop_times` |
| `add_adjustment` | `account_id, amount (≠ 0, ±), description, department_id?` (default department), `request_id?` | kind `adjustment`, `branch_id = p_branch_id`, `service_date` local today; a positive one passes the credit check of §3.3 step 6 (`corporate_credit_limit`) |
| `issue_now` | `account_id` | `private.corporate_issue(account, p_branch_id, local today, local today + net_terms_days, auth.uid())`; null → `nothing_to_invoice` |
| `record_payment` | `invoice_id, amount, method (check/transfer/cash/card), reference?, request_id?` | A `request_id` already in the audit line of this action writes nothing again (add_adjustment too; 20261224140000_wave5_close). invoice of this branch (`other_branch`), `open`/`overdue`/`written_off` (`not_open`), `0 < amount <= balance` (`over_balance`). `card` = taken on the restaurant's own reader. Then `corporate_invoice_recompute(invoice, amount)` |
| `void_payment` | `payment_row_id, reason` | not a card-link row (`payment_id is null`, else `card_link_payment`: refund it in Stripe and add an adjustment); `voided_at`, recompute |
| `void_invoice` | `invoice_id, reason` | `amount_paid = 0` else `has_payments`; status `void`, `voided_at`, `close_reason`; its charges get `invoice_id = null` (they go on the next invoice); open card schedule: installments `cancelled`, open links `cancelled_at` |
| `write_off` | `invoice_id, reason` | `open`/`overdue`; status `written_off`; balance leaves the credit check; open card schedule cancelled as above |
| `new_link` | `invoice_id` | new `view_token` (old links stop working; `pay-link` does not lead a payment link older than this back to the invoice) |

### 3.10 Service RPCs (grant `service_role` only)

| RPC | Behaviour |
|---|---|
| `corporate_order_context(p_user_id uuid, p_branch_id uuid, p_account_id uuid, p_kind text, p_department_id uuid default null, p_office_id uuid default null, p_service_at timestamptz default now()) returns jsonb` | `p_kind` in (`order`,`group`,`catering`,`meal_plan`). Refusals as `{error}`: `corporate_not_member`; `corporate_role` (kind ≠ order and role `employee`); `corporate_usable` codes; `department_not_found` (not the account's, archived, or an Organizer naming another department; default = the member's); `office_not_found` (not the account's, inactive, or another branch's). Answer `{account: {id, name}, member: {id, display_name, role}, department: {id, name, daily_allowance}, service_date, allowance_left (order only), dept_left, credit_left, office: {id, name, address, drop_point, drop_times} \| null, timezone}` |
| `corporate_bill_order(p_order_id uuid, p_ctx jsonb) returns uuid` | `private.corporate_charge(p_ctx \|\| {order_id})`; raises its codes |
| `corporate_tick_context() returns jsonb` | accounts (≤ 200, `shortcut: one daily run reads 200 companies, page it when a restaurant has more`) with any live uninvoiced charge, any `open`/`overdue` invoice, or `blocked_reason = 'overdue'`: `[{id, cadence, net_terms_days, grace_days, blocked_reason, unblocked_until, branches: [{branch_id, timezone, oldest_uninvoiced}], invoices: [{id, branch_id, timezone, status, issued_at, due_date, balance, reminders}]}]` |
| `corporate_issue_invoice(p_account_id uuid, p_branch_id uuid, p_period_end date, p_due_date date) returns uuid` | `private.corporate_issue(..., null)` |
| `corporate_apply_tick(p_plan jsonb) returns jsonb` | `p_plan = {overdue: [invoice_id], remind: [{invoice_id, kind}], block: [{account_id, reason}]}`. overdue: `status 'open' → 'overdue'`. remind: skipped when `kind` is already in `reminders`; else append `{kind, at: now()}` and queue `corporate_invoice_reminder` (`before_due`, `due_today`) or `corporate_invoice_overdue` (`overdue_1`, `overdue_7`) to the account. block: `reason = 'overdue'` sets it only when `blocked_reason is null`; `reason = null` clears it only when it is `'overdue'` (never touches `manual`); each change audit-logged (`system`). Answer counts |
| `corporate_invoice_pay_prepare(p_token text) returns jsonb` | Locks the invoice row. `invoice_not_found`; `nothing_due` (not open/overdue, or balance < 0.50); `card_unavailable` (no `charges_enabled` account). When `schedule_id` points to an `active` schedule whose open installment (`scheduled`, `link_sent`, `failed`, `retry`) has `amount = balance`: reuse it. Else cancel that schedule (status `cancelled`, its open installments `cancelled`, open links `cancelled_at`) and call `payments_create_schedule({branch_id, order_id: null, subject 'corporate_invoice', subject_id: invoice, feature 'corporate', payer_name: account name, payer_email: billing_email, policy: {}}, [{seq 1, kind 'charge', amount: balance, due_at: now(), collect 'link', blocks_release false}])`, store `schedule_id`. In both cases set `cancelled_at` on the installment's open links. Answer `{installment_id, amount, branch_id, payer_name, payer_email}` |

`corporate_pay_installment` is in migration 2 (§4.3).

### 3.11 Cron

```sql
create or replace function private.corporate_tick() returns void
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare v_url text; v_secret text;
begin
  if not exists (select 1 from corporate_charges where invoice_id is null and voided_at is null)
     and not exists (select 1 from corporate_invoices where status in ('open','overdue'))
     and not exists (select 1 from corporate_accounts where blocked_reason = 'overdue')
  then return; end if;                                   -- nothing to do: no HTTP row at all
  v_url := regexp_replace(coalesce(private.get_setting('notify_worker_url'), ''), '/notify-worker(\?.*)?$', '/corporate\1');
  if v_url = '' then return; end if;
  v_secret := private.get_setting('notify_worker_secret');
  -- one net.http_post exactly as private.notify_offer_kick() does: body {"action":"tick"},
  -- header x-worker-secret when v_secret is set. Any error is a raise warning, never a failure.
  -- shortcut: the URL is derived from notify_worker_url (G's pattern); add a corporate_url setting if functions move apart.
end $$;
revoke all on function private.corporate_tick() from public, anon, authenticated;
select cron.unschedule(jobid) from cron.job where jobname = 'corporate-tick';
select cron.schedule('corporate-tick', '5 13 * * *', $$select private.corporate_tick()$$);  -- 8:05 ET / 5:05 PT
```

### 3.12 Grants summary

`revoke all on function ... from public, anon, authenticated` for every function, then: `anon, authenticated` on
`corporate_checkout_context`, `corporate_invoice_view`; `authenticated` on `corporate_accept_invite`,
`corporate_portal`, `corporate_portal_manage`, `corporate_admin_list`, `corporate_admin_account`,
`corporate_admin_save`, `corporate_report`; `service_role` on §3.10.

### 3.13 Dry run `supabase/tests/corporate.sql`

One rolled-back block on live (memory rule: one dry run per migration, nothing else), ending
`raise exception 'corporate dry run ok'`. On demo 3333's branch, inside the block: an account (credit 100), a default
department (allowance 15, monthly 200), a member linked to an existing staff user of 3333, an office; two minimal
`orders` rows (status `pending`, channel `pickup`). Asserts:

1. `corporate_order_context(..., 'order', ...)` → `allowance_left = 15`, `credit_left = 100`.
2. `corporate_bill_order(order1, {kind 'order', amount 12, ...})` ok; order1 has `corporate_amount = 12`;
   `corporate_bill_order(order2, {amount 5})` raises `corporate_allowance`.
3. Credit: `credit_limit = 10` → a catering-kind charge of 20 raises `corporate_credit_limit`; back to 100.
4. `update orders set status = 'cancelled'` on order1 → its charge has `voided_at`.
5. A new charge (kind `adjustment`, 30) then `private.corporate_issue(..., current_date, current_date + 15, null)` →
   number matches `^CI-[0-9]{6,}$`, the charge has `invoice_id`, one outbox row `corporate_invoice_ready` with
   `recipient_type = 'corporate_account'`.
6. `record_payment` path: `corporate_invoice_payments` 10 then recompute → `open`; 20 → `paid`; outbox
   `corporate_invoice_paid`.
7. `corporate_apply_tick({block: [{account_id, reason: 'overdue'}]})` → `corporate_usable` = `account_blocked`; with
   `reason: null` it clears; a `manual` block is not cleared.
8. `set local role authenticated` with a JWT claim of the member: `insert into payments (... method 'invoice')` raises
   `invoice_payment_server_only`; `select from corporate_accounts` is denied.
9. `set local role anon`: `corporate_invoice_view(token)` returns the lines; a wrong token returns null;
   `corporate_checkout_context(branch)` returns `{accounts: []}`.
10. `payments_method_check` and the outbox check accept the new values; `cron.job` has `corporate-tick`.

---

## 4. Migration 2: `supabase/migrations/20261224120000_corporate_links.sql` (slice CO5)

Needs migration 1, G (`20261219100000_group_orders_core.sql`), CT (`20261223120000_catering.sql`) and MP
(`20261223130000_meal_plans.sql`) applied, and `20261224110000_couriers.sql` before it (version order only; no
dependency). Every re-created function is taken from its **live body** (read-only
`pg_get_functiondef`) plus only the delta below; an older body would drop other waves' changes. One transaction; its
own dry run `supabase/tests/corporate_links.sql` (one rolled-back block, ending `raise exception 'corporate_links dry
run ok'`): a corporate group's create and claim carry the company; a catering accept with `corporate` creates the
charge and the invoice row and no cash row; a company plan purchase activates the subscription.

### 4.1 Groups

```sql
alter table public.group_orders
  add column if not exists corporate_account_id uuid references public.corporate_accounts(id) on delete set null,
  add column if not exists corporate_department_id uuid references public.corporate_departments(id) on delete set null;
```

| Function (G) | Delta |
|---|---|
| `create_group_order(p_branch_id, p_group)` | `p_group.corporate: {account_id, department_id?}` optional. When present: `corporate_order_context(auth.uid(), p_branch_id, account, 'group', department)` errors are raised as they are; `budget_per_person` required (`budget_required`) and ≤ the department's `daily_allowance` when that is set (`over_allowance`, detail `{limit}`); `pay` must be absent or `pay_at_pickup` (`invalid_input`); the `pay_at_pickup_off` refusal is skipped (the company pays). Store both columns. |
| `manage_group_order(..., 'update', ...)` | a new `budget_per_person` on a corporate group is checked the same way (`over_allowance`) |
| `claim_group_round_submit(p_round_id)` | `group` in the `ready` answer gains `corporate_account_id`, `corporate_department_id` |
| `get_group_order`, `get_group_roster` | `group` gains `company_name` (null when not corporate) |

`group-rules.ts` `placeOrderBody(claim)` adds `corporate: {account_id, department_id, kind: 'group'}` when the claim
carries a company. place-order LANE-CO (§8) handles it.

### 4.2 Catering

| Function / file (CT) | Delta |
|---|---|
| `catering_accept(...)` | `p_head.corporate` (`{account_id, department_id, member_id, office_id?}`) present: `p_installments` must be empty (`invalid_input`), `cash_payment = false`. After `private.insert_order_from_lines`: `v_charge := private.corporate_charge({kind 'catering', account_id, branch_id, department_id, member_id, order_id, amount: orders.total, service_date: corporate_local_date(branch, ready_at), description: 'Catering: ' \|\| event_name})`, then `private.corporate_invoice_payment_row(order, null, branch, total, account, v_charge)`. A refusal rolls the accept back; the code reaches the edge. |
| `supabase/functions/catering/index.ts` `accept` (CT2 step 2) | body gains `bill_to?: {account_id, department_id?}`. With it: `corporate_order_context(user, branch, account, 'catering', department, null, ready_at)`; `{error}` → 409 with that code; no installments, no `agree` needed; `head.corporate = {account_id, department_id, member_id}`. Answer `{order_number, pay_path: null}` |

### 4.3 Meal plans

```sql
alter table public.corporate_charges add constraint corporate_charges_subscription_fkey
  foreign key (subscription_id) references public.meal_plan_subscriptions(id) on delete set null;
```

`corporate_pay_installment(p_installment_id uuid, p_ctx jsonb) returns uuid` (service role): the installment must be
open and its schedule's subject `meal_plan_subscription` of `p_ctx.branch_id`; `v_charge := private.corporate_charge(
{kind 'meal_plan', subscription_id, amount: installment.amount, service_date: local today, description: 'Meal plan: '
|| plan name, ...p_ctx})`; `v_pay := private.corporate_invoice_payment_row(null, installment, branch, amount, account,
v_charge)`; installment `status 'paid'`, `payment_id = v_pay`, `paid_at = now()`; schedule `completed`. MP's
`meal_plans_on_installment_paid` trigger then activates the subscription.

`supabase/functions/meal-plans/index.ts` `buy` (MP2 step 2): body gains `bill_to?: {account_id, department_id?}`. With it:
`corporate_order_context(user, branch, account, 'meal_plan', department)`; `auto_renew` must be false
(`auto_renew_unavailable`); installments `[{1,'charge', total, now,'link', false}]`; after
`meal_plan_create_subscription`: `corporate_pay_installment(installment, ctx)`; answer `{subscription_id, pay_path:
null}`. Card refunds stay impossible (MP's `refund_ok` needs a completed Stripe card payment).

---

## 5. Pure module `corporate-math` (slice CO2)

`supabase/functions/_shared/corporate-math.ts` (Deno, no imports), mirrored by
`packages/shared/src/utils/corporate.ts` (web, the functions marked "web"). Shared cases in
`supabase/functions/_shared/corporate-math.cases.ts`; `corporate-math.test.ts` (Deno) and
`packages/shared/src/utils/corporate-edge.test.ts` (vitest, imports both copies like `format-edge.test.ts`) run them.
All money in integer cents; all days `'YYYY-MM-DD'`.

```ts
export const STRIPE_MIN_CENTS = 50;
export type ShareLimit = 'allowance' | 'department' | 'credit' | null;

/** web. D3. Never negative; company + employee = total. */
export function companyShare(i: {
  totalCents: number; allowanceLeftCents: number; deptLeftCents: number | null; creditLeftCents: number;
}): { companyCents: number; employeeCents: number; limitedBy: ShareLimit };

/** Group, catering, meal plan: the company pays everything or refuses. */
export function wholeBillRefusal(totalCents: number, deptLeftCents: number | null, creditLeftCents: number):
  'corporate_department_budget' | 'corporate_credit_limit' | null;

/** web. Allowance left on a day from the context's spent_by_day. */
export function allowanceLeftOn(allowanceCents: number, spentByDay: { day: string; amountCents: number }[], day: string): number;
/** web. Department left in the month of `day`; null = no budget. */
export function deptLeftOn(budgetCents: number | null, spentByMonth: { month: string; amountCents: number }[], day: string): number | null;

/** web. The local day of an instant. */
export function localDay(ms: number, timeZone: string): string;
export function addDays(day: string, n: number): string;
export type Cadence = 'monthly' | 'weekly';
/** web. Calendar month, or Monday-Sunday week, containing `day`. */
export function periodOf(cadence: Cadence, day: string): { start: string; end: string };

export type DropTimes = Partial<Record<'1' | '2' | '3' | '4' | '5' | '6' | '7', string[]>>;
export function dropTimesValid(v: unknown): v is DropTimes;
/** web. Drop instants (epoch ms) from `fromMs + leadMin` over `days` local days, ascending; DST-safe. */
export function dropSlots(t: DropTimes, fromMs: number, timeZone: string, leadMin: number, days: number): number[];
/** place-order: is `atMs` exactly one of the office's drop times (to the minute) on its local day? */
export function isDropTime(t: DropTimes, atMs: number, timeZone: string): boolean;

export type ReminderKind = 'before_due' | 'due_today' | 'overdue_1' | 'overdue_7';
export interface TickInvoice { id: string; status: 'open' | 'overdue'; dueDate: string; issuedDay: string; balanceCents: number; reminders: string[]; timezone: string }
export interface TickBranch { branchId: string; timezone: string; oldestUninvoiced: string | null }
export interface TickAccount { id: string; cadence: Cadence; netTermsDays: number; graceDays: number;
  blockedReason: 'overdue' | 'manual' | null; unblockedUntilMs: number | null; branches: TickBranch[]; invoices: TickInvoice[] }
export interface TickPlan {
  issue: { accountId: string; branchId: string; periodEnd: string; dueDate: string }[];
  overdue: string[];
  remind: { invoiceId: string; kind: ReminderKind }[];
  block: { accountId: string; reason: 'overdue' | null }[];
}
export function reminderFor(inv: TickInvoice, today: string): ReminderKind | null;
export function blockFor(acc: TickAccount, nowMs: number): 'set' | 'clear' | 'keep';
export function planTick(accounts: TickAccount[], nowMs: number): TickPlan;

/** web. Statement aging of open balances by days past due. */
export function agingBuckets(inv: { dueDate: string; balanceCents: number }[], today: string):
  { current: number; d1_30: number; d31_60: number; d61_90: number; d90_plus: number };
```

Rules:

- `companyShare`: `c = max(0, min(total, allowanceLeft, deptLeft ?? ∞, creditLeft))`; `e = total − c`; when `0 < e <
  50`: `c = max(0, total − 50)`, `e = total − c` (so a card part is never below the Stripe minimum; when `total < 50`
  and the company cannot pay all, `c = 0`). `limitedBy` = the bound that set `c` when `c < total` (ties: allowance,
  then department, then credit), else null.
- `wholeBillRefusal`: department first, then credit.
- `periodOf('weekly')`: Monday start (ISO). `addDays` and month ends work on calendar days (no time zones).
- `planTick`, per account, with `today = localDay(nowMs, tz)` per branch or invoice:
  - **issue**: for each branch with `oldestUninvoiced`: `p = periodOf(cadence, oldestUninvoiced)`; when `p.end < today`
    → `{periodEnd: p.end, dueDate: addDays(today, netTermsDays)}`. One invoice per branch per run; older periods
    catch up one per day (a company whose tick was off for months gets its back invoices over the next days, oldest
    first).
  - **overdue**: `status = 'open'` and `today > dueDate`.
  - **remind** (`reminderFor`): the latest applicable kind not yet in `reminders`, at most one per invoice per run:
    `overdue_7` when `today >= dueDate + 7`; else `overdue_1` when `today > dueDate`; else `due_today` when `today =
    dueDate` and `issuedDay < today`; else `before_due` when `dueDate − 3 <= today < dueDate` and `issuedDay < dueDate
    − 3`. An earlier kind that was missed is not sent later.
  - **block** (`blockFor`): `set` when `blockedReason` is null, `unblockedUntilMs` is null or past, and some invoice
    has `today > dueDate + graceDays` with `balanceCents > 0`; `clear` when `blockedReason = 'overdue'` and none has;
    else `keep` (always `keep` for `manual`).
- `agingBuckets`: `current` = not yet due (`today <= dueDate`); then days past due 1-30, 31-60, 61-90, 91+.

Cases (each a row in `corporate-math.cases.ts`):

| # | Input | Expected |
|---|---|---|
| 1 | total 1340, allowance 1500, dept null, credit 10000 | company 1340, employee 0, null |
| 2 | total 1840, allowance 1500 | 1500 / 340, `allowance` |
| 3 | total 1530, allowance 1500 | e would be 30 → company 1480, employee 50 |
| 4 | total 40, allowance 0 | 0 / 40 (no Stripe floor problem: whole order is the employee's) |
| 5 | total 40, allowance 30 | e 10 → company `max(0, 40−50)` = 0, employee 40 |
| 6 | total 2000, allowance 1500, dept 900 | 900 / 1100, `department` |
| 7 | total 2000, allowance 1500, dept 900, credit 500 | 500 / 1500, `credit` |
| 8 | allowance 1500 = dept 1500 < total | `allowance` (tie order) |
| 9 | credit 0 | company 0, `credit` |
| 10 | `wholeBillRefusal(5000, 4000, 9000)` | `corporate_department_budget` |
| 11 | `wholeBillRefusal(5000, null, 4999)` | `corporate_credit_limit` |
| 12 | `allowanceLeftOn(1500, [{day:'2027-01-05', 1200}], '2027-01-05')` / `'2027-01-06'` | 300 / 1500 |
| 13 | `periodOf('monthly','2027-02-14')` | `2027-02-01` .. `2027-02-28`; 2028-02 → `..29` |
| 14 | `periodOf('weekly','2027-01-03')` (Sunday) | `2026-12-28` .. `2027-01-03` |
| 15 | `localDay` 2027-01-01T04:30Z in America/New_York / America/Los_Angeles | `2026-12-31` / `2026-12-31`; 05:30Z NY → `2027-01-01` |
| 16 | `dropSlots({'1':['11:45']}, Mon 2027-03-08 09:00 ET, NY, 30, 7)` | Mon 03-08 11:45 ET and Mon 03-15 11:45 EDT (UTC 16:45 then 15:45) |
| 17 | same at Mon 11:30 ET, lead 30 | first slot is 03-15 (11:45 is inside the lead) |
| 18 | `dropSlots` across 2027-11-07 (fall back) for `'7':['01:30']` | one instant (the first 01:30, EDT) |
| 19 | `isDropTime` for 11:45:00 / 11:46 / Tuesday 11:45 | true / false / false |
| 20 | `dropTimesValid({'8':['11:00']})`, `{'1':['24:00']}`, `{'1': 7 times}` | false ×3 |
| 21 | issue: monthly, oldest 2027-01-20, today 2027-02-01 | issue `{periodEnd 2027-01-31, dueDate 2027-02-16}` (net 15) |
| 22 | issue: oldest 2027-02-03, today 2027-02-10 | none |
| 23 | issue: oldest 2026-11-05, today 2027-02-01 | one: `periodEnd 2026-11-30` |
| 24 | reminders: issued 01-31, due 02-15; today 02-12 / 02-15 / 02-16 / 02-22 | before_due / due_today / overdue_1 / overdue_7 |
| 25 | net 0: issued 02-01, due 02-01, today 02-01 | null (the ready email is the reminder) |
| 26 | `before_due` already sent, today 02-13 | null |
| 27 | today 02-23 with nothing sent | overdue_7 only (overdue_1 not sent later) |
| 28 | block: grace 0, due 02-15, today 02-16, balance > 0 | set |
| 29 | block: grace 5, today 02-19 | keep (null stays null) |
| 30 | block: blocked overdue, invoice paid (no rows) | clear |
| 31 | block: unblockedUntil tomorrow | keep |
| 32 | block: manual | keep |
| 33 | aging: due tomorrow 100, 10 days past 200, 45 days 300, 100 days 400 | 100 / 200 / 300 / 0 / 400 |
| 34 | `planTick` integration: two branches, one invoice overdue, both kinds at once | plan has one issue, one overdue, one remind, one block |

---

## 6. State machines

### 6.1 Account (`status`) and hold (`blocked_reason`)

| From | Event | To | By |
|---|---|---|---|
| — | `create_account` | `active` | staff (`payments.decide`) |
| `active` | `update_account {status:'paused'}` | `paused` | staff |
| `paused` | `update_account {status:'active'}` | `active` | staff |
| `active`/`paused` | `close_account` (open balance 0) | `closed` | staff |
| `closed` | `reopen_account` | `active` | staff |

| Hold from | Event | Hold to | By |
|---|---|---|---|
| null | an invoice is past `due_date + grace_days` with a balance, `unblocked_until` null or past | `overdue` | tick (`corporate_apply_tick`) |
| `overdue` | no invoice past due + grace (paid, void or written off) | null | tick, or at once by `corporate_invoice_recompute` |
| any | `block` | `manual` | staff |
| `manual`/`overdue` | `unblock {days}` | null, `unblocked_until = now + days` | staff (audit-logged) |

New charges need `status = 'active'` and hold null (§3.2 `corporate_usable`). Existing orders, invoices and payments
are not touched by either.

### 6.2 Member

| From | Event | To |
|---|---|---|
| — | `invite` | `invited` (token hash, expires in 14 days) |
| `invited` | `corporate_accept_invite` (signed in, valid token) | `active` (`user_id`) |
| `invited` | `resend_invite` | `invited` (new token; the old link stops working) |
| `invited` | token expired | `invited` (accept refused `invite_invalid`; resend fixes it) |
| `invited`/`active` | `remove_member` | `removed` |
| `removed` | `invite` with the same email | a new `invited` row |

### 6.3 Charge

| From | Event | To |
|---|---|---|
| — | order billed (place-order, group submit, catering accept), plan bought, staff adjustment | uninvoiced |
| uninvoiced | its order is cancelled or refunded | voided |
| uninvoiced | invoice issued | invoiced |
| invoiced | its order is cancelled or refunded | invoiced, plus a new negative `adjustment` (uninvoiced) |
| invoiced | the invoice is voided | uninvoiced (`invoice_id = null`) |

### 6.4 Invoice

| From | Event | To | Side effect |
|---|---|---|---|
| — | tick at period end, or staff `issue_now` | `open` | `corporate_invoice_ready` |
| `open` | tick: local today > `due_date` | `overdue` | `corporate_invoice_overdue` (`overdue_1`) |
| `open`/`overdue` | live payments ≥ total (card link paid, staff record) | `paid` | `corporate_invoice_paid`; hold cleared when nothing else is overdue |
| `paid` | staff void a payment, balance > 0 | `open` or `overdue` (by `due_date`) | |
| `open`/`overdue` | staff `void_invoice` (nothing paid) | `void` | charges released; card schedule cancelled |
| `open`/`overdue` | staff `write_off` | `written_off` | leaves the credit check; card schedule cancelled |
| `written_off` | payments later reach the total (staff record) | `paid` | money recovered |

The card payment of an invoice is MC's installment machine (MC §6.4): `link_sent` → `paid` (trigger §3.6 records it),
or `failed` when the 72 h link expires (the next **Pay by card** re-opens it, §7).

### 6.5 One individual corporate order (place-order, §8)

| Step | Result on refusal |
|---|---|
| context read (parallel with the existing reads) | 403/409 with the context's code before any write |
| `companyShare` → company 0 | 409 `corporate_nothing_left {limited_by}` |
| employee part > 0 and method not `card` | 409 `corporate_overage_card_only` |
| order insert (`corporate_account_id`, `corporate_amount`, `awaiting_payment` on the employee part) | as today |
| `corporate_bill_order` (after `reserve_order_credits`, before items) | release credits, delete the order, 409 `corporate_budget_changed {reason}` |
| items | as today (the charge cascades with the deleted order) |
| payments insert: the employee card row (if any) + the invoice row, one insert | as today: cancel the order (the release trigger voids the charge), 500 |

---

## 7. Edge function `corporate` (slice CO2)

`supabase/functions/corporate/index.ts`, deployed `--no-verify-jwt`. Imports `../_shared/corporate-math.ts`,
`../_shared/stripe-payments.ts` (MC3's `paymentsDeps`, `createPayLink`, `payPath`; MC ships no `pay-links.ts`),
`../_shared/payment-policy.ts` (`INSTALLMENT_LINK_TTL_MS`). Management API file list: those files and their own imports. Browser calls append
`FUNCTION_REGION_QUERY` (`supabase.functions.invoke(\`corporate?${FUNCTION_REGION_QUERY}\`, { body })`). No Stripe call
of its own; with `PAYMENTS_STRIPE_STUB=1` the MC helpers it uses run in stub mode.

| Action | Body | Who | Steps | Answer |
|---|---|---|---|---|
| `pay` | `{token}` (the invoice view token) | anyone with the link | `^[0-9a-f]{64}$` else 400 `bad_request`; `check_rate_limit('corp_pay:'\|\|token_prefix, 10, 3600)` (first 16 hex) → 429; `corporate_invoice_pay_prepare(token)` (service client); `createPayLink(paymentsDeps(admin), {purpose: 'installment', branchId: branch_id, installmentId, amountCents, ttlMs: INSTALLMENT_LINK_TTL_MS, payerName, payerEmail})` (`branchId` is required by MC's signature; `pay_path = payPath(restaurantSlug, branchSlug, token)` with the slugs from one select of the branch; `paymentsDeps` null → 503 `stripe_not_configured`); `installment_mark_sent(installment_id)` unless it is already `link_sent` (CT migration's function; re-opens a `failed` one, refuses `link_sent`) | 200 `{pay_path}`; 404 `invoice_not_found`; 409 `nothing_due`, `card_unavailable`; 503 `stripe_not_configured` (from MC) |
| `tick` | `{}` + `x-worker-secret` (must equal `NOTIFY_WORKER_SECRET` when set) | cron | `corporate_tick_context()` → `planTick(ctx, Date.now())` → for each `issue`: `corporate_issue_invoice(...)` (one at a time; an error is logged and the rest continue) → one `corporate_apply_tick({overdue, remind, block})` | 200 `{issued, overdue, reminded, blocked, cleared}` |

The pay page (MC) shows the amount and the store; it takes the payer email from the schedule (`billing_email`), so
MC's "an email is needed without an account" rule is met. MC's receipt goes only to a `customers` row, so the company
gets `corporate_invoice_paid` from §3.6 instead.

---

## 8. place-order v12.5 (LANE-CO, the lane agent's slot) and the card amount

Files: `supabase/functions/place-order/index.ts`, `CHANGELOG.md`; `supabase/functions/stripe-create-payment-intent/index.ts`;
`packages/database/src/queries/orders.ts` (§11.2's `corporate_amount` select; the lane owns this file in waves 4-5).
Deploy file list of place-order adds `../_shared/corporate-math.ts`.

1. Request type: `corporate?: {account_id: string; department_id?: string; office_id?: string; kind?: 'group'}`.
2. Refusals before any read (400 `corporate_field_refused`): `staffPlaced`; channel not `pickup`/`delivery`;
   `reward_id`, `gift_card_code`, `use_meal_credit`, `table_*`, `session_id` present; `kind: 'group'` without internal
   group mode (G v12.2). No signed-in user → 401 `corporate_sign_in_required`. uuid checks → 400.
3. Gate: `edgeHasFeature(ent,'corporate') && edgeBranchSwitchOn(settings,'corporate')` else 403
   `featureNotEntitledBody('corporate')`.
4. `corporate_order_context(authedUserId, branch, account, kind ?? 'order', department_id, office_id,
   scheduled_for ?? now)` joins the existing first `Promise.all` (no extra serial round trip). `{error}` → 403
   `corporate_not_member`/`corporate_role`, 409 for the rest, `{error, ...}` as returned.
5. Office (delivery only): `delivery_address = {...office.address, dropoff_pref: 'other', dropoff_other:
   office.drop_point, notes: typed notes}`; `saved_address_id` ignored. When `office.drop_times` has any day:
   `scheduled_for` required and `isDropTime(dropTimes, scheduled, timezone)` else 409 `office_time_invalid`. The
   existing schedule, distance and fee checks then run unchanged.
6. Pricing: `cardServiceFeeOf(..., false)` for corporate orders (no card service fee, D3).
7. After `total` is known: `kind === 'group'` → `wholeBillRefusal(totalCents, dept_left, credit_left)` (409 with it)
   and `company = total`; else `companyShare(...)` → company 0 → 409 `corporate_nothing_left {limited_by}`; employee
   part > 0 and `payment_method !== 'card'` → 409 `corporate_overage_card_only`; employee part > 0 → the existing card
   checks (payment matrix, `readyStripeAccount`) run as for any card order.
8. Order insert adds `corporate_account_id`, `corporate_amount = company / 100`; `awaiting_payment =
   orderAwaitsPayment(method, staffPlaced, employeePart)` (0 → false).
9. Right after `reserve_order_credits`: `corporate_bill_order(order_id, {kind, account_id, branch_id, department_id,
   member_id, office_id, amount, service_date})`. Error → the existing "release credits and delete the order" path,
   409 `corporate_budget_changed {reason: message}`.
10. Payments insert (one statement): the employee's card row with `amount = employee part` only when > 0 (unchanged
    shape otherwise), plus `{order_id, branch_id, amount: company, method: 'invoice', status: 'completed', paid_at:
    now, gateway: null, gateway_metadata: {corporate_account_id, charge_id}}`. Failure → the existing cancel path.
11. 201 answer adds `corporate_amount`, `amount_due` (employee part, dollars).
12. `stripe-create-payment-intent` `handleCreate`: the order select adds `corporate_amount`; `cents =
    toCents(order.total)! - (toCents(order.corporate_amount ?? 0) ?? 0)`; the mismatch check compares the payment
    with that. Ordinary orders are unchanged (`corporate_amount` 0).
13. `CHANGELOG.md` v12.5: owner request A9/Q12, migration 1, the new refusals, the deploy order (§17).

Group orders reach step 2 through G's internal mode with `corporate.kind = 'group'`; the acting user is the Organizer.

---

## 9. Group, catering and meal plans under a company (slice CO5)

Covered by §4 (SQL and edge deltas) plus these UI deltas, all behind "Bill to company" controls that appear only when
`corporate_checkout_context` lists a membership with role `organizer` or `account_manager` (one extra read, in
parallel with each page's existing reads; none of these pages is a hot path):

| Page (owner slice in waves 4-5) | Delta |
|---|---|
| G's group setup page (`apps/web/.../group/new/page.tsx` and `_components/*`) (CO5) | "Bill to company" select (company, department for account managers); the pay section is hidden; "Per-person budget" required and capped at the allowance shown |
| G's invite page (`g/[token]/_components/*`) and organizer page (`group/[groupId]/_components/*`) (CO5) | banner "Paid by {company}"; no pay UI |
| CT's quote accept view (`catering-quote-view.tsx`) (CT3 step 2) | "Bill to {company}" radio beside the deposit plan; choosing it hides tip-on-card text and the policy checkbox; Accept sends `bill_to` |
| MP's buy page (`meal-plans/[planId]/_components/plan-buy-view.tsx`) (MP3 step 2) | "Bill to {company}" option; auto-renew hidden; Buy sends `bill_to` |

The money core is not changed for groups: a corporate group never places holds (G's `pay_at_pickup` storage) and the
company pays the whole order through LANE-CO.

---

## 10. Notifications (slice CO2; wiring by registry step R5-2)

### 10.1 Files and wiring

- `supabase/functions/_shared/notify-catalog-corporate.ts` (CO2): exports `CORPORATE_CATALOG` (5 entries, below),
  `corporateLink(template, vars)` and `corporateDateVars(vars, locale)`. Pure; imports only the catalog types.
  - `corporateLink`: storefront = `vars.storefront_path` when it matches `^/r/[a-z0-9-]+(/[a-z0-9-]+)?$` else `null`;
    `corporate_invite` → `${storefront}/account/company?invite=${invite_token}`; the invoice templates →
    `${storefront}/invoice/${invoice_token}`; a token not matching `^[0-9a-f]{64}$` or no storefront → `{app:'web',
    path: storefront ?? '/'}`.
  - `corporateDateVars`: `due_date` (`YYYY-MM-DD`) → `{due_date}` with `Intl.DateTimeFormat(locale, {timeZone:'UTC',
    month:'short', day:'numeric', year:'numeric'})`, never throwing.
- R5-2 lines: `notify-catalog.ts` — one import, one spread of `CORPORATE_CATALOG` into `CATALOG`, first line of
  `notifyLink`: `if (template.startsWith('corporate_')) return corporateLink(template, vars);`.
  `notify-worker/index.ts` — the recipient lookup gains two branches beside G's `group_participant`:
  `corporate_member` → `corporate_members(email, status, corporate_accounts(language))` (skip unless `status =
  'invited'` or `'active'`), `corporate_account` → `corporate_accounts(billing_email, language, status)`; channel
  `email` only (others: `channel_unsupported`); language = the account's. One line next to G's `groupTimeVars`:
  `if (row.template.startsWith('corporate_')) Object.assign(vars, corporateDateVars(vars, locale));`. `total` is
  formatted by the worker's existing money var.
- Test `packages/shared/src/i18n/notify-catalog-corporate-edge.test.ts` (CO2): every entry has the 4 languages, the
  same `{placeholders}` in each, a valid `CtaKey`, and `corporateLink` cases (good token, bad token, missing
  storefront).

### 10.2 Templates (audience `customer`, channel email; vars written by SQL, the worker adds `storefront_name`, `storefront_path`)

| Key | Vars | CTA | en title / body | es | vi | th |
|---|---|---|---|---|---|---|
| `corporate_invite` | company, invite_token | open | You're invited to {company}'s account / Order at {storefront_name} and bill your meals to {company}. | Te invitaron a la cuenta de {company} / Pide en {storefront_name} y carga tus comidas a {company}. | Bạn được mời vào tài khoản của {company} / Đặt món tại {storefront_name} và tính tiền bữa ăn cho {company}. | คุณได้รับเชิญเข้าบัญชีของ {company} / สั่งอาหารที่ {storefront_name} และเรียกเก็บค่าอาหารกับ {company} |
| `corporate_invoice_ready` | number, total, due_date, company, invoice_token | pay | Invoice {number} from {storefront_name} / {total} is due on {due_date}. Open it to print or pay. | Factura {number} de {storefront_name} / {total} vence el {due_date}. Ábrela para imprimir o pagar. | Hóa đơn {number} từ {storefront_name} / {total} đến hạn ngày {due_date}. Mở để in hoặc thanh toán. | ใบแจ้งหนี้ {number} จาก {storefront_name} / ยอด {total} ครบกำหนดวันที่ {due_date} เปิดเพื่อพิมพ์หรือชำระเงิน |
| `corporate_invoice_reminder` | number, total (balance), due_date, invoice_token | pay | Reminder: invoice {number} / {total} is due on {due_date}. | Recordatorio: factura {number} / {total} vence el {due_date}. | Nhắc nhở: hóa đơn {number} / {total} đến hạn ngày {due_date}. | แจ้งเตือน: ใบแจ้งหนี้ {number} / ยอด {total} ครบกำหนดวันที่ {due_date} |
| `corporate_invoice_overdue` | number, total (balance), due_date, invoice_token | pay | Invoice {number} is overdue / {total} was due on {due_date}. Ordering on account may be put on hold until it is paid. | La factura {number} está vencida / {total} vencía el {due_date}. Los pedidos a cuenta pueden suspenderse hasta que se pague. | Hóa đơn {number} đã quá hạn / {total} đến hạn ngày {due_date}. Việc đặt món tính vào tài khoản có thể bị tạm dừng cho đến khi thanh toán. | ใบแจ้งหนี้ {number} เลยกำหนดชำระ / ยอด {total} ครบกำหนดเมื่อ {due_date} การสั่งแบบเรียกเก็บอาจถูกระงับจนกว่าจะชำระ |
| `corporate_invoice_paid` | number, total (this payment), invoice_token | open | Payment received for invoice {number} / Thank you. We received {total}. | Pago recibido de la factura {number} / Gracias. Recibimos {total}. | Đã nhận thanh toán hóa đơn {number} / Cảm ơn. Chúng tôi đã nhận {total}. | ได้รับชำระใบแจ้งหนี้ {number} แล้ว / ขอบคุณ เราได้รับยอด {total} แล้ว |

Email budget: one email per invoice issued plus at most four reminders; a company with two branches gets about 2-10
emails a month. Staff get no email (their Companies page shows holds and overdue counts).

---

## 11. Storefront UI (slice CO3; the checkout and tracking files by CK step CK-2)

### 11.1 Checkout (`checkout/page.tsx`, `checkout-view.tsx` (CK-2), new `checkout/_components/company-bill-card.tsx` (CO3))

- `page.tsx`: when `status.features?.corporate === true`, add `supabase.rpc('corporate_checkout_context' as never,
  {p_branch_id} as never)` as a third member of the existing `Promise.all`; pass `corporate` (the `accounts` array, or
  `[]`) to `CheckoutView`. Feature off → no read.
- `company-bill-card.tsx` (shown when `accounts.length > 0` and the order type is pickup or delivery):
  - Phone: a full-width card above the payment section. Row 1: switch "Bill to my company" (44 px). When on: company
    select (only with more than one account), the department name, a line "Company allowance left on {date}:
    {amount}" (`allowanceLeftOn` for the chosen service day), and for delivery a radio list of the offices (name,
    address line, drop point). Choosing an office replaces the address block with the office's (read-only) and, when
    it has drop times, replaces the time picker with chips from `dropSlots(dropTimes, now, timezone, leadMin, 7)`
    grouped by day ("No drop times left this week" when empty).
  - Summary lines under the totals: "Company pays −{company}", "You pay {employee}" (from `companyShare` on the same
    totals the summary shows). Employee part 0 → the payment method section hides. Employee part > 0 → card is
    selected and other methods are disabled with the hint "The rest is charged to your card."
  - `unusable` or company 0 → the switch is off and disabled with the reason (`checkout.unavailable.*`).
  - Tablet (md+): the card sits in the left column under the address card; the summary stays in the right column.
- `checkout-view.tsx`: holds `corporate` state; adds `corporate: {account_id, department_id?, office_id?}` to the
  place-order body; maps the new 4xx codes: `corporate_nothing_left` → `checkout.unavailable.<limited_by>`;
  `corporate_allowance` → `checkout.unavailable.allowance`, `corporate_department_budget` → `.department`,
  `corporate_credit_limit` → `.credit`; the `corporate_usable` codes → `checkout.unavailable.<code>`; the rest →
  `errors.<code>` (fallback `errors.generic`). On `corporate_budget_changed` / `corporate_nothing_left` it calls
  `router.refresh()` so the context is read again. CO5's group, catering and plan pages use the same mapping.

### 11.2 Order tracking (`order-tracking.tsx` (CK-2), `packages/database/src/queries/orders.ts` (LANE-CO))

`getOrderByNumber` select adds `corporate_amount`. Tracking: a line "Paid by your company {amount}" under the total
when `corporate_amount > 0`; `OrderCardPayment total={Number(order.total) - Number(order.corporate_amount ?? 0)}`.

### 11.3 Company portal `/r/[restaurant]/[branch]/account/company`

Files: `account/company/page.tsx` (server: `resolveTenant`, `storefrontBase`; `searchParams.invite`), `_components/
company-view.tsx` (client), `_components/company-people.tsx`, `_components/company-statement.tsx`.

- Not signed in → the existing sign-in prompt with `next` back to this page (invite token kept in `next`).
- `?invite=<token>` → `corporate_accept_invite` once (after hydration, memory rule), then the portal; `invite_invalid`
  → message and a link home.
- Load: `corporate_checkout_context(branch)` gives the memberships; then `corporate_portal(account)` for the selected
  one (two reads on a page that is not a hot path; the account choice is remembered in `localStorage`).
- No membership → "You are not part of a company account at {store}."
- Tabs (phone: horizontal segmented control, sticky; tablet: same row with wider cells):
  - **Overview** (everyone): allowance today (big number, "{left} left of {allowance}"), hold banner when
    `blocked_reason`, my recent company orders as rows (date, order number link, store, company share). Organizer:
    department card ("{spent} of {budget} this month", bar). Account manager: credit card (limit, open balance,
    left), spend by department / office / branch as bar lists for the chosen month (month picker).
  - **Orders** (organizer, account manager): the list from the RPC; phone rows: date + employee + amount, second
    line office/department; tablet: a table with columns date, employee, department, office, store, total, company.
  - **Invoices** (account manager): status chips, number, store, period, due, total, paid; tap opens the invoice page
    (`invoice_path`). **Statement** section: aging buckets (`agingBuckets`), open invoices, payments; **Print**
    (`window.print()`, print CSS as `customer-receipt.tsx`).
  - **People** (account manager): members (name, email, department, role, allowance, status), **Invite** sheet (emails
    textarea, department, role) → result lists each invite with **Copy invite link**
    (`${location.origin}${base}/account/company?invite=${token}`); edit member sheet; departments list with
    add/edit/archive; offices (read-only) with the hint that the restaurant sets them.
- Every management action calls `corporate_portal_manage` and replaces the screen state with its answer.

### 11.4 Invoice page `/r/[restaurant]/[branch]/invoice/[token]`

Files: `invoice/[token]/page.tsx` (server), `_components/invoice-document.tsx`, `_components/invoice-pay-button.tsx`.

- `page.tsx`: `^[0-9a-f]{64}$` else `notFound()`; `corporate_invoice_view(token)` (anon allowed) → null → `notFound()`;
  locale = `searchParams.lang` when it is a UI locale, else the invoice's `language`; messages from
  `getTranslations({locale, namespace: 'corporate'})`. `robots: noindex`.
- `invoice-document.tsx` (server): header (restaurant name, branch name and address; "Invoice {number}", status stamp
  for paid/void); Bill to block; dates (issued, due, period); lines table (date, description, person, office,
  amount; phone: stacked rows); totals (total, paid, balance due); payments list; tax note; the `[DRAFT]` terms text
  with `{days}`; footer "Questions? Contact {store}." Print: A4/Letter, `print:` classes hide buttons, no storefront
  chrome (as `customer-receipt.tsx`).
- `invoice-pay-button.tsx` (client): **Pay by card** when `can_pay` → `corporate` edge `pay` → `location.assign(
  pay_path)`; errors shown inline (`nothing_due` → reload). **Print / Save as PDF** → `window.print()`. When not
  `can_pay` and a balance remains: "To pay by check or bank transfer, contact {store}."

### 11.5 Account page row (R5-3)

`account/page.tsx` passes `corporateOn={status.features?.corporate === true}` (`resolveStorefrontStatus`, cached for
the render); `account-view.tsx` adds one row "Company account" (icon `Building2`) linking to `${base}/account/company`
when `corporateOn`.

---

## 12. Admin UI (slice CO4)

### 12.1 `/b/[branchId]/corporate` (Companies)

Files: `apps/admin/src/app/b/[branchId]/corporate/page.tsx`, `_components/corporate-view.tsx`,
`_components/company-form.tsx`, `_components/invoices-table.tsx`, `_components/corporate-report.tsx`.

- `page.tsx`: `getBranchAccess(branchId, path)`; no `payments.view` → `PageAccessDenied`; `getEntitlementsForBranch`
  → `!hasFeature(ent,'corporate')` → `<LockedFeature feature="corporate" />`. One `corporate_admin_list` read.
- Header: title, the branch switch "Company accounts at this branch" (`patch_branch_settings` with
  `{corporate_enabled}`, enabled only with `branch.settings`; off → the tabs still show existing companies read-only
  and a hint that new company orders are off here).
- Tabs: **Companies** (cards on phone: name, status/hold badge, open balance, overdue in red, credit limit; table on
  tablet with the same columns plus people and last order; **Add company** opens `company-form` in a sheet),
  **Invoices** (this branch: status filter chips; rows with company, number, due, total, paid, status; actions menu:
  Open, Record payment, Void, Write off, New link), **Report** (`corporate_report` for a month range picker; with
  `hq.view` an "All branches" switch; table per company: orders, billed, paid, open, overdue; per-branch sub-rows).
- All money with `formatMoney`; numbers tabular.

### 12.2 `/b/[branchId]/corporate/[accountId]` (Company detail)

Files: `[accountId]/page.tsx`, `_components/company-detail.tsx`, `_components/office-form.tsx`,
`_components/record-payment-dialog.tsx`.

Sections (phone: stacked cards, each with an edit button opening a sheet; tablet: two columns, terms and credit left,
people and offices right):

- **Terms and contact** (form fields of `update_account`), status actions (Pause/Resume, Close/Reopen), hold actions
  (Put on hold / Lift hold for N days), credit bar (limit, open balance, left).
- **Departments** and **People** (as the portal's People tab; staff may also set any role).
- **Offices**: list with serving branch; editable rows only for this branch; `office-form`: name,
  `AddressAutofillInput` (as `counter-delivery.tsx`), drop point, drop times editor (seven weekday rows with time
  chips; weekday names from `Intl.DateTimeFormat(locale,{weekday:'short'})`), active switch.
- **Uninvoiced at this branch**: charges list, **Add adjustment** (amount ±, description, department), **Issue
  invoice now**.
- **Invoices** (all branches; actions only on this branch's), **Statement** with aging and **Print** (opens the
  storefront invoice pages; the statement prints from this page with print CSS).
- **Activity**: the last 20 audit rows (who, what, when).
- "Open invoice" links: the storefront URL built the way the QR page builds storefront links, plus `?lang=<staff
  locale>` (D13).

### 12.3 Orders screens

`order-labels.ts`: `PAYMENT_METHODS` gains `'invoice'`; `orders.paymentMethod.invoice` in the four `orders.json`.

---

## 13. i18n

Namespaces (R5-1): web `corporate`, admin `corporate` (also in `BACKOFFICE_NAMESPACES`). Plus admin
`shell.nav.companies` (R5-3) and `orders.paymentMethod.invoice` (R5-1). Legal text is a marked draft the owner replaces.

### 13.1 Web `corporate` (`apps/web/messages/{en,es,vi,th}/corporate.json`)

| Key | en | es | vi | th |
|---|---|---|---|---|
| `accountRow` | Company account | Cuenta de empresa | Tài khoản công ty | บัญชีบริษัท |
| `checkout.billTo` | Bill to my company | Cargar a mi empresa | Tính cho công ty tôi | เรียกเก็บกับบริษัทของฉัน |
| `checkout.company` | Company | Empresa | Công ty | บริษัท |
| `checkout.department` | Department: {name} | Departamento: {name} | Phòng ban: {name} | แผนก: {name} |
| `checkout.allowanceLeft` | Company allowance left on {date}: {amount} | Saldo de la empresa para el {date}: {amount} | Hạn mức công ty còn lại ngày {date}: {amount} | วงเงินบริษัทคงเหลือวันที่ {date}: {amount} |
| `checkout.companyPays` | Company pays | Paga la empresa | Công ty trả | บริษัทจ่าย |
| `checkout.youPay` | You pay | Pagas tú | Bạn trả | คุณจ่าย |
| `checkout.restByCard` | The rest is charged to your card. | El resto se cobra a tu tarjeta. | Phần còn lại được tính vào thẻ của bạn. | ส่วนที่เหลือจะตัดจากบัตรของคุณ |
| `checkout.office` | Deliver to office | Entregar en la oficina | Giao đến văn phòng | ส่งที่สำนักงาน |
| `checkout.dropPoint` | Drop point: {place} | Punto de entrega: {place} | Điểm nhận: {place} | จุดรับ: {place} |
| `checkout.dropTime` | Office drop time | Hora de entrega en la oficina | Giờ giao tại văn phòng | เวลาส่งที่สำนักงาน |
| `checkout.noDropTimes` | No drop times left this week for this office. | No quedan horarios de entrega esta semana para esta oficina. | Tuần này văn phòng không còn giờ giao. | สัปดาห์นี้ไม่มีเวลาส่งเหลือสำหรับสำนักงานนี้ |
| `checkout.unavailable.account_blocked` | Your company's account is on hold. Ask your account manager. | La cuenta de tu empresa está en pausa por pagos. Consulta a tu responsable de cuenta. | Tài khoản công ty đang bị tạm giữ. Hãy hỏi người quản lý tài khoản. | บัญชีบริษัทถูกระงับชั่วคราว โปรดติดต่อผู้ดูแลบัญชี |
| `checkout.unavailable.account_paused` | Your company's account is paused. | La cuenta de tu empresa está pausada. | Tài khoản công ty đang tạm dừng. | บัญชีบริษัทหยุดใช้ชั่วคราว |
| `checkout.unavailable.account_closed` | Your company's account is closed. | La cuenta de tu empresa está cerrada. | Tài khoản công ty đã đóng. | บัญชีบริษัทปิดแล้ว |
| `checkout.unavailable.corporate_off` | Company billing is not available at this location. | La facturación a empresas no está disponible en este local. | Chi nhánh này không hỗ trợ tính tiền cho công ty. | สาขานี้ยังไม่รับการเรียกเก็บกับบริษัท |
| `checkout.unavailable.allowance` | Nothing left in your company allowance for that day. | No queda saldo de la empresa para ese día. | Hạn mức công ty cho ngày đó đã hết. | วงเงินบริษัทของวันนั้นหมดแล้ว |
| `checkout.unavailable.department` | Your department's monthly budget is used up. | El presupuesto mensual de tu departamento se agotó. | Ngân sách tháng của phòng ban đã hết. | งบประมาณรายเดือนของแผนกหมดแล้ว |
| `checkout.unavailable.credit` | Your company has reached its credit limit. | Tu empresa alcanzó su límite de crédito. | Công ty đã đạt hạn mức tín dụng. | บริษัทใช้วงเงินเครดิตครบแล้ว |
| `errors.corporate_budget_changed` | Your company budget just changed. Check the amounts and try again. | El presupuesto de tu empresa cambió. Revisa los montos e inténtalo de nuevo. | Ngân sách công ty vừa thay đổi. Kiểm tra số tiền và thử lại. | งบบริษัทเพิ่งเปลี่ยน โปรดตรวจยอดแล้วลองอีกครั้ง |
| `errors.corporate_overage_card_only` | Pay the rest by card. | Paga el resto con tarjeta. | Hãy trả phần còn lại bằng thẻ. | โปรดจ่ายส่วนที่เหลือด้วยบัตร |
| `errors.office_time_invalid` | Pick one of the office drop times. | Elige uno de los horarios de entrega de la oficina. | Hãy chọn một giờ giao của văn phòng. | โปรดเลือกเวลาส่งของสำนักงาน |
| `errors.corporate_not_member` | You are not part of this company account. | No formas parte de esta cuenta de empresa. | Bạn không thuộc tài khoản công ty này. | คุณไม่ได้อยู่ในบัญชีบริษัทนี้ |
| `errors.corporate_role` | Only Organizers and account managers can bill this to the company. | Solo los organizadores y responsables de cuenta pueden cargar esto a la empresa. | Chỉ người tổ chức và người quản lý tài khoản mới được tính khoản này cho công ty. | เฉพาะผู้จัดและผู้ดูแลบัญชีเท่านั้นที่เรียกเก็บรายการนี้กับบริษัทได้ |
| `errors.over_allowance` | The per-person budget can be at most {limit}. | El presupuesto por persona puede ser como máximo {limit}. | Ngân sách mỗi người tối đa {limit}. | งบต่อคนได้ไม่เกิน {limit} |
| `errors.generic` | Something went wrong. Try again. | Algo salió mal. Inténtalo de nuevo. | Đã có lỗi. Hãy thử lại. | เกิดข้อผิดพลาด โปรดลองอีกครั้ง |
| `order.paidByCompany` | Paid by your company | Pagado por tu empresa | Công ty bạn đã trả | บริษัทของคุณจ่ายแล้ว |
| `portal.title` | Company account | Cuenta de empresa | Tài khoản công ty | บัญชีบริษัท |
| `portal.none` | You are not part of a company account at {store}. | No formas parte de ninguna cuenta de empresa en {store}. | Bạn chưa thuộc tài khoản công ty nào tại {store}. | คุณยังไม่ได้อยู่ในบัญชีบริษัทใดที่ {store} |
| `portal.tabs.overview` | Overview | Resumen | Tổng quan | ภาพรวม |
| `portal.tabs.orders` | Orders | Pedidos | Đơn hàng | คำสั่งซื้อ |
| `portal.tabs.invoices` | Invoices | Facturas | Hóa đơn | ใบแจ้งหนี้ |
| `portal.tabs.people` | People | Personas | Thành viên | สมาชิก |
| `portal.allowanceToday` | Your allowance today | Tu saldo de hoy | Hạn mức hôm nay | วงเงินของคุณวันนี้ |
| `portal.leftOf` | {left} left of {total} | Quedan {left} de {total} | Còn {left} trên {total} | เหลือ {left} จาก {total} |
| `portal.noAllowance` | No daily allowance | Sin saldo diario | Không có hạn mức ngày | ไม่มีวงเงินรายวัน |
| `portal.departmentMonth` | {department} this month | {department} este mes | {department} tháng này | {department} เดือนนี้ |
| `portal.spentOf` | {spent} of {budget} | {spent} de {budget} | {spent} trên {budget} | {spent} จาก {budget} |
| `portal.creditLimit` | Credit limit | Límite de crédito | Hạn mức tín dụng | วงเงินเครดิต |
| `portal.openBalance` | Open balance | Saldo pendiente | Số dư chưa thanh toán | ยอดค้างชำระ |
| `portal.creditLeft` | Credit left | Crédito disponible | Tín dụng còn lại | เครดิตคงเหลือ |
| `portal.onHold` | Ordering on account is on hold until the overdue invoice is paid. | Los pedidos a cuenta están en pausa hasta que se pague la factura vencida. | Việc đặt món tính vào tài khoản bị tạm giữ cho đến khi thanh toán hóa đơn quá hạn. | การสั่งแบบเรียกเก็บถูกระงับจนกว่าจะชำระใบแจ้งหนี้ที่เลยกำหนด |
| `portal.byDepartment` | Spend by department | Gasto por departamento | Chi tiêu theo phòng ban | ยอดใช้จ่ายตามแผนก |
| `portal.byOffice` | Spend by office | Gasto por oficina | Chi tiêu theo văn phòng | ยอดใช้จ่ายตามสำนักงาน |
| `portal.byStore` | Spend by location | Gasto por local | Chi tiêu theo chi nhánh | ยอดใช้จ่ายตามสาขา |
| `portal.recentOrders` | Recent company orders | Pedidos recientes de la empresa | Đơn công ty gần đây | คำสั่งซื้อของบริษัทล่าสุด |
| `portal.col.date` | Date | Fecha | Ngày | วันที่ |
| `portal.col.person` | Person | Persona | Người | ผู้สั่ง |
| `portal.col.department` | Department | Departamento | Phòng ban | แผนก |
| `portal.col.office` | Office | Oficina | Văn phòng | สำนักงาน |
| `portal.col.store` | Location | Local | Chi nhánh | สาขา |
| `portal.col.total` | Total | Total | Tổng | ยอดรวม |
| `portal.col.company` | Company share | Parte de la empresa | Phần công ty | ส่วนของบริษัท |
| `portal.col.number` | Number | Número | Số | เลขที่ |
| `portal.col.period` | Period | Periodo | Kỳ | รอบบิล |
| `portal.col.due` | Due | Vence | Hạn | ครบกำหนด |
| `portal.col.paid` | Paid | Pagado | Đã trả | ชำระแล้ว |
| `portal.col.status` | Status | Estado | Trạng thái | สถานะ |
| `status.open` | Open | Abierta | Chưa thanh toán | รอชำระ |
| `status.paid` | Paid | Pagada | Đã thanh toán | ชำระแล้ว |
| `status.overdue` | Overdue | Vencida | Quá hạn | เลยกำหนด |
| `status.void` | Void | Anulada | Đã hủy | ยกเลิก |
| `status.written_off` | Written off | Cancelada como incobrable | Đã xóa nợ | ตัดหนี้สูญ |
| `portal.statement` | Statement | Estado de cuenta | Sao kê | ใบแจ้งยอด |
| `portal.print` | Print | Imprimir | In | พิมพ์ |
| `aging.current` | Not yet due | Aún no vence | Chưa đến hạn | ยังไม่ถึงกำหนด |
| `aging.d1_30` | 1-30 days late | 1-30 días de atraso | Trễ 1-30 ngày | เลยกำหนด 1-30 วัน |
| `aging.d31_60` | 31-60 days late | 31-60 días de atraso | Trễ 31-60 ngày | เลยกำหนด 31-60 วัน |
| `aging.d61_90` | 61-90 days late | 61-90 días de atraso | Trễ 61-90 ngày | เลยกำหนด 61-90 วัน |
| `aging.d90_plus` | Over 90 days late | Más de 90 días de atraso | Trễ trên 90 ngày | เลยกำหนดเกิน 90 วัน |
| `people.invite` | Invite people | Invitar personas | Mời thành viên | เชิญสมาชิก |
| `people.emails` | Email addresses, one per line | Correos, uno por línea | Email, mỗi dòng một địa chỉ | อีเมล บรรทัดละหนึ่งรายการ |
| `people.send` | Send invites | Enviar invitaciones | Gửi lời mời | ส่งคำเชิญ |
| `people.copyLink` | Copy invite link | Copiar enlace de invitación | Sao chép liên kết mời | คัดลอกลิงก์เชิญ |
| `people.copied` | Link copied | Enlace copiado | Đã sao chép | คัดลอกแล้ว |
| `people.linkOnce` | Invite links are shown only now. Copy them if email is not on. | Los enlaces solo se muestran ahora. Cópialos si el correo no está activo. | Liên kết mời chỉ hiện lúc này. Hãy sao chép nếu email chưa bật. | ลิงก์เชิญแสดงเฉพาะตอนนี้ คัดลอกไว้หากยังไม่ได้เปิดอีเมล |
| `people.resend` | New invite link | Nuevo enlace de invitación | Liên kết mời mới | ลิงก์เชิญใหม่ |
| `people.remove` | Remove | Quitar | Xóa | นำออก |
| `people.role.employee` | Employee | Empleado | Nhân viên | พนักงาน |
| `people.role.organizer` | Organizer | Organizador | Người tổ chức | ผู้จัด |
| `people.role.account_manager` | Account manager | Responsable de cuenta | Người quản lý tài khoản | ผู้ดูแลบัญชี |
| `people.status.invited` | Invited | Invitado | Đã mời | เชิญแล้ว |
| `people.status.active` | Active | Activo | Đang hoạt động | ใช้งาน |
| `people.allowance` | Daily allowance | Saldo diario | Hạn mức ngày | วงเงินรายวัน |
| `people.departmentDefault` | Department default | Igual que el departamento | Theo phòng ban | ตามแผนก |
| `departments.title` | Departments | Departamentos | Phòng ban | แผนก |
| `departments.add` | Add department | Agregar departamento | Thêm phòng ban | เพิ่มแผนก |
| `departments.name` | Name | Nombre | Tên | ชื่อ |
| `departments.monthlyBudget` | Monthly budget | Presupuesto mensual | Ngân sách tháng | งบรายเดือน |
| `departments.noLimit` | No limit | Sin límite | Không giới hạn | ไม่จำกัด |
| `departments.archive` | Archive | Archivar | Lưu trữ | เก็บเข้าคลัง |
| `offices.title` | Offices | Oficinas | Văn phòng | สำนักงาน |
| `offices.hint` | Offices and drop times are set by {store}. Ask them to add or change one. | {store} define las oficinas y horarios de entrega. Pídeles agregar o cambiar uno. | {store} thiết lập văn phòng và giờ giao. Hãy liên hệ để thêm hoặc đổi. | {store} เป็นผู้ตั้งสำนักงานและเวลาส่ง ติดต่อร้านเพื่อเพิ่มหรือแก้ไข |
| `save` | Save | Guardar | Lưu | บันทึก |
| `cancel` | Cancel | Cancelar | Hủy | ยกเลิก |
| `manageErrors.last_manager` | A company needs at least one account manager. | La empresa necesita al menos un responsable de cuenta. | Công ty cần ít nhất một người quản lý tài khoản. | บริษัทต้องมีผู้ดูแลบัญชีอย่างน้อยหนึ่งคน |
| `manageErrors.department_in_use` | Move the people in this department first. | Primero mueve a las personas de este departamento. | Hãy chuyển thành viên khỏi phòng ban này trước. | ย้ายสมาชิกออกจากแผนกนี้ก่อน |
| `manageErrors.default_department` | The default department can't be archived. | El departamento predeterminado no se puede archivar. | Không thể lưu trữ phòng ban mặc định. | เก็บแผนกหลักเข้าคลังไม่ได้ |
| `manageErrors.name_taken` | That name is already used. | Ese nombre ya existe. | Tên này đã được dùng. | ชื่อนี้ถูกใช้แล้ว |
| `manageErrors.rate_limited` | Too many tries. Wait a bit and try again. | Demasiados intentos. Espera un poco. | Quá nhiều lần thử. Hãy đợi một chút. | ลองหลายครั้งเกินไป โปรดรอสักครู่ |
| `invite.title` | Join {company} | Únete a {company} | Tham gia {company} | เข้าร่วม {company} |
| `invite.body` | {company} invited you to order on its account at {store}. | {company} te invitó a pedir con su cuenta en {store}. | {company} mời bạn đặt món bằng tài khoản của họ tại {store}. | {company} เชิญคุณสั่งอาหารด้วยบัญชีของบริษัทที่ {store} |
| `invite.signIn` | Sign in to join | Inicia sesión para unirte | Đăng nhập để tham gia | เข้าสู่ระบบเพื่อเข้าร่วม |
| `invite.joined` | You joined {company}. | Te uniste a {company}. | Bạn đã tham gia {company}. | คุณเข้าร่วม {company} แล้ว |
| `invite.invalid` | This invite link has expired or was already used. | Este enlace de invitación venció o ya se usó. | Liên kết mời đã hết hạn hoặc đã được dùng. | ลิงก์เชิญหมดอายุหรือถูกใช้แล้ว |
| `invoice.title` | Invoice {number} | Factura {number} | Hóa đơn {number} | ใบแจ้งหนี้ {number} |
| `invoice.billTo` | Bill to | Facturar a | Gửi đến | เรียกเก็บจาก |
| `invoice.from` | From | De | Từ | จาก |
| `invoice.issued` | Issued | Emitida | Ngày lập | วันที่ออก |
| `invoice.due` | Due | Vence | Hạn thanh toán | ครบกำหนด |
| `invoice.period` | Period | Periodo | Kỳ | รอบบิล |
| `invoice.taxId` | Tax ID: {id} | ID fiscal: {id} | Mã số thuế: {id} | เลขประจำตัวผู้เสียภาษี: {id} |
| `invoice.colDescription` | Description | Descripción | Mô tả | รายการ |
| `invoice.colAmount` | Amount | Importe | Số tiền | จำนวนเงิน |
| `invoice.total` | Total | Total | Tổng cộng | ยอดรวม |
| `invoice.paid` | Paid | Pagado | Đã trả | ชำระแล้ว |
| `invoice.balance` | Balance due | Saldo a pagar | Số tiền còn nợ | ยอดคงค้าง |
| `invoice.payments` | Payments | Pagos | Thanh toán | การชำระเงิน |
| `invoice.method.card` | Card | Tarjeta | Thẻ | บัตร |
| `invoice.method.check` | Check | Cheque | Séc | เช็ค |
| `invoice.method.transfer` | Bank transfer | Transferencia | Chuyển khoản | โอนเงิน |
| `invoice.method.cash` | Cash | Efectivo | Tiền mặt | เงินสด |
| `invoice.taxNote` | Sales tax is included in each order total. | El impuesto sobre ventas está incluido en el total de cada pedido. | Thuế bán hàng đã gồm trong tổng mỗi đơn. | ภาษีขายรวมอยู่ในยอดของแต่ละคำสั่งซื้อแล้ว |
| `invoice.terms` | [DRAFT] Payment is due within {days} days. Accounts with overdue invoices may be put on hold. The restaurant replaces this text before use. | [BORRADOR] El pago vence en {days} días. Las cuentas con facturas vencidas pueden pausarse. El restaurante reemplaza este texto antes de usarlo. | [BẢN NHÁP] Thanh toán trong vòng {days} ngày. Tài khoản có hóa đơn quá hạn có thể bị tạm giữ. Nhà hàng thay văn bản này trước khi dùng. | [ฉบับร่าง] ชำระภายใน {days} วัน บัญชีที่มีใบแจ้งหนี้เลยกำหนดอาจถูกระงับ ร้านต้องแทนที่ข้อความนี้ก่อนใช้งาน |
| `invoice.payCard` | Pay by card | Pagar con tarjeta | Thanh toán bằng thẻ | ชำระด้วยบัตร |
| `invoice.print` | Print / Save as PDF | Imprimir / Guardar PDF | In / Lưu PDF | พิมพ์ / บันทึกเป็น PDF |
| `invoice.payOther` | To pay by check or bank transfer, contact {store}. | Para pagar con cheque o transferencia, contacta a {store}. | Để trả bằng séc hoặc chuyển khoản, hãy liên hệ {store}. | หากต้องการชำระด้วยเช็คหรือโอนเงิน โปรดติดต่อ {store} |
| `invoice.contact` | Questions? Contact {store}. | ¿Preguntas? Contacta a {store}. | Có thắc mắc? Liên hệ {store}. | มีคำถาม? ติดต่อ {store} |
| `invoice.payError` | Card payment could not start. Try again later. | No se pudo iniciar el pago con tarjeta. Inténtalo más tarde. | Không thể bắt đầu thanh toán thẻ. Hãy thử lại sau. | ไม่สามารถเริ่มชำระด้วยบัตรได้ โปรดลองใหม่ภายหลัง |

### 13.2 Admin `corporate` (`apps/admin/messages/{en,es,vi,th}/corporate.json`)

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | Companies | Empresas | Công ty | บัญชีบริษัท |
| `switch.label` | Company accounts at this branch | Cuentas de empresa en esta sucursal | Tài khoản công ty tại chi nhánh này | บัญชีบริษัทที่สาขานี้ |
| `switch.hint` | Companies can bill orders here. Their invoices come from this branch. | Las empresas pueden cargar pedidos aquí. Sus facturas salen de esta sucursal. | Công ty có thể tính đơn tại đây. Hóa đơn do chi nhánh này phát hành. | บริษัทเรียกเก็บคำสั่งซื้อที่นี่ได้ ใบแจ้งหนี้ออกจากสาขานี้ |
| `switch.offNote` | Off: companies can't bill new orders here. Existing invoices stay. | Apagado: las empresas no pueden cargar pedidos nuevos aquí. Las facturas siguen. | Tắt: công ty không thể tính đơn mới tại đây. Hóa đơn cũ vẫn giữ. | ปิด: บริษัทเรียกเก็บคำสั่งซื้อใหม่ที่นี่ไม่ได้ ใบแจ้งหนี้เดิมยังอยู่ |
| `tabs.companies` | Companies | Empresas | Công ty | บริษัท |
| `tabs.invoices` | Invoices | Facturas | Hóa đơn | ใบแจ้งหนี้ |
| `tabs.report` | Report | Informe | Báo cáo | รายงาน |
| `list.empty` | No company accounts yet. | Aún no hay cuentas de empresa. | Chưa có tài khoản công ty. | ยังไม่มีบัญชีบริษัท |
| `list.add` | Add company | Agregar empresa | Thêm công ty | เพิ่มบริษัท |
| `col.name` | Company | Empresa | Công ty | บริษัท |
| `col.balance` | Open balance | Saldo pendiente | Số dư chưa trả | ยอดค้างชำระ |
| `col.overdue` | Overdue | Vencido | Quá hạn | เลยกำหนด |
| `col.credit` | Credit limit | Límite de crédito | Hạn mức tín dụng | วงเงินเครดิต |
| `col.people` | People | Personas | Thành viên | สมาชิก |
| `col.lastOrder` | Last order | Último pedido | Đơn gần nhất | สั่งล่าสุด |
| `col.number` | Number | Número | Số | เลขที่ |
| `col.period` | Period | Periodo | Kỳ | รอบบิล |
| `col.due` | Due | Vence | Hạn | ครบกำหนด |
| `col.total` | Total | Total | Tổng | ยอดรวม |
| `col.paid` | Paid | Pagado | Đã trả | ชำระแล้ว |
| `col.status` | Status | Estado | Trạng thái | สถานะ |
| `col.branch` | Branch | Sucursal | Chi nhánh | สาขา |
| `col.orders` | Orders | Pedidos | Đơn | คำสั่งซื้อ |
| `col.billed` | Billed | Facturado | Đã tính | เรียกเก็บแล้ว |
| `status.active` | Active | Activa | Đang hoạt động | ใช้งาน |
| `status.paused` | Paused | Pausada | Tạm dừng | หยุดชั่วคราว |
| `status.closed` | Closed | Cerrada | Đã đóng | ปิดแล้ว |
| `hold.overdue` | On hold: overdue invoice | En pausa: factura vencida | Tạm giữ: hóa đơn quá hạn | ระงับ: ใบแจ้งหนี้เลยกำหนด |
| `hold.manual` | On hold by staff | En pausa por el personal | Nhân viên tạm giữ | ระงับโดยพนักงาน |
| `invoiceStatus.open` | Open | Abierta | Chưa thanh toán | รอชำระ |
| `invoiceStatus.paid` | Paid | Pagada | Đã thanh toán | ชำระแล้ว |
| `invoiceStatus.overdue` | Overdue | Vencida | Quá hạn | เลยกำหนด |
| `invoiceStatus.void` | Void | Anulada | Đã hủy | ยกเลิก |
| `invoiceStatus.written_off` | Written off | Incobrable | Đã xóa nợ | ตัดหนี้สูญ |
| `form.name` | Company name | Nombre de la empresa | Tên công ty | ชื่อบริษัท |
| `form.legalName` | Legal name | Razón social | Tên pháp lý | ชื่อตามกฎหมาย |
| `form.billingEmail` | Billing email | Correo de facturación | Email nhận hóa đơn | อีเมลรับใบแจ้งหนี้ |
| `form.billingAddress` | Billing address | Dirección de facturación | Địa chỉ thanh toán | ที่อยู่สำหรับออกบิล |
| `form.taxId` | Tax ID (optional) | ID fiscal (opcional) | Mã số thuế (không bắt buộc) | เลขผู้เสียภาษี (ไม่บังคับ) |
| `form.language` | Invoice language | Idioma de las facturas | Ngôn ngữ hóa đơn | ภาษาของใบแจ้งหนี้ |
| `form.creditLimit` | Credit limit | Límite de crédito | Hạn mức tín dụng | วงเงินเครดิต |
| `form.netTerms` | Days to pay | Días para pagar | Số ngày thanh toán | จำนวนวันชำระ |
| `form.graceDays` | Grace days before hold | Días de gracia antes de pausar | Số ngày ân hạn trước khi tạm giữ | วันผ่อนผันก่อนระงับ |
| `form.cadence` | Invoice every | Facturar cada | Lập hóa đơn mỗi | ออกใบแจ้งหนี้ทุก |
| `form.monthly` | Month | Mes | Tháng | เดือน |
| `form.weekly` | Week | Semana | Tuần | สัปดาห์ |
| `form.notes` | Notes (staff only) | Notas (solo personal) | Ghi chú (chỉ nhân viên) | บันทึก (เฉพาะพนักงาน) |
| `form.firstDepartment` | First department | Primer departamento | Phòng ban đầu tiên | แผนกแรก |
| `form.save` | Save | Guardar | Lưu | บันทึก |
| `form.cancel` | Cancel | Cancelar | Hủy | ยกเลิก |
| `credit.left` | {left} left of {limit} | Quedan {left} de {limit} | Còn {left} trên {limit} | เหลือ {left} จาก {limit} |
| `dept.title` | Departments | Departamentos | Phòng ban | แผนก |
| `dept.add` | Add department | Agregar departamento | Thêm phòng ban | เพิ่มแผนก |
| `dept.allowance` | Daily allowance per person | Saldo diario por persona | Hạn mức ngày mỗi người | วงเงินรายวันต่อคน |
| `dept.monthly` | Monthly budget | Presupuesto mensual | Ngân sách tháng | งบรายเดือน |
| `dept.none` | No limit | Sin límite | Không giới hạn | ไม่จำกัด |
| `dept.archive` | Archive | Archivar | Lưu trữ | เก็บเข้าคลัง |
| `people.title` | People | Personas | Thành viên | สมาชิก |
| `people.invite` | Invite | Invitar | Mời | เชิญ |
| `people.emails` | Email addresses, one per line | Correos, uno por línea | Email, mỗi dòng một địa chỉ | อีเมล บรรทัดละหนึ่งรายการ |
| `people.copyLink` | Copy invite link | Copiar enlace | Sao chép liên kết mời | คัดลอกลิงก์เชิญ |
| `people.copied` | Copied | Copiado | Đã sao chép | คัดลอกแล้ว |
| `people.resend` | New invite link | Nuevo enlace | Liên kết mời mới | ลิงก์เชิญใหม่ |
| `people.remove` | Remove | Quitar | Xóa | นำออก |
| `people.role.employee` | Employee | Empleado | Nhân viên | พนักงาน |
| `people.role.organizer` | Organizer | Organizador | Người tổ chức | ผู้จัด |
| `people.role.account_manager` | Account manager | Responsable de cuenta | Người quản lý tài khoản | ผู้ดูแลบัญชี |
| `people.status.invited` | Invited | Invitado | Đã mời | เชิญแล้ว |
| `people.status.active` | Active | Activo | Đang hoạt động | ใช้งาน |
| `people.ownAllowance` | Own daily allowance | Saldo diario propio | Hạn mức ngày riêng | วงเงินรายวันเฉพาะคน |
| `people.departmentDefault` | Department default | Igual que el departamento | Theo phòng ban | ตามแผนก |
| `office.title` | Offices | Oficinas | Văn phòng | สำนักงาน |
| `office.add` | Add office | Agregar oficina | Thêm văn phòng | เพิ่มสำนักงาน |
| `office.name` | Office name | Nombre de la oficina | Tên văn phòng | ชื่อสำนักงาน |
| `office.address` | Address | Dirección | Địa chỉ | ที่อยู่ |
| `office.dropPoint` | Drop point (e.g. front desk, 3rd floor) | Punto de entrega (p. ej. recepción, 3er piso) | Điểm nhận (vd. lễ tân, tầng 3) | จุดรับ (เช่น เคาน์เตอร์ต้อนรับ ชั้น 3) |
| `office.dropTimes` | Drop times | Horarios de entrega | Giờ giao | เวลาส่ง |
| `office.addTime` | Add time | Agregar hora | Thêm giờ | เพิ่มเวลา |
| `office.noTimes` | No fixed times: normal delivery times apply. | Sin horarios fijos: se usan los horarios normales. | Không có giờ cố định: áp dụng giờ giao thường. | ไม่มีเวลาคงที่: ใช้เวลาส่งปกติ |
| `office.servedBy` | Served by {branch} | Atendida por {branch} | Do {branch} phục vụ | ให้บริการโดย {branch} |
| `office.active` | Active | Activa | Đang dùng | ใช้งาน |
| `actions.issueNow` | Issue invoice now | Emitir factura ahora | Lập hóa đơn ngay | ออกใบแจ้งหนี้ตอนนี้ |
| `actions.recordPayment` | Record payment | Registrar pago | Ghi nhận thanh toán | บันทึกการชำระ |
| `actions.method` | Method | Método | Phương thức | วิธีชำระ |
| `actions.method.check` | Check | Cheque | Séc | เช็ค |
| `actions.method.transfer` | Bank transfer | Transferencia | Chuyển khoản | โอนเงิน |
| `actions.method.cash` | Cash | Efectivo | Tiền mặt | เงินสด |
| `actions.method.card` | Card (our reader) | Tarjeta (nuestro lector) | Thẻ (máy của quán) | บัตร (เครื่องของร้าน) |
| `actions.amount` | Amount | Importe | Số tiền | จำนวนเงิน |
| `actions.reference` | Check or reference number | Número de cheque o referencia | Số séc hoặc mã tham chiếu | เลขเช็คหรือเลขอ้างอิง |
| `actions.voidPayment` | Void payment | Anular pago | Hủy khoản thanh toán | ยกเลิกการชำระ |
| `actions.void` | Void invoice | Anular factura | Hủy hóa đơn | ยกเลิกใบแจ้งหนี้ |
| `actions.writeOff` | Write off | Dar por incobrable | Xóa nợ | ตัดหนี้สูญ |
| `actions.reason` | Reason | Motivo | Lý do | เหตุผล |
| `actions.adjust` | Add adjustment | Agregar ajuste | Thêm điều chỉnh | เพิ่มรายการปรับยอด |
| `actions.adjustHint` | A negative amount is a credit to the company. | Un importe negativo es un crédito para la empresa. | Số âm là khoản ghi có cho công ty. | ยอดติดลบคือเครดิตคืนให้บริษัท |
| `actions.description` | Description | Descripción | Mô tả | รายละเอียด |
| `actions.block` | Put on hold | Pausar cuenta | Tạm giữ | ระงับบัญชี |
| `actions.unblock` | Lift hold | Quitar pausa | Bỏ tạm giữ | ยกเลิกการระงับ |
| `actions.unblockDays` | For how many days | Por cuántos días | Trong bao nhiêu ngày | กี่วัน |
| `actions.pause` | Pause | Pausar | Tạm dừng | หยุดชั่วคราว |
| `actions.resume` | Resume | Reanudar | Tiếp tục | ใช้งานต่อ |
| `actions.close` | Close account | Cerrar cuenta | Đóng tài khoản | ปิดบัญชี |
| `actions.reopen` | Reopen | Reabrir | Mở lại | เปิดอีกครั้ง |
| `actions.newLink` | New invoice link | Nuevo enlace de factura | Liên kết hóa đơn mới | ลิงก์ใบแจ้งหนี้ใหม่ |
| `actions.open` | Open invoice | Abrir factura | Mở hóa đơn | เปิดใบแจ้งหนี้ |
| `actions.print` | Print | Imprimir | In | พิมพ์ |
| `uninvoiced.title` | Not invoiced yet (this branch) | Sin facturar (esta sucursal) | Chưa lập hóa đơn (chi nhánh này) | ยังไม่ออกใบแจ้งหนี้ (สาขานี้) |
| `statement.title` | Statement | Estado de cuenta | Sao kê | ใบแจ้งยอด |
| `statement.current` | Not yet due | Aún no vence | Chưa đến hạn | ยังไม่ถึงกำหนด |
| `statement.d1_30` | 1-30 days late | 1-30 días de atraso | Trễ 1-30 ngày | เลยกำหนด 1-30 วัน |
| `statement.d31_60` | 31-60 days late | 31-60 días de atraso | Trễ 31-60 ngày | เลยกำหนด 31-60 วัน |
| `statement.d61_90` | 61-90 days late | 61-90 días de atraso | Trễ 61-90 ngày | เลยกำหนด 61-90 วัน |
| `statement.d90_plus` | Over 90 days late | Más de 90 días de atraso | Trễ trên 90 ngày | เลยกำหนดเกิน 90 วัน |
| `activity.title` | Activity | Actividad | Hoạt động | ประวัติ |
| `report.range` | Period | Periodo | Kỳ | ช่วงเวลา |
| `report.allBranches` | All branches | Todas las sucursales | Tất cả chi nhánh | ทุกสาขา |
| `report.empty` | No company orders in this period. | No hay pedidos de empresas en este periodo. | Không có đơn công ty trong kỳ này. | ไม่มีคำสั่งซื้อของบริษัทในช่วงนี้ |
| `errors.corporate_off` | The corporate feature is not on for this restaurant. | La función de empresas no está activa en este restaurante. | Nhà hàng này chưa bật tính năng công ty. | ร้านนี้ยังไม่เปิดฟีเจอร์บัญชีบริษัท |
| `errors.name_taken` | A company with this name exists. | Ya existe una empresa con ese nombre. | Đã có công ty trùng tên. | มีบริษัทชื่อนี้แล้ว |
| `errors.open_balance` | Close the account after every invoice is paid. | Cierra la cuenta cuando todas las facturas estén pagadas. | Chỉ đóng tài khoản khi mọi hóa đơn đã thanh toán. | ปิดบัญชีได้เมื่อชำระใบแจ้งหนี้ครบทุกใบ |
| `errors.over_balance` | That is more than the balance due. | Es más que el saldo pendiente. | Số này lớn hơn số còn nợ. | ยอดนี้มากกว่ายอดคงค้าง |
| `errors.has_payments` | An invoice with payments can't be voided. Write it off or add an adjustment. | Una factura con pagos no se puede anular. Dala por incobrable o agrega un ajuste. | Hóa đơn đã có thanh toán không thể hủy. Hãy xóa nợ hoặc thêm điều chỉnh. | ใบแจ้งหนี้ที่มีการชำระแล้วยกเลิกไม่ได้ ให้ตัดหนี้สูญหรือเพิ่มรายการปรับยอด |
| `errors.card_link_payment` | Card payments are refunded in Stripe; then add an adjustment. | Los pagos con tarjeta se reembolsan en Stripe; luego agrega un ajuste. | Hoàn tiền thẻ trong Stripe rồi thêm điều chỉnh. | คืนเงินบัตรใน Stripe แล้วเพิ่มรายการปรับยอด |
| `errors.nothing_to_invoice` | Nothing to invoice at this branch. | No hay nada que facturar en esta sucursal. | Chi nhánh này không có gì để lập hóa đơn. | สาขานี้ไม่มีรายการให้ออกใบแจ้งหนี้ |
| `errors.other_branch` | Only the branch that owns it can change this. | Solo la sucursal a la que pertenece puede cambiarlo. | Chỉ chi nhánh sở hữu mới được thay đổi. | เฉพาะสาขาเจ้าของเท่านั้นที่แก้ไขได้ |
| `errors.department_in_use` | Move the people in this department first. | Primero mueve a las personas de este departamento. | Hãy chuyển thành viên khỏi phòng ban này trước. | ย้ายสมาชิกออกจากแผนกนี้ก่อน |
| `errors.last_manager` | A company needs at least one account manager. | La empresa necesita al menos un responsable de cuenta. | Công ty cần ít nhất một người quản lý tài khoản. | บริษัทต้องมีผู้ดูแลบัญชีอย่างน้อยหนึ่งคน |
| `errors.invalid_address` | Pick the address from the suggestions. | Elige la dirección de las sugerencias. | Hãy chọn địa chỉ từ gợi ý. | โปรดเลือกที่อยู่จากรายการแนะนำ |
| `errors.invalid_drop_times` | Up to 6 times per day, as HH:MM. | Hasta 6 horarios por día, en formato HH:MM. | Tối đa 6 giờ mỗi ngày, dạng HH:MM. | ไม่เกิน 6 เวลาต่อวัน รูปแบบ HH:MM |
| `errors.corporate_credit_limit` | This would pass the company's credit limit. | Esto superaría el límite de crédito de la empresa. | Khoản này vượt hạn mức tín dụng của công ty. | รายการนี้จะเกินวงเงินเครดิตของบริษัท |
| `errors.generic` | Something went wrong. Try again. | Algo salió mal. Inténtalo de nuevo. | Đã có lỗi. Hãy thử lại. | เกิดข้อผิดพลาด โปรดลองอีกครั้ง |
| `legalDraft` | Invoice terms are a [DRAFT] placeholder until the owner replaces them. | Los términos de la factura son un [BORRADOR] hasta que el dueño los reemplace. | Điều khoản hóa đơn là [BẢN NHÁP] cho đến khi chủ thay thế. | ข้อความเงื่อนไขในใบแจ้งหนี้เป็น [ฉบับร่าง] จนกว่าเจ้าของจะแทนที่ |

### 13.3 Keys in existing namespaces

| File | Key | en | es | vi | th |
|---|---|---|---|---|---|
| admin `shell.json` (R5-3) | `nav.companies` | Companies | Empresas | Công ty | บัญชีบริษัท |
| admin `orders.json` (R5-1) | `paymentMethod.invoice` | Company invoice | Factura de empresa | Hóa đơn công ty | ใบแจ้งหนี้บริษัท |

---

## 14. Edge cases

| Case | Behaviour |
|---|---|
| Two orders of the same employee at the same second | `corporate_charge` holds the account's advisory lock; the second sees the first's charge and is refused (`corporate_budget_changed`) or gets a smaller share on retry |
| Allowance used up between checkout and Place order | place-order recomputes from the context read; company 0 → `corporate_nothing_left`; a race after the context → `corporate_budget_changed`; the page refreshes its numbers |
| Scheduled order for tomorrow | allowance of tomorrow's local day (`service_date`), not today's |
| Order cancelled before the invoice | charge voided; allowance and credit come back |
| Order cancelled after the invoice | negative adjustment on the next invoice; the issued invoice is unchanged |
| Partial refund of a corporate order | the card part is refunded by `stripe-refund` as today; the company part is not changed automatically: staff add a negative adjustment (`shortcut: no automatic company credit for partial refunds, add it in stripe-refund when companies ask`) |
| Employee leaves the company | account manager removes them; their past charges stay on invoices with the name snapshot |
| Member of two companies | the checkout select lists both; each has its own allowance |
| Company credit only (negative adjustments) at period end | no invoice (total ≤ 0); the credit carries to the next one |
| Invoice total below $0.50 | issued; `can_pay` false (MC minimum); staff record payment or add it to the next |
| Staff record a partial payment while a card link is open | recompute; the next **Pay by card** sees the amount differ from the balance and replaces the installment (§3.10). When a staff payment makes the invoice paid, recompute cancels the open schedule and its links (§3.5) |
| A card payment already in the browser completes after that cancel | the trigger records it (the money arrived); the invoice shows "Paid" with `amount_paid > total`; the admin invoice row shows the overpaid amount and staff refund the difference in Stripe or add a negative adjustment (credit) |
| Card link expires unpaid | MC marks the installment `failed`; the next **Pay by card** re-opens it (`installment_mark_sent`) |
| Card payment succeeds after the invoice was voided | `void_invoice` cancels the schedule first; a payment still landing is recorded and audit-logged `late_card_payment` (§3.6) for staff to refund |
| Restaurant switches `corporate_enabled` off | new company orders refused (`corporate_off`); invoices, reminders and payments continue |
| Owner removes the `corporate` key | same as switching off everywhere; the tick still chases open invoices (money owed) |
| Branch timezone differs between branches of one company | each charge uses its branch's day; the portal month uses the first branch's timezone (shortcut noted in §3.7) |
| DST change on an office drop time | `dropSlots` builds local wall times per day; a skipped time (spring forward) is dropped, a repeated one is used once |
| Office address out of delivery range | the existing distance check refuses; staff fix the office |
| Office with drop times while the branch's scheduling is off | the drop-time chips are empty ("No drop times left"); place-order's existing schedule refusal stands |
| Overage when the branch has no Stripe (demo 3333) | the switch shows company 0 or exact coverage only; a larger cart gets `corporate_overage_card_only`; the hint asks to remove items |
| Group whose Organizer is removed from the company before submit | LANE-CO's context returns `corporate_not_member`; the round fails with that error and the Organizer is told (G's finish path) |
| Group submit over the department or credit cap | `wholeBillRefusal` → round fails, Organizer notified; the Organizer can lower picks and send again |
| Catering accepted on company billing, then cancelled by staff | the order cancel trigger voids or credits the charge; no refund flow is needed |
| Company meal plan skips and returns | credit goes to the member's general credit as for any plan (`shortcut: company-paid credit is not routed back to the company, add a ledger trigger if a company asks`) |
| Invite to an email that already has an active membership | `invite` skips it (no duplicate row, no email) |
| Invite token leaked | it only lets a signed-in person join that company as the invited role; account managers see who joined and can remove them; invites expire in 14 days |
| Invoice link leaked | it shows the invoice and lets someone pay it; staff rotate it with **New invoice link** |
| Brevo not set | emails are skipped (`email_off`); the portal and admin show every invoice; invite links are copied by hand |
| Tick did not run for days | the next run issues one back period per branch per day and sends only the latest reminder kind |
| Restaurant deleted | cascades remove accounts, invoices and charges; `orders.corporate_account_id` is set null |

---

## 15. Tests

| Kind | What | Where |
|---|---|---|
| Unit (Deno) | §5 cases 1-34 | `supabase/functions/_shared/corporate-math.test.ts` |
| Parity (vitest) | the web copy gives the same answers on the shared cases | `packages/shared/src/utils/corporate-edge.test.ts` |
| Catalog (vitest) | 4 languages, matching placeholders, CTA keys, `corporateLink` | `packages/shared/src/i18n/notify-catalog-corporate-edge.test.ts` |
| Edge logic (Deno) | `pay`: bad token 400, prepare errors mapped, stub link path; `tick`: secret check, plan executed in order, one failed issue does not stop the rest (handlers take an injected client) | `supabase/functions/corporate/corporate.test.ts` |
| place-order (Deno) | the refusals of §8 steps 2, 5, 7; body with `corporate` and company 100 % → no card row, invoice row amount = total; split → card row = employee part | cases added to the place-order test file LANE-CO owns |
| UI (vitest) | `company-bill-card` split lines and disabled reasons; `sidebar-capabilities.test.ts` passes with the new line (page guarded by `payments.view`) | CO3, CO4, R5-3 |
| SQL | one rolled-back dry run per migration (§3.13, §4) | `supabase/tests/corporate.sql`, `corporate_links.sql` |
| Walk on 3333 (no data edits) | owner steps §18: create a company in the admin, invite a test account, accept, order within the allowance (company 100 %), cancel one, **Issue invoice now**, open the invoice page, record a check, see it paid | manual, through the product's own UI |

---

## 16. Files

Moved by the cross-check (2026-12-16) into the one file → slice table for waves 4-5:
`wave4-catering-meal-plans.md` §18.3. What changed for this spec:

- `packages/shared/src/utils/index.ts` (the `corporate` export line) → registry step **R5-2** (also wires the catalog
  and worker lines of §10.1).
- `checkout/page.tsx`, `checkout-view.tsx` and `order-tracking.tsx` → storefront slice **CK**, step **CK-2** (MP3 and
  the courier spec change the same files). CO3 keeps `company-bill-card.tsx` and the other new storefront files.
- `packages/database/src/queries/orders.ts` → the lane, **LANE-CO** (the lane owns it in waves 4-5).
- Sidebar line, `shell.json` `nav.companies`, `account/page.tsx`, `account-view.tsx` row → registry step **R5-3**.
- Admin `orders.json` `paymentMethod.invoice` → registry step **R5-1** (RC also adds keys to that file in wave 4).
- `catering/index.ts` → **CT2 step 2**; `catering-quote-view.tsx` → **CT3 step 2**; `meal-plans/index.ts` (+ `logic.ts`)
  → **MP2 step 2**; the plan buy page → **MP3 step 2** (each stays with the slice that created it). CO5 keeps migration
  2, its dry run, `group-rules.ts` (+ test case) and G's three group pages.

---

## 17. Slices, waits and deploy order

In `wave4-catering-meal-plans.md` §18 (rules §18.1, registry steps §18.2, batches §18.4, waits §18.5, live order
§18.6). Lane version: **LANE-CO = place-order v12.5** (couriers' LANE-CR is v12.6). Migration versions:
`20261224100000_corporate`, `20261224120000_corporate_links`.

---

## 18. สิ่งที่เจ้าของต้องทำ (ภาษาไทย)

1. **อนุมัติ migration สองตัว** (`corporate` และ `corporate_links`) หลังทีมรายงานผล dry run (ทดสอบแบบย้อนกลับครั้งเดียว ไม่เหลือข้อมูล) ก่อนหน้านั้นห้ามรันบนฐานข้อมูลจริง
2. **เปิดที่ร้านเดโม 3333 เท่านั้น**: แอดมิน > สาขาของร้านเดโม > เมนู "บัญชีบริษัท" > เปิดสวิตช์ "บัญชีบริษัทที่สาขานี้" (สิทธิ์ `corporate` ของร้าน 3333 ให้ไว้ตั้งแต่ wave 0 แล้ว)
3. **ทดลองโดยไม่ต้องใช้ Stripe และไม่แก้ข้อมูลในฐานข้อมูล**:
   - กด "เพิ่มบริษัท" ตั้งวงเงินเครดิต เช่น $500 และวงเงินรายวันของแผนก เช่น $15
   - เชิญบัญชีทดสอบ (@test.com) แล้วกด "คัดลอกลิงก์เชิญ" เปิดลิงก์ในเบราว์เซอร์ที่ล็อกอินบัญชีนั้น
   - สั่งอาหารที่หน้าร้าน เปิด "เรียกเก็บกับบริษัทของฉัน" โดยให้ยอดไม่เกินวงเงิน (ร้าน 3333 ยังไม่เชื่อม Stripe จึงจ่ายส่วนเกินด้วยบัตรไม่ได้)
   - กลับไปแอดมิน กด "ออกใบแจ้งหนี้ตอนนี้" เปิดใบแจ้งหนี้ ลองพิมพ์เป็น PDF แล้วกด "บันทึกการชำระ" แบบเช็ค สถานะจะเป็น "ชำระแล้ว"
4. **ร้านจริงยังไม่เปิด** (Q2, Q20): อย่าให้สิทธิ์ `corporate` กับร้านจริงจนกว่าจะพร้อม เพราะสิทธิ์นี้คือการเปิดใบแจ้งหนี้และวงเงินเครดิต ร้านเป็นผู้รับความเสี่ยงหนี้เสียเอง (Q12)
5. **ข้อความกฎหมายเป็นฉบับร่าง**: ข้อความ [DRAFT] / [ฉบับร่าง] ในไฟล์ `apps/web/messages/*/corporate.json` คีย์ `invoice.terms` ทั้ง 4 ภาษา ต้องแทนที่ด้วยข้อความจริงก่อนเปิดให้ร้านจริง ส่งข้อความมาให้ทีมใส่ได้เลย
6. **การจ่ายด้วยบัตร** ใช้ลิงก์ชำระเงินของ wave เงิน (money spec §17): ต้องตั้ง worker secret แล้ว และสาขาต้องเชื่อม Stripe Connect เงินเข้าบัญชี Stripe ของสาขานั้นโดยตรง ไม่มีค่าธรรมเนียมเพิ่มจาก FavorNoms
7. **อีเมล**: ถ้ายังไม่ได้ใส่ Brevo key อีเมลเชิญและใบแจ้งหนี้จะถูกข้าม แต่ทุกอย่างยังเห็นในหน้าเว็บ และคัดลอกลิงก์เชิญ/ลิงก์ใบแจ้งหนี้ส่งเองได้
8. **ค่าใช้จ่าย**: ไม่มีบริการใหม่ที่ต้องจ่ายเงิน (ไม่มีบริการ PDF ไม่มี SMS) อยู่ในแพ็กเกจ $49 ข้อมูลใหม่เล็กมาก (ร้านเดโมไม่ถึง 1 MB) ใบแจ้งหนี้เป็นเอกสารการเงินจึงเก็บไว้ ไม่ลบอัตโนมัติ
9. **ACH (โอนผ่านธนาคารสหรัฐฯ)** ยังไม่ทำในรอบนี้ (ดูข้อ 19.2) ถ้าต้องการ แจ้งทีมได้ จะทำเป็นงานแยก

---

## 19. Risks and what was skipped

### 19.1 Risks

1. **Re-created live functions in migration 2** (`create_group_order`, `manage_group_order`, `claim_group_round_submit`,
   `get_group_order`, `get_group_roster`, `catering_accept`). They must come from the live bodies; an older body drops
   other waves' changes. The dry run calls each.
2. **`payments_method_check` and the outbox recipient CHECK are re-created.** The value lists must be read live; a
   missed value would make an existing writer fail. The dry run inserts each new value; the implementing agent diffs
   the old and new definitions.
3. **Money math only proven by pure tests and the stub.** No Stripe test keys: the card part of a split order and
   invoice card payments run for real only when a real store with Stripe is switched on. 3333 walks every other path.
4. **Kitchen flash on a refused bill.** `corporate_bill_order` runs after the order row exists (as
   `reserve_order_credits` does today); a refusal deletes the order within milliseconds. Same exposure as the existing
   credits path.
5. **Restaurant-wide terms editable by any branch's manager** (`payments.decide` at one branch changes a company's
   credit limit for all). `shortcut: no per-branch limit on company terms, require hq.view for terms if the owner
   asks`. Every change is audit-logged.
6. **Invoice view tokens stored raw** (D8). A database reader can open invoices; the same reader already sees the
   invoice data itself.
7. **Brevo shared quota.** Invoices and reminders use ~10 emails per company per month; many companies on one
   restaurant could crowd the 300/day shared budget on the 1st of the month. The tick issues one period per branch
   per run, which spreads back periods but not a normal month-end.
8. **Two order writers** (place-order and `insert_order_from_lines`) both now carry corporate columns; a later change
   to either must keep `corporate_account_id` / `corporate_amount` and the invoice row in step.

### 19.2 Skipped (name only; each has an upgrade path)

- **ACH** (Q12 option). Needs MC's `linkIntentParams` to add `us_bank_account` for `corporate_invoice` links, a
  pending "processing" state on the pay page and the invoice, and a guard against a second payment while ACH settles
  (days). Upgrade: a CO6 slice with an `ach_enabled` account column, after MC has run card links in production.
- Excess beyond the cap charged to a participant's card in company groups (D4 shortcut).
- Company credit for partial refunds and for meal plan skips/returns (§14 shortcuts).
- Staff notifications for holds and overdue invoices (the Companies page shows them).
- Counter/POS billing to a company; employee overage paid by cash or transfer.
- Server-made PDF files, invoice emails with attachments, e-invoicing standards.
- Per-company price lists, discounts, or tax-exempt status (tax-exempt certificates need legal review, Q20).
- Loyalty rules for corporate orders (points accrue as for any order).
- Automatic late fees or interest.
- Multi-currency (USD only).
