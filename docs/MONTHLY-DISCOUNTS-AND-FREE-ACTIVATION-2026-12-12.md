# Monthly discounts and free activation (owner request 2026-12-12)

The owner's words: "ตั้งใจให้ใช้ code แล้วลดราคาทั้ง one time กับ recurring และถ้าเลขรวมเหลือเป็น $0
แล้วให้ระบบเปิดใช้ทันทีไม่ต้องให้แอดมิน approve เป็นรายร้านค้า" — a code should take money off both the
one-time setup and the recurring monthly bill, and when the total comes to $0 the system activates the
restaurant at once, with no per-restaurant approval by a platform admin.

Until now a code came off one-time charges only (docs/EXPIRED-LOCK-AND-DISCOUNTS-2026-10-27.md), and
every request waited for `decide_billing_request`.

## Decisions (made for the owner, who asked us to decide)

1. **Opt-in per code.** `billing_discount_codes` gains `applies_to_monthly boolean not null default
   false` and `monthly_months integer null` (1-120; null = every month, for as long as the plan runs).
   Existing codes keep their one-time-only behaviour until the console ticks "Monthly bill too".
   `product_codes` keeps its meaning (which ONE-TIME charges; `{}` = all of them).
2. **Same kind and value on the monthly bill.** Percent: `round(monthly * pct / 100, 2)`. Fixed:
   `least(value, monthly)`, each month. It comes off the whole monthly bill (plan + extra branches).
3. **The discount rides on the subscription, not on each request.** On activation a request whose code
   has a monthly part writes `public.billing_subscription_discounts` (a snapshot of code, kind, value,
   months; `starts_at` = activation, `ends_at` = `starts_at + months` or null). Later requests
   (renewals, more branches) carry the running discount without re-checking the code's limits (a
   per-restaurant limit of 1 would otherwise refuse every renewal). A new code with a monthly part
   replaces the running one when its request activates; a code without one leaves it alone.
4. **List price stays in `subscription_items`.** `billing_apply_selection` keeps writing catalog prices
   (and the demo store's hand-zeroed items are never touched). The NET figure is computed in
   `private.billing_compute`: list minus the running discount, never below 0, stored in
   `billing_entitlements.monthly_total`. `billing_requests.monthly_total` is the NET monthly too, next
   to the new `monthly_discount` (off per month) — the same convention as `one_time_total` (net) and
   `discount_amount`.
5. **"$0" means nothing to pay now and nothing to pay monthly.** A request activates at once, inside
   `request_package_change` and under its lock, when net one-time = 0 AND net monthly = 0 AND a
   discount (typed or running) produced that, AND the restaurant is not on the Stripe card rail. A
   100%-off-setup code alone still leaves $49 a month for the team to collect, so it still waits.
   The guard "a discount produced it" stops a catalog price edited to 0 from opening every request.
6. **Free months renew themselves.** On the manual rail a period ends after a month and the merchant
   files a renewal. When the running discount still makes the next month $0, `billing_expire_tick`
   rolls the period forward a month at a time (`billing.auto_renewed` event) instead of expiring the
   restaurant. When the discount ends (N months), the next month costs money and the normal renew /
   expire path applies; the tick also marks the discount ended and recomputes the net figure.
7. **Card rail.** Stripe card billing is off on live (platform_settings.billing = {}, 0 managed
   subscriptions on 2026-12-12). Monthly discounts are supported on the invoice rail only:
   `billing_checkout_context` refuses a request with `monthly_discount > 0`
   (`monthly_discount_needs_team`), the plan page never sends such a request to the card, and a
   Stripe-managed restaurant typing a code with a monthly part is refused with the discount reason
   `monthly_needs_invoice`. A $0 request never reaches Stripe.

## Server contract (migration 20261212100000_monthly_discounts_and_free_activation.sql)

Tables:
- `billing_discount_codes`: `applies_to_monthly boolean not null default false`, `monthly_months
  integer null`, check `monthly_months is null or monthly_months between 1 and 120`, check
  `applies_to_monthly or monthly_months is null`.
- `billing_discount_redemptions`: `monthly_amount_off numeric(10,2) not null default 0`,
  `monthly_months integer null`.
- `billing_requests`: `monthly_discount numeric(10,2) not null default 0`, `monthly_discount_months
  integer null`, `auto_approved boolean not null default false`. `monthly_total` = NET monthly.
- new `public.billing_subscription_discounts` (id, restaurant_id → restaurants on delete cascade,
  code_id → billing_discount_codes on delete set null, code text, request_id → billing_requests on
  delete set null, kind, value, months, starts_at, ends_at, ended_at, created_at); at most one row per
  restaurant with `ended_at is null` (partial unique index); RLS on, platform admins may select, no
  client writes. A row is "running" when `ended_at is null and (ends_at is null or ends_at > now())`.

RPC payloads the admin app reads (all additive):
- `validate_billing_discount(...)` adds `monthly_total` (list), `monthly_off`, `monthly_net`,
  `monthly_months` (int or null), `applies_to_monthly` (bool) and `monthly_from`
  (`'code' | 'running' | null`: the typed code's monthly part, else the running discount carried).
- `request_package_change(...)`: same 8-argument signature. `p_expected_monthly` is compared with the
  NET monthly. The answer adds `auto_approved` (bool) and, when true, `entitlements`. The filed row
  carries `monthly_total` (net), `monthly_discount`, `monthly_discount_months`, `auto_approved`.
  New refusal reason for a code: `monthly_needs_invoice`.
- `entitlements_json` / `get_billing_overview.entitlements` add `monthly_list_total`,
  `monthly_discount` (per month, 0 when none), `monthly_discount_code`, `monthly_discount_months`,
  `monthly_discount_ends_at`. `monthly_total` is the net figure.
- `get_pending_billing_request` / `get_latest_billing_decision` rows add `monthly_discount`,
  `monthly_discount_months`, `auto_approved`.
- `platform_create_discount_code(p)` / `platform_update_discount_code(id, p)` accept
  `applies_to_monthly` (boolean) and `monthly_months` (integer or null; refused 22023
  `monthly_months_invalid` outside 1-120). Turning `applies_to_monthly` off clears `monthly_months`.
- `platform_list_discount_redemptions` rows add `monthly_amount_off`, `monthly_months`.
- `billing_checkout_context` answers `{ok: false, error: 'monthly_discount_needs_team'}` for a
  request with a monthly discount (it answers, not raises, like its other refusals; stripe-billing
  turns an unknown refusal into 409 `cannot_bill` with the error as detail).
- billing_events types: `billing.request_auto_approved`, `billing.auto_renewed`,
  `billing.monthly_discount_ended`.

One activation path: `private.billing_activate_request(p_request_id uuid, p_auto boolean)` is the
approve branch of `decide_billing_request` and the automatic path of `request_package_change`
(running discount written first, then `billing_apply_selection`, charges paid, redemptions redeemed,
request approved, event logged).

As built (SQL, 2026-12-12), where the migration had to go further than the lines above:
- **Renewal is due an hour early.** On the manual rail the deadline IS the period end (no grace) and
  entitlement needs `entitled_through > now()`, so a tick that waited for the period to end would lock
  a free restaurant for up to 10 minutes (the cron interval) every month. The tick renews a period
  that ends within the next hour, and only while the running discount covers the WHOLE next month
  (`ends_at` null or at/after its end) and makes it $0 at the lines' list price. Nothing further ahead
  is touched (the demo store ends in 2099).
- **The table's grant.** `authenticated` keeps SELECT on `billing_subscription_discounts` (nothing
  else; `anon` nothing) so the platform-admin policy can answer, as on `billing_discount_redemptions`.
- **A blank code in `validate_billing_discount`** answers the no-code price (valid, nothing off once,
  the running discount on the monthly bill, `monthly_from: 'running'`) and is not counted as a failed
  guess. Before, it answered `invalid_code`.
- **A code typed on a renewal is looked up now.** With nothing to buy once, the quote used to answer
  `nothing_to_discount` before looking at the code. A renewal now has a monthly bill a code can come
  off, so the code is looked up: an unknown one answers `invalid_code` and counts toward the guessing
  limit, a one-time-only one still answers `nothing_to_discount`, and one with a monthly part is valid.
- **Kind and value of the running discount** are the code's at activation (the same transaction as
  the filing for an automatic one); its months are the code use's, as the merchant confirmed them.
- **A request carries the running discount only when it covers the whole month the request would
  start** (`ends_at` null or at/after now() + 1 month, the period `billing_apply_selection` writes;
  the same rule the tick renews free months by). In an N-month discount's last month a renewal is
  priced at the list price and waits for the team: carried, it would come to $0 and activate a
  month past the discount's end (decision 6). `validate_billing_discount` prices it the same way
  (`monthly_from` null). The current month stays discounted in the entitlements until `ends_at`.

As built (admin app, cross-checked against the migration on 2026-12-12):
- **The plan page carries the running discount by the server's rule.** With no code applied, the
  "Then every month" box and the `p_expected_monthly` it sends take the running discount from the
  entitlements only while `monthly_discount_ends_at` is null or at/after one calendar month from now
  (Postgres's `+ interval '1 month'` in UTC: same day, clamped to a shorter month's last day;
  `discountCoversMonth` in plan-model.ts). In a discount's last month the page shows the list
  price, files it at the list price and offers no "Activate now" — what the server does. The net is
  worked out as list − `monthly_discount`, the way `request_package_change` works it, not read from
  the stored `monthly_total`, which is only as fresh as the last recompute. With a code applied the
  page shows `validate_billing_discount`'s own figures, which already follow the rule.
- **"Activate now" and its footnote** appear only when the button sends a request; the current
  package, free because its discount runs, keeps its disabled "Current package".
- **The dashboard drops the manual-rail expiry countdown for a free month the tick renews**
  (`freeMonthRenewsItself` in plan-billing.ts: active, list above $0, the discount takes all of it,
  and it covers the month after the deadline). In the last free month the countdown comes back.
- **The console's subscription card** says under "Monthly" that the figure is net of the running
  code, with the list price it comes off (manual rail only).
- `monthly_discount_needs_team` has no copy of its own: the page never sends a request with a
  monthly discount to the card (it judges by the filed row's `monthly_discount`), and should one
  reach stripe-billing anyway it arrives as 409 `cannot_bill`, which the page words as "contact the
  FavorNoms team" (the existing needs-team message).

## Deploy order

Migration first (an old admin page still works: a code without a monthly part prices exactly as
before, and nothing can reach $0 until a code has a monthly part), then the admin app, then tick
"Monthly bill too" on the codes that should have it.
